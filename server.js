'use strict';

// Veyra Media Relay Server v8 (Render Free 512MB Docker / VPS).
// 100% YouTube Canvas compatibility over free Cloudflare WARP (usque HTTP/2 on 127.0.0.1:8118):
//   - Tier 1: Pure Node.js Innertube IOS via WARP (<500ms, lazy bgutil PO-token only if IOS fails!)
//   - Local /_chunk/<token> bounded-Range (1MB) HTTP proxy for FFmpeg: bypasses YouTube GVS
//     403 Forbidden on open-ended GETs and gives instant -ss MP4 seeking on ALL YouTube videos!
//   - Tier 2: Combined yt-dlp fallback via WARP + bgutil + --js-runtimes node.

const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const { promises: dns } = require('node:dns');
const { isIP, BlockList } = net;

const PORT = Number(process.env.PORT || 10000);
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || '*';
const YOUTUBE_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const VLC_UA = 'VLC/3.0.20 LibVLC/3.0.20';
const COOKIES_PATH = '/tmp/yt-cookies.txt';
const BGUTIL_URL = process.env.BGUTIL_URL || 'http://127.0.0.1:4416';
const WARP_PROXY_HOST = '127.0.0.1';
const WARP_PROXY_PORT = Number(process.env.WARP_PROXY_PORT || 8118);
const WARP_V6_PORT = 8121;
let activeWarpPort = WARP_PROXY_PORT;
let rotatedUsqueProc = null;
let warpV6Proc = null;
let lastWarpRotateAt = 0;
let warpRotateInFlight = null;

function startWarpV6(port = WARP_V6_PORT, forceRegister = false) {
  return new Promise(resolve => {
    const cfgPath = `/tmp/usque-v6-${port}.json`;
    const launch = () => {
      try {
        const proc = spawn('usque', [
          'http-proxy', '-c', cfgPath,
          '-b', '127.0.0.1', '-p', String(port),
          '--http2', '--no-tunnel-ipv4',
          '-d', '2606:4700:4700::1111', '-d', '2620:fe::fe'
        ], { stdio: 'ignore' });
        if (port === WARP_V6_PORT) warpV6Proc = proc;
        else rotatedUsqueProc = proc;
        proc.on('exit', () => {
          if (warpV6Proc === proc) warpV6Proc = null;
          if (rotatedUsqueProc === proc) rotatedUsqueProc = null;
        });
        let tries = 0;
        const waitOpen = async () => {
          while (tries++ < 20) {
            await new Promise(r => setTimeout(r, 250));
            if (await checkTcpOpen(WARP_PROXY_HOST, port, 350)) {
              activeWarpPort = port;
              console.log(`[warp-v6] IPv6-only WARP HTTP/2 proxy listening on 127.0.0.1:${port}`);
              return resolve(true);
            }
          }
          resolve(false);
        };
        waitOpen();
      } catch { resolve(false); }
    };
    if (!forceRegister && fs.existsSync(cfgPath)) return launch();
    try { fs.unlinkSync(cfgPath); } catch {}
    execFile('usque', ['register', '--accept-tos', '-c', cfgPath], { timeout: 12000 }, (err) => {
      if (err) {
        console.error('[warp-v6] register failed:', sanitizeDetail(err.message));
        return resolve(false);
      }
      launch();
    });
  });
}
const CHUNK_SIZE = 1024 * 1024; // 1 MB bounded Range chunks for YouTube GVS 206 compliance

function loadCookiesFile() {
  const raw = process.env.YT_COOKIES_TXT || process.env.COOKIES_TXT || '';
  const b64 = process.env.YT_COOKIES_B64 || '';
  const content = raw.trim()
    ? raw
    : b64.trim()
      ? Buffer.from(b64.trim(), 'base64').toString('utf8')
      : '';
  if (!content.trim()) return { file: null, header: '', sapisid: '' };
  let file = null;
  try {
    fs.writeFileSync(COOKIES_PATH, content, { mode: 0o600 });
    file = COOKIES_PATH;
  } catch {}
  const pairs = [];
  let sapisid = '';
  for (const line of content.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const cols = t.split('\t');
    if (cols.length >= 7) {
      const domain = cols[0].toLowerCase();
      if (!domain.includes('youtube.com') && !domain.includes('google.com')) continue;
      const name = cols[5].trim();
      const val = cols[6].trim();
      if (name && val) {
        pairs.push(`${name}=${val}`);
        if (name === 'SAPISID' || name === '__Secure-3PAPISID') sapisid = val;
      }
    }
  }
  return { file, header: pairs.join('; '), sapisid };
}

const cookieAuth = loadCookiesFile();
const activeCookiesFile = cookieAuth.file;

function buildCookieHeaders() {
  if (!cookieAuth.header) return {};
  const out = { Cookie: cookieAuth.header };
  if (cookieAuth.sapisid) {
    const ts = Math.floor(Date.now() / 1000);
    const hash = crypto.createHash('sha1').update(`${ts} ${cookieAuth.sapisid} https://www.youtube.com`).digest('hex');
    out.Authorization = `SAPISIDHASH ${ts}_${hash}`;
    out['X-Origin'] = 'https://www.youtube.com';
  }
  return out;
}
const ytCache = new Map(); // videoId -> { info, exp }
const chunkRegistry = new Map(); // token -> { url, ua, headers, proxyUrl, size, exp }
let cachedPot = null;
let potInFlight = null;

function registerChunkSource({ url, ua = '', headers = {}, proxyUrl = '', size = 0 }) {
  const now = Date.now();
  if (chunkRegistry.size > 200) {
    for (const [k, v] of chunkRegistry) {
      if (v.exp < now) chunkRegistry.delete(k);
    }
  }
  const token = crypto.randomBytes(12).toString('hex');
  chunkRegistry.set(token, { url, ua, headers, proxyUrl, size: Number(size) || 0, exp: now + 30 * 60 * 1000 });
  return `http://127.0.0.1:${PORT}/_chunk/${token}`;
}

const privateBlocks = new BlockList();
privateBlocks.addSubnet('0.0.0.0', 8, 'ipv4');
privateBlocks.addSubnet('10.0.0.0', 8, 'ipv4');
privateBlocks.addSubnet('100.64.0.0', 10, 'ipv4');
privateBlocks.addSubnet('127.0.0.0', 8, 'ipv4');
privateBlocks.addSubnet('169.254.0.0', 16, 'ipv4');
privateBlocks.addSubnet('172.16.0.0', 12, 'ipv4');
privateBlocks.addSubnet('192.168.0.0', 16, 'ipv4');
privateBlocks.addAddress('::1', 'ipv6');
privateBlocks.addSubnet('fc00::', 7, 'ipv6');
privateBlocks.addSubnet('fe80::', 10, 'ipv6');

function isPrivateIp(addr) {
  const cleaned = String(addr || '').replace(/^::ffff:/i, '');
  const v = isIP(cleaned);
  return v === 4 ? privateBlocks.check(cleaned, 'ipv4') : v === 6 ? privateBlocks.check(cleaned, 'ipv6') : true;
}

async function assertSafeUrl(raw) {
  const parsed = new URL(String(raw || '').trim());
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Invalid protocol');
  const host = parsed.hostname.toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.local')) throw new Error('Blocked host');
  if (isIP(host)) {
    if (isPrivateIp(host)) throw new Error('Blocked IP');
    return parsed.href;
  }
  const recs = await dns.lookup(host, { all: true, verbatim: true });
  if (!recs.length || recs.some(r => isPrivateIp(r.address))) throw new Error('Blocked IP');
  return parsed.href;
}

function checkTcpOpen(host, port, timeoutMs = 800) {
  return new Promise(resolve => {
    const sock = net.connect({ host, port });
    let done = false;
    const finish = ok => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch {}
      resolve(ok);
    };
    sock.setTimeout(timeoutMs, () => finish(false));
    sock.on('connect', () => finish(true));
    sock.on('error', () => finish(false));
  });
}

function checkBgutil() {
  return new Promise(resolve => {
    const req = http.get(`${BGUTIL_URL}/ping`, { timeout: 1200 }, r => {
      r.resume();
      resolve(r.statusCode >= 200 && r.statusCode < 500);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

// Pure Node.js HTTP CONNECT proxy fetch (binary-safe, returns Buffer + headers)
function proxyRequestOnce(targetUrl, { method = 'GET', headers = {}, body = null, timeoutMs = 12000, readBody = true } = {}, proxyUrl = '') {
  if (!proxyUrl) {
    return (async () => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        const r = await fetch(targetUrl, { method, headers, body, redirect: 'manual', signal: ctrl.signal });
        const buf = readBody ? Buffer.from(await r.arrayBuffer()) : Buffer.alloc(0);
        if (!readBody) { try { await r.body?.cancel(); } catch {} }
        return {
          status: r.status,
          ok: r.status >= 200 && r.status < 300,
          location: r.headers.get('location') || '',
          contentRange: r.headers.get('content-range') || '',
          contentLength: Number(r.headers.get('content-length') || 0) || 0,
          contentType: r.headers.get('content-type') || '',
          buf,
          text: readBody ? buf.toString('utf8') : ''
        };
      } finally {
        clearTimeout(timer);
      }
    })();
  }

  return new Promise((resolve, reject) => {
    const tUrl = new URL(targetUrl);
    const pUrl = new URL(proxyUrl);
    const isHttps = tUrl.protocol === 'https:';
    const targetPort = Number(tUrl.port) || (isHttps ? 443 : 80);
    const proxyPort = Number(pUrl.port) || 8118;
    const reqHeaders = { Host: tUrl.host, Connection: 'close', ...headers };
    const bodyBuf = body != null ? (Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8')) : null;
    if (bodyBuf && !Object.keys(reqHeaders).some(k => k.toLowerCase() === 'content-length')) {
      reqHeaders['Content-Length'] = String(bodyBuf.length);
    }

    let settled = false;
    let connectReq = null;
    let innerReq = null;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        try { connectReq?.destroy(); } catch {}
        try { innerReq?.destroy(); } catch {}
        reject(err);
      } else {
        resolve(val);
      }
    };
    const timer = setTimeout(() => finish(new Error('proxy_timeout')), timeoutMs);

    const handleRes = res => {
      const meta = {
        status: res.statusCode || 0,
        ok: (res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300,
        location: String(res.headers.location || ''),
        contentRange: String(res.headers['content-range'] || ''),
        contentLength: Number(res.headers['content-length'] || 0) || 0,
        contentType: String(res.headers['content-type'] || '')
      };
      if (!readBody) {
        res.destroy();
        return finish(null, { ...meta, buf: Buffer.alloc(0), text: '' });
      }
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        finish(null, { ...meta, buf, text: buf.toString('utf8') });
      });
      res.on('error', e => finish(e));
    };

    if (!isHttps) {
      innerReq = http.request({
        host: pUrl.hostname,
        port: proxyPort,
        method,
        path: tUrl.href,
        headers: reqHeaders
      }, handleRes);
      innerReq.on('error', e => finish(e));
      if (bodyBuf) innerReq.write(bodyBuf);
      innerReq.end();
      return;
    }

    connectReq = http.request({
      host: pUrl.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: `${tUrl.hostname}:${targetPort}`,
      headers: { Host: `${tUrl.hostname}:${targetPort}` }
    });
    connectReq.on('connect', (cRes, socket) => {
      if (cRes.statusCode !== 200) {
        socket.destroy();
        return finish(new Error(`proxy_connect_${cRes.statusCode}`));
      }
      const tlsSock = tls.connect({ socket, servername: tUrl.hostname, ALPNProtocols: ['http/1.1'] });
      innerReq = https.request({
        createConnection: () => tlsSock,
        hostname: tUrl.hostname,
        port: targetPort,
        path: tUrl.pathname + tUrl.search,
        method,
        headers: reqHeaders
      }, handleRes);
      innerReq.on('error', e => finish(e));
      if (bodyBuf) innerReq.write(bodyBuf);
      innerReq.end();
    });
    connectReq.on('error', e => finish(e));
    connectReq.end();
  });
}

async function proxyFetch(targetUrl, opts = {}, proxyUrl = '', maxRedirects = 4) {
  let currentUrl = targetUrl;
  let method = opts.method || 'GET';
  let body = opts.body ?? null;
  for (let i = 0; i <= maxRedirects; i++) {
    const r = await proxyRequestOnce(currentUrl, { ...opts, method, body }, proxyUrl);
    if ([301, 302, 303, 307, 308].includes(r.status) && r.location) {
      currentUrl = new URL(r.location, currentUrl).href;
      if (r.status === 303) { method = 'GET'; body = null; }
      continue;
    }
    return r;
  }
  throw new Error('too_many_redirects');
}

function parseTotalSizeFromContentRange(cr) {
  const m = String(cr || '').match(/\/(\d+)$/);
  return m ? Number(m[1]) || 0 : 0;
}

// Local-only bounded-Range proxy endpoint for FFmpeg (/_chunk/<token>):
// Translates FFmpeg's open-ended GET / Range requests into 1MB bounded Range: bytes=X-Y requests
// through Cloudflare WARP so YouTube GVS returns 206 Partial Content on 100% of videos!
async function handleLocalChunkRequest(req, res, token) {
  const remote = String(req.socket?.remoteAddress || '');
  if (!/^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/.test(remote)) {
    res.writeHead(403); res.end('Forbidden'); return;
  }
  const src = chunkRegistry.get(token);
  if (!src || src.exp < Date.now()) {
    res.writeHead(404); res.end('Not found'); return;
  }

  let closed = false;
  req.on('close', () => { closed = true; });
  res.on('close', () => { closed = true; });

  const baseHeaders = { ...src.headers };
  if (src.ua && !baseHeaders['User-Agent']) baseHeaders['User-Agent'] = src.ua;

  // Ensure we know exact total size so FFmpeg seeking & Content-Length are 100% accurate
  if (!src.size) {
    try {
      const p = await proxyFetch(src.url, {
        method: 'GET',
        headers: { ...baseHeaders, Range: 'bytes=0-1023' },
        timeoutMs: 8000,
        readBody: false
      }, src.proxyUrl);
      const total = parseTotalSizeFromContentRange(p.contentRange);
      if (total > 0) src.size = total;
    } catch {}
  }

  const totalSize = src.size;
  const rangeHdr = String(req.headers.range || '');
  let start = 0;
  let end = totalSize > 0 ? totalSize - 1 : -1;
  let isPartial = false;

  if (rangeHdr) {
    const m = rangeHdr.match(/^bytes=(\d*)-(\d*)$/i);
    if (m) {
      isPartial = true;
      if (m[1] !== '') start = Number(m[1]) || 0;
      if (m[2] !== '') end = Number(m[2]);
      else if (totalSize > 0) end = totalSize - 1;
    }
  }

  if (totalSize > 0) {
    if (start >= totalSize) {
      res.writeHead(416, { 'Content-Range': `bytes */${totalSize}` });
      res.end();
      return;
    }
    if (end < 0 || end >= totalSize) end = totalSize - 1;
  }

  const outHeaders = {
    'Content-Type': 'application/octet-stream',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store'
  };
  if (totalSize > 0) {
    const len = end - start + 1;
    outHeaders['Content-Length'] = String(len);
    if (isPartial) {
      outHeaders['Content-Range'] = `bytes ${start}-${end}/${totalSize}`;
    }
  }

  res.writeHead(isPartial && totalSize > 0 ? 206 : 200, outHeaders);
  if (req.method === 'HEAD') { res.end(); return; }

  let pos = start;
  while (!closed && (end < 0 || pos <= end)) {
    const chunkEnd = end >= 0 ? Math.min(pos + CHUNK_SIZE - 1, end) : (pos + CHUNK_SIZE - 1);
    let resp = null;
    for (let attempt = 0; attempt < 2 && !closed; attempt++) {
      try {
        const r = await proxyFetch(src.url, {
          method: 'GET',
          headers: { ...baseHeaders, Range: `bytes=${pos}-${chunkEnd}` },
          timeoutMs: 14000,
          readBody: true
        }, src.proxyUrl);
        if (r.ok && r.buf.length > 0) { resp = r; break; }
        if (r.status === 416) { resp = { ok: false, eof: true }; break; }
      } catch {}
    }
    if (closed) break;
    if (!resp || resp.eof || !resp.ok || !resp.buf?.length) break;

    if (!res.write(resp.buf)) {
      await new Promise(resolve => {
        const onDone = () => { res.off('drain', onDone); res.off('close', onDone); resolve(); };
        res.once('drain', onDone);
        res.once('close', onDone);
      });
    }
    pos += resp.buf.length;
    if (resp.buf.length < (chunkEnd - (pos - resp.buf.length) + 1)) break;
  }

  if (!res.writableEnded) res.end();
}

async function getActiveYtProxy() {
  if (process.env.YT_PROXY_URL) return process.env.YT_PROXY_URL;
  if (await checkTcpOpen(WARP_PROXY_HOST, activeWarpPort, 600)) {
    return `http://${WARP_PROXY_HOST}:${activeWarpPort}`;
  }
  if (activeWarpPort !== WARP_PROXY_PORT && await checkTcpOpen(WARP_PROXY_HOST, WARP_PROXY_PORT, 600)) {
    activeWarpPort = WARP_PROXY_PORT;
    return `http://${WARP_PROXY_HOST}:${WARP_PROXY_PORT}`;
  }
  return '';
}

// Re-register a fresh Cloudflare WARP session on a clean local port when YouTube flags the current WARP IP
async function rotateWarpProxy() {
  if (process.env.YT_PROXY_URL) return '';
  if (warpRotateInFlight) return warpRotateInFlight;
  if (Date.now() - lastWarpRotateAt < 45000) return getActiveYtProxy();

  warpRotateInFlight = (async () => {
    lastWarpRotateAt = Date.now();
    try {
      if (rotatedUsqueProc) {
        try { rotatedUsqueProc.kill('SIGKILL'); } catch {}
        rotatedUsqueProc = null;
      }
      const nextPort = activeWarpPort === 8119 ? 8120 : 8119;
      const ok = await startWarpV6(nextPort, true);
      if (ok) return `http://${WARP_PROXY_HOST}:${nextPort}`;
    } catch (e) {
      console.error('[warp] rotation failed:', sanitizeDetail(e.message));
    } finally {
      warpRotateInFlight = null;
    }
    return getActiveYtProxy();
  })();
  return warpRotateInFlight;
}

async function fetchBgutilPot(contentBinding = '') {
  if (!contentBinding && cachedPot && cachedPot.exp > Date.now()) {
    return cachedPot;
  }
  if (!contentBinding && potInFlight) return potInFlight;

  const task = (async () => {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 12000);
      try {
        const body = contentBinding ? { content_binding: contentBinding } : {};
        const r = await fetch(`${BGUTIL_URL}/get_pot`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: ctrl.signal
        });
        if (!r.ok) return null;
        const j = await r.json();
        if (!j?.poToken) return null;
        const entry = {
          poToken: String(j.poToken),
          contentBinding: String(j.contentBinding || contentBinding || ''),
          exp: j.expiresAt ? Math.min(Date.parse(j.expiresAt) - 60000, Date.now() + 3 * 3600 * 1000) : (Date.now() + 2 * 3600 * 1000)
        };
        if (!contentBinding) cachedPot = entry;
        return entry;
      } finally {
        clearTimeout(timer);
      }
    } catch {
      return null;
    } finally {
      if (!contentBinding) potInFlight = null;
    }
  })();

  if (!contentBinding) potInFlight = task;
  return task;
}

function sanitizeDetail(str) {
  return String(str || '')
    .replace(/https?:\/\/[^\s'"]+/g, '<url>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(-360);
}

function appendOutputMux(args, format, copyVideo, isHls = false) {
  if (format === 'mp4') {
    args.push('-f', 'mp4', '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-frag_duration', '1000000', 'pipe:1');
  } else {
    if (copyVideo && !isHls) args.push('-bsf:v', 'h264_mp4toannexb');
    args.push('-f', 'mpegts', '-mpegts_flags', '+resend_headers+initial_discontinuity', 'pipe:1');
  }
}

function appendPotToUrl(urlStr, poToken) {
  if (!urlStr || !poToken) return urlStr;
  try {
    const u = new URL(urlStr);
    if (!u.searchParams.has('pot')) u.searchParams.set('pot', poToken);
    return u.toString();
  } catch {
    return urlStr;
  }
}

function pickInnertubeStreams(streamingData, { clientName, ua, poToken = '', proxyUrl = '', maxHeight = 720, title = '', duration = 0, isLive = false } = {}) {
  if (!streamingData) return null;
  const adaptive = Array.isArray(streamingData.adaptiveFormats) ? streamingData.adaptiveFormats : [];
  const muxed = Array.isArray(streamingData.formats) ? streamingData.formats : [];
  const headers = ua ? { 'User-Agent': ua } : {};

  const h264Videos = adaptive
    .filter(f => f.url && /video\/mp4/i.test(f.mimeType || '') && /avc1/i.test(f.mimeType || ''))
    .filter(f => (f.height || 0) <= maxHeight)
    .sort((a, b) => (b.height || 0) - (a.height || 0) || (b.bitrate || 0) - (a.bitrate || 0));

  const aacAudios = adaptive
    .filter(f => f.url && /audio\/mp4/i.test(f.mimeType || '') && /mp4a/i.test(f.mimeType || ''))
    .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));

  const anyAudios = adaptive
    .filter(f => f.url && /^audio\//i.test(f.mimeType || ''))
    .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));

  if (h264Videos.length && (aacAudios.length || anyAudios.length)) {
    const v = h264Videos[0];
    const a = aacAudios[0] || anyAudios[0];
    return {
      client: `node:${clientName}`,
      mode: 'split',
      proxyUrl,
      videoUrl: appendPotToUrl(v.url, poToken),
      audioUrl: appendPotToUrl(a.url, poToken),
      videoSize: Number(v.contentLength || 0) || 0,
      audioSize: Number(a.contentLength || 0) || 0,
      videoUa: ua,
      audioUa: ua,
      videoHeaders: headers,
      audioHeaders: headers,
      videoProtocol: 'https',
      audioProtocol: 'https',
      vcodec: (v.mimeType || '').match(/codecs="([^"]+)"/i)?.[1] || 'avc1',
      acodec: (a.mimeType || '').match(/codecs="([^"]+)"/i)?.[1] || 'mp4a',
      videoIsH264: true,
      audioIsAac: /mp4a/i.test(a.mimeType || ''),
      formatId: `${v.itag}+${a.itag}`,
      title,
      duration,
      isLive
    };
  }

  const bestMuxed = muxed
    .filter(f => f.url && /video\/mp4/i.test(f.mimeType || ''))
    .sort((a, b) => (b.height || 0) - (a.height || 0) || (b.bitrate || 0) - (a.bitrate || 0))[0];

  if (bestMuxed) {
    return {
      client: `node:${clientName}`,
      mode: 'muxed',
      proxyUrl,
      videoUrl: appendPotToUrl(bestMuxed.url, poToken),
      audioUrl: null,
      videoSize: Number(bestMuxed.contentLength || 0) || 0,
      audioSize: 0,
      videoUa: ua,
      audioUa: '',
      videoHeaders: headers,
      audioHeaders: {},
      videoProtocol: 'https',
      audioProtocol: '',
      vcodec: (bestMuxed.mimeType || '').match(/codecs="([^"]+)"/i)?.[1] || 'avc1',
      acodec: 'mp4a',
      videoIsH264: true,
      audioIsAac: true,
      formatId: String(bestMuxed.itag || '18'),
      title,
      duration,
      isLive
    };
  }

  if (streamingData.hlsManifestUrl) {
    return {
      client: `node:${clientName}`,
      mode: 'muxed',
      proxyUrl,
      videoUrl: streamingData.hlsManifestUrl,
      audioUrl: null,
      videoSize: 0,
      audioSize: 0,
      videoUa: ua,
      audioUa: '',
      videoHeaders: headers,
      audioHeaders: {},
      videoProtocol: 'm3u8_native',
      audioProtocol: '',
      vcodec: 'avc1',
      acodec: 'mp4a',
      videoIsH264: true,
      audioIsAac: true,
      formatId: 'hls',
      title,
      duration,
      isLive
    };
  }

  return null;
}

const NODE_INNERTUBE_CLIENTS = [
  {
    name: 'IOS',
    usePot: false,
    xname: '5',
    xver: '20.10.4',
    ua: 'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)',
    client: {
      clientName: 'IOS',
      clientVersion: '20.10.4',
      deviceMake: 'Apple',
      deviceModel: 'iPhone16,2',
      osName: 'iPhone',
      osVersion: '18.3.2.22D82',
      hl: 'en',
      gl: 'US'
    }
  },
  {
    name: 'IOS_POT',
    usePot: true,
    xname: '5',
    xver: '20.10.4',
    ua: 'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)',
    client: {
      clientName: 'IOS',
      clientVersion: '20.10.4',
      deviceMake: 'Apple',
      deviceModel: 'iPhone16,2',
      osName: 'iPhone',
      osVersion: '18.3.2.22D82',
      hl: 'en',
      gl: 'US'
    }
  },
  {
    name: 'ANDROID_VR_POT',
    usePot: true,
    xname: '28',
    xver: '1.65.10',
    ua: 'com.google.android.apps.youtube.vr.oculus/1.65.10 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip',
    client: {
      clientName: 'ANDROID_VR',
      clientVersion: '1.65.10',
      deviceMake: 'Oculus',
      deviceModel: 'Quest 3',
      osName: 'Android',
      osVersion: '12L',
      androidSdkVersion: 32,
      hl: 'en',
      gl: 'US'
    }
  },
  {
    name: 'MWEB_POT',
    usePot: true,
    xname: '2',
    xver: '2.20250312.01.00',
    ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_3_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Mobile/15E148 Safari/604.1',
    client: {
      clientName: 'MWEB',
      clientVersion: '2.20250312.01.00',
      hl: 'en',
      gl: 'US'
    }
  }
];

async function resolveNodeClient(videoId, spec, potData = null, proxyUrl = '') {
  try {
    const visitorData = potData?.contentBinding || '';
    const poToken = spec.usePot ? (potData?.poToken || '') : '';
    const clientObj = { ...spec.client, ...(visitorData ? { visitorData } : {}) };
    const body = JSON.stringify({
      videoId,
      context: { client: clientObj },
      contentCheckOk: true,
      racyCheckOk: true,
      ...(poToken ? { serviceIntegrityDimensions: { poToken } } : {})
    });
    const headers = {
      'Content-Type': 'application/json',
      'User-Agent': spec.ua,
      'X-YouTube-Client-Name': spec.xname,
      'X-YouTube-Client-Version': spec.xver,
      'Origin': 'https://www.youtube.com',
      ...(visitorData ? { 'X-Goog-Visitor-Id': visitorData } : {}),
      ...buildCookieHeaders()
    };
    const r = await proxyFetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
      method: 'POST',
      headers,
      body,
      timeoutMs: 8000,
      readBody: true
    }, proxyUrl);
    if (!r.ok) return { ok: false, error: `innertube_http_${r.status}` };
    const j = JSON.parse(r.text);
    const status = j?.playabilityStatus?.status || 'UNKNOWN';
    const reason = j?.playabilityStatus?.reason || '';
    if (status !== 'OK' && !j?.streamingData) {
      return { ok: false, status, error: `${status}: ${reason}`.trim() };
    }
    const info = pickInnertubeStreams(j.streamingData, {
      clientName: spec.name,
      ua: spec.ua,
      poToken,
      proxyUrl,
      maxHeight: 720,
      title: j?.videoDetails?.title || '',
      duration: Number(j?.videoDetails?.lengthSeconds || 0) || 0,
      isLive: Boolean(j?.videoDetails?.isLiveContent)
    });
    if (!info) return { ok: false, status, error: 'no_direct_formats' };
    return { ok: true, status, info };
  } catch (e) {
    return { ok: false, error: sanitizeDetail(e.message) };
  }
}

const YTDLP_STRATEGIES = [
  {
    name: 'ytdlp:multi_pot',
    clients: 'tv,web_safari,mweb,ios,android_vr',
    usePot: true,
    timeoutMs: 42000,
    format: 'bestvideo[vcodec^=avc1][height<=720]+bestaudio[acodec^=mp4a]/best[protocol*=m3u8][height<=720]/best[vcodec^=avc1][acodec!=none][height<=720]/best[height<=720]/best'
  }
];

function resolveYtdlp(videoId, strat, proxyUrl = '') {
  return new Promise((resolve, reject) => {
    const args = [
      '--no-playlist',
      '--no-cache-dir',
      '--js-runtimes', 'node',
      '--extractor-args', `youtube:player_client=${strat.clients}`
    ];
    if (proxyUrl) args.push('--proxy', proxyUrl);
    if (strat.usePot) {
      args.push('--extractor-args', `youtubepot-bgutilhttp:base_url=${BGUTIL_URL}`);
    }
    if (activeCookiesFile) args.push('--cookies', activeCookiesFile);
    args.push('-j', '-f', strat.format, `https://www.youtube.com/watch?v=${videoId}`);

    execFile('yt-dlp', args, { timeout: strat.timeoutMs || 42000, maxBuffer: 6 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(sanitizeDetail(stderr || err.message)));
      try {
        const info = JSON.parse(stdout);
        const req = info.requested_formats || [];
        if (req.length >= 2) {
          return resolve({
            client: strat.name,
            mode: 'split',
            proxyUrl,
            videoUrl: req[0].url,
            audioUrl: req[1].url,
            videoSize: Number(req[0].filesize || req[0].filesize_approx || 0) || 0,
            audioSize: Number(req[1].filesize || req[1].filesize_approx || 0) || 0,
            videoUa: req[0].http_headers?.['User-Agent'] || info.http_headers?.['User-Agent'] || '',
            audioUa: req[1].http_headers?.['User-Agent'] || info.http_headers?.['User-Agent'] || '',
            videoHeaders: req[0].http_headers || info.http_headers || {},
            audioHeaders: req[1].http_headers || info.http_headers || {},
            videoProtocol: req[0].protocol || '',
            audioProtocol: req[1].protocol || '',
            vcodec: req[0].vcodec || '',
            acodec: req[1].acodec || '',
            videoIsH264: /avc1|h264/i.test(req[0].vcodec || ''),
            audioIsAac: /mp4a/i.test(req[1].acodec || ''),
            formatId: `${req[0].format_id}+${req[1].format_id}`,
            title: info.title || '',
            duration: Number(info.duration || 0) || 0,
            isLive: Boolean(info.is_live)
          });
        }
        return resolve({
          client: strat.name,
          mode: 'muxed',
          proxyUrl,
          videoUrl: info.url,
          audioUrl: null,
          videoSize: Number(info.filesize || info.filesize_approx || 0) || 0,
          audioSize: 0,
          videoUa: info.http_headers?.['User-Agent'] || '',
          audioUa: '',
          videoHeaders: info.http_headers || {},
          audioHeaders: {},
          videoProtocol: info.protocol || '',
          audioProtocol: '',
          vcodec: info.vcodec || '',
          acodec: info.acodec || '',
          videoIsH264: /avc1|h264/i.test(info.vcodec || 'avc1'),
          audioIsAac: /mp4a|aac/i.test(info.acodec || 'mp4a'),
          formatId: info.format_id || '',
          title: info.title || '',
          duration: Number(info.duration || 0) || 0,
          isLive: Boolean(info.is_live)
        });
      } catch (e) {
        reject(e);
      }
    });
  });
}

async function testStreamUrl(url, headers = {}, proxyUrl = '') {
  try {
    const reqHeaders = { ...headers };
    if (!/\.m3u8/i.test(url)) reqHeaders.Range = 'bytes=0-1023';
    const r = await proxyFetch(url, { method: 'GET', headers: reqHeaders, timeoutMs: 7000, readBody: false }, proxyUrl);
    return { ok: r.ok, status: r.status, totalSize: parseTotalSizeFromContentRange(r.contentRange) };
  } catch (e) {
    return { ok: false, status: 0, totalSize: 0, err: e.message };
  }
}

async function resolveWorkingYouTube(videoId) {
  const cached = ytCache.get(videoId);
  if (cached && cached.exp > Date.now()) return cached.info;

  const log = [];
  let proxyUrl = await getActiveYtProxy();
  let potData = (cachedPot && cachedPot.exp > Date.now()) ? cachedPot : null;
  let potFetched = Boolean(potData);

  const tryNodeList = async (pUrl) => {
    for (const spec of NODE_INNERTUBE_CLIENTS) {
      if (spec.usePot && !potFetched) {
        potFetched = true;
        potData = await fetchBgutilPot();
      }
      const res = await resolveNodeClient(videoId, spec, potData, pUrl);
      if (!res.ok || !res.info?.videoUrl) {
        log.push(`${spec.name}:${sanitizeDetail(res.error || 'no_url').slice(0, 80)}`);
        continue;
      }
      const info = res.info;
      const probe = await testStreamUrl(info.videoUrl, info.videoHeaders, pUrl);
      if (!probe.ok) {
        log.push(`${spec.name}(${info.formatId}):http_${probe.status}`);
        continue;
      }
      if (!info.videoSize && probe.totalSize) info.videoSize = probe.totalSize;
      if (info.audioUrl) {
        const ap = await testStreamUrl(info.audioUrl, info.audioHeaders, pUrl);
        if (!ap.ok) {
          log.push(`${spec.name}(audio):http_${ap.status}`);
          continue;
        }
        if (!info.audioSize && ap.totalSize) info.audioSize = ap.totalSize;
      }
      ytCache.set(videoId, { info, exp: Date.now() + 180000 });
      if (ytCache.size > 100) ytCache.delete(ytCache.keys().next().value);
      return info;
    }
    return null;
  };

  // Tier 1: Pure Node.js Innertube via Cloudflare WARP (<0.5-2s!)
  let found = await tryNodeList(proxyUrl);
  if (found) return found;

  // If anonymous WARP IP got bot-gated (LOGIN_REQUIRED), auto-rotate to a fresh WARP tunnel once and retry IOS!
  if (!activeCookiesFile && /login_required|not a bot|http_403/i.test(log.join(' '))) {
    const newProxy = await rotateWarpProxy();
    if (newProxy && newProxy !== proxyUrl) {
      proxyUrl = newProxy;
      const retryRes = await resolveNodeClient(videoId, NODE_INNERTUBE_CLIENTS[0], potData, proxyUrl);
      if (retryRes.ok && retryRes.info?.videoUrl) {
        const info = retryRes.info;
        const probe = await testStreamUrl(info.videoUrl, info.videoHeaders, proxyUrl);
        if (probe.ok) {
          if (!info.videoSize && probe.totalSize) info.videoSize = probe.totalSize;
          if (info.audioUrl) {
            const ap = await testStreamUrl(info.audioUrl, info.audioHeaders, proxyUrl);
            if (ap.ok) {
              if (!info.audioSize && ap.totalSize) info.audioSize = ap.totalSize;
              ytCache.set(videoId, { info, exp: Date.now() + 180000 });
              return info;
            }
          } else {
            ytCache.set(videoId, { info, exp: Date.now() + 180000 });
            return info;
          }
        }
      } else {
        log.push(`IOS_ROT:${sanitizeDetail(retryRes.error || 'failed').slice(0, 70)}`);
      }
    }
  }

  // Tier 2: Combined yt-dlp fallback via Cloudflare WARP
  // Skip pointless 25-42s yt-dlp spawn when anonymous (!activeCookiesFile) and Node already hit LOGIN_REQUIRED!
  const alreadyBotBlockedAnon = !activeCookiesFile && /login_required|not a bot/i.test(log.join(' '));
  if (!alreadyBotBlockedAnon) {
    for (const strat of YTDLP_STRATEGIES) {
      try {
        const info = await resolveYtdlp(videoId, strat, proxyUrl);
        if (!info?.videoUrl) { log.push(`${strat.name}:no_url`); continue; }
        const probe = await testStreamUrl(info.videoUrl, info.videoHeaders, proxyUrl);
        if (!probe.ok) {
          log.push(`${strat.name}(${info.formatId}):http_${probe.status}`);
          continue;
        }
        if (!info.videoSize && probe.totalSize) info.videoSize = probe.totalSize;
        if (info.audioUrl) {
          const ap = await testStreamUrl(info.audioUrl, info.audioHeaders, proxyUrl);
          if (!ap.ok) {
            log.push(`${strat.name}(audio):http_${ap.status}`);
            continue;
          }
          if (!info.audioSize && ap.totalSize) info.audioSize = ap.totalSize;
        }
        ytCache.set(videoId, { info, exp: Date.now() + 180000 });
        if (ytCache.size > 100) ytCache.delete(ytCache.keys().next().value);
        return info;
      } catch (e) {
        log.push(`${strat.name}:${sanitizeDetail(e.message).slice(0, 120)}`);
      }
    }
  }

  const msg = log.join(' | ').slice(0, 480);
  const err = new Error(msg || 'all_clients_failed');
  err.botBlocked = /sign in to confirm|not a bot|login_required|http_403/i.test(msg);
  throw err;
}

function formatFfmpegHeaders(headers = {}) {
  const lines = [];
  for (const [k, v] of Object.entries(headers)) {
    if (!v || /^user-agent$/i.test(k) || /^accept-encoding$/i.test(k)) continue;
    lines.push(`${k}: ${String(v).replace(/[\r\n]+/g, ' ')}`);
  }
  return lines.length ? lines.join('\r\n') + '\r\n' : '';
}

function buildYouTubeFfmpegArgs(info, { start = 0, format = 'ts', doTranscode = false } = {}) {
  const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-fflags', '+genpts+discardcorrupt'];
  const vHls = /m3u8/i.test(info.videoProtocol || '') || /\.m3u8/i.test(info.videoUrl || '');
  const aHls = /m3u8/i.test(info.audioProtocol || '') || /\.m3u8/i.test(info.audioUrl || '');

  const pushInput = (url, ua, hdrObj, isHls, size = 0) => {
    if (start > 0 && !info.isLive) args.push('-ss', String(start));
    if (isHls) {
      if (info.proxyUrl) args.push('-http_proxy', info.proxyUrl);
      if (ua) args.push('-user_agent', ua);
      const hdrStr = formatFfmpegHeaders(hdrObj);
      if (hdrStr) args.push('-headers', hdrStr);
      args.push('-rw_timeout', '60000000', '-tls_verify', '0', '-i', url);
    } else {
      // Route through local bounded-Range (1MB) chunk proxy -> 206 Partial Content on 100% of YouTube videos!
      const localUrl = registerChunkSource({ url, ua, headers: hdrObj, proxyUrl: info.proxyUrl, size });
      args.push('-rw_timeout', '60000000', '-i', localUrl);
    }
  };

  if (info.mode === 'split') {
    pushInput(info.videoUrl, info.videoUa, info.videoHeaders, vHls, info.videoSize);
    pushInput(info.audioUrl, info.audioUa, info.audioHeaders, aHls, info.audioSize);
    args.push('-map', '0:V:0', '-map', '1:a:0', '-sn', '-dn', '-max_muxing_queue_size', '1024');
  } else {
    pushInput(info.videoUrl, info.videoUa, info.videoHeaders, vHls, info.videoSize);
    args.push('-map', '0:V:0', '-map', '0:a:0?', '-sn', '-dn', '-max_muxing_queue_size', '1024');
  }

  if (doTranscode) {
    args.push('-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-threads', '1', '-pix_fmt', 'yuv420p', '-vf', "scale='min(854,iw)':-2", '-crf', '24', '-g', '48');
  } else {
    args.push('-c:v', 'copy');
  }

  if (info.audioIsAac && !aHls && !vHls) {
    args.push('-c:a', 'copy');
  } else {
    args.push('-c:a', 'aac', '-ac', '2', '-ar', '48000', '-b:a', '128k');
  }

  appendOutputMux(args, format, !doTranscode, vHls);
  return args;
}

function pipeStream(req, res, args, tag, { format = 'ts', duration = 0, fallbackArgs = null, fallbackTag = '' } = {}) {
  const contentType = format === 'mp4' ? 'video/mp4' : 'video/mp2t';
  const ff = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let started = false;
  let ended = false;
  let stderrBuf = '';
  const kill = () => { if (!ended) { ended = true; try { ff.kill('SIGKILL'); } catch {} } };
  req.on('close', kill);
  res.on('close', kill);

  ff.on('error', err => {
    ended = true;
    req.off('close', kill);
    res.off('close', kill);
    if (!started && !res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': ALLOWED_ORIGIN });
      res.end(JSON.stringify({ ok: false, error: 'ffmpeg_spawn_error', detail: sanitizeDetail(err.message) }));
    }
  });

  ff.stderr.on('data', chunk => {
    if (stderrBuf.length < 4096) stderrBuf += chunk.toString('utf8');
  });

  ff.stdout.on('data', chunk => {
    if (ended) return;
    if (!started) {
      started = true;
      res.writeHead(200, {
        'Content-Type': contentType,
        'Cache-Control': 'no-store, no-transform',
        'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
        'Access-Control-Expose-Headers': 'X-Veyra-Relay, X-Veyra-Duration',
        'X-Veyra-Relay': tag,
        ...(duration > 0 ? { 'X-Veyra-Duration': String(Math.round(duration)) } : {})
      });
    }
    if (!res.write(chunk)) {
      ff.stdout.pause();
      res.once('drain', () => { if (!ended) ff.stdout.resume(); });
    }
  });

  ff.on('close', (code) => {
    ended = true;
    req.off('close', kill);
    res.off('close', kill);
    if (!started && !res.headersSent) {
      console.error(`[relay] ffmpeg failed (${tag}, code=${code}): ${sanitizeDetail(stderrBuf)}`);
      if (fallbackArgs) {
        return pipeStream(req, res, fallbackArgs, fallbackTag || (tag + '-fb'), { format, duration });
      }
      res.writeHead(502, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': ALLOWED_ORIGIN });
      res.end(JSON.stringify({
        ok: false,
        error: 'ffmpeg_failed',
        fallbackIframe: true,
        message: 'Stream kon niet worden gestart.',
        detail: sanitizeDetail(stderrBuf)
      }));
    } else if (!res.writableEnded) {
      res.end();
    }
  });
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://localhost:${PORT}`);

  // Local-only bounded-Range proxy endpoint for FFmpeg (127.0.0.1 only)
  if (u.pathname.startsWith('/_chunk/')) {
    return handleLocalChunkRequest(req, res, u.pathname.slice('/_chunk/'.length));
  }

  res.setHeader('Access-Control-Allow-Origin', ALLOWED_ORIGIN);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Expose-Headers', 'X-Veyra-Relay, X-Veyra-Duration');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  if (u.pathname === '/' || u.pathname === '/health') {
    const [bgutilUp, warpUp] = await Promise.all([checkBgutil(), checkTcpOpen(WARP_PROXY_HOST, WARP_PROXY_PORT, 600)]);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      ok: true,
      engine: 'veyra-relay-render-v9.1',
      formats: ['ts', 'mp4'],
      warpUp,
      warpPort: activeWarpPort,
      bgutilUp,
      poTokenReady: Boolean(cachedPot && cachedPot.exp > Date.now()),
      cookiesLoaded: Boolean(activeCookiesFile)
    }));
    return;
  }

  if (u.pathname !== '/api/relay') {
    res.writeHead(404); res.end('Not found'); return;
  }

  const type = u.searchParams.get('type') || '';
  const format = u.searchParams.get('format') === 'mp4' ? 'mp4' : 'ts';
  const start = Math.max(0, Number(u.searchParams.get('startSeconds') || 0) || 0);
  const transcode = u.searchParams.get('transcode') === '1';

  if (type === 'health') {
    const [bgutilUp, warpUp] = await Promise.all([checkBgutil(), checkTcpOpen(WARP_PROXY_HOST, WARP_PROXY_PORT, 600)]);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      ok: true,
      engine: 'veyra-relay-render-v9.1',
      formats: ['ts', 'mp4'],
      warpUp,
      warpPort: activeWarpPort,
      bgutilUp,
      poTokenReady: Boolean(cachedPot && cachedPot.exp > Date.now()),
      cookiesLoaded: Boolean(activeCookiesFile)
    }));
    return;
  }

  if (type === 'yt-probe') {
    const videoId = (u.searchParams.get('videoId') || 'jNQXAC9IVRw').trim();
    const runYtdlp = u.searchParams.get('ytdlp') === '1';
    const proxyUrl = await getActiveYtProxy();
    let warpTrace = '';
    if (proxyUrl) {
      try {
        const tr = await proxyFetch('https://cloudflare.com/cdn-cgi/trace', { timeoutMs: 4000, readBody: true }, proxyUrl);
        warpTrace = (tr.text.match(/(?:warp|ip|loc)=.*/g) || []).join(' ');
      } catch (e) { warpTrace = 'err:' + e.message; }
    }
    const tPot = Date.now();
    const potData = u.searchParams.get('pot') === '1' ? await fetchBgutilPot() : cachedPot;
    const potMs = Date.now() - tPot;

    const results = [];
    for (const spec of NODE_INNERTUBE_CLIENTS) {
      const t0 = Date.now();
      const r = await resolveNodeClient(videoId, spec, potData, proxyUrl);
      if (r.ok && r.info?.videoUrl) {
        const vp = await testStreamUrl(r.info.videoUrl, r.info.videoHeaders, proxyUrl);
        const ap = r.info.audioUrl ? await testStreamUrl(r.info.audioUrl, r.info.audioHeaders, proxyUrl) : null;
        results.push({
          client: `node:${spec.name}`,
          ms: Date.now() - t0,
          ok: vp.ok && (!ap || ap.ok),
          mode: r.info.mode,
          formatId: r.info.formatId,
          vcodec: r.info.vcodec,
          videoHttp: vp.status,
          audioHttp: ap ? ap.status : null
        });
      } else {
        results.push({ client: `node:${spec.name}`, ms: Date.now() - t0, ok: false, status: r.status || '', error: r.error || 'failed' });
      }
    }

    if (runYtdlp) {
      for (const strat of YTDLP_STRATEGIES) {
        const t0 = Date.now();
        try {
          const info = await resolveYtdlp(videoId, strat, proxyUrl);
          const vp = info.videoUrl ? await testStreamUrl(info.videoUrl, info.videoHeaders, proxyUrl) : { ok: false, status: -1 };
          const ap = info.audioUrl ? await testStreamUrl(info.audioUrl, info.audioHeaders, proxyUrl) : null;
          results.push({
            client: strat.name,
            ms: Date.now() - t0,
            ok: vp.ok && (!ap || ap.ok),
            mode: info.mode,
            formatId: info.formatId,
            vcodec: info.vcodec,
            videoHttp: vp.status,
            audioHttp: ap ? ap.status : null
          });
        } catch (e) {
          results.push({ client: strat.name, ms: Date.now() - t0, ok: false, error: sanitizeDetail(e.message) });
        }
      }
    }

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      ok: results.some(r => r.ok),
      videoId,
      warpUp: Boolean(proxyUrl),
      warpPort: activeWarpPort,
      warpTrace,
      pot: { ok: Boolean(potData?.poToken), ms: potMs, hasBinding: Boolean(potData?.contentBinding) },
      results
    }));
    return;
  }

  if (type === 'youtube' || type === 'youtube-info') {
    const videoId = (u.searchParams.get('videoId') || '').trim();
    if (!YOUTUBE_ID_RE.test(videoId)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'invalid_video_id' }));
      return;
    }
    try {
      const info = await resolveWorkingYouTube(videoId);
      if (type === 'youtube-info') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          videoId,
          client: info.client,
          mode: info.mode,
          viaWarp: Boolean(info.proxyUrl),
          formatId: info.formatId,
          vcodec: info.vcodec,
          acodec: info.acodec,
          protocol: info.videoProtocol,
          title: info.title,
          duration: info.duration,
          isLive: info.isLive,
          source: 'veyra-relay-render-v8'
        }));
        return;
      }
      const needTranscode = transcode || !info.videoIsH264;
      const primary = buildYouTubeFfmpegArgs(info, { start, format, doTranscode: needTranscode });
      const fallback = needTranscode ? null : buildYouTubeFfmpegArgs(info, { start, format, doTranscode: true });
      pipeStream(req, res, primary, `render-yt-${info.client}-${format}`, {
        format,
        duration: info.duration,
        fallbackArgs: fallback,
        fallbackTag: `render-yt-${info.client}-${format}-h264`
      });
    } catch (e) {
      res.writeHead(e.botBlocked ? 503 : 502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: false,
        error: e.botBlocked ? 'youtube_blocked' : 'ytdlp_failed',
        fallbackIframe: true,
        message: 'YouTube stream kon niet worden opgelost.',
        detail: e.message
      }));
    }
    return;
  }

  if (type === 'vod' || type === 'movie' || type === 'series') {
    try {
      const safeUrl = await assertSafeUrl(u.searchParams.get('url'));
      const buildVodArgs = (doTranscode) => {
        const a = [
          '-hide_banner', '-loglevel', 'error', '-nostdin',
          '-fflags', '+genpts+discardcorrupt', '-err_detect', 'ignore_err',
          '-probesize', '524288', '-analyzeduration', '600000',
          '-rw_timeout', '60000000', '-tls_verify', '0', '-user_agent', VLC_UA,
          '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '3'
        ];
        if (start > 0) a.push('-ss', String(start));
        a.push('-i', safeUrl, '-map', '0:V:0', '-map', '0:a:0?', '-sn', '-dn', '-max_muxing_queue_size', '1024');
        if (doTranscode) {
          a.push('-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-threads', '1', '-pix_fmt', 'yuv420p', '-vf', "scale='min(854,iw)':-2", '-crf', '24', '-g', '48');
        } else {
          a.push('-c:v', 'copy');
        }
        a.push('-c:a', 'aac', '-ac', '2', '-ar', '48000', '-b:a', '128k');
        appendOutputMux(a, format, !doTranscode);
        return a;
      };
      const primary = buildVodArgs(transcode);
      const fallback = transcode ? null : buildVodArgs(true);
      pipeStream(req, res, primary, `render-vod-${format}-${transcode ? 'h264' : 'copy'}`, {
        format,
        fallbackArgs: fallback,
        fallbackTag: `render-vod-${format}-h264`
      });
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'invalid_url', message: e.message }));
    }
    return;
  }

  res.writeHead(400, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: false, error: 'invalid_type' }));
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Veyra Relay Server v9.1 (fast-fail botcheck + WARP + bounded-Range chunker + bgutil) listening on 0.0.0.0:${PORT}`);
  setTimeout(() => {
    fetchBgutilPot().then(p => {
      console.log(`[bgutil] warm-up poToken: ${p ? 'READY' : 'unavailable'}`);
    }).catch(() => {});
  }, 4000);
});

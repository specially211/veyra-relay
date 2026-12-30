'use strict';

// Veyra Media Relay Server (Render Free 512MB Docker / VPS).
// Lean memory footprint (<180MB): tries fast non-EJS YouTube clients (android_vr, ios, tv_embedded)
// before falling back to PO-token clients, and streams TeslaPlay MPEG-TS (video/mp2t) + fMP4.

const http = require('node:http');
const fs = require('node:fs');
const { spawn, execFile } = require('node:child_process');
const { promises: dns } = require('node:dns');
const { isIP, BlockList } = require('node:net');

const PORT = Number(process.env.PORT || 10000);
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || '*';
const YOUTUBE_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const VLC_UA = 'VLC/3.0.20 LibVLC/3.0.20';
const COOKIES_PATH = '/tmp/yt-cookies.txt';

function loadCookiesFile() {
  const raw = process.env.YT_COOKIES_TXT || process.env.COOKIES_TXT || '';
  const b64 = process.env.YT_COOKIES_B64 || '';
  const content = raw.trim()
    ? raw
    : b64.trim()
      ? Buffer.from(b64.trim(), 'base64').toString('utf8')
      : '';
  if (!content.trim()) return null;
  try {
    fs.writeFileSync(COOKIES_PATH, content, { mode: 0o600 });
    return COOKIES_PATH;
  } catch {
    return null;
  }
}

const activeCookiesFile = loadCookiesFile();
const ytCache = new Map(); // videoId -> { info, exp }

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

function checkBgutil() {
  return new Promise(resolve => {
    const req = http.get('http://127.0.0.1:4416/ping', { timeout: 1200 }, r => {
      r.resume();
      resolve(r.statusCode >= 200 && r.statusCode < 500);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

function sanitizeDetail(str) {
  return String(str || '')
    .replace(/https?:\/\/[^\s'"]+/g, '<url>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(-280);
}

function appendOutputMux(args, format, copyVideo, isHls = false) {
  if (format === 'mp4') {
    args.push('-f', 'mp4', '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-frag_duration', '1000000', 'pipe:1');
  } else {
    if (copyVideo && !isHls) args.push('-bsf:v', 'h264_mp4toannexb');
    args.push('-f', 'mpegts', '-mpegts_flags', '+resend_headers+initial_discontinuity', 'pipe:1');
  }
}

// Fast low-memory clients first (no JS solver, no OOM on 512MB Render Free)
const YT_STRATEGIES = [
  {
    client: 'android_vr',
    usePot: false,
    format: 'bestvideo[vcodec^=avc1][height<=720]+bestaudio[acodec^=mp4a]/best[vcodec^=avc1][acodec!=none][height<=720]/best[height<=720]/best'
  },
  {
    client: 'ios',
    usePot: false,
    format: 'best[protocol*=m3u8][height<=720]/bestvideo[vcodec^=avc1][height<=720]+bestaudio[acodec^=mp4a]/best[height<=720]/best'
  },
  {
    client: 'android',
    usePot: false,
    format: 'bestvideo[vcodec^=avc1][height<=720]+bestaudio[acodec^=mp4a]/best[height<=720]/best'
  },
  {
    client: 'tv_embedded',
    usePot: true,
    format: 'bestvideo[vcodec^=avc1][height<=720]+bestaudio[acodec^=mp4a]/best[height<=720]/best'
  },
  {
    client: 'web_safari',
    usePot: true,
    format: 'best[protocol*=m3u8][height<=720]/best[height<=720]/best'
  }
];

function resolveClient(videoId, strat) {
  return new Promise((resolve, reject) => {
    const args = [
      '--no-playlist',
      '--no-warnings',
      '--no-cache-dir',
      '--extractor-args', `youtube:player_client=${strat.client}`
    ];
    if (strat.usePot) {
      args.push('--extractor-args', 'youtubepot-bgutilhttp:base_url=http://127.0.0.1:4416');
    } else {
      args.push('--extractor-args', 'youtube:player_skip=webpage,configs');
    }
    if (activeCookiesFile) args.push('--cookies', activeCookiesFile);
    args.push('-j', '-f', strat.format, `https://www.youtube.com/watch?v=${videoId}`);

    execFile('yt-dlp', args, { timeout: 20000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(sanitizeDetail(stderr || err.message)));
      try {
        const info = JSON.parse(stdout);
        const req = info.requested_formats || [];
        if (req.length >= 2) {
          return resolve({
            client: strat.client,
            mode: 'split',
            videoUrl: req[0].url,
            audioUrl: req[1].url,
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
          client: strat.client,
          mode: 'muxed',
          videoUrl: info.url,
          audioUrl: null,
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

async function testStreamUrl(url, headers = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 7000);
  try {
    const reqHeaders = { ...headers };
    if (!/\.m3u8/i.test(url)) reqHeaders.Range = 'bytes=0-1023';
    const r = await fetch(url, { headers: reqHeaders, redirect: 'follow', signal: ctrl.signal });
    const ok = r.status >= 200 && r.status < 300;
    try { await r.body?.cancel(); } catch {}
    return { ok, status: r.status };
  } catch (e) {
    return { ok: false, status: 0, err: e.message };
  } finally {
    clearTimeout(timer);
  }
}

async function resolveWorkingYouTube(videoId) {
  const cached = ytCache.get(videoId);
  if (cached && cached.exp > Date.now()) return cached.info;

  const log = [];
  for (const strat of YT_STRATEGIES) {
    try {
      const info = await resolveClient(videoId, strat);
      if (!info?.videoUrl) { log.push(`${strat.client}:no_url`); continue; }
      const probe = await testStreamUrl(info.videoUrl, info.videoHeaders);
      if (!probe.ok) {
        log.push(`${strat.client}(${info.formatId}):http_${probe.status}`);
        continue;
      }
      if (info.audioUrl) {
        const ap = await testStreamUrl(info.audioUrl, info.audioHeaders);
        if (!ap.ok) {
          log.push(`${strat.client}(audio):http_${ap.status}`);
          continue;
        }
      }
      ytCache.set(videoId, { info, exp: Date.now() + 180000 });
      if (ytCache.size > 100) ytCache.delete(ytCache.keys().next().value);
      return info;
    } catch (e) {
      log.push(`${strat.client}:${sanitizeDetail(e.message).slice(0, 90)}`);
    }
  }

  const msg = log.join(' | ').slice(0, 420);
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

  const pushInput = (url, ua, hdrObj, isHls) => {
    if (start > 0 && !info.isLive) args.push('-ss', String(start));
    if (ua) args.push('-user_agent', ua);
    const hdrStr = formatFfmpegHeaders(hdrObj);
    if (hdrStr) args.push('-headers', hdrStr);
    args.push('-tls_verify', '0');
    if (!isHls) args.push('-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '3');
    args.push('-i', url);
  };

  if (info.mode === 'split') {
    pushInput(info.videoUrl, info.videoUa, info.videoHeaders, vHls);
    pushInput(info.audioUrl, info.audioUa, info.audioHeaders, aHls);
    args.push('-map', '0:V:0', '-map', '1:a:0', '-sn', '-dn', '-max_muxing_queue_size', '1024');
  } else {
    pushInput(info.videoUrl, info.videoUa, info.videoHeaders, vHls);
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
  res.setHeader('Access-Control-Allow-Origin', ALLOWED_ORIGIN);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Expose-Headers', 'X-Veyra-Relay, X-Veyra-Duration');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  const u = new URL(req.url, `http://localhost:${PORT}`);
  if (u.pathname === '/' || u.pathname === '/health') {
    const bgutilUp = await checkBgutil();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      ok: true,
      engine: 'veyra-relay-render-v5',
      formats: ['ts', 'mp4'],
      bgutilUp,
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
    const bgutilUp = await checkBgutil();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      ok: true,
      engine: 'veyra-relay-render-v5',
      formats: ['ts', 'mp4'],
      bgutilUp,
      cookiesLoaded: Boolean(activeCookiesFile)
    }));
    return;
  }

  if (type === 'yt-probe') {
    const videoId = (u.searchParams.get('videoId') || 'dQw4w9WgXcQ').trim();
    const onlyClient = (u.searchParams.get('client') || '').trim();
    const list = onlyClient ? YT_STRATEGIES.filter(s => s.client === onlyClient) : YT_STRATEGIES.slice(0, 3);
    const results = [];
    for (const strat of list) {
      const t0 = Date.now();
      try {
        const info = await resolveClient(videoId, strat);
        const vp = info.videoUrl ? await testStreamUrl(info.videoUrl, info.videoHeaders) : { ok: false, status: -1 };
        const ap = info.audioUrl ? await testStreamUrl(info.audioUrl, info.audioHeaders) : null;
        results.push({
          client: strat.client,
          ms: Date.now() - t0,
          ok: vp.ok && (!ap || ap.ok),
          mode: info.mode,
          formatId: info.formatId,
          protocol: info.videoProtocol,
          vcodec: info.vcodec,
          videoHttp: vp.status,
          audioHttp: ap ? ap.status : null
        });
      } catch (e) {
        results.push({ client: strat.client, ms: Date.now() - t0, ok: false, error: sanitizeDetail(e.message) });
      }
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: results.some(r => r.ok), videoId, results }));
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
          formatId: info.formatId,
          vcodec: info.vcodec,
          acodec: info.acodec,
          protocol: info.videoProtocol,
          title: info.title,
          duration: info.duration,
          isLive: info.isLive,
          source: 'yt-dlp-render-v5'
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
          '-probesize', '1200000', '-analyzeduration', '1200000',
          '-tls_verify', '0', '-user_agent', VLC_UA,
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

server.listen(PORT, '0.0.0.0', () => console.log(`Veyra Relay Server listening on 0.0.0.0:${PORT}`));

'use strict';

// Veyra Media Relay Server (Render Free Docker / VPS / Docker).
// Unlimited stream duration, yt-dlp + bgutil PO-token + optional YT_COOKIES_TXT for YouTube,
// and TeslaPlay-grade MPEG-TS (format=ts, default) + fMP4 (format=mp4) remux/transcode.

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

function ytDlpBaseArgs(extra = []) {
  const args = [
    '--no-playlist',
    '--no-warnings',
    '--js-runtimes', 'node',
    '--extractor-args', 'youtubepot-bgutilhttp:base_url=http://127.0.0.1:4416',
    ...extra
  ];
  if (activeCookiesFile) args.push('--cookies', activeCookiesFile);
  return args;
}

function runYtDlpInfoAttempt(videoId, extraArgs) {
  return new Promise((resolve, reject) => {
    const args = [
      ...ytDlpBaseArgs(extraArgs),
      '-j',
      '-f', 'best[vcodec^=avc1][acodec!=none][height<=720]/best[acodec!=none][height<=720]/18/bestvideo[vcodec^=avc1][height<=720]+bestaudio[acodec^=mp4a]/best',
      `https://www.youtube.com/watch?v=${videoId}`
    ];

    execFile('yt-dlp', args, { timeout: 22000, maxBuffer: 6 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const msg = String(stderr || err.message || 'yt-dlp error').trim().split('\n').slice(-2).join(' | ');
        return reject(new Error(msg));
      }
      try {
        const info = JSON.parse(stdout);
        return resolve({
          title: info.title || '',
          duration: Number(info.duration || 0) || 0,
          isLive: Boolean(info.is_live),
          vcodec: info.vcodec || '',
          acodec: info.acodec || '',
          protocol: info.protocol || '',
          formatId: info.format_id || '',
          extraArgs
        });
      } catch (e) {
        reject(e);
      }
    });
  });
}

async function resolveYtInfo(videoId) {
  const cached = ytCache.get(videoId);
  if (cached && cached.exp > Date.now()) return cached.info;

  const strategies = [
    ['--extractor-args', 'youtube:player_client=android_vr,ios,tv_embedded,mweb,web'],
    ['--impersonate', 'chrome', '--extractor-args', 'youtube:player_client=web_safari,mweb,web']
  ];

  const errors = [];
  for (const extra of strategies) {
    try {
      const info = await runYtDlpInfoAttempt(videoId, extra);
      if (info) {
        ytCache.set(videoId, { info, exp: Date.now() + 180000 });
        if (ytCache.size > 100) ytCache.delete(ytCache.keys().next().value);
        return info;
      }
    } catch (e) {
      errors.push(e.message);
    }
  }
  const err = new Error(errors.join(' || ').slice(0, 360));
  err.botBlocked = /sign in to confirm|not a bot|login_required|cookies/i.test(err.message);
  throw err;
}

function sanitizeDetail(str) {
  return String(str || '')
    .replace(/https?:\/\/[^\s'"]+/g, '<url>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(-260);
}

function appendOutputMux(args, format, copyVideo) {
  if (format === 'mp4') {
    args.push('-f', 'mp4', '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-frag_duration', '1000000', 'pipe:1');
  } else {
    if (copyVideo) args.push('-bsf:v', 'h264_mp4toannexb');
    args.push('-f', 'mpegts', '-mpegts_flags', '+resend_headers+initial_discontinuity', 'pipe:1');
  }
}

// Pipe `yt-dlp -o -` directly into `ffmpeg -i pipe:0` so yt-dlp itself handles googlevideo.com auth,
// PO-tokens, TLS fingerprint, range chunks, and throttling without 403 Forbidden errors.
function pipeYouTubeViaYtDlp(req, res, videoId, { format = 'ts', start = 0, transcode = false, duration = 0, attemptIdx = 0 } = {}) {
  const clientSets = [
    ['--extractor-args', 'youtube:player_client=android_vr,mweb,web'],
    ['--impersonate', 'chrome', '--extractor-args', 'youtube:player_client=web_safari,ios,tv_embedded']
  ];
  const extra = clientSets[attemptIdx] || clientSets[0];

  // Muxed progressive/HLS H.264+AAC streams can be piped cleanly as a single stream via `yt-dlp -o -`
  const formatSel = 'best[vcodec^=avc1][acodec!=none][height<=720]/best[acodec!=none][height<=720]/18/best[vcodec^=avc1][acodec!=none]/best';
  const ytArgs = [
    ...ytDlpBaseArgs(extra),
    '-f', formatSel,
    '--no-part',
    '--retries', '3',
    '-o', '-',
    `https://www.youtube.com/watch?v=${videoId}`
  ];

  const ffArgs = [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-fflags', '+genpts+discardcorrupt', '-err_detect', 'ignore_err',
    '-i', 'pipe:0'
  ];
  if (start > 0) ffArgs.push('-ss', String(start));
  ffArgs.push('-map', '0:V:0', '-map', '0:a:0?', '-sn', '-dn', '-max_muxing_queue_size', '1024');
  if (transcode) {
    ffArgs.push('-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-threads', '1', '-pix_fmt', 'yuv420p', '-vf', "scale='min(854,iw)':-2", '-crf', '24', '-g', '48');
  } else {
    ffArgs.push('-c:v', 'copy');
  }
  ffArgs.push('-c:a', 'aac', '-ac', '2', '-ar', '48000', '-b:a', '128k');
  appendOutputMux(ffArgs, format, !transcode);

  const yt = spawn('yt-dlp', ytArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
  const ff = spawn('ffmpeg', ffArgs, { stdio: ['pipe', 'pipe', 'pipe'] });
  yt.stdout.pipe(ff.stdin);
  ff.stdin.on('error', () => {});

  const contentType = format === 'mp4' ? 'video/mp4' : 'video/mp2t';
  let started = false;
  let ended = false;
  let ytErr = '';
  let ffErr = '';

  const kill = () => {
    if (ended) return;
    ended = true;
    try { yt.stdout.unpipe(ff.stdin); } catch {}
    try { yt.kill('SIGKILL'); } catch {}
    try { ff.kill('SIGKILL'); } catch {}
  };
  req.on('close', kill);
  res.on('close', kill);

  yt.stderr.on('data', d => { if (ytErr.length < 2048) ytErr += d.toString('utf8'); });
  ff.stderr.on('data', d => { if (ffErr.length < 2048) ffErr += d.toString('utf8'); });

  ff.stdout.on('data', chunk => {
    if (ended) return;
    if (!started) {
      started = true;
      res.writeHead(200, {
        'Content-Type': contentType,
        'Cache-Control': 'no-store, no-transform',
        'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
        'Access-Control-Expose-Headers': 'X-Veyra-Relay, X-Veyra-Duration',
        'X-Veyra-Relay': `render-yt-pipe-${format}-${transcode ? 'h264' : 'copy'}`,
        ...(duration > 0 ? { 'X-Veyra-Duration': String(Math.round(duration)) } : {})
      });
    }
    if (!res.write(chunk)) {
      ff.stdout.pause();
      res.once('drain', () => { if (!ended) ff.stdout.resume(); });
    }
  });

  ff.on('close', () => {
    const wasEnded = ended;
    kill();
    req.off('close', kill);
    res.off('close', kill);
    if (!started && !res.headersSent && !wasEnded) {
      const detail = sanitizeDetail(`${ytErr} | ${ffErr}`);
      console.error(`[relay] yt pipe failed (attempt=${attemptIdx}, transcode=${transcode}): ${detail}`);
      if (!transcode && /h264_mp4toannexb|codec|invalid data|bitstream/i.test(ffErr)) {
        return pipeYouTubeViaYtDlp(req, res, videoId, { format, start, transcode: true, duration, attemptIdx });
      }
      if (attemptIdx + 1 < clientSets.length) {
        return pipeYouTubeViaYtDlp(req, res, videoId, { format, start, transcode, duration, attemptIdx: attemptIdx + 1 });
      }
      const blocked = /sign in to confirm|not a bot|login_required|403/i.test(detail);
      res.writeHead(blocked ? 503 : 502, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': ALLOWED_ORIGIN });
      res.end(JSON.stringify({
        ok: false,
        error: blocked ? 'youtube_blocked' : 'yt_pipe_failed',
        fallbackIframe: true,
        message: 'YouTube stream kon niet worden gestart.',
        detail
      }));
    } else if (!res.writableEnded) {
      res.end();
    }
  });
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
      engine: 'veyra-relay-render',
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
      engine: 'veyra-relay-render',
      formats: ['ts', 'mp4'],
      bgutilUp,
      cookiesLoaded: Boolean(activeCookiesFile)
    }));
    return;
  }

  if (type === 'youtube-info') {
    const videoId = (u.searchParams.get('videoId') || '').trim();
    if (!YOUTUBE_ID_RE.test(videoId)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'invalid_video_id' }));
      return;
    }
    try {
      const info = await resolveYtInfo(videoId);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, videoId, ...info, source: 'yt-dlp-render' }));
    } catch (e) {
      res.writeHead(e.botBlocked ? 503 : 502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: e.botBlocked ? 'youtube_blocked' : 'ytdlp_failed', fallbackIframe: true, message: e.message }));
    }
    return;
  }

  if (type === 'youtube') {
    const videoId = (u.searchParams.get('videoId') || '').trim();
    if (!YOUTUBE_ID_RE.test(videoId)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'invalid_video_id' }));
      return;
    }
    const cached = ytCache.get(videoId);
    const dur = cached?.info?.duration || 0;
    pipeYouTubeViaYtDlp(req, res, videoId, { format, start, transcode, duration: dur });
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

const http = require('node:http');

function youtubeClient(name) {
  const clients = {
    WEB: { clientName: 'WEB', clientVersion: '2.20241201.00.00', hl: 'en', gl: 'US' },
    ANDROID_VR: {
      clientName: 'ANDROID_VR', clientVersion: '1.60.19', androidSdkVersion: 32,
      osName: 'Android', osVersion: '12', deviceMake: 'Oculus', deviceModel: 'Quest 3', hl: 'en', gl: 'US'
    }
  };
  return clients[name] || clients.WEB;
}

async function diagYoutube(videoId, clientName, endpoint) {
  const started = Date.now();
  const isSearch = endpoint === 'search';
  const host = endpoint === 'innertube' ? 'youtubei.googleapis.com' : 'www.youtube.com';
  const api = isSearch ? 'search' : 'player';
  const body = isSearch
    ? { context: { client: youtubeClient(clientName) }, query: videoId }
    : { context: { client: youtubeClient(clientName) }, videoId, contentCheckOk: true, racyCheckOk: true };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(`https://${host}/youtubei/v1/${api}?prettyPrint=false`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'user-agent': clientName === 'ANDROID_VR'
          ? 'com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12; en_US; Quest 3 Build/SQ3A.220605.009.A1) gzip'
          : 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
      },
      body: JSON.stringify(body),
      signal: controller.signal
    });
    const text = await res.text();
    let parsed = null;
    try { parsed = JSON.parse(text); } catch {}
    const streaming = parsed?.streamingData || {};
    return {
      host,
      api,
      ok: res.ok,
      status: res.status,
      ms: Date.now() - started,
      bytes: text.length,
      playability: parsed?.playabilityStatus?.status || null,
      reason: parsed?.playabilityStatus?.reason || null,
      formats: (streaming.formats || []).length,
      adaptive: (streaming.adaptiveFormats || []).length,
      hasSabr: Boolean(streaming.serverAbrStreamingUrl),
      videoTitle: parsed?.videoDetails?.title || null
    };
  } catch (err) {
    return { host, api, error: err.name === 'AbortError' ? 'timeout 15s' : err.message, ms: Date.now() - started };
  } finally {
    clearTimeout(timer);
  }
}

async function diagPlayerScript(videoId) {
  const started = Date.now();
  const page = await fetch(`https://www.youtube.com/watch?v=${videoId}`, {
    headers: {
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
    }
  }).then(r => r.text());
  const match = page.match(/"jsUrl":"([^"]+)"/);
  if (!match) return { error: 'no jsUrl', pageMs: Date.now() - started, pageBytes: page.length };
  const scriptUrl = match[1].startsWith('http') ? match[1] : `https://www.youtube.com${match[1]}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const res = await fetch(scriptUrl, {
      headers: {
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
      },
      signal: controller.signal
    });
    const text = await res.text();
    return {
      scriptUrl, status: res.status, bytes: text.length,
      pageMs: Date.now() - started, totalMs: Date.now() - started
    };
  } catch (err) {
    return { scriptUrl, error: err.name === 'AbortError' ? 'timeout 20s' : err.message, ms: Date.now() - started };
  } finally {
    clearTimeout(timer);
  }
}

function createHealthServer() {
  return http.createServer(async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD' }).end();
      return;
    }

    const url = new URL(req.url || '/', 'http://localhost');
    const pathname = url.pathname;

    if (pathname === '/diag/youtube') {
      if (!process.env.LAVALINK_PASSWORD || url.searchParams.get('key') !== process.env.LAVALINK_PASSWORD) {
        res.writeHead(403).end();
        return;
      }
      const videoId = url.searchParams.get('v') || 'zAiIgYOH4Ys';
      const client = url.searchParams.get('client') || 'WEB';
      const endpoint = url.searchParams.get('endpoint') || 'www';
      const result = endpoint === 'script'
        ? await diagPlayerScript(videoId)
        : await diagYoutube(videoId, client, endpoint);
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(result));
      return;
    }

    if (pathname !== '/' && pathname !== '/health') {
      res.writeHead(404).end();
      return;
    }

    res.writeHead(200, {
      'cache-control': 'no-store',
      'content-type': 'application/json; charset=utf-8'
    });
    res.end(req.method === 'HEAD' ? undefined : JSON.stringify({ status: 'ok' }));
  });
}

module.exports = { createHealthServer };

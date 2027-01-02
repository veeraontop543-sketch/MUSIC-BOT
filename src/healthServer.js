const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const dgram = require('node:dgram');

function youtubeClient(name) {
  const clients = {
    WEB: { clientName: 'WEB', clientVersion: '2.20250403.01.00', hl: 'en', gl: 'US' },
    ANDROID_VR: {
      clientName: 'ANDROID_VR', clientVersion: '1.64.34', androidSdkVersion: 29,
      osName: 'Android', osVersion: '10', deviceMake: 'Pico', deviceModel: 'A8110', hl: 'en', gl: 'US'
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
          ? 'com.google.android.apps.youtube.vr.pico/1.64.34 (Linux; U; Android 10; en_US; A8110 Build/5.13.7) gzip'
          : 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
      },
      body: JSON.stringify(body),
      signal: controller.signal
    });
    const text = await res.text();
    let parsed = null;
    try { parsed = JSON.parse(text); } catch {}
    const streaming = parsed?.streamingData || {};
    const allFormats = [...(streaming.formats || []), ...(streaming.adaptiveFormats || [])];
    const audio = allFormats.find(f => String(f.mimeType || '').startsWith('audio/') && f.url);
    let streamProbe = null;
    if (audio) {
      const t2 = Date.now();
      try {
        const r2 = await fetch(audio.url, { headers: { range: 'bytes=0-2047' }, signal: AbortSignal.timeout(15000) });
        const buf = await r2.arrayBuffer();
        streamProbe = { status: r2.status, ms: Date.now() - t2, bytes: buf.byteLength, itag: audio.itag };
      } catch (err) {
        streamProbe = { error: err.name === 'TimeoutError' || err.name === 'AbortError' ? 'timeout 15s' : err.message, ms: Date.now() - t2, itag: audio.itag };
      }
    }
    return {
      host,
      api,
      ok: res.ok,
      status: res.status,
      ms: Date.now() - started,
      bytes: text.length,
      preview: res.ok ? undefined : text.slice(0, 300),
      playability: parsed?.playabilityStatus?.status || null,
      reason: parsed?.playabilityStatus?.reason || null,
      formats: (streaming.formats || []).length,
      adaptive: (streaming.adaptiveFormats || []).length,
      hasSabr: Boolean(streaming.serverAbrStreamingUrl),
      videoTitle: parsed?.videoDetails?.title || null,
      streamProbe
    };
  } catch (err) {
    return { host, api, error: err.name === 'AbortError' ? 'timeout 15s' : err.message, ms: Date.now() - started };
  } finally {
    clearTimeout(timer);
  }
}

async function diagPluginPlayer(videoId, visitor) {
  const started = Date.now();
  const [ua, client] = [
    'com.google.android.apps.youtube.vr.pico/1.64.34 (Linux; U; Android 10; en_US; A8110 Build/5.13.7) gzip',
    youtubeClient('ANDROID_VR')
  ];
  const body = JSON.stringify({ context: { client }, videoId, contentCheckOk: true, racyCheckOk: true });
  const headers = { 'content-type': 'application/json', 'user-agent': ua, origin: 'https://www.youtube.com', 'x-youtube-client-name': '28', 'x-youtube-client-version': client.clientVersion };
  if (visitor) headers['x-goog-visitor-id'] = visitor;
  try {
    const res = await fetch('https://youtubei.googleapis.com/youtubei/v1/player?prettyPrint=false', {
      method: 'POST', headers, body, signal: AbortSignal.timeout(15000)
    });
    const text = await res.text();
    let parsed = null;
    try { parsed = JSON.parse(text); } catch {}
    return {
      withVisitor: Boolean(visitor), status: res.status, ms: Date.now() - started, bytes: text.length,
      playability: parsed?.playabilityStatus?.status || null, reason: parsed?.playabilityStatus?.reason || null,
      preview: res.ok ? undefined : text.slice(0, 300)
    };
  } catch (err) {
    return { withVisitor: Boolean(visitor), error: err.name === 'TimeoutError' || err.name === 'AbortError' ? 'timeout 15s' : err.message, ms: Date.now() - started };
  }
}

async function diagPlayerScript(videoId) {
  const started = Date.now();
  const page = await fetch(`https://www.youtube.com/embed/${videoId}`, {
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

const cipherRequests = [];

function readBody(req) {
  return new Promise(resolve => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => resolve(''));
  });
}

// Set by index.js so /diag/voice can read the live Discord client and players.
const deps = { getClient: null, getPlayers: null };
function setDeps(next) { Object.assign(deps, next); }

function diagVoice() {
  const client = deps.getClient && deps.getClient();
  const players = deps.getPlayers && deps.getPlayers();
  if (!client) return { error: 'client not ready' };
  const out = { me: client.user ? { id: client.user.id, tag: client.user.tag } : null, guilds: [] };
  for (const [guildId, guild] of client.guilds.cache) {
    const voiceStates = guild.voiceStates.cache;
    const botState = voiceStates.get(client.user?.id);
    const channel = botState?.channelId ? guild.channels.cache.get(botState.channelId) : null;
    const membersInChannel = channel
      ? channel.members.filter(m => !m.user.bot).map(m => m.displayName)
      : [];
    const guildPlayer = players?.get(guildId);
    const lava = guildPlayer?.lavalinkPlayer;
    out.guilds.push({
      guildId,
      guildName: guild.name,
      botInVoice: Boolean(botState?.channelId),
      voiceChannelId: botState?.channelId || null,
      voiceChannelName: channel?.name || null,
      selfMute: Boolean(botState?.selfMute),
      selfDeaf: Boolean(botState?.selfDeaf),
      listeners: membersInChannel,
      lava: lava ? {
        voiceChannelId: lava.voiceChannelId || null,
        connected: Boolean(lava.connected),
        playing: Boolean(lava.playing),
        paused: Boolean(lava.paused),
        position: Number(lava.position ?? 0),
        volume: Number(lava.volume ?? 100),
        track: lava.queue.current?.info?.title || null,
        trackSource: lava.queue.current?.info?.sourceName || null,
        queueLen: lava.queue.tracks?.length ?? 0,
        voiceState: lava.voice || null,
        nodeConnected: Boolean(lava.node?.connected)
      } : null
    });
  }
  return out;
}

// --- Diagnostic probes -------------------------------------------------------
// /diag/udptest answers the one question that decides whether "stuck" is a
// network problem (Render can't reach Discord's media UDP / the source CDN) or a
// code problem: can this process send and receive UDP at all?

function udpProbe(host, port, payload, timeoutMs = 4000) {
  return new Promise(resolve => {
    const started = Date.now();
    let socket;
    try {
      socket = dgram.createSocket('udp4');
    } catch (err) {
      resolve({ host, port, ok: false, error: `createSocket: ${err.message}`, ms: 0 });
      return;
    }
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.close(); } catch {}
      resolve({ host, port, ms: Date.now() - started, ...result });
    };
    const timer = setTimeout(() => finish({ ok: false, error: `timeout ${timeoutMs}ms` }), timeoutMs);
    socket.on('error', err => finish({ ok: false, error: err.code || err.message }));
    socket.on('message', msg => finish({ ok: true, bytes: msg.length, replyHex: msg.subarray(0, 12).toString('hex') }));
    socket.send(payload, port, host, err => {
      if (err) finish({ ok: false, error: err.code || err.message });
    });
  });
}

// Minimal DNS A-record query — a reply proves generic UDP egress works.
function dnsQueryPacket(name) {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(0x4b1c, 0); // id
  header.writeUInt16BE(0x0100, 2); // standard query, recursion desired
  header.writeUInt16BE(1, 4);      // one question
  const labels = [];
  for (const label of name.split('.')) {
    const part = Buffer.alloc(1 + label.length);
    part[0] = label.length;
    part.write(label, 1);
    labels.push(part);
  }
  labels.push(Buffer.from([0]));
  const tail = Buffer.alloc(4);
  tail.writeUInt16BE(1, 0); // type A
  tail.writeUInt16BE(1, 2); // class IN
  return Buffer.concat([header, ...labels, tail]);
}

// Discord voice IP-discovery packet (type 1, 70 bytes). A type-2 reply means the
// Discord media UDP path is reachable from this host — the thing Koe needs to
// actually push audio.
function discordIpDiscoveryPacket() {
  const buf = Buffer.alloc(70);
  buf.writeUInt16BE(1, 0);  // packet type: request
  buf.writeUInt16BE(70, 2); // payload length
  buf.writeUInt32BE(1, 4);  // ssrc
  return buf;
}

function parseEndpoint(endpoint) {
  if (!endpoint) return null;
  const idx = endpoint.lastIndexOf(':');
  const host = idx > 0 ? endpoint.slice(0, idx) : endpoint;
  const port = idx > 0 ? Number(endpoint.slice(idx + 1)) : 443;
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port };
}

async function diagUdptest(url) {
  const endpoint = url.searchParams.get('endpoint') || deps.getLastVoiceEndpoint?.() || null;
  const target = parseEndpoint(endpoint);
  const results = await Promise.all([
    udpProbe('8.8.8.8', 53, dnsQueryPacket('example.com')),
    udpProbe('1.1.1.1', 53, dnsQueryPacket('example.com')),
    target
      ? udpProbe(target.host, target.port, discordIpDiscoveryPacket())
      : Promise.resolve({ host: null, port: null, skipped: 'no discord voice endpoint seen yet' })
  ]);
  const [dnsGoogle, dnsCloudflare, discord] = results;
  return {
    endpoint: target ? `${target.host}:${target.port}` : endpoint || null,
    genericUdp: dnsGoogle.ok || dnsCloudflare.ok,
    discordVoiceUdp: discord.ok ?? null,
    results
  };
}

function diagBotlog() {
  const players = deps.getPlayers && deps.getPlayers();
  const states = [];
  if (players) {
    for (const [guildId, gp] of players) {
      const lava = gp.lavalinkPlayer;
      if (!lava) continue;
      states.push({
        guildId,
        connected: Boolean(lava.connected),
        playing: Boolean(lava.playing),
        paused: Boolean(lava.paused),
        position: Number(lava.position ?? 0),
        voiceChannelId: lava.voiceChannelId || null,
        queueLen: lava.queue.tracks?.length ?? 0,
        current: lava.queue.current?.info?.title || null,
        voice: lava.voice || null,
        nodeConnected: Boolean(lava.node?.connected)
      });
    }
  }
  return {
    lastVoiceEndpoint: deps.getLastVoiceEndpoint?.() || null,
    states,
    events: deps.getBotEvents ? deps.getBotEvents() : []
  };
}

function createHealthServer() {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://localhost');
    const pathname = url.pathname;

    if (pathname === '/diag/voice') {
      if (!process.env.LAVALINK_PASSWORD || url.searchParams.get('key') !== process.env.LAVALINK_PASSWORD) {
        res.writeHead(403).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(diagVoice(), null, 2));
      return;
    }

    if (pathname === '/diag/udptest') {
      if (!process.env.LAVALINK_PASSWORD || url.searchParams.get('key') !== process.env.LAVALINK_PASSWORD) {
        res.writeHead(403).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(await diagUdptest(url), null, 2));
      return;
    }

    if (pathname === '/diag/botlog') {
      if (!process.env.LAVALINK_PASSWORD || url.searchParams.get('key') !== process.env.LAVALINK_PASSWORD) {
        res.writeHead(403).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(diagBotlog(), null, 2));
      return;
    }

    if (pathname === '/diag/panel') {
      if (!process.env.LAVALINK_PASSWORD || url.searchParams.get('key') !== process.env.LAVALINK_PASSWORD) {
        res.writeHead(403).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ panel: deps.getLastPanel?.() ?? null }, null, 2));
      return;
    }

    if (pathname === '/diag/commands') {
      if (!process.env.LAVALINK_PASSWORD || url.searchParams.get('key') !== process.env.LAVALINK_PASSWORD) {
        res.writeHead(403).end();
        return;
      }
      try {
        const client = deps.getClient?.();
        const fetched = await client?.application?.commands?.fetch();
        const names = fetched ? [...fetched.values()].map(c => c.name).sort() : [];
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          count: names.length,
          hasSetnote: names.includes('setnote'),
          hasSetavatar: names.includes('setavatar'),
          hasSetbanner: names.includes('setbanner'),
          hasSetstatus: names.includes('setstatus'),
          names
        }, null, 2));
      } catch (err) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: err.message }));
      }
      return;
    }

    if (pathname.startsWith('/cipher/') && req.method === 'POST') {
      const body = await readBody(req);
      const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
      const entry = { at: new Date().toISOString(), path: pathname, ip, bytes: body.length };
      cipherRequests.push(entry);
      if (cipherRequests.length > 40) cipherRequests.shift();
      try {
        const upstream = await fetch(`https://cipher.kikkia.dev/${pathname.slice('/cipher/'.length)}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'user-agent': req.headers['user-agent'] || 'yt-source' },
          body,
          signal: AbortSignal.timeout(15000)
        });
        const text = await upstream.text();
        entry.upstream = upstream.status;
        entry.preview = text.slice(0, 160);
        res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') || 'application/json' });
        res.end(text);
      } catch (err) {
        entry.error = err.message;
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'cipher proxy failed' }));
      }
      return;
    }

    if (pathname === '/cipher-log' && req.method === 'GET') {
      if (!process.env.LAVALINK_PASSWORD || url.searchParams.get('key') !== process.env.LAVALINK_PASSWORD) {
        res.writeHead(403).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(cipherRequests));
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD' }).end();
      return;
    }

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
        : endpoint === 'plugin'
          ? await diagPluginPlayer(videoId, url.searchParams.get('visitor'))
          : await diagYoutube(videoId, client, endpoint);
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(result));
      return;
    }

    if (pathname === '/diag/fetch') {
      if (!process.env.LAVALINK_PASSWORD || url.searchParams.get('key') !== process.env.LAVALINK_PASSWORD) {
        res.writeHead(403).end();
        return;
      }
      const target = url.searchParams.get('url');
      if (!target || !/^https?:\/\//i.test(target)) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'bad url' }));
        return;
      }
      const started = Date.now();
      try {
        const upstream = await fetch(target, {
          headers: { 'user-agent': url.searchParams.get('ua') || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' },
          signal: AbortSignal.timeout(15000)
        });
        const text = await upstream.text();
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          status: upstream.status, ms: Date.now() - started, bytes: text.length,
          preview: text.slice(0, 500)
        }));
      } catch (err) {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: err.message, ms: Date.now() - started }));
      }
      return;
    }

    if (pathname === '/diag/node-log') {
      if (!process.env.LAVALINK_PASSWORD || url.searchParams.get('key') !== process.env.LAVALINK_PASSWORD) {
        res.writeHead(403).end();
        return;
      }
      const dir = path.resolve(__dirname, '..', 'lavalink', 'logs');
      let files = [];
      try { files = fs.readdirSync(dir).map(name => ({ name, mtime: fs.statSync(path.join(dir, name)).mtimeMs })); } catch {}
      files.sort((a, b) => b.mtime - a.mtime);
      const newest = files[0] ? path.join(dir, files[0].name) : null;
      const tail = newest ? fs.readFileSync(newest, 'utf8').split(/\r?\n/).slice(-240).join('\n') : '';
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(tail || 'no lavalink log file');
      return;
    }

    if (pathname === '/diag/node') {
      if (!process.env.LAVALINK_PASSWORD || url.searchParams.get('key') !== process.env.LAVALINK_PASSWORD) {
        res.writeHead(403).end();
        return;
      }
      const identifier = url.searchParams.get('identifier');
      const customPath = url.searchParams.get('path');
      const target = identifier
        ? `http://127.0.0.1:2333/v4/loadtracks?identifier=${encodeURIComponent(identifier)}`
        : customPath && customPath.startsWith('/v4/')
          ? `http://127.0.0.1:2333${customPath}`
          : 'http://127.0.0.1:2333/v4/info';
      try {
        const upstream = await fetch(target, {
          headers: { Authorization: process.env.LAVALINK_PASSWORD },
          signal: AbortSignal.timeout(25000)
        });
        const text = await upstream.text();
        res.writeHead(upstream.status, { 'content-type': 'application/json; charset=utf-8' });
        res.end(text);
      } catch (err) {
        res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: err.message }));
      }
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

module.exports = { createHealthServer, setDeps };

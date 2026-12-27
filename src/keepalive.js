const { getNodeConfig } = require('./lavalink');

// Render free services spin down after 15 minutes without HTTP traffic, so a cold node makes the
// first /play slow or dead. Pinging /version every 10 minutes keeps it awake and answers fast.
const INTERVAL_MS = 10 * 60_000;

function versionUrl(config) {
  const scheme = config.secure ? 'https' : 'http';
  const defaultPort = config.secure ? 443 : 80;
  const host = config.host.includes(':') && !config.host.startsWith('[') ? `[${config.host}]` : config.host;
  const port = config.port === defaultPort ? '' : `:${config.port}`;
  return `${scheme}://${host}${port}/version`;
}

async function pingNode(env = process.env, fetchImpl = globalThis.fetch) {
  const config = getNodeConfig(env);
  const response = await fetchImpl(versionUrl(config), {
    headers: { Authorization: config.authorization },
    signal: AbortSignal.timeout(10_000)
  });
  if (!response.ok) throw new Error(`Lavalink keepalive returned HTTP ${response.status}`);
  return response;
}

function startNodeKeepalive(env = process.env, { intervalMs = INTERVAL_MS, fetchImpl, log = console } = {}) {
  const tick = () => pingNode(env, fetchImpl)
    .catch(err => log.warn(`[keepalive] Lavalink node ping failed: ${err.message}`));
  tick();
  const timer = setInterval(tick, intervalMs);
  if (typeof timer.unref === 'function') timer.unref();
  return timer;
}

module.exports = { versionUrl, pingNode, startNodeKeepalive, INTERVAL_MS };

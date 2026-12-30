const { LavalinkManager } = require('lavalink-client');

function getNodeConfig(env = process.env) {
  const local = String(env.LOCAL_LAVALINK || '').toLowerCase() === 'true' || env.LOCAL_LAVALINK === '1';
  const host = local ? '127.0.0.1' : env.LAVALINK_HOST?.trim();
  const authorization = env.LAVALINK_PASSWORD?.trim();
  const port = local ? Number(env.LOCAL_LAVALINK_PORT || 2333) : Number(env.LAVALINK_PORT || 2333);

  if (!host || !authorization) {
    throw new Error('Set LAVALINK_HOST and LAVALINK_PASSWORD to your Lavalink node credentials.');
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('LAVALINK_PORT must be a valid port number.');
  }

  return {
    id: env.LAVALINK_NODE_ID?.trim() || 'main',
    host,
    port,
    authorization,
    secure: local ? false : String(env.LAVALINK_SECURE).toLowerCase() === 'true',
    retryAmount: 30,
    retryDelay: 5_000,
    retryTimespan: 180_000,
    requestSignalTimeoutMS: 30_000,
    // Lavalink sends stats every 60s; lavalink-client's 65s stats-based watchdog
    // calls socket.terminate() (code 1006) whenever a frame arrives late, which
    // wipes the session and every player on it. Use the 30s ws ping/pong check instead.
    enablePingOnStatsCheck: false
  };
}

function createLavalinkManager(client, env = process.env) {
  return new LavalinkManager({
    nodes: [getNodeConfig(env)],
    client: { username: 'Music Bot' },
    sendToShard: (guildId, payload) => client.guilds.cache.get(guildId)?.shard?.send(payload),
    autoSkip: true,
    autoSkipOnResolveError: true,
    catchLifeCycleRejections: true,
    playerOptions: {
      defaultSearchPlatform: 'ytsearch',
      useUnresolvedData: true,
      onDisconnect: { autoReconnect: true, destroyPlayer: false }
    },
    advancedOptions: {
      // Surface the library's built-in NO-AUDIO diagnostics on the "debug" event so
      // /diag/botlog can show exactly why a voice update was dropped or not sent.
      enableDebugEvents: true,
      debugOptions: { noAudio: true }
    }
  });
}

module.exports = { getNodeConfig, createLavalinkManager };

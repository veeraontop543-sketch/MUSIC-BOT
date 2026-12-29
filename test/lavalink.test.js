const test = require('node:test');
const assert = require('node:assert/strict');
const { getNodeConfig } = require('../src/lavalink');

test('Lavalink node configuration reads host, password, port and TLS settings', () => {
  assert.deepEqual(getNodeConfig({
    LAVALINK_HOST: ' audio.example.net ',
    LAVALINK_PORT: '2443',
    LAVALINK_PASSWORD: 'secret',
    LAVALINK_SECURE: 'true',
    LAVALINK_NODE_ID: 'primary'
  }), {
    id: 'primary',
    host: 'audio.example.net',
    port: 2443,
    authorization: 'secret',
    secure: true,
    retryAmount: 30,
    retryDelay: 5000,
    retryTimespan: 180000,
    requestSignalTimeoutMS: 30000,
    enablePingOnStatsCheck: false
  });
});

test('Lavalink node configuration rejects missing credentials and invalid ports', () => {
  assert.throws(() => getNodeConfig({}), /LAVALINK_HOST and LAVALINK_PASSWORD/);
  assert.throws(() => getNodeConfig({
    LAVALINK_HOST: 'audio.example.net',
    LAVALINK_PASSWORD: 'secret',
    LAVALINK_PORT: '70000'
  }), /LAVALINK_PORT/);
});

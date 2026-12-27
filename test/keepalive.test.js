const test = require('node:test');
const assert = require('node:assert/strict');
const { versionUrl, pingNode } = require('../src/keepalive');
const { getNodeConfig } = require('../src/lavalink');

const ENV = {
  LAVALINK_HOST: 'audio.example.net',
  LAVALINK_PORT: '443',
  LAVALINK_PASSWORD: 'secret',
  LAVALINK_SECURE: 'true'
};

test('keepalive builds the node version URL with TLS defaults omitted', () => {
  assert.equal(versionUrl(getNodeConfig(ENV)), 'https://audio.example.net/version');
  assert.equal(
    versionUrl(getNodeConfig({ ...ENV, LAVALINK_PORT: '10000', LAVALINK_SECURE: 'false' })),
    'http://audio.example.net:10000/version'
  );
});

test('keepalive sends the node password and rejects non-2xx answers', async () => {
  let seen;
  await pingNode(ENV, async (url, options) => {
    seen = { url, options };
    return { ok: true, status: 200 };
  });
  assert.equal(seen.url, 'https://audio.example.net/version');
  assert.equal(seen.options.headers.Authorization, 'secret');
  await assert.rejects(() => pingNode(ENV, async () => ({ ok: false, status: 503 })), /HTTP 503/);
});

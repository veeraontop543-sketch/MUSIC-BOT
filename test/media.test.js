const test = require('node:test');
const assert = require('node:assert/strict');
const media = require('../src/media');

// Retries exist for a cold node in production; tests do not need the production wait.
media.setWakeRetryDelay(0);
media.setJiosaavnEnabled(false);

const track = (title, author, extra = {}) => ({
  info: {
    identifier: extra.identifier || title,
    title,
    author,
    uri: extra.uri || `https://www.youtube.com/watch?v=${encodeURIComponent(title)}`,
    duration: 180_000,
    sourceName: 'youtube'
  },
  userData: {}
});

test('text searches skip irrelevant tracks and fall back through available sources', async () => {
  const calls = [];
  const player = {
    async search(query) {
      calls.push(query.source);
      if (query.source === 'ytsearch') return { tracks: [track('Fallback query YouTube result')] };
      return { tracks: [track('Chiri Thottu', 'Justin Prabhakaran')] };
    }
  };

  const result = await media.getTrack('unique fallback query 2026', { username: 'tester' }, player);

  assert.deepEqual(calls, ['scsearch', 'ytmsearch', 'ytsearch']);
  assert.equal(result.info.title, 'Fallback query YouTube result');
  assert.equal(result.userData.requesterName, 'tester');
});

test('text searches race every source and YouTube Music still wins its result', async () => {
  const calls = [];
  const player = {
    async search(query) {
      calls.push(query.source);
      return { tracks: query.source === 'ytmsearch' ? [track('YouTube Music result')] : [] };
    }
  };

  const result = await media.getTrack('unique YouTube Music query 2026', { username: 'tester' }, player);

  // Sources race in parallel; every one of them is asked.
  assert.deepEqual(calls, ['scsearch', 'ytmsearch', 'ytsearch']);
  assert.equal(result.info.title, 'YouTube Music result');
});

test('autoplay searches YouTube sources and excludes previously played tracks', async () => {
  const calls = [];
  const player = {
    async search(query) {
      calls.push(query.source);
      return {
        tracks: query.source === 'ytmsearch'
          ? [
              track('Chiri Thottu', 'Justin Prabhakaran'),
              track('Already played', 'Artist'),
              track('New related track', 'Artist')
            ]
          : []
      };
    }
  };

  const next = await media.getRelated(
    { info: { title: 'Seed song', author: 'Artist' } },
    [{ title: 'Already played' }],
    player
  );

  assert.deepEqual(calls, ['scsearch', 'ytmsearch', 'ytsearch']);
  assert.equal(next.info.title, 'New related track');
});

test('playback fallback skips the failed track and keeps requester attribution', async () => {
  const calls = [];
  const failedTrack = {
    info: {
      identifier: 'failed-id',
      title: 'Song title',
      author: 'Artist',
      uri: 'https://www.youtube.com/watch?v=failed-id',
      sourceName: 'youtube'
    },
    userData: { requesterName: 'Music fan' }
  };
  const player = {
    node: { connected: true },
    async search(query, requester) {
      calls.push({ query, requester });
      return { tracks: [failedTrack, track('Song title alternative', 'Artist')] };
    }
  };

  const fallback = await media.getFallbackTrack(failedTrack, player);

  assert.equal(calls[0].query.query, 'Song title Artist');
  assert.equal(fallback.info.title, 'Song title alternative');
  assert.equal(fallback.userData.requesterName, 'Music fan');
});

test('playback fallback returns null when only the failed track comes back', async () => {
  const failedTrack = {
    info: {
      identifier: 'failed-id',
      title: 'KALYANI (Remix)',
      author: 'ARJN',
      uri: 'https://www.youtube.com/watch?v=failed-id',
      sourceName: 'youtube'
    },
    userData: { requesterName: 'Music fan' }
  };
  const player = {
    node: { connected: true },
    async search() {
      return { tracks: [failedTrack] };
    }
  };

  assert.equal(await media.getFallbackTrack(failedTrack, player), null);
});

test('node timeouts are retried and then reported as availability errors instead of missing songs', async () => {
  const calls = [];
  const player = {
    node: { connected: true },
    async search(query) {
      calls.push(query.source);
      if (query.source !== 'ytsearch') return { tracks: [] };
      const err = new Error('The operation was aborted due to timeout');
      err.name = 'TimeoutError';
      throw err;
    }
  };

  await assert.rejects(
    media.getTrack('unique timeout query 2026', { username: 'tester' }, player),
    /Lavalink search timed out/
  );
  // Every attempt walks all sources before the error is surfaced.
  // SoundCloud leads because YouTube search is IP-blocked on this host.
  assert.deepEqual(calls, [
    'scsearch', 'ytmsearch', 'ytsearch',
    'scsearch', 'ytmsearch', 'ytsearch',
    'scsearch', 'ytmsearch', 'ytsearch'
  ]);
});

test('search does not query a disconnected Lavalink node', async () => {
  let searched = false;
  const player = {
    node: { connected: false },
    async search() { searched = true; return { tracks: [] }; }
  };

  await assert.rejects(
    media.getTrack('unique offline query 2026', { username: 'tester' }, player),
    /Lavalink node is disconnected/
  );
  assert.equal(searched, false);
});

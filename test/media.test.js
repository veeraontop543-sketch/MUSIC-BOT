const test = require('node:test');
const assert = require('node:assert/strict');
const media = require('../src/media');

// Retries exist for a cold node in production; tests do not need the production wait.
media.setWakeRetryDelay(0);

const track = (title, author) => ({
  info: {
    title,
    author,
    uri: `https://soundcloud.com/test/${encodeURIComponent(title)}`,
    duration: 180_000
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

test('text searches race every source and SoundCloud still wins its result', async () => {
  const calls = [];
  const player = {
    async search(query) {
      calls.push(query.source);
      return { tracks: query.source === 'scsearch' ? [track('SoundCloud result')] : [] };
    }
  };

  const result = await media.getTrack('unique soundcloud query 2026', { username: 'tester' }, player);

  assert.deepEqual(calls, ['scsearch', 'ytmsearch', 'ytsearch']);
  assert.equal(result.info.title, 'SoundCloud result');
});

test('autoplay searches SoundCloud first and excludes previously played tracks', async () => {
  const calls = [];
  const player = {
    async search(query) {
      calls.push(query.source);
      return {
        tracks: query.source === 'scsearch'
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

test('YouTube playback fallback searches SoundCloud and preserves requester attribution', async () => {
  const calls = [];
  const player = {
    async search(query, requester) {
      calls.push({ query, requester });
      return { tracks: [track('Song title SoundCloud alternative')] };
    }
  };
  const failedTrack = {
    info: { title: 'Song title', author: 'Artist', sourceName: 'youtube' },
    userData: { requesterName: 'Music fan' }
  };

  const fallback = await media.getSoundCloudFallback(failedTrack, player);

  assert.equal(calls[0].query.source, 'scsearch');
  assert.match(calls[0].query.query, /Song title Artist/);
  assert.equal(fallback.info.title, 'Song title SoundCloud alternative');
  assert.equal(fallback.userData.requesterName, 'Music fan');
});

test('YouTube playback fallback rejects unrelated SoundCloud tracks', async () => {
  const player = {
    async search() {
      return { tracks: [track('Chiri Thottu', 'Justin Prabhakaran')] };
    }
  };
  const failedTrack = {
    info: { title: 'KALYANI (Remix)', author: 'ARJN', sourceName: 'youtube' },
    userData: { requesterName: 'Music fan' }
  };

  assert.equal(await media.getSoundCloudFallback(failedTrack, player), null);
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

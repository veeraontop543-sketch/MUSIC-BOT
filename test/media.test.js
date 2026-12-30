const test = require('node:test');
const assert = require('node:assert/strict');
const media = require('../src/media');

// Retries exist for a cold node in production; tests do not need the production wait.
media.setWakeRetryDelay(0);
media.setJiosaavnEnabled(false);
// Epidemic is off unless a test opts in with a fake catalog — no live API calls.
media.setEpidemicEnabled(false);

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

const realEpidemic = require('../src/epidemic');
function withEpidemic(fake, run) {
  media.setEpidemicClient(fake);
  media.setEpidemicEnabled(true);
  return Promise.resolve()
    .then(run)
    .finally(() => {
      media.setEpidemicEnabled(false);
      media.setEpidemicClient(realEpidemic);
    });
}

test('getTrack falls back to Epidemic Sound when JioSaavn has no copy', async () => {
  const calls = [];
  const fake = {
    async search(term) {
      calls.push(`search:${term}`);
      return [{ id: 'ep-1', title: 'Fallback Beat', artist: 'Studio One', durationMs: 200_000, image: null }];
    },
    async downloadUrl(id) {
      calls.push(`url:${id}`);
      return 'https://cdn.example/fallback.mp3';
    }
  };
  const player = {
    node: { connected: true },
    async search(query) {
      calls.push(`lavalink:${query}`);
      return { tracks: [track('Lavalink result')] };
    }
  };

  await withEpidemic(fake, async () => {
    const result = await media.getTrack('unknown song query 2026', { username: 'tester' }, player);
    assert.equal(result.info.title, 'Fallback Beat');
    assert.equal(result.info.author, 'Studio One');
    assert.equal(result.userData.provider, 'epidemic');
    assert.equal(result.userData.requesterName, 'tester');
  });

  // Epidemic answered before the Lavalink source race was ever reached.
  assert.deepEqual(calls, [
    'search:unknown song query 2026',
    'url:ep-1',
    'lavalink:https://cdn.example/fallback.mp3'
  ]);
});

test('autoplay falls back to Epidemic when JioSaavn misses', async () => {
  const fake = {
    async search() {
      return [{ id: 'ep-2', title: 'Neighbouring Tune', artist: 'Someone Else', durationMs: 180_000, image: null }];
    },
    async downloadUrl() { return 'https://cdn.example/neighbour.mp3'; }
  };
  const player = {
    node: { connected: true },
    async search(query) {
      // Only the Epidemic stream URL resolves; source searches come back empty.
      if (typeof query === 'string' && query.endsWith('.mp3')) return { tracks: [track('Loaded')] };
      return { tracks: [] };
    }
  };

  await withEpidemic(fake, async () => {
    const next = await media.getRelated(
      { info: { title: 'Seed song', author: 'Artist' } },
      [{ title: 'Already played' }],
      player
    );
    assert.equal(next.info.title, 'Neighbouring Tune');
    assert.equal(next.userData.provider, 'epidemic');
  });
});

test('playback fallback tries Epidemic when JioSaavn has no alternative', async () => {
  const failedTrack = {
    info: {
      identifier: 'failed-id',
      title: 'Broken Song',
      author: 'Artist',
      uri: 'https://cdn.example/broken.mp4',
      sourceName: 'http'
    },
    userData: { requesterName: 'Music fan' }
  };
  const fake = {
    async search() { return [{ id: 'ep-3', title: 'Replacement', artist: 'Other', durationMs: 150_000, image: null }]; },
    async downloadUrl() { return 'https://cdn.example/replacement.mp3'; }
  };
  const player = {
    node: { connected: true },
    async search() { return { tracks: [track('Loaded replacement')] }; }
  };

  await withEpidemic(fake, async () => {
    const fallback = await media.getFallbackTrack(failedTrack, player);
    assert.equal(fallback.info.title, 'Replacement');
    assert.equal(fallback.userData.requesterName, 'Music fan');
    assert.equal(fallback.userData.provider, 'epidemic');
  });
});

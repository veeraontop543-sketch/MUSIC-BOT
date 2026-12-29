const REUSE_MS = 60 * 60_000;
const cache = new Map();
const SEARCH_STOP_WORDS = new Set([
  'and', 'audio', 'cover', 'feat', 'from', 'full', 'hd', 'lyrics', 'lyrical', 'music',
  'official', 'original', 'remix', 'song', 'the', 'video', 'version', 'with'
]);

function hasRelevantTokens(query, candidate) {
  const tokens = text => new Set(
    (String(text).toLowerCase().match(/[\p{L}\p{M}\p{N}]{3,}/gu) || [])
      .filter(token => !SEARCH_STOP_WORDS.has(token))
  );
  const requested = tokens(query);
  if (!requested.size) return true;
  const available = tokens(candidate);
  return [...requested].some(token => available.has(token));
}

async function spotifySearch(link) {
  if (!/\/track\//.test(link)) throw new Error('Only single Spotify song links work, not albums or playlists.');
  const get = url => fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Discordbot/2.0)' },
    signal: AbortSignal.timeout(15_000)
  });
  const decode = value => value
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
  const page = await get(link);
  const html = page.ok ? await page.text() : '';
  const meta = name => html.match(new RegExp(`property="og:${name}" content="([^"]*)"`))?.[1];
  let title = meta('title');
  let artist = meta('description')?.split(' · ')[0];

  if (!title) {
    const response = await get(`https://open.spotify.com/oembed?url=${encodeURIComponent(link)}`);
    if (!response.ok) throw new Error('Could not read that Spotify link.');
    ({ title } = await response.json());
    artist = '';
  }
  if (!title) throw new Error('Could not read that Spotify link.');
  return decode(`${title} ${artist || ''}`).trim();
}

async function runSearch(query, requester, player) {
  if (player.node && !player.node.connected) {
    throw new Error('The Lavalink node is disconnected. Wait for it to reconnect, then try again.');
  }

  if (typeof query === 'string') {
    const result = await player.search(query, requester, true);
    if (!result.tracks?.length) throw new Error('No matching song found. Try a different title or link.');
    return result;
  }

  const sources = query.source ? [query.source] : ['ytmsearch', 'ytsearch'];
  if (sources.length === 1) {
    const [source] = sources;
    const result = await player.search({ ...query, source }, requester).catch(err => { throw normaliseSearchError(err); });
    const tracks = result.tracks?.filter(track => hasRelevantTokens(
      query.query,
      [track.info?.title, track.info?.author].filter(Boolean).join(' ')
    )) || [];
    if (tracks.length) return { ...result, tracks };
    throw new Error(`No matching song found. ${result.tracks?.length
      ? `${source} found no relevant matches`
      : `${source} found no matches`}`);
  }

  // All sources run at once; the first non-empty answer wins while the slower
  // ones keep timing out in the background. Three sequential round-trips
  // against a cold node (the reason searches took over a minute) collapse
  // into one.
  const failures = [];
  const attempts = sources.map(source => player.search({ ...query, source }, requester).then(result => {
    const tracks = result.tracks?.filter(track => hasRelevantTokens(
      query.query,
      [track.info?.title, track.info?.author].filter(Boolean).join(' ')
    )) || [];
    if (!tracks.length) {
      const reason = result.tracks?.length
        ? `${source} found no relevant matches`
        : `${source} found no matches`;
      failures.push(reason);
      throw new Error(reason);
    }
    return { ...result, tracks };
  }, err => {
    const message = String(err?.message || err);
    failures.push(`${source}: ${message}`);
    console.warn(`[search] ${source} search failed: ${message}`);
    throw err;
  }));

  // Return the moment one source delivers; stragglers are left to finish or
  // time out in the background instead of holding the queue hostage.
  const winner = await new Promise(resolve => {
    let pending = sources.length;
    for (const attempt of attempts) {
      attempt.then(result => resolve({ done: true, result }), () => {
        if (--pending === 0) resolve({ done: false });
      });
    }
  });
  if (winner.done) return winner.result;

  const timedOut = failures.find(failure => /AbortError|TimeoutError|no nodes are available|aborted due to timeout|timed out/i.test(failure));
  if (timedOut) throw normaliseSearchError(new Error(timedOut));

  if (failures.length === sources.length
    && failures.every(failure => /found no (?:relevant )?matches$/.test(failure))) {
    throw new Error(`No matching song found. ${failures.join('; ')}`);
  }
  throw new Error(`Search failed on available sources: ${failures.join('; ')}`);
}

function normaliseSearchError(err) {
  const message = String(err?.message || err);
  if (err?.name === 'AbortError' || err?.name === 'TimeoutError'
    || /no nodes are available|aborted due to timeout|timed out/i.test(message)) {
    return new Error(/no nodes are available/i.test(message)
      ? 'The Lavalink node is disconnected. Wait for it to reconnect, then try again.'
      : 'Lavalink search timed out. The node may be waking up or overloaded; try again shortly.');
  }
  return err instanceof Error ? err : new Error(message);
}

// A node that is waking up rejects the first request — or answers it with an
// empty list. Give it a couple of tries before failing.
const WAKE_RETRIES = 2;
let wakeDelayMs = 2500;
const setWakeRetryDelay = ms => { wakeDelayMs = Number(ms); };
const isWakeError = err => /disconnected|timed out|timeout|aborted|econnrefused|fetch failed|socket hang up|network|unavailable|no matching song|found no (?:relevant )?matches/i
  .test(String(err?.message || err));

async function search(query, requester, player) {
  let lastError;
  for (let attempt = 0; attempt <= WAKE_RETRIES; attempt++) {
    try {
      return await runSearch(query, requester, player);
    } catch (err) {
      lastError = err;
      if (!isWakeError(err) || attempt === WAKE_RETRIES) throw err;
      console.warn(`[search] Node not ready (${err.message}); retry ${attempt + 1}/${WAKE_RETRIES} in ${wakeDelayMs}ms`);
      await new Promise(resolve => setTimeout(resolve, wakeDelayMs));
    }
  }
  throw lastError;
}

async function getTrack(query, requester, player) {
  const key = query.trim();
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < REUSE_MS) {
    return { ...hit.track, userData: { ...hit.track.userData, requesterName: requester.tag || requester.username, requesterId: requester.id || hit.track.userData?.requesterId || null } };
  }

  const target = /^https?:\/\/open\.spotify\.com\//i.test(query)
    ? { query: await spotifySearch(query) }
    : /^https?:\/\//i.test(query)
      ? query
      : { query };
  const result = await search(target, requester, player);
  const track = result.tracks[0];
  track.userData = {
    ...track.userData,
    requesterName: requester.tag || requester.username || 'Unknown',
    requesterId: requester.id || null
  };
  if (cache.size >= 50) cache.delete(cache.keys().next().value);
  cache.set(key, { at: Date.now(), track: { ...track } });
  return track;
}

const songKey = title => String(title).toLowerCase()
  .replace(/\([^)]*\)|\[[^\]]*\]/g, '')
  .replace(/[^\p{L}\p{M}\p{N}]/gu, '');

async function getRelated(seed, history, player) {
  const info = seed?.info;
  if (!info?.title) return null;
  const query = [info.title, info.author].filter(Boolean).join(' ');
  const result = await search({ query }, { username: 'Autoplay' }, player);
  const played = new Set(history.map(track => songKey(track.title)));
  return result.tracks.find(track => track.info?.title
    && !played.has(songKey(track.info.title))
    && track.info.duration >= 60_000
    && track.info.duration <= 600_000) || null;
}

// A failed stream (usually a YouTube client timeout) is retried with a different
// search result for the same song instead of a SoundCloud search, which the node
// cannot resolve reliably.
async function getFallbackTrack(seed, player) {
  const info = seed?.info;
  if (!info?.title) return null;
  const query = [info.title, info.author].filter(Boolean).join(' ');
  const requesterName = seed.userData?.requesterName || 'Autoplay';
  const result = await search({ query }, { username: requesterName }, player);
  const failedUri = String(info.uri || '');
  const failedId = String(info.identifier || '');
  const track = result.tracks?.find(candidate => {
    const other = candidate.info || {};
    return other.uri !== failedUri
      && String(other.identifier || '') !== failedId
      && hasRelevantTokens(info.title, other.title);
  });
  if (track) {
    track.userData = { ...track.userData, requesterName };
  }
  return track || null;
}

async function getSoundCloudFallback(seed, player) {
  const info = seed?.info;
  if (!info?.title) return null;
  const query = [info.title, info.author].filter(Boolean).join(' ');
  const requesterName = seed.userData?.requesterName || 'Autoplay';
  const result = await player.search({ query, source: 'scsearch' }, { username: requesterName });
  const track = result.tracks?.find(candidate => hasRelevantTokens(info.title, candidate.info?.title));
  if (track) {
    track.userData = { ...track.userData, requesterName };
  }
  return track || null;
}

module.exports = { getTrack, getRelated, getFallbackTrack, getSoundCloudFallback, setWakeRetryDelay };

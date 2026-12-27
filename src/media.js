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

  const sources = query.source ? [query.source] : ['scsearch', 'ytmsearch', 'ytsearch'];
  const failures = [];
  for (const source of sources) {
    try {
      const result = await player.search({ ...query, source }, requester);
      const tracks = result.tracks?.filter(track => hasRelevantTokens(
        query.query,
        [track.info?.title, track.info?.author].filter(Boolean).join(' ')
      )) || [];
      if (tracks.length) return { ...result, tracks };
      failures.push(result.tracks?.length
        ? `${source} found no relevant matches`
        : `${source} found no matches`);
    } catch (err) {
      const message = String(err?.message || err);
      if (err?.name === 'AbortError' || err?.name === 'TimeoutError'
        || /no nodes are available|aborted due to timeout|timed out/i.test(message)) {
        throw new Error(/no nodes are available/i.test(message)
          ? 'The Lavalink node is disconnected. Wait for it to reconnect, then try again.'
          : 'Lavalink search timed out. The node may be waking up or overloaded; try again shortly.');
      }
      failures.push(`${source}: ${err.message}`);
      console.warn(`[search] ${source} search failed; trying the next source: ${err.message}`);
    }
  }
  if (failures.every(failure => /found no (?:relevant )?matches$/.test(failure))) {
    throw new Error(`No matching song found. ${failures.join('; ')}`);
  }
  throw new Error(`Search failed on available sources: ${failures.join('; ')}`);
}

// A node that is waking up rejects the first request. Give it a couple of tries before failing.
const WAKE_RETRIES = 2;
let wakeDelayMs = 2500;
const setWakeRetryDelay = ms => { wakeDelayMs = Number(ms); };
const isWakeError = err => /disconnected|timed out|timeout|aborted|econnrefused|fetch failed|socket hang up|network|unavailable/i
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
    return { ...hit.track, userData: { ...hit.track.userData, requesterName: requester.tag || requester.username } };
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
    requesterName: requester.tag || requester.username || 'Unknown'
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

module.exports = { getTrack, getRelated, getSoundCloudFallback, setWakeRetryDelay };

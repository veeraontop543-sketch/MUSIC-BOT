const { searchJiosaavn, decodeEntities: decodeEntitiesRaw } = require('./jiosaavn');
const epidemicClient = require('./epidemic');

const REUSE_MS = 60 * 60_000;
const cache = new Map();
let jiosaavnEnabled = true;
const setJiosaavnEnabled = enabled => { jiosaavnEnabled = Boolean(enabled); };
let epidemicEnabled = true;
let epidemic = epidemicClient;
const setEpidemicEnabled = enabled => { epidemicEnabled = Boolean(enabled); };
// Tests swap in a fake catalog so no real Epidemic call is made.
const setEpidemicClient = client => { epidemic = client; };
const IS_YOUTUBE_LINK = /^https?:\/\/(?:www\.|m\.|music\.)?(?:youtube\.com|youtu\.be)\//i;
const IS_DIRECT_LINK = /^https?:\/\//i;

// YouTube titles are padded for SEO: "- Lyrical", "(Official Video)",
// "| Channel | Artist". JioSaavn matches badly against that noise and hands
// back an unrelated track, so reduce the title to just the song name before
// it becomes a search query.
const YT_NOISE_SUFFIX = /^(lyrical|lyrics|lyric video|video song|full song|official video|official audio|official music video|music video|audio|hd video|hd|video|extended|remix|status|ringtone|teaser|trailer|promo)$/i;

function cleanSearchQuery(raw) {
  if (!raw) return null;
  let q = String(raw);
  // "Song - Lyrical | Channel | Artist" → "Song - Lyrical"
  q = q.split('|')[0];
  // "(Official Video)" / "[Lyric Video]" → gone
  q = q.replace(/[(\[](?:official\s+)?(?:music\s+)?(?:lyric\s+)?(?:video|audio|song)[)\]]/gi, ' ');
  // Peel trailing "- <noise>" segments, but never past a real subtitle:
  // "Jai Ho - Slumdog Millionaire" keeps both halves.
  for (;;) {
    const m = q.match(/\s+[-–—]\s+(.+)$/);
    if (!m || !YT_NOISE_SUFFIX.test(m[1].trim())) break;
    q = q.slice(0, m.index);
  }
  q = q.replace(/\s+/g, ' ').trim();
  return q || null;
}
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

async function youtubeLinkTitle(link) {
  try {
    const res = await fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(link)}&format=json`, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Discordbot/2.0)' },
      signal: AbortSignal.timeout(5000)
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data?.title ? decodeEntitiesRaw(data.title).trim() : null;
  } catch {
    return null;
  }
}

async function loadHttpTrack(song, requester, player) {
  if (player.node && !player.node.connected) {
    throw new Error('The Lavalink node is disconnected. Wait for it to reconnect, then try again.');
  }
  const result = await player.search(song.streamUrl, requester, true);
  const track = result?.tracks?.[0];
  if (!track?.info) throw new Error(`Could not resolve stream for ${song.title}.`);
  track.info.title = song.title || track.info.title;
  track.info.author = song.artist || track.info.author || 'Unknown';
  if (song.durationMs) track.info.duration = song.durationMs;
  if (song.image) track.info.artworkUrl = song.image;
  if (song.url) track.info.uri = song.url;
  if (song.id) track.info.identifier = song.id;
  track.userData = {
    ...(track.userData || {}),
    provider: 'jiosaavn',
    jiosaavnId: song.id || null,
    jiosaavnUrl: song.url || null
  };
  return track;
}

async function resolveJiosaavnTrack(query, requester, player, {
  excludeIds = new Set(),
  excludeUris = new Set(),
  excludeTitles = new Set(),
  filter = null,
  maxTries = 3
} = {}) {
  const songs = await searchJiosaavn(query);
  let tries = 0;
  let lastError = null;
  for (const song of songs) {
    if (excludeIds.has(song.id) || excludeUris.has(song.url) || excludeUris.has(song.streamUrl)) continue;
    if (excludeTitles.has(songKey(song.title))) continue;
    if (filter && !filter(song)) continue;
    if (tries >= maxTries) break;
    tries++;
    try {
      return await loadHttpTrack(song, requester, player);
    } catch (err) {
      lastError = err;
      console.warn(`[jiosaavn] Stream load failed for "${song.title}": ${err.message}`);
    }
  }
  if (lastError && tries > 0) throw lastError;
  return null;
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

  let jiosaavnQuery = null;
  let target;
  if (/^https?:\/\/open\.spotify\.com\//i.test(query)) {
    jiosaavnQuery = await spotifySearch(query);
    target = { query: jiosaavnQuery };
  } else if (IS_YOUTUBE_LINK.test(query)) {
    const title = await youtubeLinkTitle(query);
    jiosaavnQuery = cleanSearchQuery(title);
    // No title means nothing searchable: YouTube itself is unreachable from
    // this host and Lavalink's YouTube source is off, so fail fast rather
    // than grind a URL that can never load.
    if (!jiosaavnQuery) throw new Error('Could not read that YouTube link. Paste the song name instead.');
    // Search the cleaned title as text — the raw URL can never resolve here.
    target = { query: jiosaavnQuery };
  } else if (IS_DIRECT_LINK.test(query)) {
    target = query;
  } else {
    jiosaavnQuery = query;
    target = { query };
  }

  let track = null;
  if (jiosaavnQuery && jiosaavnEnabled) {
    try {
      track = await resolveJiosaavnTrack(jiosaavnQuery, requester, player, { maxTries: 2 });
    } catch (err) {
      console.warn(`[search] JioSaavn unavailable (${err.message}); trying Epidemic Sound.`);
    }
  }
  if (!track && jiosaavnQuery && epidemicEnabled) {
    try {
      track = await resolveEpidemicTrack(jiosaavnQuery, requester, player, { maxTries: 2 });
    } catch (err) {
      console.warn(`[search] Epidemic unavailable (${err.message}); trying Lavalink search.`);
    }
  }
  if (!track) {
    const result = await search(target, requester, player);
    track = result.tracks[0];
  }
  if (!track) throw new Error('No matching song found. Try a different title or link.');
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

// Loads one Epidemic track through Lavalink's plain HTTP source — the same
// path JioSaavn uses — so no HLS client is needed on the node.
async function loadEpidemicTrack(song, requester, player) {
  if (player.node && !player.node.connected) {
    throw new Error('The Lavalink node is disconnected. Wait for it to reconnect, then try again.');
  }
  const url = await epidemic.downloadUrl(song.id);
  const result = await player.search(url, requester, true);
  const track = result?.tracks?.[0];
  if (!track?.info) throw new Error(`Could not resolve stream for ${song.title}.`);
  track.info.title = song.title || track.info.title;
  track.info.author = song.artist || track.info.author || 'Unknown';
  if (song.durationMs) track.info.duration = song.durationMs;
  if (song.image) track.info.artworkUrl = song.image;
  track.userData = {
    ...(track.userData || {}),
    provider: 'epidemic',
    epidemicId: song.id
  };
  return track;
}

// Picks the first Epidemic result that survives the caller's filters, trying a
// couple of stream loads before giving up — mirrors resolveJiosaavnTrack.
async function resolveEpidemicTrack(query, requester, player, {
  excludeTitles = new Set(),
  filter = null,
  maxTries = 3
} = {}) {
  const songs = await epidemic.search(query);
  let tries = 0;
  let lastError = null;
  for (const song of songs) {
    if (excludeTitles.has(songKey(song.title))) continue;
    if (filter && !filter(song)) continue;
    if (tries >= maxTries) break;
    tries++;
    try {
      return await loadEpidemicTrack(song, requester, player);
    } catch (err) {
      lastError = err;
      console.warn(`[epidemic] Stream load failed for "${song.title}": ${err.message}`);
    }
  }
  if (lastError && tries > 0) throw lastError;
  return null;
}

async function getRelated(seed, history, player) {
  const info = seed?.info;
  if (!info?.title) return null;
  const query = [info.title, info.author].filter(Boolean).join(' ');
  const played = new Set(history.map(track => songKey(track.title)));
  if (jiosaavnEnabled) {
    try {
      const track = await resolveJiosaavnTrack(query, { username: 'Autoplay' }, player, {
        excludeTitles: played,
        filter: song => song.durationMs >= 60_000 && song.durationMs <= 600_000,
        maxTries: 2
      });
      if (track) return track;
    } catch (err) {
      console.warn(`[autoplay] JioSaavn selection failed: ${err.message}`);
    }
  }
  if (epidemicEnabled) {
    try {
      const track = await resolveEpidemicTrack(query, { username: 'Autoplay' }, player, {
        excludeTitles: played,
        filter: song => song.durationMs >= 60_000 && song.durationMs <= 600_000,
        maxTries: 2
      });
      if (track) return track;
    } catch (err) {
      console.warn(`[autoplay] Epidemic selection failed: ${err.message}`);
    }
  }
  const result = await search({ query }, { username: 'Autoplay' }, player);
  return result.tracks.find(track => track.info?.title
    && !played.has(songKey(track.info.title))
    && track.info.duration >= 60_000
    && track.info.duration <= 600_000) || null;
}

// A failed stream is retried with another result for the same song.
async function getFallbackTrack(seed, player) {
  const info = seed?.info;
  if (!info?.title) return null;
  const query = [info.title, info.author].filter(Boolean).join(' ');
  const requesterName = seed.userData?.requesterName || 'Autoplay';
  const failedUri = String(info.uri || '');
  const failedId = String(info.identifier || '');
  if (jiosaavnEnabled) {
    try {
      const alternative = await resolveJiosaavnTrack(query, { username: requesterName }, player, {
        excludeIds: new Set(failedId ? [failedId] : []),
        excludeUris: new Set(failedUri ? [failedUri] : []),
        maxTries: 3
      });
      if (alternative) {
        alternative.userData = { ...alternative.userData, requesterName };
        return alternative;
      }
    } catch (err) {
      console.warn(`[fallback] JioSaavn selection failed: ${err.message}`);
    }
  }
  if (epidemicEnabled) {
    try {
      const alternative = await resolveEpidemicTrack(query, { username: requesterName }, player, {
        excludeTitles: new Set([songKey(info.title)]),
        maxTries: 2
      });
      if (alternative) {
        alternative.userData = { ...alternative.userData, requesterName };
        return alternative;
      }
    } catch (err) {
      console.warn(`[fallback] Epidemic selection failed: ${err.message}`);
    }
  }
  if (!/^https?:\/\//.test(failedUri) || /youtu\.?be/i.test(failedUri) || info.sourceName === 'youtube') {
    const result = await search({ query }, { username: requesterName }, player);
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
  return null;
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

module.exports = {
  getTrack,
  getRelated,
  getFallbackTrack,
  getSoundCloudFallback,
  cleanSearchQuery,
  setWakeRetryDelay,
  setJiosaavnEnabled,
  setEpidemicEnabled,
  setEpidemicClient
};

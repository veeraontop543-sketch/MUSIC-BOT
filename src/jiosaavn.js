const { desEcbDecryptBase64 } = require('./des');

const API = 'https://www.jiosaavn.com/api.php';
const DES_KEY = '38346591';
const STOP_WORDS = new Set([
  'and', 'audio', 'cover', 'feat', 'from', 'full', 'hd', 'lyrics', 'lyrical', 'music',
  'official', 'original', 'remix', 'song', 'the', 'video', 'version', 'with', 'universal',
  'india', 'records', 'label', 'ft', 'by', 'of', 'a', 'an', 'in', 'on', 'for', 'to'
]);
const VARIANT_WORDS = ['remix', 'lofi', 'flip', 'cover', 'instrumental', 'slowed', 'reverb', 'dance', 'mix', 'version', 'whistle', 'female', 'male', 'telugu', 'tamil', 'hindi', 'malayalam', 'kannada'];
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function decodeEntities(value) {
  return String(value || '')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, num) => String.fromCodePoint(Number(num)))
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&apos;|&#x27;|&#39;/g, "'");
}

function normalise(text) {
  return decodeEntities(text).toLowerCase()
    .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    .trim();
}

function tokens(text) {
  return new Set(normalise(text).split(/\s+/).filter(token => token.length >= 2 && !STOP_WORDS.has(token)));
}

function baseTitle(text) {
  return decodeEntities(text).split('|')[0]
    .replace(/^\s*(?:lyrical|official|full\s+video|video|audio|song|music)\s*[:\-]\s*/i, '')
    .split(/\s+[-–—]\s+|\(|\[/)[0]
    .trim();
}

function cleanQuery(query) {
  return decodeEntities(query).split('|')[0]
    .replace(/^\s*(?:lyrical|official|full\s+video|video|audio|song|music)\s*[:\-]\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function queryVariants(query) {
  const full = cleanQuery(query);
  const collected = new Set();
  if (full) collected.add(full);
  const noBrackets = full.replace(/\([^)]*\)|\[[^\]]*\]/g, ' ').replace(/\s+/g, ' ').trim();
  if (noBrackets) collected.add(noBrackets);
  const base = baseTitle(full);
  if (base) collected.add(base);
  return [...collected].slice(0, 3);
}

function decryptMediaUrl(encrypted) {
  const bytes = desEcbDecryptBase64(encrypted, DES_KEY);
  return bytes.toString('utf8').replace(/[\u0000-\u001f\s]+$/g, '').trim();
}

function toSong(item, index) {
  const info = item?.more_info || {};
  if (!info.encrypted_media_url) return null;
  let streamUrl;
  try {
    streamUrl = decryptMediaUrl(info.encrypted_media_url);
  } catch {
    return null;
  }
  if (!/^https?:\/\//i.test(streamUrl)) return null;
  if (String(info['320kbps']).toLowerCase() === 'true') {
    streamUrl = streamUrl.replace(/_(\d+)\.mp4(?=$|\?)/, '_320.mp4');
  }
  const title = decodeEntities(item.title || '').trim();
  const subtitle = decodeEntities(item.subtitle || '').trim();
  const artist = decodeEntities(subtitle.split(' - ')[0] || info.music || 'Unknown').trim();
  const duration = Number(info.duration);
  return {
    id: String(item.id || ''),
    title,
    artist,
    album: decodeEntities(info.album || subtitle.split(' - ').slice(1).join(' - ') || ''),
    durationMs: Number.isFinite(duration) && duration > 0 ? duration * 1000 : 0,
    image: item.image ? String(item.image).replace(/150x150/, '500x500') : null,
    url: String(item.perma_url || ''),
    streamUrl,
    order: index
  };
}

async function fetchSongs(query, limit = 12) {
  const url = `${API}?__call=search.getResults&_format=json&_marker=0&api_version=4&ctx=web6dot0&q=${encodeURIComponent(query)}&n=${limit}`;
  const res = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/json', Referer: 'https://www.jiosaavn.com/' },
    signal: AbortSignal.timeout(7000)
  });
  if (!res.ok) throw new Error(`JioSaavn search returned HTTP ${res.status}`);
  const data = await res.json();
  const list = Array.isArray(data?.results) ? data.results : [];
  return list
    .filter(item => !item.type || item.type === 'song')
    .map(toSong)
    .filter(Boolean);
}

function scoreSong(song, query) {
  const requested = tokens(query);
  const candidateText = `${song.title} ${song.artist} ${song.album}`;
  const available = tokens(candidateText);
  let matches = 0;
  for (const token of requested) if (available.has(token)) matches++;
  if (requested.size && matches === 0) return -Infinity;

  const base = normalise(baseTitle(query));
  const titleNorm = normalise(song.title);
  const songTokens = tokens(candidateText);
  let score = matches * 3 + (requested.size ? matches / requested.size : 0) * 4;
  if (base && titleNorm === base) score += 12;
  else if (base && song.title.toLowerCase().includes(base)) score += 6;
  else if (titleNorm && requested.size) {
    const titleTokens = tokens(song.title);
    let titleMatches = 0;
    for (const token of requested) if (titleTokens.has(token)) titleMatches++;
    score += titleMatches * 2;
  }
  if (song.title && query.toLowerCase().includes(song.title.toLowerCase())) score += 4;
  const queryLower = query.toLowerCase();
  for (const word of VARIANT_WORDS) {
    if (songTokens.has(word) && !queryLower.includes(word)) score -= 4;
  }
  score -= song.order * 0.08;
  return score;
}

async function searchJiosaavn(query, { limit = 12 } = {}) {
  const variants = queryVariants(query);
  if (!variants.length) return [];
  const batches = await Promise.allSettled(variants.map(variant => fetchSongs(variant, limit)));
  const byId = new Map();
  for (const batch of batches) {
    if (batch.status !== 'fulfilled') continue;
    for (const song of batch.value) {
      if (!byId.has(song.id || song.streamUrl)) byId.set(song.id || song.streamUrl, song);
    }
  }
  const scored = [...byId.values()]
    .map(song => ({ ...song, score: scoreSong(song, query) }))
    .filter(song => Number.isFinite(song.score))
    .sort((a, b) => b.score - a.score);
  return scored;
}

module.exports = { searchJiosaavn, decodeEntities, cleanQuery };

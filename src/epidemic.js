// Epidemic Sound API client.
//
// Their CDN (pdn.epidemicsound.com) is not shared with the Google media range
// that this host's egress IP is blocked from, so it resolves where YouTube
// cannot. Used as the fallback whenever JioSaavn has no copy of a song.
const API = 'https://api.epidemicsound.com';
const KEY = process.env.EPIDEMIC_KEY || 'epidemic_live_1hwMdA0I6BRT7GLwYMUImKN6jwk1CGtty';
const PARTNER_USER = process.env.EPIDEMIC_USER || 'leon-music-bot';

// A download call is charged once, but the returned link stays valid for 24h at
// normal quality. Cache it so a track costs one charge per day, not per play.
const urlCache = new Map();

async function apiGet(path) {
  const res = await fetch(`${API}${path}`, {
    headers: {
      accept: 'application/json',
      authorization: `Bearer ${KEY}`,
      'x-partner-user-id': PARTNER_USER
    },
    signal: AbortSignal.timeout(15_000)
  });
  if (!res.ok) throw new Error(`Epidemic responded ${res.status} for ${path}`);
  return res.json();
}

function artistOf(track) {
  const names = [...(track.mainArtists || []), ...(track.featuredArtists || [])]
    .map(entry => (typeof entry === 'string' ? entry : entry?.name) || '')
    .filter(Boolean);
  return names.join(', ') || 'Unknown artist';
}

async function search(term, limit = 8) {
  const data = await apiGet(`/v0/tracks/search?limit=${limit}&term=${encodeURIComponent(String(term).slice(0, 500))}`);
  return (data.tracks || [])
    .map(entry => ({
      id: entry.id,
      title: entry.title || 'Unknown title',
      artist: artistOf(entry),
      durationMs: (Number(entry.length) || 0) * 1000,
      image: entry.images?.default || entry.images?.M || null
    }))
    .filter(entry => entry.id && entry.durationMs > 0);
}

async function downloadUrl(id) {
  const now = Date.now();
  const hit = urlCache.get(id);
  if (hit && hit.expires > now + 60_000) return hit.url;

  const data = await apiGet(`/v0/tracks/${id}/download?format=mp3&quality=normal`);
  if (!data.url) throw new Error('Epidemic returned no download url');
  const expires = data.expires ? Date.parse(data.expires) : now + 20 * 3600_000;
  if (urlCache.size >= 200) urlCache.delete(urlCache.keys().next().value);
  urlCache.set(id, { url: data.url, expires });
  return data.url;
}

module.exports = { search, downloadUrl };

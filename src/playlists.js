// Saved playlists (pl-*), favorites (fv-*) and server-global playlists (gb-*).
const fs = require('node:fs');
const path = require('node:path');
const { DATA_DIR } = require('./store');

const FILE = path.join(DATA_DIR, 'playlists.json');
let data = { saved: {}, favorite: {}, global: {} };
try {
  data = { saved: {}, favorite: {}, global: {}, ...JSON.parse(fs.readFileSync(FILE, 'utf8')) };
} catch (err) {
  if (err.code !== 'ENOENT') {
    console.warn('[playlists] playlists.json is damaged; starting fresh (copy kept as playlists.json.bad).');
    try { fs.renameSync(FILE, `${FILE}.bad`); } catch {}
  }
}

function persist() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(`${FILE}.tmp`, JSON.stringify(data));
  fs.renameSync(`${FILE}.tmp`, FILE);
}

const key = (guildId, userId) => `${guildId}:${userId}`;

// Tracks are stored without Discord objects so the file stays small and serialisable.
function sanitize(track) {
  return {
    encoded: track.encoded,
    info: track.info,
    pluginInfo: track.pluginInfo || {},
    userData: {
      requesterName: track.userData?.requesterName || track.requester?.username || null,
      requesterId: track.userData?.requesterId || track.requester?.id || null
    }
  };
}

const trackId = track => track?.info?.uri || track?.info?.identifier || track?.encoded;

function findName(list, name) {
  const wanted = String(name || '').toLowerCase();
  return Object.keys(list).find(existing => existing.toLowerCase() === wanted) || null;
}

const saved = {
  names: (guildId, userId) => Object.keys(data.saved[key(guildId, userId)] || {}),
  get: (guildId, userId, name) => {
    const found = findName(data.saved[key(guildId, userId)] || {}, name);
    return found ? data.saved[key(guildId, userId)][found] : null;
  },
  create(guildId, userId, name) {
    const bucket = data.saved[key(guildId, userId)] ||= {};
    if (findName(bucket, name)) throw new Error(`You already have a playlist called **${name}**.`);
    bucket[name] = [];
    persist();
    return name;
  },
  remove(guildId, userId, name) {
    const bucket = data.saved[key(guildId, userId)] || {};
    const found = findName(bucket, name);
    if (!found) throw new Error(`You have no playlist called **${name}**.`);
    delete bucket[found];
    persist();
    return found;
  },
  add(guildId, userId, name, tracks) {
    const bucket = data.saved[key(guildId, userId)] ||= {};
    const found = findName(bucket, name);
    if (!found) throw new Error(`You have no playlist called **${name}**. Use \`/pl-create\` first.`);
    bucket[found].push(...tracks.map(sanitize));
    persist();
    return bucket[found].length;
  },
  removeAt(guildId, userId, name, position) {
    const bucket = data.saved[key(guildId, userId)] || {};
    const found = findName(bucket, name);
    if (!found) throw new Error(`You have no playlist called **${name}**.`);
    const list = bucket[found];
    const index = position - 1;
    if (index < 0 || index >= list.length) throw new Error(`**${found}** has no track at position ${position}.`);
    const [removed] = list.splice(index, 1);
    persist();
    return { name: found, title: removed?.info?.title || 'Track', total: list.length };
  },
  dedupe(guildId, userId, name) {
    const bucket = data.saved[key(guildId, userId)] || {};
    const found = findName(bucket, name);
    if (!found) throw new Error(`You have no playlist called **${name}**.`);
    const list = bucket[found];
    const seen = new Set();
    bucket[found] = list.filter(track => {
      const id = trackId(track);
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });
    const removed = list.length - bucket[found].length;
    persist();
    return { name: found, removed, total: bucket[found].length };
  }
};

const favorite = {
  get: (guildId, userId) => data.favorite[key(guildId, userId)] || null,
  create(guildId, userId) {
    if (data.favorite[key(guildId, userId)]) throw new Error('Your favorite playlist already exists.');
    data.favorite[key(guildId, userId)] = [];
    persist();
    return 0;
  },
  remove(guildId, userId) {
    if (!data.favorite[key(guildId, userId)]) throw new Error('You have no favorite playlist yet. Use `/fv-create`.');
    delete data.favorite[key(guildId, userId)];
    persist();
  },
  add(guildId, userId, tracks) {
    if (!data.favorite[key(guildId, userId)]) throw new Error('You have no favorite playlist yet. Use `/fv-create` first.');
    data.favorite[key(guildId, userId)].push(...tracks.map(sanitize));
    persist();
    return data.favorite[key(guildId, userId)].length;
  },
  dedupe(guildId, userId) {
    const list = data.favorite[key(guildId, userId)];
    if (!list) throw new Error('You have no favorite playlist yet. Use `/fv-create`.');
    const seen = new Set();
    const kept = list.filter(track => {
      const id = trackId(track);
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });
    const removed = list.length - kept.length;
    data.favorite[key(guildId, userId)] = kept;
    persist();
    return { removed, total: kept.length };
  }
};

const globalList = {
  names: guildId => Object.keys(data.global[guildId] || {}),
  get(guildId, name) {
    const found = findName(data.global[guildId] || {}, name);
    return found ? data.global[guildId][found] : null;
  },
  create(guildId, name) {
    const bucket = data.global[guildId] ||= {};
    if (findName(bucket, name)) throw new Error(`This server already has a playlist called **${name}**.`);
    bucket[name] = [];
    persist();
    return name;
  },
  remove(guildId, name) {
    const bucket = data.global[guildId] || {};
    const found = findName(bucket, name);
    if (!found) throw new Error(`This server has no playlist called **${name}**.`);
    delete bucket[found];
    persist();
    return found;
  },
  add(guildId, name, tracks) {
    const bucket = data.global[guildId] ||= {};
    const found = findName(bucket, name);
    if (!found) throw new Error(`This server has no playlist called **${name}**. Use \`/gb-create\` first.`);
    bucket[found].push(...tracks.map(sanitize));
    persist();
    return bucket[found].length;
  },
  dedupe(guildId, name) {
    const bucket = data.global[guildId] || {};
    const found = findName(bucket, name);
    if (!found) throw new Error(`This server has no playlist called **${name}**.`);
    const list = bucket[found];
    const seen = new Set();
    bucket[found] = list.filter(track => {
      const id = trackId(track);
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });
    const removed = list.length - bucket[found].length;
    persist();
    return { name: found, removed, total: bucket[found].length };
  }
};

module.exports = { saved, favorite, global: globalList };

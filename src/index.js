require('dotenv').config();
const {
  Client, GatewayIntentBits, PresenceUpdateStatus, Events, MessageFlags, ActivityType,
  PermissionFlagsBits, EmbedBuilder, ButtonBuilder, ButtonStyle, ActionRowBuilder,
  StringSelectMenuBuilder, AttachmentBuilder, REST, Routes
} = require('discord.js');
const media = require('./media');
const { createHealthServer, setDeps } = require('./healthServer');
const { createLavalinkManager } = require('./lavalink');
const { startBundledLavalink } = require('./localLavalink');
const { startNodeKeepalive } = require('./keepalive');
const { GuildPlayer } = require('./lavalinkPlayer');
const commands = require('./commands');
const store = require('./store');
const images = require('./images');
const filters = require('./filters');
const playlists = require('./playlists');
const fs = require('node:fs');
const path = require('node:path');

const TOKEN = process.env.DISCORD_TOKEN?.trim();
const DEFAULT_PREFIX = process.env.PREFIX?.trim() || '/';
const AUTO_LINK = String(process.env.AUTO_LINK).toLowerCase() !== 'false';
const MUSIC_LINK = /https?:\/\/(?:(?:www|m|music)\.)?(?:youtube\.com\/(?:watch\?|shorts\/|live\/)|youtu\.be\/|soundcloud\.com\/|on\.soundcloud\.com\/|open\.spotify\.com\/(?:intl-[a-z-]+\/)?track\/)[^\s<>|]+/i;
const PRIVATE = MessageFlags.Ephemeral;

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 12)) {
  console.error(`Node.js 22.12 or newer is required (you have ${process.versions.node}). Change the Docker image in Pterodactyl > Startup.`);
  process.exit(1);
}
if (!TOKEN || TOKEN.startsWith('YOUR_')) {
  console.error('Missing DISCORD_TOKEN. Add it in Pterodactyl > Startup, or in a .env file.');
  process.exit(1);
}

const healthServer = createHealthServer();
healthServer.on('error', err => {
  console.error('[http] Health server failed:', err.message);
  process.exit(1);
});
healthServer.listen(Number(process.env.PORT) || 10000, '0.0.0.0', () => {
  console.log(`[http] Health endpoint listening on port ${healthServer.address().port}.`);
});

let client;   // created at startup, once we know which intents are allowed
const players = new Map();

// Ring buffer of lavalink-client debug + lifecycle events and player state
// transitions, exposed through /diag/botlog so voice problems can be read live.
const botEvents = [];
function pushEvent(type, data) {
  botEvents.push({ at: new Date().toISOString(), type, ...data });
  if (botEvents.length > 300) botEvents.shift();
}
let lastVoiceEndpoint = null;
// Last panel payload actually handed to Discord, so /diag/panel can show what
// the message contains instead of guessing from the outside.
let lastPanel = null;
function snapshotPanel(guildId, channelId, mode, payload) {
  try {
    lastPanel = {
      at: new Date().toISOString(),
      guildId,
      channelId,
      mode,
      embed: payload.embeds?.[0]?.data ?? null,
      rows: (payload.components || []).map(r => (r.components || []).map(c => c.data)),
      files: (payload.files || []).map(f => ({ name: f.name, type: typeof f.attachment }))
    };
  } catch (err) {
    lastPanel = { at: new Date().toISOString(), error: err.message };
  }
}

setDeps({
  getClient: () => client,
  getPlayers: () => players,
  getBotEvents: () => botEvents,
  getLastVoiceEndpoint: () => lastVoiceEndpoint,
  getLastPanel: () => lastPanel
});

function formatDuration(sec) {
  if (!Number.isFinite(Number(sec)) || Number(sec) <= 0) return 'Live / Unknown';
  sec = Math.floor(Number(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

// Square brackets in a title would break the link.
const clean = text => String(text).replace(/\[/g, '(').replace(/\]/g, ')').slice(0, 200);

// Colors picked with /embedcolor and /emojicolor.
const accent = guildId => store.get(guildId).embedColor ?? 0x5865F2;
const accent2 = guildId => store.get(guildId).emojiColor ?? accent(guildId);

// Bot profile state. setPresence replaces the WHOLE presence, so status and
// note are kept here and re-applied together — otherwise clearing the note
// would wipe "Listening to /play" too.
//
// Saved to data/profile.json so a restart doesn't drop the note. The defaults
// live in code because a fresh deploy wipes data/ — without them the note
// would vanish on every push.
const DEFAULT_PROFILE = { status: PresenceUpdateStatus.Online, note: 'Developed by kenzox4yuga', noteEmoji: '✅' };
const PROFILE_FILE = path.join(store.DATA_DIR, 'profile.json');
const profile = { ...DEFAULT_PROFILE };

try {
  const saved = JSON.parse(fs.readFileSync(PROFILE_FILE, 'utf8'));
  if (saved && typeof saved === 'object') Object.assign(profile, saved);
} catch { /* no file yet — keep the defaults */ }

function saveProfile() {
  try {
    fs.mkdirSync(store.DATA_DIR, { recursive: true });
    fs.writeFileSync(`${PROFILE_FILE}.tmp`, JSON.stringify(profile, null, 2));
    fs.renameSync(`${PROFILE_FILE}.tmp`, PROFILE_FILE);
  } catch (err) {
    console.warn('[profile] could not save:', err.message);
  }
}

function applyPresence() {
  const activities = [{ name: '/play', type: ActivityType.Listening }];
  if (profile.note) {
    // Discord renders type 4 as `{emoji} {state}` and a bot may only set
    // name/state/type/url — so the emoji rides in `name`. An empty `name` is
    // dropped by the gateway, which is why a text-only note never showed.
    activities.push({
      type: ActivityType.Custom,
      name: profile.noteEmoji || DEFAULT_PROFILE.noteEmoji,
      state: profile.note,
    });
  }
  const sent = client.user.setPresence({ status: profile.status, activities });
  saveProfile();
  pushEvent('presence', {
    status: profile.status,
    activities: activities.map(a => ({ type: a.type, name: a.name, state: a.state ?? null }))
  });
  return sent;
}

// Custom emoji (<a:name:id>) cannot render in a custom status or in a bot
// message — Discord shows the raw markup, or :name: when the emoji's guild
// isn't reachable. Swap them for a unicode emoji when the name is known,
// otherwise drop them so the note stays readable.
const CUSTOM_EMOJI = /<a?:([A-Za-z0-9_+-]+):\d+>/g;
const EMOJI_ALIAS = {
  heart: '❤️', red_heart: '❤️', sparkling_heart: '💖', two_hearts: '💕', heartpulse: '💓',
  fire: '🔥', flame: '🔥', sparkles: '✨', sparkle: '✨', star: '⭐', star2: '⭐',
  sunglasses: '😎', smile: '😄', grin: '😀', joy: '😂', wink: '😉', cry: '😢',
  wave: '👋', thumbsup: '👍', '+1': '👍', ok_hand: '👌', pray: '🙏', muscle: '💪',
  rocket: '🚀', zap: '⚡', lightning: '⚡', boom: '💥', clash: '💥',
  music: '🎵', notes: '🎶', guitar: '🎸', headphone: '🎧', drum: '🥁', musical_note: '🎵',
  crown: '👑', gem: '💎', diamond: '💎', trophy: '🏆', medal: '🏅',
  check: '✅', white_check_mark: '✅', x: '❌', cross: '❌', warning: '⚠️',
  hundred: '💯', eyes: '👀', brain: '🧠', skull: '💀', ghost: '👻',
  robot: '🤖', alien: '👽', rainbow: '🌈', sun: '☀️', moon: '🌙',
  lock: '🔒', key: '🔑', shield: '🛡️', sword: '⚔️', dart: '🎯',
  bug: '🐛', seedling: '🌱', flower: '🌸', rose: '🌹', clover: '🍀',
  bell: '🔔', megaphone: '📣', balloon: '🎁', gift: '🎁', cookie: '🍪',
  coffee: '☕', pizza: '🍕', cake: '🎂', beer: '🍺', cocktail: '🍸'
};

function resolveCustomEmoji(raw) {
  const dropped = [];
  let text = String(raw || '').replace(CUSTOM_EMOJI, (full, name) => {
    const alias = EMOJI_ALIAS[name.toLowerCase()];
    if (alias) return alias;
    dropped.push(name);
    return '';
  }).trim();
  // Removing an emoji from mid-sentence leaves a double space behind. Only
  // collapse when something was actually dropped, so intentional spacing in
  // the note survives.
  if (dropped.length) text = text.replace(/ {2,}/g, ' ');
  return { text, dropped };
}

// The panel reads like a now-playing card: author row, linked title, the
// Source/Duration/Author bullets, requester line, a divider, then the last
// action taken. Everything sits in the description so the order holds.
function embed(song, status, gifName, color = 0x5865F2, player = null) {
  const e = new EmbedBuilder().setColor(color).setAuthor({ name: '🎸 Now Playing' });
  if (song) {
    const vol = Number(player?.lavalinkPlayer?.volume ?? player?._volume ?? 100);
    const lines = [
      `**[${clean(song.title)}](${song.url})**`,
      '',
      `• Source: __**${sourceLabel(song.source)}**__`,
      `• Duration: __**${clockDuration(song.duration)}**__`,
      `• Author: __**${clean(String(song.artist || 'Unknown')).slice(0, 100)}**__`,
      '',
      `Requested by ${song.requester || 'Unknown'} • Vol ${vol}`
    ];
    const action = player?.lastAction;
    if (action?.label) lines.push('', '---', `ℹ️ **Recent Action:** ${action.label} • ${action.by}`);
    e.setDescription(lines.join('\n').slice(0, 4000));
    if (song.thumbnail) e.setThumbnail(song.thumbnail);
    if (status) e.setFooter({ text: status });
  } else {
    e.setDescription(`${status || 'Queue finished'}\n\nUse /play to start music.`);
  }
  if (gifName) e.setImage(`attachment://${gifName}`);
  return e;
}

function friendlyDuration(sec) {
  if (!Number.isFinite(Number(sec)) || Number(sec) <= 0) return 'Live';
  sec = Math.floor(Number(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  if (h) return `${h}h ${m}m`;
  return m ? `${m}m ${s}s` : `${s}s`;
}

// 5:28 / 1:05:28 — the clock style the panel shows for track length.
function clockDuration(sec) {
  if (!Number.isFinite(Number(sec)) || Number(sec) <= 0) return 'Live';
  sec = Math.floor(Number(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  const pad = n => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

// Lavalink source ids rendered as the label next to "Source:".
const SOURCE_LABEL = {
  jiosaavn: 'JioSaavn',
  epidemic: 'Epidemic Sound',
  youtube: 'YouTube',
  ytmsearch: 'YouTube Music',
  ytsearch: 'YouTube',
  soundcloud: 'SoundCloud',
  spotify: 'Spotify',
  applemusic: 'Apple Music',
  deezer: 'Deezer',
  http: 'Direct',
  local: 'Local File'
};

function sourceLabel(id) {
  if (!id) return 'Unknown';
  return SOURCE_LABEL[id] || id.charAt(0).toUpperCase() + id.slice(1);
}

// Application emoji: uploaded to the bot's own application, so they render in
// every guild the bot joins. No server owns them — a guild-scoped emoji would
// show up as literal `<a:name:id>` text the moment the panel moved, but these
// are bot assets, not server assets. The white pack; replacing one means
// re-uploading it on the app and updating the id here.
const E = (name, id) => `<a:${name}:${id}>`;
const ICON = {
  // transport
  prev: E('prev', '1588934421699104930'),
  previous: E('prev', '1588934421699104930'),
  toggle: E('pause', '1588934785617629204'),
  pause: E('pause', '1588934785617629204'),
  resume: E('play', '1588934415021637814'),
  play: E('play', '1588934415021637814'),
  skip: E('skip', '1588934804085411963'),
  next: E('next', '1588934395811725435'),
  skipto: E('next', '1588934395811725435'),
  stop: E('stop', '1588934812109119498'),
  replay: E('replay', '1588934435393241119'),
  back: E('rewind10', '1588934442401927453'),
  forward10: E('forward10', '1588934359522615306'),
  rewind10: E('rewind10', '1588934442401927453'),
  // modes
  autoplay: E('autoplay', '1588934767418548355'),
  loop: E('loop', '1588934775589179567'),
  loop_one: E('loop_one', '1588934376937492705'),
  shuffle: E('shuffle', '1588934794773921792'),
  lyrics: E('lyrics', '1588934383740395530'),
  // queue & library
  queue: E('queue', '1588934428661387415'),
  playlist: E('queue', '1588934428661387415'),
  favorite: E('favorite', '1588934352341831731'),
  search: E('search', '1588934448546844857'),
  nowplaying: E('nowplaying', '1588934403109814420'),
  seek: E('nowplaying', '1588934403109814420'),
  // volume & session
  down: E('volume_down', '1588934473376866505'),
  up: E('volume_up', '1588934480121430107'),
  volume: E('volume_up', '1588934480121430107'),
  mute: E('mute', '1588934389042257952'),
  leave: E('leave', '1588934366036230204'),
  // state flags for autoplay / loop replies
  on: E('play', '1588934415021637814'),
  off: E('stop', '1588934812109119498'),
};

// Button labels are plain text — Discord does not parse `<a:name:id>` markup
// inside them, so an icon written into the label renders as literal text. It
// has to travel in the component's own emoji field instead.
function emojiOf(token) {
  const m = /^<a?:([\w]+):(\d+)>$/.exec(String(token ?? ''));
  return m ? { name: m[1], id: m[2], animated: String(token).startsWith('<a:') } : null;
}

// Two rows: transport on top, mode controls below. Stop is the only Danger
// (red) button, everything else Secondary grey.
function buttons(player) {
  const paused = Boolean(player?.lavalinkPlayer?.paused);
  const button = (id, label, icon, style = ButtonStyle.Secondary) => {
    const b = new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style);
    const emoji = emojiOf(icon);
    if (emoji) b.setEmoji(emoji);
    return b;
  };
  return [
    new ActionRowBuilder().addComponents(
      button('m_prev', 'Prev', ICON.prev),
      button('m_toggle', paused ? 'Resume' : 'Pause', paused ? ICON.resume : ICON.pause),
      button('m_skip', 'Next', ICON.next)
    ),
    new ActionRowBuilder().addComponents(
      button('m_autoplay', 'AutoPlay', ICON.autoplay),
      button('m_stop', 'Stop', ICON.stop, ButtonStyle.Danger),
      button('m_lyrics', 'Lyrics', ICON.lyrics)
    )
  ];
}

// A new GIF for every new song.
function playerMessage(player, status, canAttach = true) {
  if (player.gifSong !== player.current || !player.gif) {
    player.gifSong = player.current;
    player.gif = images.pickGif(player.guildId, player.gif);
  }
  const name = canAttach && player.gif ? 'player.gif' : null;
  return {
    embeds: [embed(player.current, status, name, accent(player.guildId), player)],
    components: buttons(player),
    files: name ? [new AttachmentBuilder(player.gif, { name })] : []
  };
}

// Creates or edits the player message. Updates run one at a time to avoid duplicates.
function updatePanel(player) {
  player.panelJob = (player.panelJob || Promise.resolve()).then(async () => {
    const settings = store.get(player.guildId);
    const stored = settings.channel && client.channels.cache.get(settings.channel);
    const channel = stored || player.textChannel;
    if (!channel) {
      pushEvent('panelNoChannel', { guildId: player.guildId, setchannel: settings.channel || null });
      return;
    }
    const canAttach = channel.permissionsFor?.(client.user)?.has(PermissionFlagsBits.AttachFiles) ?? true;
    const payload = playerMessage(player, undefined, canAttach);
    // Panel moved to another channel (/setchannel): drop the old message.
    if (player.panel && player.panel.channelId !== channel.id) {
      try { await player.panel.delete(); } catch {}
      player.panel = null;
    }
    const sameSong = player.panelSong === player.current;
    // Same song: refresh in place. New song: fall through and post a fresh
    // panel at the bottom, so the now-playing card always returns with the
    // next track instead of staying pinned wherever the old one was.
    if (player.panel?.channelId === channel.id && sameSong) {
      try {
        await player.panel.edit({ ...payload, attachments: [] });
        snapshotPanel(player.guildId, channel.id, 'edit', payload);
        pushEvent('panelEdited', { guildId: player.guildId, channelId: channel.id });
        return;
      } catch (err) {
        pushEvent('panelEditFailed', { guildId: player.guildId, message: err.message });
        player.panel = null;
      }
    }
    // New song (or /announce): drop the old panel and post a fresh one.
    if (player.panel) {
      try { await player.panel.delete(); } catch {}
      player.panel = null;
    }
    player.panel = await channel.send(payload);
    player.panelSong = player.current;
    snapshotPanel(player.guildId, channel.id, 'send', payload);
    pushEvent('panelSent', {
      guildId: player.guildId,
      channelId: channel.id,
      rows: payload.components.length,
      buttons: payload.components.reduce((n, row) => n + row.components.length, 0)
    });
  }).catch(err => {
    pushEvent('panelError', { guildId: player.guildId, message: err.message });
    console.warn('[panel] Could not update the player message:', err.message);
  });
  return player.panelJob;
}

function getPlayer(guildId) {
  if (!players.has(guildId)) {
    const player = new GuildPlayer(guildId, client.lavalink, {
      onUpdate: updatePanel,
      onEvent: pushEvent,
      onError: (p, track, err) => {
        p.textChannel?.send({
          content: `⚠️ Couldn't play **${clean(track.title)}**: ${err.message}`,
          allowedMentions: { parse: [] }
        }).catch(() => {});
      },
      // Autoplay stops when no person is left in the voice channel.
      canAutoplay: p => {
        const channelId = p.voiceChannelId;
        return Boolean(channelId) && Boolean(client.guilds.cache.get(p.guildId)?.voiceStates.cache
          .some(v => v.channelId === channelId && v.id !== client.user.id && !v.member?.user.bot));
      }
    });
    player.autoplay = store.get(guildId).autoplay !== false;
    player._volume = store.get(guildId).defaultVolume ?? 100;
    players.set(guildId, player);
  }
  return players.get(guildId);
}

// Display name for the panel's "Recent Action" line. Returns null for pure
// lookups (lyrics, playlist) so they never overwrite a real player action.
function actionLabel(action, player) {
  switch (action) {
    case 'skip': return 'Skip';
    case 'toggle': return player?.lavalinkPlayer?.paused ? 'Resume' : 'Pause';
    case 'pause': return 'Pause';
    case 'resume': return 'Resume';
    case 'stop': return 'Stop';
    case 'prev': case 'previous': return 'Prev';
    case 'back': return 'Restart';
    case 'autoplay': return 'AutoPlay';
    case 'loop': return 'Loop';
    case 'shuffle': return 'Shuffle';
    case 'up': return 'Volume +';
    case 'down': return 'Volume -';
    case 'volume': return 'Volume';
    default: return null;
  }
}

// Shared by slash commands and buttons. Returns the reply text, or a payload object.
// Wraps control() so every reply — slash, prefix, or panel button — picks up
// that action's animated icon without touching each return site.
async function control(player, action, user = null) {
  const result = await controlBody(player, action, user);
  let icon;
  if (action === 'autoplay' || action === 'loop') {
    icon = player?.[action === 'loop' ? 'loop' : 'autoplay'] ? ICON.on : ICON.off;
  } else if (action === 'toggle') {
    // After the toggle the panel state has already flipped, so read it back —
    // "Paused." gets the pause icon, "Resumed." gets the play icon.
    icon = player?.lavalinkPlayer?.paused ? ICON.pause : ICON.resume;
  } else {
    icon = ICON[action];
  }
  if (!icon || typeof result !== 'string') return result;
  return `${icon} ${result}`;
}

async function controlBody(player, action, user = null) {
  if (action === 'pause') {
    const ok = await player.pause();
    if (ok) updatePanel(player);
    return ok ? 'Paused.' : 'Nothing is playing.';
  }
  if (action === 'toggle') {
    if (await player.pause()) { updatePanel(player); return 'Paused.'; }
    if (await player.resume()) { updatePanel(player); return 'Resumed.'; }
    return 'Nothing is playing.';
  }
  if (action === 'resume') {
    const ok = await player.resume();
    if (ok) updatePanel(player);
    return ok ? 'Resumed.' : 'Nothing is paused.';
  }
  if (action === 'skip') return await player.skip() ? 'Skipped.' : 'Nothing to skip.';
  if (action === 'loop') {
    player.loop = !player.loop;
    return `Loop is ${player.loop ? 'ON' : 'OFF'}.`;
  }
  if (action === 'stop') {
    await player.stop();
    updatePanel(player);
    return 'Stopped and cleared the queue.';
  }
  if (action === 'down' || action === 'up') {
    const current = Number(player.lavalinkPlayer?.volume ?? 100);
    const target = Math.max(0, Math.min(100, current + (action === 'up' ? 10 : -10)));
    return `Volume: ${await player.setVolume(target)}%`;
  }
  if (action === 'back') {
    if (!player.current) return 'Nothing is playing.';
    await player.lavalinkPlayer?.seek(0);
    return 'Restarted the track.';
  }
  // Prev jumps to the previous song in history, matching the /previous command.
  if (action === 'prev') {
    const hist = player.history;
    const prev = hist[hist.length - 2] || hist[hist.length - 1];
    if (!prev) return 'No previous song found.';
    if (!player.lavalinkPlayer) return 'Join a voice channel first.';
    const track = await media.getTrack(prev.url || prev.title, user || { username: 'Unknown' }, player.lavalinkPlayer);
    if (player.lavalinkPlayer.queue.current) {
      await player.lavalinkPlayer.queue.add(track, 0);
      await player.skip();
    } else {
      await player.enqueue(track);
    }
    updatePanel(player);
    return `⏮️ Playing **${clean(track.info.title)}**`;
  }
  // Same lrclib lookup as /lyrics, returned as an ephemeral button reply.
  if (action === 'lyrics') {
    if (!player.current) return 'Nothing is playing.';
    const t = player.current;
    let data = null;
    try {
      const res = await fetch(`https://lrclib.net/api/get?track_name=${encodeURIComponent(t.title)}&artist_name=${encodeURIComponent(t.artist)}`);
      if (res.ok) data = await res.json();
    } catch {}
    if (!data) {
      try {
        const res = await fetch(`https://lrclib.net/api/search?q=${encodeURIComponent(`${t.title} ${t.artist}`)}&limit=1`);
        if (res.ok) data = (await res.json())[0] || null;
      } catch {}
    }
    const lyrics = data?.syncedLyrics || data?.plainLyrics;
    if (!lyrics) return 'No lyrics found for this song.';
    return `**${clean(t.title)}** — ${clean(t.artist)}\n\n${lyrics}`.slice(0, 1900);
  }
  if (action === 'shuffle') {
    const size = await player.shuffle();
    return size ? `Shuffled ${size} upcoming tracks.` : 'Queue is empty.';
  }
  if (action === 'autoplay') {
    player.autoplay = !player.autoplay;
    store.set(player.guildId, { autoplay: player.autoplay });
    return `Autoplay is ${player.autoplay ? 'ON' : 'OFF'}.`;
  }
  if (action === 'playlist') {
    const upcoming = player.queue.slice(0, 15).map((t, n) => `${n + 1}. **${clean(t.title)}**`).join('\n') || 'Queue empty.';
    const now = player.current ? `Now playing: **${clean(player.current.title)}**\n\n` : '';
    return {
      embeds: [new EmbedBuilder().setColor(accent2(player.guildId)).setTitle('🎶 Playlist').setDescription((now + upcoming).slice(0, 4000))]
    };
  }
  return 'Unknown action.';
}

// Returns the member's voice channel, or throws a readable message.
function voiceFor(ctx) {
  const voice = ctx.member?.voice?.channel;
  if (!voice) throw new Error('Join a voice channel first.');
  const allowed = voice.permissionsFor(ctx.guild.members.me);
  if (!allowed?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect, PermissionFlagsBits.Speak])) {
    throw new Error('I need View Channel, Connect and Speak permissions in that voice channel.');
  }
  return voice;
}

const ADMIN = new Set(['247', 'leave', 'setprefix', 'cleargifs', 'setchannel', 'removesetchannel',
  'defaultvolume', 'adddj', 'toggledj', 'announce']);
// Only these two accounts may touch the bot's own profile.
const OWNERS = new Set(['1532533783235137647', '1434471542187884565']);
const OWNER_ONLY = new Set(['setavatar', 'setbanner', 'setstatus', 'setnote']);
const HELP = commands.map(c => c.name);

// commands.js groups its entries under `── Section ──` comment markers in the
// same order as the exported array, so walking the source assigns every command
// to a module without duplicating the list here.
function helpModules() {
  const src = fs.readFileSync(path.join(__dirname, 'commands.js'), 'utf8');
  const body = src.slice(src.indexOf('module.exports'));
  const map = new Map();
  let section = 'General';
  for (const line of body.split('\n')) {
    const sec = line.match(/──\s*(.+?)\s*──/);
    if (sec) { section = sec[1].trim(); continue; }
    const m = line.match(/\bcommand\(\s*'([^']+)'/);
    if (m && !map.has(m[1])) map.set(m[1], section);
  }
  return map;
}

// Icons come from the bot's application emoji so they render in every guild.
// The two without a close match in the pack stay unicode.
const MODULE_ICON = {
  Playback: ICON.nowplaying,
  Filters: ICON.up,
  'Saved playlists': ICON.queue,
  Favorites: ICON.favorite,
  'Server-global playlists': ICON.replay,
  DJ: ICON.shuffle,
  'Server settings': ICON.search,
  'Info & meta': ICON.lyrics,
  'GIF management': ICON.play,
  'Owner only: bot profile': ICON.play,
};

const MODULE_DESC = {
  Playback: 'Play, pause, skip and queue tracks with 24/7 voice',
  Filters: 'Audio effects: 8D, bassboost, nightcore, karaoke and more',
  'Saved playlists': 'Build and play your own personal playlists',
  Favorites: 'One-tap access to your favourite tracks',
  'Server-global playlists': 'Shared playlists the whole server can play',
  DJ: 'Restrict player control to the DJ role',
  'Server settings': 'Panel channel, colours, language and prefix',
  'Info & meta': 'Invite, support, vote and server profile',
  'GIF management': 'Swap the player GIFs for your own',
  'Owner only: bot profile': 'Avatar, banner, status and note bubble',
};

const helpFooter = c => ({
  text: `Powered By ${c.user.username} Development™`,
  iconURL: c.user.displayAvatarURL({ dynamic: true }),
});

// Modules in first-appearance order, skipping any with no commands (the GIF
// section marker sits directly above the owner block).
function helpSections() {
  const map = helpModules();
  const order = [];
  for (const sec of map.values()) if (!order.includes(sec)) order.push(sec);
  return order.filter(sec => [...map.values()].includes(sec) && commands.some(c => map.get(c.name) === sec));
}

function helpHome() {
  const avatar = client.user.displayAvatarURL({ dynamic: true });
  const map = helpModules();
  const list = helpSections().map(sec => {
    const n = commands.filter(c => map.get(c.name) === sec).length;
    return `${MODULE_ICON[sec] || '•'} » **${sec}** \`[${n}]\``;
  }).join('\n');
  return new EmbedBuilder()
    .setColor(accent())
    .setAuthor({ name: `Hey , I'm ${client.user.username}™`, iconURL: avatar })
    .setDescription(
      `A high-fidelity music player built for 24/7 playback.\n\n` +
      `• **My Prefix is** \`${DEFAULT_PREFIX}\`\n` +
      `• **Total Commands:** \`${commands.length}\`\n` +
      `• **Use** \`/play\` **to get started!**\n\n` +
      `**System Architecture & Modules**\n` +
      `${list}\n\n` +
      `-# 💡 *Select a module from the menu below to explore detailed command usage.*`
    )
    .setThumbnail(avatar)
    .setFooter(helpFooter(client));
}

function helpModule(section) {
  const avatar = client.user.displayAvatarURL({ dynamic: true });
  const map = helpModules();
  const cmds = commands.filter(c => map.get(c.name) === section);
  const lines = cmds.map(c => `• \`/${c.name}\` ─ *${c.description}*`).join('\n') || 'No commands available';
  return new EmbedBuilder()
    .setColor(accent())
    .setAuthor({ name: `${client.user.username} ─ ${section} Module`, iconURL: avatar })
    .setDescription(
      `### ${MODULE_ICON[section] || '•'} ${section} Operations (${cmds.length})\n` +
      `> *${MODULE_DESC[section] || 'Module commands'}*\n\n` +
      `${lines}\n\n` +
      `-# Type \`/help <command>\` for detailed parameter usage.`
    )
    .setFooter(helpFooter(client));
}

function helpAll() {
  const names = commands.map(c => `\`/${c.name}\``).sort().join('  ');
  return new EmbedBuilder()
    .setColor(accent())
    .setTitle(`📜 All Commands (${commands.length})`)
    .setDescription(names)
    .setFooter(helpFooter(client));
}

function helpComponents() {
  const menu = new StringSelectMenuBuilder()
    .setCustomId('help_select_module')
    .setPlaceholder('❯ Select Module of Your Desire...')
    .addOptions([
      { label: 'Home / Overview', value: 'home', description: 'Return to the main overview page', emoji: '🏠' },
      ...helpSections().map(sec => ({
        label: sec,
        value: sec,
        description: (MODULE_DESC[sec] || 'View commands').slice(0, 50),
        emoji: emojiOf(MODULE_ICON[sec]) || MODULE_ICON[sec] || '🎵',
      })),
    ]);
  return [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('help_home_btn').setLabel('Home').setStyle(ButtonStyle.Secondary).setEmoji('🏠'),
      new ButtonBuilder().setCustomId('help_all_cmds_btn').setLabel('All Commands').setStyle(ButtonStyle.Secondary).setEmoji('📜')
    ),
    new ActionRowBuilder().addComponents(menu),
  ];
}
const FILTERS = new Set(['8d', 'bassboost', 'bass', 'chipmunk', 'treblebass', 'karaoke', 'slowmo', 'pop',
  'equalizer', 'nightcore', 'speed', 'radio', 'soft', 'earrape', 'clearfilter']);
const NODE_REQUIRED = new Set(['play', 'firstplay', 'spotify', 'join', '247',
  'pl-play', 'pl-playshuffle', 'fv-play', 'gb-play', 'gb-playshuffle']);
const DJ_CONTROL = new Set(['play', 'firstplay', 'spotify', 'pause', 'resume', 'skip', 'previous', 'stop',
  'clearqueue', 'clear', 'remove', 'seek', 'skipto', 'forward', 'backward', 'volume', 'loop', 'shuffle',
  'pl-play', 'pl-playshuffle', 'fv-play', 'gb-play', 'gb-playshuffle', ...FILTERS]);

// DJ mode: only the DJ role (or Manage Server) may touch the player.
function djAllowed(ctx) {
  if (!DJ_CONTROL.has(ctx.name)) return true;
  const settings = store.get(ctx.guildId);
  if (!settings.djEnabled || !settings.djRole) return true;
  if (ctx.member?.permissions?.has(PermissionFlagsBits.ManageGuild)) return true;
  return Boolean(ctx.member?.roles?.cache?.has(settings.djRole));
}

function parseColor(value, field) {
  const match = String(value || '').trim().match(/^#?([0-9a-f]{6})$/i);
  if (!match) throw new Error(`Give a 6-digit hex color for ${field}, like #5865F2.`);
  return parseInt(match[1], 16);
}

function listEmbed(title, names, guildId) {
  const desc = names.length
    ? names.map((n, i) => `${i + 1}. **${clean(n)}**`).join('\n').slice(0, 3900)
    : 'Nothing here yet.';
  return { embeds: [new EmbedBuilder().setColor(accent2(guildId)).setTitle(title).setDescription(desc)] };
}

// Enqueues every stored track (playlists/favorites/global) and starts playback.
async function playTrackList(ctx, player, tracks, shuffle = false) {
  if (!tracks?.length) throw new Error('That playlist is empty.');
  const voice = voiceFor(ctx);
  await ctx.defer();
  player.textChannel = ctx.channel;
  await player.connect(voice, ctx.channel.id);
  let list = tracks.map(t => ({
    ...t,
    userData: { ...(t.userData || {}), requesterName: ctx.user.username, requesterId: ctx.user.id }
  }));
  if (shuffle) list = [...list].sort(() => Math.random() - 0.5);
  for (const track of list) await player.lavalinkPlayer.queue.add(track);
  if (!player.lavalinkPlayer.playing && !player.lavalinkPlayer.paused) await player.lavalinkPlayer.play();
  player.onUpdate(player);
  return `Added ${list.length} tracks from the playlist.`;
}

// One handler for slash commands and prefix commands.
async function run(ctx) {
  const { name, guildId } = ctx;
  if (ADMIN.has(name) && !ctx.member.permissions.has(PermissionFlagsBits.ManageGuild)) {
    return ctx.reply('You need the Manage Server permission for that.');
  }
  if (OWNER_ONLY.has(name) && !OWNERS.has(ctx.user?.id)) {
    return ctx.reply('Only owners can use the commands.');
  }
  if (!djAllowed(ctx)) return ctx.reply('Only the DJ role can control the player right now.');
  if (NODE_REQUIRED.has(name) && !client.lavalink.useable) {
    return ctx.reply('The music node is offline. Check the Lavalink host settings, then try again.');
  }
  const player = getPlayer(guildId);
  if (FILTERS.has(name)) return ctx.reply(await filters.apply(player, name));
  const prefix = store.get(guildId).prefix || DEFAULT_PREFIX;
  switch (name) {
    case 'help': {
      const msg = await ctx.reply({ embeds: [helpHome()], components: helpComponents() }, true);
      if (!msg?.createMessageComponentCollector) return msg;
      const collector = msg.createMessageComponentCollector({
        filter: i => i.user.id === ctx.user.id,
        time: 86400000,
      });
      collector.on('collect', async i => {
        try {
          if (i.customId === 'help_home_btn') {
            await i.update({ embeds: [helpHome()], components: helpComponents() });
          } else if (i.customId === 'help_all_cmds_btn') {
            await i.update({ embeds: [helpAll()], components: helpComponents() });
          } else if (i.customId === 'help_select_module') {
            const picked = i.values[0];
            await i.update({
              embeds: [picked === 'home' ? helpHome() : helpModule(picked)],
              components: helpComponents(),
            });
          }
        } catch (err) {
          console.error('[help] component failed:', err.message);
        }
      });
      return msg;
    }
    case 'ping':
      return ctx.reply(`🏓 Pong! Gateway: ${client.ws.ping < 0 ? 'measuring' : `${Math.round(client.ws.ping)} ms`} • Response: ${Date.now() - ctx.createdTimestamp} ms`);
    case 'play': case 'spotify': {
      const voice = voiceFor(ctx);
      if (!ctx.query) return ctx.reply('Type a song name or link.');
      await ctx.defer();
      // Set the text channel BEFORE connecting: connect() fires onUpdate, and
      // updatePanel silently no-ops when it has no channel to post to.
      player.textChannel = ctx.channel;
      await player.connect(voice, ctx.channel.id);
      const track = await media.getTrack(ctx.query, ctx.user, player.lavalinkPlayer);
      const waiting = Boolean(player.current);
      await player.enqueue(track);
      const position = player.queue.length || 1;
      const line = `🎵 **Song Added to Queue #${position}**\n[${clean(track.info.title)}](${track.info.uri || ''}) \`${friendlyDuration(track.info.duration / 1000)}\``;
      return ctx.reply(waiting ? line : `🎵 **Now playing**\n[${clean(track.info.title)}](${track.info.uri || ''}) \`${friendlyDuration(track.info.duration / 1000)}\``, true);
    }
    case 'firstplay': {
      const voice = voiceFor(ctx);
      if (!ctx.query) return ctx.reply('Type a song name or link.');
      await ctx.defer();
      player.textChannel = ctx.channel;
      await player.connect(voice, ctx.channel.id);
      const track = await media.getTrack(ctx.query, ctx.user, player.lavalinkPlayer);
      const title = `[${clean(track.info.title)}](${track.info.uri || ''}) \`${friendlyDuration(track.info.duration / 1000)}\``;
      if (player.lavalinkPlayer?.queue?.current) {
        await player.lavalinkPlayer.queue.add(track, 0);
        player.onUpdate(player);
        return ctx.reply(`⏩ **Playing next**\n${title}`, true);
      }
      await player.enqueue(track);
      return ctx.reply(`🎵 **Now playing**\n${title}`, true);
    }
    case 'join': {
      const voice = voiceFor(ctx);
      await ctx.defer();
      player.textChannel = ctx.channel;
      await player.connect(voice, ctx.channel.id);
      if (store.get(guildId).stay) store.set(guildId, { stay: voice.id });
      return ctx.reply(`Joined **${voice.name}**.`, true);
    }
    case '247': {
      if (store.get(guildId).stay) {
        store.set(guildId, { stay: null });
        return ctx.reply('24/7 mode is OFF.');
      }
      const voice = voiceFor(ctx);
      await ctx.defer();
      player.textChannel = ctx.channel;
      await player.connect(voice, ctx.channel.id);
      store.set(guildId, { stay: voice.id });
      return ctx.reply(`24/7 mode is ON in **${voice.name}**.`, true);
    }
    case 'leave': {
      store.set(guildId, { stay: null });
      await player.destroy();
      updatePanel(player);
      return ctx.reply('Left the voice channel. 24/7 is OFF.');
    }
    case 'autoplay':
      player.autoplay = !player.autoplay;
      store.set(guildId, { autoplay: player.autoplay });
      return ctx.reply(`Autoplay is ${player.autoplay ? 'ON' : 'OFF'}.`);
    // ── Owner only: bot profile ─────────────────────────────
    case 'setavatar': {
      const source = ctx.attachment?.url || ctx.opts?.url || ctx.query;
      if (!source) throw new Error('Attach an image or give an image URL.');
      await client.user.setAvatar(source);
      return ctx.reply('Avatar updated.');
    }
    case 'setbanner': {
      const source = ctx.attachment?.url || ctx.opts?.url || ctx.query;
      if (!source) throw new Error('Attach an image or give an image URL.');
      await client.user.setBanner(source);
      return ctx.reply('Profile background updated.');
    }
    case 'setstatus': {
      const state = String(ctx.opts?.state || ctx.query || '').toLowerCase();
      if (!['online', 'idle', 'dnd', 'invisible'].includes(state)) {
        throw new Error('Use online, idle, dnd or invisible.');
      }
      profile.status = state;
      await applyPresence();
      return ctx.reply(`Status set to **${state}**.`);
    }
    case 'setnote': {
      const isSlash = Boolean(ctx.opts);
      let text = String(isSlash ? (ctx.opts.text || '') : (ctx.query || '')).trim();
      let emoji = String(isSlash ? (ctx.opts.emoji || '') : '').trim();
      if (!text && !emoji) {
        profile.note = null;
        profile.noteEmoji = '';
        await applyPresence();
        return ctx.reply('Note cleared.');
      }
      // Custom emoji come through as <a:name:id>, which a custom status can't
      // render — resolve them before they reach the presence payload.
      const rt = resolveCustomEmoji(text);
      const re = resolveCustomEmoji(emoji);
      text = rt.text;
      emoji = re.text;
      const dropped = [...rt.dropped, ...re.dropped];
      if (!text && !emoji) {
        profile.note = null;
        profile.noteEmoji = '';
        await applyPresence();
        return ctx.reply('Note cleared — that emoji has no unicode equivalent.');
      }
      if (!emoji) {
        // Split a leading emoji off so it renders as the bubble's icon.
        const m = text.match(/^(\p{Extended_Pictographic}(?:\uFE0F|\u200D\p{Extended_Pictographic})*)\s*/u);
        if (m) { emoji = m[1]; text = text.slice(m[0].length).trim(); }
      }
      profile.note = text || emoji;
      profile.noteEmoji = text ? emoji : '';
      await applyPresence();
      const shown = [profile.noteEmoji, profile.note].filter(Boolean).join(' ');
      return ctx.reply(dropped.length
        ? `Note set to **${shown}**. No unicode equivalent for: ${dropped.map(d => `:${d}:`).join(', ')}`
        : `Note set to **${shown}**.`);
    }
    case 'setprefix': {
      const value = ctx.query;
      if (!value || value.length > 5 || /\s|`|@/.test(value)) return ctx.reply('Use 1-5 characters: no spaces, @ or backticks.');
      store.set(guildId, { prefix: value });
      return ctx.reply(`Prefix is now \`${value}\``);
    }
    case 'cleargifs':
      images.clearGifs(guildId);
      player.gif = null;
      return ctx.reply('Using the built-in GIFs again.');
    case 'volume': {
      const percent = Number(ctx.query);
      if (!ctx.query || !Number.isInteger(percent) || percent < 0 || percent > 100) return ctx.reply('Volume must be a number from 0 to 100.');
      return ctx.reply(`Volume: ${await player.setVolume(percent)}%`);
    }
    case 'queue': {
      const upcoming = player.queue.slice(0, 15).map((t, n) => `${n + 1}. **${clean(t.title)}**`).join('\n') || 'Queue empty.';
      const now = player.current ? `Now playing: **${clean(player.current.title)}**\n\n` : '';
      return ctx.send({ embeds: [new EmbedBuilder().setColor(accent2(guildId)).setTitle('🎶 Playlist').setDescription((now + upcoming).slice(0, 4000))] });
    }
    case 'shuffle': {
      const size = await player.shuffle();
      if (!size) return ctx.reply('Queue is empty.');
      return ctx.reply(`Shuffled ${size} upcoming tracks.`);
    }
    case 'remove': {
      const position = Number(ctx.query);
      if (!ctx.query || !Number.isInteger(position) || position < 1) return ctx.reply('Give the queue position from `queue`, e.g. `/remove 2`.');
      const title = await player.removeAt(position);
      return ctx.reply(`Removed **${clean(title)}** from the queue.`);
    }
    case 'clear': case 'clearqueue': {
      const size = await player.clearQueue();
      return ctx.reply(size ? `Cleared ${size} upcoming tracks.` : 'Queue is already empty.');
    }
    case 'seek': {
      const value = String(ctx.query || '').trim();
      const parts = value.split(':').map(Number);
      const seconds = parts.length === 2 && parts.every(Number.isFinite)
        ? parts[0] * 60 + parts[1]
        : Number(value);
      if (!value || !Number.isFinite(seconds)) return ctx.reply('Give a time like `90` or `1:30`.');
      await player.seek(seconds);
      return ctx.reply(`Seeked to ${formatDuration(seconds)}.`);
    }
    case 'previous': {
      const hist = player.history;
      const prev = hist[hist.length - 2] || hist[hist.length - 1];
      if (!prev) return ctx.reply('No previous song found.');
      if (!player.lavalinkPlayer) return ctx.reply('Join a voice channel first.');
      await ctx.defer();
      const track = await media.getTrack(prev.url || prev.title, ctx.user, player.lavalinkPlayer);
      if (player.lavalinkPlayer.queue.current) {
        await player.lavalinkPlayer.queue.add(track, 0);
        await player.skip();
      } else {
        await player.enqueue(track);
      }
      return ctx.reply(`⏮️ Playing **${clean(track.info.title)}**`, true);
    }
    case 'skipto': {
      const pos = Number(ctx.query);
      const tracks = player.lavalinkPlayer?.queue?.tracks || [];
      if (!Number.isInteger(pos) || pos < 1 || pos > tracks.length) {
        return ctx.reply(`Pick a position between 1 and ${tracks.length || 1}.`);
      }
      if (pos > 1) await player.lavalinkPlayer.queue.splice(0, pos - 1);
      const ok = await player.skip();
      return ctx.reply(ok ? `Jumped to position ${pos}.` : 'Nothing is playing.', true);
    }
    case 'forward': case 'backward': {
      const lava = player.lavalinkPlayer;
      if (!lava?.queue?.current) return ctx.reply('Nothing is playing.');
      const delta = (name === 'forward' ? 10 : -10) * 1000;
      const target = Math.max(0, Math.min(Number(lava.queue.current.info.duration) || 0, (lava.position || 0) + delta));
      await player.seek(target / 1000);
      return ctx.reply(`${name === 'forward' ? 'Forwarded' : 'Went back'} 10 seconds.`, true);
    }
    case 'lyrics': {
      if (!player.current) return ctx.reply('Nothing is playing.');
      await ctx.defer();
      const t = player.current;
      let data = null;
      try {
        const res = await fetch(`https://lrclib.net/api/get?track_name=${encodeURIComponent(t.title)}&artist_name=${encodeURIComponent(t.artist)}`);
        if (res.ok) data = await res.json();
      } catch {}
      if (!data) {
        try {
          const res = await fetch(`https://lrclib.net/api/search?q=${encodeURIComponent(`${t.title} ${t.artist}`)}&limit=1`);
          if (res.ok) data = (await res.json())[0] || null;
        } catch {}
      }
      const lyrics = data?.syncedLyrics || data?.plainLyrics;
      if (!lyrics) return ctx.reply('No lyrics found for this song.');
      return ctx.reply(`**${clean(t.title)}** — ${clean(t.artist)}\n\n${lyrics}`.slice(0, 1900));
    }
    case 'announce': {
      const on = !store.get(guildId).announce;
      store.set(guildId, { announce: on });
      player.panelSong = undefined;
      return ctx.reply(`Auto-reposting the music panel is ${on ? 'ON' : 'OFF'}.`);
    }
    case 'defaultvolume': {
      const percent = Number(ctx.query);
      if (!ctx.query || !Number.isInteger(percent) || percent < 0 || percent > 100) {
        return ctx.reply('Volume must be a number from 0 to 100.');
      }
      store.set(guildId, { defaultVolume: percent });
      player._volume = percent;
      if (player.lavalinkPlayer) await player.setVolume(percent);
      return ctx.reply(`Default volume set to ${percent}%.`);
    }
    case 'setchannel': {
      const target = ctx.query
        ? await client.channels.fetch(String(ctx.query).replace(/[<#>]/g, '')).catch(() => null)
        : ctx.channel;
      if (!target?.isTextBased?.()) return ctx.reply('Pick a text channel.');
      store.set(guildId, { channel: target.id });
      return ctx.reply(`Music panel will now post in ${target}.`);
    }
    case 'removesetchannel':
      store.set(guildId, { channel: null });
      return ctx.reply('Default panel channel removed.');
    case 'emojicolor': case 'embedcolor': {
      const hex = parseColor(ctx.query, name);
      store.set(guildId, { [name === 'embedcolor' ? 'embedColor' : 'emojiColor']: hex });
      return ctx.reply(`${name === 'embedcolor' ? 'Embed' : 'Emoji'} color set to \`#${hex.toString(16).padStart(6, '0')}\`.`);
    }
    case 'language': {
      const code = String(ctx.query || '').toLowerCase().trim();
      if (!/^[a-z]{2,5}(-[a-z]{2,5})?$/.test(code)) return ctx.reply('Give a code like `en`, `hi`, `es`.');
      store.set(guildId, { language: code });
      const ack = {
        en: 'Language set to English.', hi: 'भाषा बदल दी गई।', es: 'Idioma cambiado.',
        fr: 'Langue modifiée.', de: 'Sprache geändert.', ja: '言語を変更しました。',
        pt: 'Idioma alterado.', ru: 'Язык изменён.', ko: '언어가 변경되었습니다.', zh: '语言已更改。'
      }[code] || `Language set to \`${code}\`.`;
      return ctx.reply(ack);
    }
    case 'adddj': {
      const roleId = String(ctx.query || '').replace(/[<@&>]/g, '');
      if (!/^\d{15,21}$/.test(roleId)) return ctx.reply('Mention a role: `/adddj @DJ`.');
      store.set(guildId, { djRole: roleId, djEnabled: true });
      return ctx.reply(`DJ role set to <@&${roleId}>. DJ mode is ON.`);
    }
    case 'toggledj': {
      const on = !store.get(guildId).djEnabled;
      store.set(guildId, { djEnabled: on });
      return ctx.reply(`DJ mode is ${on ? 'ON' : 'OFF'}.`);
    }
    case 'server-profile': {
      const g = ctx.guild;
      const embed = new EmbedBuilder().setColor(accent(guildId)).setTitle(g.name)
        .setThumbnail(g.iconURL({ size: 256 }))
        .addFields(
          { name: '👑 Owner', value: `<@${g.ownerId}>`, inline: true },
          { name: '👥 Members', value: String(g.memberCount), inline: true },
          { name: '💬 Channels', value: String(g.channels.cache.size), inline: true },
          { name: '📅 Created', value: `<t:${Math.floor(g.createdTimestamp / 1000)}:R>`, inline: true },
          { name: '💎 Boosts', value: String(g.premiumSubscriptionCount || 0), inline: true },
          { name: '🆔 ID', value: g.id, inline: true }
        );
      return ctx.send({ embeds: [embed] });
    }
    case 'invite':
      return ctx.reply(`Invite me:\nhttps://discord.com/oauth2/authorize?client_id=${client.user.id}&permissions=3229696&scope=bot%20applications.commands`);
    case 'support':
      return ctx.reply(process.env.SUPPORT_URL
        ? `Support server: ${process.env.SUPPORT_URL}`
        : 'No support link is set yet. Add SUPPORT_URL to show one.');
    case 'vote':
      return ctx.reply(`Vote for me here:\nhttps://top.gg/bot/${client.user.id}/vote`);
    case 'checkvote': {
      const token = process.env.TOPGG_TOKEN;
      if (!token) return ctx.reply('Vote checking needs a TOPGG_TOKEN setting.');
      await ctx.defer();
      const res = await fetch(`https://top.gg/api/bots/${client.user.id}/check?userId=${ctx.user.id}`, { headers: { Authorization: token } });
      if (!res.ok) throw new Error(`top.gg answered ${res.status}`);
      const data = await res.json();
      return ctx.reply(data.voted ? 'You have voted. Thank you!' : 'You have not voted yet.');
    }
    // ── Saved playlists ──
    case 'pl-create':
      return ctx.reply(`Playlist **${playlists.saved.create(guildId, ctx.user.id, ctx.query)}** created.`);
    case 'pl-delete':
      return ctx.reply(`Deleted **${playlists.saved.remove(guildId, ctx.user.id, ctx.query)}**.`);
    case 'pl-list':
      return ctx.send(listEmbed('📚 Your playlists', playlists.saved.names(guildId, ctx.user.id), guildId));
    case 'pl-info': {
      const list = playlists.saved.get(guildId, ctx.user.id, ctx.query);
      if (!list) throw new Error(`You have no playlist called **${ctx.query}**.`);
      const body = list.slice(0, 15).map((t, i) => `${i + 1}. **${clean(t.info?.title || 'Track')}**`).join('\n');
      const more = list.length > 15 ? `\n...and ${list.length - 15} more` : '';
      return ctx.send({ embeds: [new EmbedBuilder().setColor(accent2(guildId))
        .setTitle(`📄 ${ctx.query} — ${list.length} tracks`)
        .setDescription(((body || 'Empty playlist.') + more).slice(0, 3900))] });
    }
    case 'pl-play':
      return ctx.reply(await playTrackList(ctx, player, playlists.saved.get(guildId, ctx.user.id, ctx.query)));
    case 'pl-playshuffle':
      return ctx.reply(await playTrackList(ctx, player, playlists.saved.get(guildId, ctx.user.id, ctx.query), true));
    case 'pl-savecurrent': {
      const current = player.lavalinkPlayer?.queue?.current;
      if (!current) return ctx.reply('Nothing is playing.');
      const total = playlists.saved.add(guildId, ctx.user.id, ctx.query, [current]);
      return ctx.reply(`Saved **${clean(current.info.title)}** → **${ctx.query}** (${total} tracks).`);
    }
    case 'pl-savequeue': {
      const tracks = [player.lavalinkPlayer?.queue?.current, ...(player.lavalinkPlayer?.queue?.tracks || [])].filter(Boolean);
      if (!tracks.length) return ctx.reply('Nothing is playing.');
      const total = playlists.saved.add(guildId, ctx.user.id, ctx.query, tracks);
      return ctx.reply(`Saved ${tracks.length} tracks → **${ctx.query}** (${total} total).`);
    }
    case 'pl-removetrack': {
      const parts = String(ctx.query || '').trim().split(/\s+/);
      const listName = ctx.opts?.name ?? parts[0];
      const pos = Number(ctx.opts?.position ?? parts[1]);
      const res = playlists.saved.removeAt(guildId, ctx.user.id, listName, pos);
      return ctx.reply(`Removed **${clean(res.title)}** from **${res.name}** (${res.total} left).`);
    }
    case 'pl-removedupe': {
      const res = playlists.saved.dedupe(guildId, ctx.user.id, ctx.query);
      return ctx.reply(`Removed ${res.removed} duplicates from **${res.name}** (${res.total} left).`);
    }
    // ── Favorites ──
    case 'fv-create':
      playlists.favorite.create(guildId, ctx.user.id);
      return ctx.reply('Favorite playlist created. Use `/fv-save` to add songs.');
    case 'fv-delete':
      playlists.favorite.remove(guildId, ctx.user.id);
      return ctx.reply('Favorite playlist deleted.');
    case 'fv-info': {
      const list = playlists.favorite.get(guildId, ctx.user.id);
      if (!list) throw new Error('You have no favorite playlist yet. Use `/fv-create`.');
      const body = list.slice(0, 15).map((t, i) => `${i + 1}. **${clean(t.info?.title || 'Track')}**`).join('\n');
      const more = list.length > 15 ? `\n...and ${list.length - 15} more` : '';
      return ctx.send({ embeds: [new EmbedBuilder().setColor(accent2(guildId))
        .setTitle(`❤️ Favorites — ${list.length} tracks`)
        .setDescription(((body || 'Empty playlist.') + more).slice(0, 3900))] });
    }
    case 'fv-play':
      return ctx.reply(await playTrackList(ctx, player, playlists.favorite.get(guildId, ctx.user.id)));
    case 'fv-save': {
      const current = player.lavalinkPlayer?.queue?.current;
      if (!current) return ctx.reply('Nothing is playing.');
      const total = playlists.favorite.add(guildId, ctx.user.id, [current]);
      return ctx.reply(`Saved **${clean(current.info.title)}** to favorites (${total}).`);
    }
    case 'fv-removeduplicate': {
      const res = playlists.favorite.dedupe(guildId, ctx.user.id);
      return ctx.reply(`Removed ${res.removed} duplicates from favorites (${res.total} left).`);
    }
    // ── Server-global playlists ──
    case 'gb-create':
      return ctx.reply(`Global playlist **${playlists.global.create(guildId, ctx.query)}** created.`);
    case 'gb-delete':
      return ctx.reply(`Deleted **${playlists.global.remove(guildId, ctx.query)}**.`);
    case 'gb-all':
      return ctx.send(listEmbed('🌐 Global playlists', playlists.global.names(guildId), guildId));
    case 'gb-save': {
      const tracks = [player.lavalinkPlayer?.queue?.current, ...(player.lavalinkPlayer?.queue?.tracks || [])].filter(Boolean);
      if (!tracks.length) return ctx.reply('Nothing is playing.');
      const total = playlists.global.add(guildId, ctx.query, tracks);
      return ctx.reply(`Saved ${tracks.length} tracks → **${ctx.query}** (${total} total).`);
    }
    case 'gb-play':
      return ctx.reply(await playTrackList(ctx, player, playlists.global.get(guildId, ctx.query)));
    case 'gb-playshuffle':
      return ctx.reply(await playTrackList(ctx, player, playlists.global.get(guildId, ctx.query), true));
    case 'nowplaying':
      return ctx.send(playerMessage(player, player.current ? 'Now playing' : 'Nothing playing'));
    case 'pause': case 'resume': case 'skip': case 'stop': case 'loop':
      return ctx.reply(await control(player, name));
  }
}

function slashContext(i) {
  const option = i.options.data[0];
  const reply = (content, isPublic) => {
    const payload = (content && typeof content === 'object')
      ? { ...content, allowedMentions: { parse: [] } }
      : { content, allowedMentions: { parse: [] } };
    if (i.deferred || i.replied) return i.editReply(payload);
    return i.reply(isPublic ? payload : { ...payload, flags: PRIVATE });
  };
  return {
    name: i.commandName, guildId: i.guildId, guild: i.guild, member: i.member, channel: i.channel, user: i.user,
    createdTimestamp: i.createdTimestamp,
    query: option && !option.attachment ? String(option.value).trim() : '',
    opts: Object.fromEntries(i.options.data.filter(o => !o.attachment && o.value !== undefined).map(o => [o.name, String(o.value)])),
    attachment: i.options.data.find(o => o.attachment)?.attachment,
    reply,
    send: payload => i.reply(payload),
    defer: () => i.deferReply()
  };
}

const ALIASES = { p: 'play', np: 'nowplaying', q: 'queue', s: 'skip', vol: 'volume', dc: 'leave', rm: 'remove', sh: 'shuffle' };

async function onMessage(message) {
  if (!message.inGuild() || message.author.bot || !message.content) return;
  const prefix = store.get(message.guildId).prefix || DEFAULT_PREFIX;
  const mention = message.content.match(new RegExp(`^<@!?${client.user.id}>\\s*`));
  const used = mention?.[0] || (message.content.startsWith(prefix) ? prefix : null);
  if (used) {
    const [word = '', ...rest] = message.content.slice(used.length).trim().split(/\s+/);
    const name = ALIASES[word.toLowerCase()] || word.toLowerCase();
    if (HELP.includes(name) || name === 'help') return runMessage(message, name, rest.join(' '));
    if (!MUSIC_LINK.test(message.content)) return;
  }
  // A pasted song link plays with no command. <link>, ||link|| and `link` are ignored.
  const link = AUTO_LINK && message.content.replace(/<[^>]*>|\|\|[^|]*\|\||`[^`]*`/g, ' ').match(MUSIC_LINK)?.[0];
  if (!link) return;
  const voice = message.member?.voice?.channel;
  if (!voice) return;
  const busy = players.get(message.guildId)?.voiceChannelId;
  if (busy && busy !== voice.id) return;    // do not pull the bot away from other listeners
  return runMessage(message, 'play', link);
}

async function runMessage(message, name, query) {
  const reply = payload => (typeof payload === 'string'
    ? message.reply({ content: payload, allowedMentions: { parse: [] } })
    : message.reply(payload));
  try {
    await run({
      name, query, guildId: message.guildId, guild: message.guild, channel: message.channel, user: message.author,
      member: message.member || await message.guild.members.fetch(message.author.id),
      createdTimestamp: message.createdTimestamp,
      attachment: message.attachments.first(),
      opts: null,
      reply,
      send: payload => message.reply(payload),
      defer: () => message.channel.sendTyping?.().catch(() => {})
    });
  } catch (err) {
    console.error('[prefix] Failed:', err.message);
    await reply(`Action failed: ${err.message}`.slice(0, 1900)).catch(() => {});
  }
}

async function onInteraction(interaction) {
  if (!interaction.inGuild() || !(interaction.isChatInputCommand() || interaction.isButton())) return;
  // /help runs its own collector, so its components are not player controls.
  if (interaction.isButton() && interaction.customId.startsWith('help_')) return;
  try {
    if (interaction.isButton()) {
      const player = getPlayer(interaction.guildId);
      const action = interaction.customId.replace('m_', '');
      const label = actionLabel(action, player);
      if (label) player.lastAction = { label, by: interaction.user.username };
      const result = await control(player, action, interaction.user);
      // skip/loop/shuffle never repaint on their own, so refresh here to show
      // the new Recent Action line.
      if (label) updatePanel(player);
      const payload = typeof result === 'string' ? { flags: PRIVATE, content: result } : { ...result, flags: PRIVATE };
      await interaction.reply(payload);
    } else {
      const player = players.get(interaction.guildId);
      const label = player ? actionLabel(interaction.commandName, player) : null;
      if (label) player.lastAction = { label, by: interaction.user.username };
      await run(slashContext(interaction));
      if (label) updatePanel(player);
    }
  } catch (err) {
    console.error('[interaction] Failed:', err.message);
    const content = `Action failed: ${err.message || 'unknown error'}`.slice(0, 1900);
    if (interaction.deferred || interaction.replied) await interaction.editReply({ content }).catch(() => {});
    else await interaction.reply({ flags: PRIVATE, content }).catch(() => {});
  }
}

// Last session each node was connected with. A reconnect with the same session
// resumes cleanly; a new session lost every Lavalink-side player, so voice state
// and playback have to be rebuilt or the bot shows "playing" with no sound.
const nodeSessions = new Map();
let resyncInFlight = false;

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function resyncPlayersAfterNodeReconnect() {
  if (resyncInFlight) return;
  resyncInFlight = true;
  try {
    for (const guildPlayer of players.values()) {
      const lava = guildPlayer.lavalinkPlayer;
      const channelId = guildPlayer.voiceChannelId;
      if (!lava || !channelId || !lava.node?.connected) continue;
      const current = lava.queue.current || null;
      const wasPaused = Boolean(lava.paused);
      const position = Math.max(0, Math.floor(Number(lava.position) || 0));
      try {
        // Re-send the voice state. Discord answers with fresh voice state and
        // voice server updates, which lavalink-client forwards to the new session.
        await lava.connect();
        await delay(2000);
        if (current) {
          const duration = Number(current.info?.duration) || 0;
          const safePosition = duration > 0 ? Math.min(position, Math.max(0, duration - 1000)) : 0;
          await lava.play({
            clientTrack: current,
            position: safePosition,
            paused: wasPaused,
            volume: Number(lava.volume) || 100
          });
        } else if (lava.queue.tracks.length) {
          await lava.play({ paused: wasPaused });
        }
        if (guildPlayer.loop) await lava.setRepeatMode('track');
        try { await lava.filterManager?.applyPlayerFilters?.(); } catch {}
        console.log(`[stream:${guildPlayer.guildId}] Reconnected voice to the new Lavalink session${current ? ` and resumed: ${current.info?.title}` : ''}.`);
        guildPlayer.onUpdate(guildPlayer);
      } catch (err) {
        console.warn(`[stream:${guildPlayer.guildId}] Could not rebuild player after Lavalink reconnect: ${err.message}`);
      }
    }
  } finally {
    resyncInFlight = false;
  }
}

// Rejoins 24/7 channels after restarts, kicks or network drops.
async function keepConnected() {
  for (const guildId of store.ids()) {
    const channelId = store.get(guildId).stay;
    const player = getPlayer(guildId);
    if (!channelId || player.connected || !client.guilds.cache.has(guildId)) continue;
    try {
      const channel = await client.channels.fetch(channelId);
      await player.connect(channel, player.textChannel?.id);
    } catch (err) {
      console.warn(`[247:${guildId}] Could not rejoin: ${err.message}`);
    }
  }
}

async function createClient() {
  // Reading message text needs a switch in the Developer Portal. Logging in without it would crash.
  let canRead = false;
  try {
    const app = await new REST({ version: '10' }).setToken(TOKEN).get(Routes.currentApplication());
    canRead = Boolean(app.flags & ((1 << 18) | (1 << 19)));
  } catch (err) {
    console.warn('[startup] Could not check intents:', err.message);
  }
  if (!canRead) console.warn('[startup] Message Content Intent is OFF: prefix commands only work by mentioning the bot.');
  const intents = [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates, GatewayIntentBits.GuildMessages];
  if (canRead) intents.push(GatewayIntentBits.MessageContent);
  client = new Client({
    intents,
    presence: { status: PresenceUpdateStatus.Online, activities: [{ name: '/play', type: ActivityType.Listening }] }
  });
  client.lavalink = createLavalinkManager(client);
  client.on('raw', data => {
    if (data?.t === 'VOICE_SERVER_UPDATE' && data.d?.endpoint) lastVoiceEndpoint = data.d.endpoint;
    client.lavalink.sendRawData(data).catch(err => console.warn('[lavalink] Could not forward Discord voice data:', err.message));
  });
  client.lavalink.on('debug', (name, data) => {
    if (name === 'NoAudioDebug' || name === 'PlayerAutoReconnect' || name === 'FailedToConnectToNodes') {
      pushEvent(`debug:${name}`, { state: data?.state, layer: data?.functionLayer, message: data?.message });
      console.warn(`[noaudio] ${name}: ${data?.message}`);
    }
  });
  client.lavalink.nodeManager.on('connect', node => {
    console.log(`[lavalink] Connected to node "${node.id}".`);
    keepConnected().catch(err => console.warn('[247]', err.message));
    const previous = nodeSessions.get(node.id);
    const timer = setTimeout(() => {
      const current = node.sessionId;
      if (!previous || !current) return;
      if (current === previous) {
        console.log('[lavalink] Session resumed; players kept.');
        return;
      }
      delete node.options.sessionId;
      nodeSessions.delete(node.id);
      console.warn('[lavalink] New Lavalink session; rebuilding voice and playback for active players.');
      resyncPlayersAfterNodeReconnect().catch(err => console.warn('[lavalink] Player resync failed:', err.message));
    }, 1500);
    timer.unref?.();
  });
  client.lavalink.nodeManager.on('disconnect', (node, reason) => {
    console.warn(`[lavalink] Node "${node.id}" disconnected${reason?.code ? ` (code ${reason.code})` : ''}: ${reason?.reason || 'connection closed'}`);
    if (node.sessionId) {
      nodeSessions.set(node.id, node.sessionId);
      // Let lavalink-client's auto-reconnect ask Lavalink to resume this session.
      node.options.sessionId = node.sessionId;
    }
  });
  client.lavalink.nodeManager.on('reconnecting', node => {
    console.warn(`[lavalink] Reconnecting to node "${node.id}".`);
  });
  client.lavalink.nodeManager.on('error', (node, err) => {
    console.error(`[lavalink:${node.id}] Node error:`, err.message);
  });
  client.lavalink.on('trackStart', (lavaPlayer, track) => {
    pushEvent('trackStart', { guildId: lavaPlayer.guildId, title: track?.info?.title, source: track?.info?.sourceName });
    players.get(lavaPlayer.guildId)?.onTrackStart(track);
  });
  client.lavalink.on('trackEnd', (lavaPlayer, track) => {
    pushEvent('trackEnd', { guildId: lavaPlayer.guildId, title: track?.info?.title });
    players.get(lavaPlayer.guildId)?.onTrackEnd();
  });
  client.lavalink.on('trackError', (lavaPlayer, track, payload) => {
    pushEvent('trackError', { guildId: lavaPlayer.guildId, title: track?.info?.title, message: payload?.exception?.message || payload?.message });
    players.get(lavaPlayer.guildId)?.onTrackError(track, payload)
      .catch(err => console.warn(`[fallback:${lavaPlayer.guildId}] Could not recover track: ${err.message}`));
  });
  client.lavalink.on('playerUpdate', (oldPlayer, player) => {
    if (!player || (!player.playing && !player.paused)) return;
    const pos = Number(player.position ?? player.lastPosition ?? 0);
    console.log(`[stream:${player.guildId}] state=${player.playing ? 'playing' : 'paused'} pos=${pos}ms voice=${player.connected}`);
  });
  client.lavalink.on('trackStuck', (lavaPlayer, track, payload) => {
    const threshold = payload?.thresholdMs || 10000;
    pushEvent('trackStuck', { guildId: lavaPlayer.guildId, title: track?.info?.title, thresholdMs: threshold });
    // Non-stop rule: if the next song is already queued, drop the stalled track and
    // move on immediately rather than sitting through a recovery search.
    if (lavaPlayer.queue.tracks.length > 0) {
      console.warn(`[stream:${lavaPlayer.guildId}] Track stalled; skipping to next.`);
      lavaPlayer.skip(0, false).catch(() => {});
      return;
    }
    players.get(lavaPlayer.guildId)?.onTrackError(track, {
      message: `Track got stuck (no audio for ${Math.round(threshold / 1000)}s).`
    }).catch(err => console.warn(`[fallback:${lavaPlayer.guildId}] Could not recover stuck track: ${err.message}`));
  });
  client.lavalink.on('queueEnd', (lavaPlayer, track) => {
    pushEvent('queueEnd', { guildId: lavaPlayer.guildId, title: track?.info?.title });
    players.get(lavaPlayer.guildId)?.onQueueEnd(track)
      .catch(err => console.warn(`[autoplay:${lavaPlayer.guildId}]`, err.message));
  });

  // Record a player sample whenever its voice/connection/playback signature changes.
  // This pins down the exact moment voice is cleared or a connection flips.
  const lastSignature = new Map();
  setInterval(() => {
    for (const [guildId, gp] of players) {
      const lava = gp.lavalinkPlayer;
      if (!lava) continue;
      const sig = [
        lava.connected, lava.playing, lava.paused,
        lava.voice?.channelId || '', Boolean(lava.voice?.sessionId),
        Boolean(lava.voice?.token), lava.voice?.endpoint || ''
      ].join('|');
      if (lastSignature.get(guildId) === sig) continue;
      lastSignature.set(guildId, sig);
      pushEvent('state', {
        guildId,
        connected: Boolean(lava.connected),
        playing: Boolean(lava.playing),
        paused: Boolean(lava.paused),
        position: Number(lava.position ?? 0),
        voiceChannelId: lava.voiceChannelId || null,
        voice: lava.voice ? {
          channelId: lava.voice.channelId || null,
          sessionId: Boolean(lava.voice.sessionId),
          token: Boolean(lava.voice.token),
          endpoint: lava.voice.endpoint || null
        } : null
      });
    }
  }, 1000).unref?.();
  client.on(Events.InteractionCreate, onInteraction);
  client.on(Events.MessageCreate, onMessage);
  client.once(Events.ClientReady, onReady);
  client.on(Events.Error, err => console.error('[discord] Client error:', err.message));
}

async function onReady() {
  console.log(`✅ Logged in as ${client.user.tag}`);
  try {
    await applyPresence();
    const shown = (client.user.presence?.activities || []).map(a => `${a.type}:${a.name}`).join(', ');
    console.log(`[presence] applied -> ${shown || '(none)'}`);
  } catch (err) {
    console.error('[presence] could not apply:', err.message);
  }
  try {
    await client.lavalink.init(client.user);
  } catch (err) {
    console.error('[lavalink] Could not initialize the audio node:', err.message);
  }
  // The first presence frame can race READY and get dropped. Send it again once
  // the gateway has settled so the profile keeps "Listening to /play".
  setTimeout(() => {
    try {
      applyPresence();
      console.log('[presence] re-asserted after ready');
    } catch (err) {
      console.error('[presence] re-assert failed:', err.message);
    }
  }, 5000);
  if (!client.lavalink.useable) {
    console.error('[lavalink] No audio node is available. Check LAVALINK_HOST, LAVALINK_PORT, LAVALINK_PASSWORD and LAVALINK_SECURE.');
  }
  startNodeKeepalive();
  try {
    await client.application.commands.set(commands);
    console.log('[startup] Slash commands registered globally.');
  } catch (err) {
    console.error('[startup] Could not register global slash commands. Check the bot token and application command access:', err.message);
  }
  // Old deployments registered guild-level copies; they render as every command twice.
  const rest = new REST({ version: '10' }).setToken(TOKEN);
  for (const guild of client.guilds.cache.values()) {
    try {
      await rest.put(Routes.applicationGuildCommands(client.user.id, guild.id), { body: [] });
    } catch (err) {
      console.warn(`[startup] Could not clear guild commands for ${guild.name}:`, err.message);
    }
  }
  console.log('[startup] Stale guild command sets cleared.');
  await keepConnected();
  setInterval(() => keepConnected().catch(err => console.warn('[247]', err.message)), 30_000).unref();
}

process.on('unhandledRejection', err => console.error('[process] Unhandled rejection:', err?.stack || err));

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.once(sig, () => {
    healthServer.close();
    Promise.allSettled([...players.values()].map(player => player.destroy()))
      .finally(() => Promise.resolve(client?.destroy()).finally(() => process.exit(0)));
  });
}

(async () => {
  startBundledLavalink();
  await createClient();
  await client.login(TOKEN);
})().catch(err => {
  console.error('[startup] Failed:', err.message);
  process.exit(1);
});

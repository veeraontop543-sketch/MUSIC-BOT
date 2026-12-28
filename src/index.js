require('dotenv').config();
const {
  Client, GatewayIntentBits, PresenceUpdateStatus, Events, MessageFlags,
  PermissionFlagsBits, EmbedBuilder, ButtonBuilder, ButtonStyle, ActionRowBuilder,
  AttachmentBuilder, REST, Routes
} = require('discord.js');
const media = require('./media');
const { createHealthServer } = require('./healthServer');
const { createLavalinkManager } = require('./lavalink');
const { startNodeKeepalive } = require('./keepalive');
const { GuildPlayer } = require('./lavalinkPlayer');
const commands = require('./commands');
const store = require('./store');
const images = require('./images');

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

function formatDuration(sec) {
  if (!Number.isFinite(Number(sec)) || Number(sec) <= 0) return 'Live / Unknown';
  sec = Math.floor(Number(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

// Square brackets in a title would break the link.
const clean = text => String(text).replace(/\[/g, '(').replace(/\]/g, ')').slice(0, 200);

function embed(song, status, gifName, positionSec) {
  const e = new EmbedBuilder().setColor(0x5865F2).setTitle('MUSIC PANEL');
  if (song) {
    e.setDescription(`🔍 [${clean(song.title)}](${song.url})`);
    e.addFields(
      { name: '👤 Requested By', value: song.requesterId ? `<@${song.requesterId}>` : String(song.requester || 'Unknown'), inline: true },
      { name: '⏱️ Music Duration', value: friendlyDuration(song.duration), inline: true },
      { name: '🎧 Music Author', value: String(song.artist || 'Unknown').slice(0, 100), inline: true }
    );
    if (song.thumbnail) e.setThumbnail(song.thumbnail);
    if (status) e.setFooter({ text: status }).setTimestamp();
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

function buttons() {
  const button = (id, label, emoji, style = ButtonStyle.Secondary) =>
    new ButtonBuilder().setCustomId(id).setLabel(label).setEmoji(emoji).setStyle(style);
  return [
    new ActionRowBuilder().addComponents(
      button('m_down', 'Down', '🔉'),
      button('m_back', 'Back', '⏮️'),
      button('m_toggle', 'Pause', '⏸️', ButtonStyle.Primary),
      button('m_skip', 'Skip', '⏭️', ButtonStyle.Primary)
    ),
    new ActionRowBuilder().addComponents(
      button('m_up', 'Up', '🔊')
    ),
    new ActionRowBuilder().addComponents(
      button('m_shuffle', 'Shuffle', '🔀'),
      button('m_loop', 'Loop', '🔁'),
      button('m_stop', 'Stop', '⏹️', ButtonStyle.Danger)
    ),
    new ActionRowBuilder().addComponents(
      button('m_autoplay', 'AutoPlay', '▶️'),
      button('m_playlist', 'Playlist', '🎶')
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
  const positionSec = (player.lavalinkPlayer?.position || 0) / 1000;
  return {
    embeds: [embed(player.current, status, name, positionSec)],
    components: buttons(),
    files: name ? [new AttachmentBuilder(player.gif, { name })] : []
  };
}

// Creates or edits the player message. Updates run one at a time to avoid duplicates.
function updatePanel(player) {
  player.panelJob = (player.panelJob || Promise.resolve()).then(async () => {
    const channel = player.textChannel;
    if (!channel) return;
    const canAttach = channel.permissionsFor?.(client.user)?.has(PermissionFlagsBits.AttachFiles) ?? true;
    const payload = playerMessage(player, undefined, canAttach);
    if (player.panel?.channelId === channel.id) {
      try { await player.panel.edit({ ...payload, attachments: [] }); return; } catch { player.panel = null; }
    }
    player.panel = await channel.send(payload);
  }).catch(err => console.warn('[panel] Could not update the player message:', err.message));
  return player.panelJob;
}

function getPlayer(guildId) {
  if (!players.has(guildId)) {
    const player = new GuildPlayer(guildId, client.lavalink, {
      onUpdate: updatePanel,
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
    players.set(guildId, player);
  }
  return players.get(guildId);
}

// Shared by slash commands and buttons. Returns the reply text, or a payload object.
async function control(player, action) {
  if (action === 'pause') return await player.pause() ? 'Paused.' : 'Nothing is playing.';
  if (action === 'toggle') {
    if (await player.pause()) return 'Paused.';
    if (await player.resume()) return 'Resumed.';
    return 'Nothing is playing.';
  }
  if (action === 'resume') return await player.resume() ? 'Resumed.' : 'Nothing is paused.';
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
      embeds: [new EmbedBuilder().setColor(0x5865F2).setTitle('🎶 Playlist').setDescription((now + upcoming).slice(0, 4000))]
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

const ADMIN = new Set(['247', 'leave', 'setprefix', 'serveravatar', 'serverbanner', 'resetprofile', 'addgif', 'cleargifs']);
const HELP = ['play', 'pause', 'resume', 'skip', 'stop', 'queue', 'shuffle', 'remove', 'clear', 'seek', 'volume', 'nowplaying', 'loop', 'ping', 'join', 'leave',
  '247', 'autoplay', 'setprefix', 'serveravatar', 'serverbanner', 'resetprofile', 'addgif', 'cleargifs'];

// One handler for slash commands and prefix commands.
async function run(ctx) {
  const { name, guildId } = ctx;
  if (ADMIN.has(name) && !ctx.member.permissions.has(PermissionFlagsBits.ManageGuild)) {
    return ctx.reply('You need the Manage Server permission for that.');
  }
  if (['play', 'join', '247'].includes(name) && !client.lavalink.useable) {
    return ctx.reply('The music node is offline. Check the Lavalink host settings, then try again.');
  }
  const player = getPlayer(guildId);
  const prefix = store.get(guildId).prefix || DEFAULT_PREFIX;
  switch (name) {
    case 'help':
      return ctx.reply(`Slash or \`${prefix}\` commands: ${HELP.map(c => `\`${c}\``).join(' ')}`);
    case 'ping':
      return ctx.reply(`🏓 Pong! Gateway: ${client.ws.ping < 0 ? 'measuring' : `${Math.round(client.ws.ping)} ms`} • Response: ${Date.now() - ctx.createdTimestamp} ms`);
    case 'play': {
      const voice = voiceFor(ctx);
      if (!ctx.query) return ctx.reply('Type a song name or link.');
      await ctx.defer();
      await player.connect(voice, ctx.channel.id);
      player.textChannel = ctx.channel;
      const track = await media.getTrack(ctx.query, ctx.user, player.lavalinkPlayer);
      const waiting = Boolean(player.current);
      await player.enqueue(track);
      const position = player.queue.length || 1;
      const line = `🎵 **Song Added to Queue #${position}**\n[${clean(track.info.title)}](${track.info.uri || ''}) \`${friendlyDuration(track.info.duration / 1000)}\``;
      return ctx.reply(waiting ? line : `🎵 **Now playing**\n[${clean(track.info.title)}](${track.info.uri || ''}) \`${friendlyDuration(track.info.duration / 1000)}\``, true);
    }
    case 'join': {
      const voice = voiceFor(ctx);
      await ctx.defer();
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
    case 'setprefix': {
      const value = ctx.query;
      if (!value || value.length > 5 || /\s|`|@/.test(value)) return ctx.reply('Use 1-5 characters: no spaces, @ or backticks.');
      store.set(guildId, { prefix: value });
      return ctx.reply(`Prefix is now \`${value}\``);
    }
    case 'serveravatar':
    case 'serverbanner': {
      if (!ctx.attachment) return ctx.reply('Attach an image to the command.');
      await ctx.defer();
      const field = name === 'serveravatar' ? 'avatar' : 'banner';
      await images.setServerImage(client, guildId, field, ctx.attachment);
      return ctx.reply(`Server ${field} changed. The main profile is unchanged.`);
    }
    case 'resetprofile':
      await ctx.defer();
      await images.setServerImage(client, guildId, 'avatar', null);
      await images.setServerImage(client, guildId, 'banner', null);
      return ctx.reply('This server now shows the main avatar and banner.');
    case 'addgif': {
      await ctx.defer();
      const count = await images.addGif(guildId, ctx.attachment);
      player.gif = null;
      return ctx.reply(`GIF added. This server has ${count}.`);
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
      return ctx.send({ embeds: [new EmbedBuilder().setColor(0x5865F2).setTitle('🎶 Playlist').setDescription((now + upcoming).slice(0, 4000))] });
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
    case 'clear': {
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
    case 'nowplaying':
      return ctx.send(playerMessage(player, player.current ? 'Now playing' : 'Nothing playing'));
    case 'pause': case 'resume': case 'skip': case 'stop': case 'loop':
      return ctx.reply(await control(player, name));
  }
}

function slashContext(i) {
  const option = i.options.data[0];
  const reply = (content, isPublic) => {
    const payload = { content, allowedMentions: { parse: [] } };
    if (i.deferred || i.replied) return i.editReply(payload);
    return i.reply(isPublic ? payload : { ...payload, flags: PRIVATE });
  };
  return {
    name: i.commandName, guildId: i.guildId, guild: i.guild, member: i.member, channel: i.channel, user: i.user,
    createdTimestamp: i.createdTimestamp,
    query: option && !option.attachment ? String(option.value).trim() : '',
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
  const reply = content => message.reply({ content, allowedMentions: { parse: [] } });
  try {
    await run({
      name, query, guildId: message.guildId, guild: message.guild, channel: message.channel, user: message.author,
      member: message.member || await message.guild.members.fetch(message.author.id),
      createdTimestamp: message.createdTimestamp,
      attachment: message.attachments.first(),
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
  try {
    if (interaction.isButton()) {
      const result = await control(getPlayer(interaction.guildId), interaction.customId.replace('m_', ''));
      const payload = typeof result === 'string' ? { flags: PRIVATE, content: result } : { ...result, flags: PRIVATE };
      await interaction.reply(payload);
    } else {
      await run(slashContext(interaction));
    }
  } catch (err) {
    console.error('[interaction] Failed:', err.message);
    const content = `Action failed: ${err.message || 'unknown error'}`.slice(0, 1900);
    if (interaction.deferred || interaction.replied) await interaction.editReply({ content }).catch(() => {});
    else await interaction.reply({ flags: PRIVATE, content }).catch(() => {});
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
  client = new Client({ intents });
  client.lavalink = createLavalinkManager(client);
  client.on('raw', data => {
    client.lavalink.sendRawData(data).catch(err => console.warn('[lavalink] Could not forward Discord voice data:', err.message));
  });
  client.lavalink.nodeManager.on('connect', node => {
    console.log(`[lavalink] Connected to node "${node.id}".`);
    keepConnected().catch(err => console.warn('[247]', err.message));
  });
  client.lavalink.nodeManager.on('disconnect', (node, reason) => {
    console.warn(`[lavalink] Node "${node.id}" disconnected${reason?.code ? ` (code ${reason.code})` : ''}: ${reason?.reason || 'connection closed'}`);
  });
  client.lavalink.nodeManager.on('reconnecting', node => {
    console.warn(`[lavalink] Reconnecting to node "${node.id}".`);
  });
  client.lavalink.nodeManager.on('error', (node, err) => {
    console.error(`[lavalink:${node.id}] Node error:`, err.message);
  });
  client.lavalink.on('trackStart', (lavaPlayer, track) => players.get(lavaPlayer.guildId)?.onTrackStart(track));
  client.lavalink.on('trackEnd', (lavaPlayer) => players.get(lavaPlayer.guildId)?.onTrackEnd());
  client.lavalink.on('trackError', (lavaPlayer, track, payload) => {
    players.get(lavaPlayer.guildId)?.onTrackError(track, payload)
      .catch(err => console.warn(`[fallback:${lavaPlayer.guildId}] Could not recover track: ${err.message}`));
  });
  client.lavalink.on('queueEnd', (lavaPlayer, track) => {
    players.get(lavaPlayer.guildId)?.onQueueEnd(track)
      .catch(err => console.warn(`[autoplay:${lavaPlayer.guildId}]`, err.message));
  });
  client.on(Events.InteractionCreate, onInteraction);
  client.on(Events.MessageCreate, onMessage);
  client.once(Events.ClientReady, onReady);
  client.on(Events.Error, err => console.error('[discord] Client error:', err.message));
}

async function onReady() {
  console.log(`✅ Logged in as ${client.user.tag}`);
  client.user.setPresence({ status: PresenceUpdateStatus.Online });
  try {
    await client.lavalink.init(client.user);
  } catch (err) {
    console.error('[lavalink] Could not initialize the audio node:', err.message);
  }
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
  await createClient();
  await client.login(TOKEN);
})().catch(err => {
  console.error('[startup] Failed:', err.message);
  process.exit(1);
});

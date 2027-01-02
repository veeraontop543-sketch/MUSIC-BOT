const { SlashCommandBuilder } = require('discord.js');

const command = (name, description) => new SlashCommandBuilder().setName(name).setDescription(description);
const text = (builder, name, description, required = true) =>
  builder.addStringOption(o => o.setName(name).setDescription(description).setRequired(required));
const number = (builder, name, description, min, max, required = true) =>
  builder.addIntegerOption(o => o.setName(name).setDescription(description).setMinValue(min).setMaxValue(max).setRequired(required));

module.exports = [
  // ── Playback ─────────────────────────────────────────────
  command('play', 'Play a song or add it to queue')
    .addStringOption(o => o.setName('query').setDescription('Song title or link').setRequired(true)),
  command('firstplay', 'Play a song right now, before the rest of the queue')
    .addStringOption(o => o.setName('query').setDescription('Song title or link').setRequired(true)),
  command('spotify', 'Play a song by providing song name or song url')
    .addStringOption(o => o.setName('query').setDescription('Song title or Spotify link').setRequired(true)),
  command('pause', 'Pause playback'),
  command('resume', 'Resume playback'),
  command('skip', 'Skip current track'),
  command('previous', 'Play the previous song played in your server'),
  command('stop', 'Stop playback and clear queue'),
  command('queue', 'Show upcoming tracks'),
  command('clearqueue', 'Clear Music Queue'),
  command('volume', 'Set volume from 0% to 100%')
    .addIntegerOption(o => o.setName('percent').setDescription('Volume percent').setMinValue(0).setMaxValue(100).setRequired(true)),
  command('defaultvolume', 'Set default volume for this server')
    .addIntegerOption(o => o.setName('percent').setDescription('Volume percent').setMinValue(0).setMaxValue(100).setRequired(true)),
  command('nowplaying', 'Show current track'),
  command('loop', 'Loop the song/songs'),
  command('shuffle', 'Shuffle the upcoming queue'),
  command('remove', 'Remove a song from the queue by its position')
    .addIntegerOption(o => o.setName('position').setDescription('Queue position shown in queue').setMinValue(1).setRequired(true)),
  command('clear', 'Clear the upcoming queue but keep the current song'),
  command('seek', 'Jump to a time in the current song (90 or 1:30)')
    .addStringOption(o => o.setName('time').setDescription('Seconds or mm:ss').setRequired(true)),
  command('skipto', 'Jump to other songs in queue')
    .addIntegerOption(o => o.setName('position').setDescription('Queue position to jump to').setMinValue(1).setRequired(true)),
  command('forward', 'Forward the current track by 10 seconds'),
  command('backward', 'Backward the current track by 10 seconds'),
  command('lyrics', 'Show the current playing track lyrics'),
  command('announce', 'Remove and add the music panel after song end and start'),
  command('help', 'Show All commands'),
  command('ping', 'Shows the bot ping'),
  command('join', 'Join voice channel'),
  command('leave', 'Leave voice channel'),
  command('247', 'Set 24/7 system'),
  command('autoplay', 'Toggle AutoPlay System'),

  // ── Filters ──────────────────────────────────────────────
  command('8d', 'Set 8D Filter'),
  command('bassboost', 'Set BassBoost Filter'),
  command('bass', 'Set Bass Filter'),
  command('chipmunk', 'Set Chipmunk Filter'),
  command('treblebass', 'Set TrebleBass Filter'),
  command('karaoke', 'Set Karaoke Filter'),
  command('slowmo', 'Set Slowmo Filter'),
  command('pop', 'Set Pop Filter'),
  command('equalizer', 'Set Equalizer Filter'),
  command('nightcore', 'Set NightCore Filter'),
  command('speed', 'Set Speed Filter'),
  command('radio', 'Set Radio Filter'),
  command('soft', 'Set Soft Filter'),
  command('earrape', 'Set Earrape Filter'),
  command('clearfilter', 'Clear The All Filters'),

  // ── Saved playlists ──────────────────────────────────────
  text(command('pl-create', 'Creates the users playlist.'), 'name', 'Playlist name'),
  text(command('pl-delete', 'Delete your saved playlist.'), 'name', 'Playlist name'),
  command('pl-list', 'Show all your playlists'),
  text(command('pl-info', 'Get information about your saved playlist.'), 'name', 'Playlist name'),
  text(command('pl-play', 'Play your saved playlist.'), 'name', 'Playlist name'),
  text(command('pl-playshuffle', 'Play the saved Playlist, and shuffled it.'), 'name', 'Playlist name'),
  text(command('pl-savecurrent', 'Add current playing song in your saved playlist.'), 'name', 'Playlist name'),
  text(command('pl-savequeue', 'Save current playing songs queue in your playlist.'), 'name', 'Playlist name'),
  text(command('pl-removetrack', 'Removetrack from your saved Playlists.'), 'name', 'Playlist name')
    .addIntegerOption(o => o.setName('position').setDescription('Track position').setMinValue(1).setRequired(true)),
  text(command('pl-removedupe', 'Remove duplicated tracks from your saved Playlists.'), 'name', 'Playlist name'),

  // ── Favorites ────────────────────────────────────────────
  command('fv-create', 'Creates the favorite playlist.'),
  command('fv-delete', 'Delete your favorite playlist.'),
  command('fv-info', 'Get information about your favorite playlist.'),
  command('fv-play', 'Play the Favorite Playlist'),
  command('fv-save', 'Add current playing song in your favorite playlist.'),
  command('fv-removeduplicate', 'Remove duplicated tracks from your Favorite Playlists.'),

  // ── Server-global playlists ──────────────────────────────
  text(command('gb-create', 'Creates the globle playlist.'), 'name', 'Playlist name'),
  text(command('gb-delete', 'Delete Your the globle playlist.'), 'name', 'Playlist name'),
  text(command('gb-save', 'Save songs to your globle playlist.'), 'name', 'Playlist name'),
  text(command('gb-play', 'Play globle playlist.'), 'name', 'Playlist name'),
  command('gb-all', 'Show all globle playlists.'),
  text(command('gb-playshuffle', 'Shuffle and play globle playlist.'), 'name', 'Playlist name'),

  // ── DJ ───────────────────────────────────────────────────
  command('adddj', 'Set Dj Role')
    .addRoleOption(o => o.setName('role').setDescription('Role that can control the player').setRequired(true)),
  command('toggledj', 'Toggle Dj mode'),

  // ── Server settings ──────────────────────────────────────
  command('setchannel', 'Setup a default message send channel')
    .addChannelOption(o => o.setName('channel').setDescription('Channel for the music panel').setRequired(true)),
  command('removesetchannel', 'Remove set channel'),
  text(command('emojicolor', 'Change the emoji color'), 'color', 'Hex color like #5865F2'),
  text(command('embedcolor', 'Change the embed color'), 'color', 'Hex color like #5865F2'),
  text(command('language', 'Change the bot language'), 'code', 'Language code: en, hi, es, fr, de, ja'),
  command('setprefix', 'Set Custom Prefix')
    .addStringOption(o => o.setName('prefix').setDescription('1 to 5 characters').setMinLength(1).setMaxLength(5).setRequired(true)),

  // ── Info & meta ──────────────────────────────────────────
  command('server-profile', 'Give premium server info'),
  command('invite', 'Give invitation link of the bot'),
  command('support', 'Give the link of my support server'),
  command('vote', 'All vote info about the bot'),
  command('checkvote', 'Check if you are vote or not for the bot'),

  // ── GIF management ───────────────────────────────────────
  // ── Owner only: bot profile ─────────────────────────────
  command('setavatar', 'Owners only: change the bot avatar (DP)')
    .addStringOption(o => o.setName('url').setDescription('Image URL').setRequired(false))
    .addAttachmentOption(o => o.setName('image').setDescription('Or attach an image').setRequired(false)),
  command('setbanner', 'Owners only: change the bot profile background')
    .addStringOption(o => o.setName('url').setDescription('Image URL').setRequired(false))
    .addAttachmentOption(o => o.setName('image').setDescription('Or attach an image').setRequired(false)),
  command('setstatus', 'Owners only: change the bot status')
    .addStringOption(o => o.setName('state').setDescription('Status to show').setRequired(true)
      .addChoices(
        { name: 'Online', value: 'online' },
        { name: 'Idle', value: 'idle' },
        { name: 'Do Not Disturb', value: 'dnd' },
        { name: 'Invisible', value: 'invisible' }
      )),
  command('setnote', 'Owners only: change the bot note bubble')
    .addStringOption(o => o.setName('text').setDescription('Note text, leave empty to clear').setRequired(false))
    .addStringOption(o => o.setName('emoji').setDescription('Emoji before the text, e.g. 🔥').setRequired(false)),

  command('cleargifs', 'Go back to the built-in player GIFs')
].map(c => ({ ...c.toJSON(), contexts: [0, 1, 2] }));

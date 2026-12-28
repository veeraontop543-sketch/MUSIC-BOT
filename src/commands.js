const { SlashCommandBuilder } = require('discord.js');

const command = (name, description) => new SlashCommandBuilder().setName(name).setDescription(description);
const withImage = (builder, required = true) =>
  builder.addAttachmentOption(o => o.setName('image').setDescription('Upload an image').setRequired(required));

module.exports = [
  command('play', 'Play a song or add it to queue')
    .addStringOption(o => o.setName('query').setDescription('Song title or link').setRequired(true)),
  command('pause', 'Pause playback'),
  command('resume', 'Resume playback'),
  command('skip', 'Skip current track'),
  command('stop', 'Stop playback and clear queue'),
  command('queue', 'Show upcoming tracks'),
  command('volume', 'Set volume from 0% to 100%')
    .addIntegerOption(o => o.setName('percent').setDescription('Volume percent').setMinValue(0).setMaxValue(100).setRequired(true)),
  command('nowplaying', 'Show current track'),
  command('loop', 'Toggle current track loop'),
  command('shuffle', 'Shuffle the upcoming queue'),
  command('remove', 'Remove a song from the queue by its position')
    .addIntegerOption(o => o.setName('position').setDescription('Queue position shown in !queue').setMinValue(1).setRequired(true)),
  command('clear', 'Clear the upcoming queue but keep the current song'),
  command('seek', 'Jump to a time in the current song (90 or 1:30)')
    .addStringOption(o => o.setName('time').setDescription('Seconds or mm:ss').setRequired(true)),
  command('help', 'Show commands'),
  command('ping', 'Show the bot delay'),
  command('join', 'Join your voice channel'),
  command('leave', 'Leave voice and turn 24/7 off'),
  command('247', 'Turn 24/7 voice mode on or off'),
  command('autoplay', 'Turn autoplay on or off'),
  command('setprefix', 'Set this server\'s text command prefix')
    .addStringOption(o => o.setName('prefix').setDescription('1 to 5 characters').setMinLength(1).setMaxLength(5).setRequired(true)),
  withImage(command('serveravatar', 'Change the bot avatar in this server only')),
  withImage(command('serverbanner', 'Change the bot banner in this server only')),
  command('resetprofile', 'Restore the main avatar and banner in this server'),
  withImage(command('addgif', 'Add a music player GIF for this server')),
  command('cleargifs', 'Go back to the built-in player GIFs')
].map(c => c.toJSON());

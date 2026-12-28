// Audio filters shown in the command list: 8d, bassboost, bass, chipmunk, treblebass,
// karaoke, slowmo, pop, equalizer, nightcore, speed, radio, soft, earrape, clearfilter.
// Lavalink applies them through the lavalink-client FilterManager.

const eq = gains => gains.map((gain, band) => ({ band, gain }));

// Radio = cut the lows and highs, push the mids so voice stays readable.
const RADIO = eq([0, -0.25, -0.1, 0.15, 0.25, 0.25, 0.15, 0, -0.1, -0.15, -0.2, -0.25, -0.25, -0.25, -0.25]);
// Treble + bass together, mids slightly dipped.
const TREBLE_BASS = eq([0.35, 0.3, 0.2, 0.05, 0, -0.05, -0.05, 0, 0, 0.05, 0.1, 0.2, 0.3, 0.35, 0.35]);

const EQ_PRESETS = {
  bassboost: 'BassboostMedium',
  bass: 'BassboostLow',
  pop: 'Pop',
  earrape: 'BassboostEarrape',
  equalizer: 'BetterMusic',
  treblebass: TREBLE_BASS,
  radio: RADIO
};

const LABELS = {
  '8d': '8D', bassboost: 'Bassboost', bass: 'Bass', chipmunk: 'Chipmunk', treblebass: 'TrebleBass',
  karaoke: 'Karaoke', slowmo: 'Slowmo', pop: 'Pop', equalizer: 'Equalizer', nightcore: 'Nightcore',
  speed: 'Speed', radio: 'Radio', soft: 'Soft', earrape: 'Earrape'
};

// Which named filter is currently on, so the same command turns it back off.
const active = new WeakMap();

async function clearAll(player) {
  const fm = player.lavalinkPlayer?.filterManager;
  if (!fm) throw new Error('Join a voice channel first.');
  fm.equalizerBands = [];   // resetFilters applies, so clear bands before it sends
  await fm.resetFilters();
  active.delete(player);
  return 'All filters cleared.';
}

async function apply(player, name) {
  const lava = player.lavalinkPlayer;
  if (!lava) throw new Error('Join a voice channel first.');
  const fm = lava.filterManager;
  if (!fm) throw new Error('Filters are unavailable on this node.');
  if (!lava.node?.sessionId) throw new Error('Join a voice channel and start a song first.');

  if (name === 'clearfilter') return clearAll(player);

  const label = LABELS[name] || name;
  if (active.get(player) === name) {
    await clearAll(player);
    return `${label} filter is now OFF.`;
  }

  const preset = EQ_PRESETS[name];
  if (preset) {
    if (typeof preset === 'string') await fm.setEQPreset(preset);
    else await fm.setEQ(preset);
    active.set(player, name);
    return `${label} filter ON.`;
  }

  switch (name) {
    case '8d':
      await fm.toggleRotation(0.25);
      break;
    case 'karaoke':
      await fm.toggleKaraoke(1.0, 1.0, 220, 100);
      break;
    case 'nightcore':
      await fm.toggleNightcore(1.3, 1.2, 1.1);
      break;
    case 'speed':
      await fm.setSpeed(1.35);
      break;
    case 'slowmo':
      await fm.setSpeed(0.7);
      break;
    case 'chipmunk':
      await fm.setPitch(1.5);
      break;
    case 'soft':
      await fm.toggleLowPass(20);
      break;
    default:
      throw new Error(`Unknown filter: ${name}`);
  }

  active.set(player, name);
  return `${label} filter ON.`;
}

module.exports = { apply, clearAll };

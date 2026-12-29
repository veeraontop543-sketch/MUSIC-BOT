const test = require('node:test');
const assert = require('node:assert/strict');
const { GuildPlayer } = require('../src/lavalinkPlayer');

function createManager() {
  const state = {
    options: null,
    connected: false,
    playing: false,
    paused: false,
    voiceChannelId: null,
    textChannelId: null,
    queue: { tracks: [], current: null, previous: [] }
  };
  const player = {
    ...state,
    queue: state.queue,
    get connected() { return state.connected; },
    get playing() { return state.playing; },
    get paused() { return state.paused; },
    get voiceChannelId() { return state.voiceChannelId; },
    set textChannelId(value) { state.textChannelId = value; },
    async connect() { state.connected = true; },
    async setRepeatMode(mode) { state.repeatMode = mode; },
    async changeVoiceState({ voiceChannelId }) { state.voiceChannelId = voiceChannelId; },
    async setVolume(value) { state.volume = value; },
    async pause() { state.paused = true; },
    async resume() { state.paused = false; },
    async skip() {},
    async stopPlaying(clearQueue) {
      if (clearQueue) state.queue.tracks = [];
      state.queue.current = null;
      state.playing = false;
    },
    async destroy() { state.connected = false; },
    async play() {
      state.queue.current = state.queue.tracks.shift();
      state.playing = Boolean(state.queue.current);
    }
  };
  player.queue.add = async (track, index) => {
    if (Number.isInteger(index)) state.queue.tracks.splice(index, 0, track);
    else state.queue.tracks.push(track);
  };
  return {
    state,
    manager: {
      createPlayer(options) {
        state.options = options;
        state.voiceChannelId = options.voiceChannelId;
        return player;
      }
    }
  };
}

test('GuildPlayer connects to Lavalink and starts queued tracks with a stable current view', async () => {
  const { manager, state } = createManager();
  const player = new GuildPlayer('guild-id', manager);
  const track = {
    info: { title: 'Test song', uri: 'https://example.com/song', duration: 180_000 }
  };

  await player.connect({ id: 'voice-id' }, 'text-id');
  await player.enqueue(track);

  assert.equal(state.connected, true);
  assert.equal(state.options.textChannelId, 'text-id');
  assert.equal(state.playing, true);
  assert.equal(player.current.title, 'Test song');
  assert.equal(player.current, player.current);
});

test('YouTube track errors queue an alternative replacement without reporting a false failure', async t => {
  const media = require('../src/media');
  const originalFallback = media.getFallbackTrack;
  const alternative = {
    info: { title: 'Alternative result', sourceName: 'youtube' },
    userData: {}
  };
  media.getFallbackTrack = async () => alternative;
  t.after(() => { media.getFallbackTrack = originalFallback; });

  const { manager, state } = createManager();
  let errors = 0;
  const player = new GuildPlayer('guild-id', manager, { onError: () => { errors++; } });
  await player.connect({ id: 'voice-id' }, 'text-id');
  player.autoplay = false;
  const failedTrack = {
    info: {
      title: 'Restricted YouTube track',
      uri: 'https://www.youtube.com/watch?v=restricted',
      sourceName: 'youtube'
    },
    userData: { requesterName: 'tester' }
  };
  state.queue.current = failedTrack;
  state.playing = true;

  await player.onTrackError(failedTrack, { message: 'This video requires login.' });

  assert.equal(state.queue.tracks[0], alternative);
  assert.equal(state.queue.tracks[0].userData.requesterName, 'tester');
  assert.equal(errors, 0);

  state.queue.current = null;
  state.playing = false;
  await player.onQueueEnd(failedTrack);
  assert.equal(state.playing, false);
});

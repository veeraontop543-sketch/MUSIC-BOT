const media = require('./media');

function trackView(track) {
  if (!track?.info) return null;
  const info = track.info;
  const requester = track.userData?.requesterName
    || track.requester?.username
    || track.requester?.tag
    || 'Autoplay';
  return {
    title: info.title || 'Unknown title',
    url: info.uri || '',
    duration: info.isStream ? 0 : Number(info.duration) / 1000,
    thumbnail: info.artworkUrl || null,
    artist: info.author || 'Unknown',
    source: info.sourceName || null,
    requester,
    requesterId: track.userData?.requesterId || track.requester?.id || null
  };
}

class GuildPlayer {
  constructor(guildId, manager, {
    onUpdate = () => {},
    onError = () => {},
    onEvent = () => {},
    canAutoplay = () => true
  } = {}) {
    this.guildId = guildId;
    this.manager = manager;
    this.onUpdate = onUpdate;
    this.onError = onError;
    this.onEvent = onEvent;
    this.canAutoplay = canAutoplay;
    this.lavalinkPlayer = null;
    this._currentTrack = null;
    this._currentView = null;
    this.pendingFallback = null;
    this.textChannel = null;
    this.panel = null;
    this.autoplay = true;
    this.history = [];
    this._loop = false;
    this._volume = 100;
    this._errorTries = 0;
    this._errorResetTimer = null;
    this._prefetchPromise = null;
    this._lastPos = null;
    this._stallSince = null;
    this.stopped = false;
    this.gif = null;
    this.gifSong = null;
    this.panelJob = Promise.resolve();
  }

  get queue() {
    return this.lavalinkPlayer?.queue.tracks.map(trackView).filter(Boolean) || [];
  }

  get current() {
    const track = this.lavalinkPlayer?.queue.current || null;
    if (track !== this._currentTrack) {
      this._currentTrack = track;
      this._currentView = trackView(track);
    }
    return this._currentView;
  }

  get voiceChannelId() {
    return this.lavalinkPlayer?.voiceChannelId || null;
  }

  get connected() {
    return Boolean(this.lavalinkPlayer?.connected && this.voiceChannelId);
  }

  get loop() {
    return this._loop;
  }

  set loop(enabled) {
    this._loop = Boolean(enabled);
    if (this.lavalinkPlayer) {
      this.lavalinkPlayer.setRepeatMode(this._loop ? 'track' : 'off')
        .catch(err => console.warn(`[player:${this.guildId}] Could not update repeat mode:`, err.message));
    }
  }

  async connect(channel, textChannelId) {
    if (!this.lavalinkPlayer) {
      this.lavalinkPlayer = this.manager.createPlayer({
        guildId: this.guildId,
        voiceChannelId: channel.id,
        textChannelId,
        volume: this._volume,
        selfDeaf: true,
        selfMute: false
      });
      await this.lavalinkPlayer.connect();
      if (this._loop) await this.lavalinkPlayer.setRepeatMode('track');
    } else if (this.voiceChannelId !== channel.id) {
      await this.lavalinkPlayer.changeVoiceState({ voiceChannelId: channel.id });
    } else if (!this.lavalinkPlayer.connected) {
      await this.lavalinkPlayer.connect();
    }
    if (textChannelId) this.lavalinkPlayer.textChannelId = textChannelId;
    this.onUpdate(this);
    this._watchVoice();
  }

  // Koe can stall against Discord's media server while the gateway still looks
  // fine, which leaves Lavalink decoding into silence. Leaving the channel to
  // force a fresh handshake made it worse: Discord rotated the voice token
  // mid-connect and Koe never recovered, so Lavalink wiped its voice state.
  // The credentials are still valid — re-send them straight to Lavalink instead.
  // No gateway churn, no token rotation, Koe just retries against the endpoint.
  _watchVoice() {
    clearTimeout(this._voiceTimer);
    clearInterval(this._voicePoll);
    const startedAt = Date.now();
    // Koe normally links in 1-3s; past 4s it is stuck. Widening gaps keep
    // hammering Lavalink down while still covering a slow media route.
    const retriesAt = [4000, 8000, 13000];
    let nextRetry = 0;

    const done = () => {
      clearInterval(this._voicePoll);
      clearTimeout(this._voiceTimer);
      this._voicePoll = null;
      this._voiceTimer = null;
    };

    this._voicePoll = setInterval(async () => {
      const lp = this.lavalinkPlayer;
      if (!lp) return done();
      if (lp.connected) {
        const ms = Date.now() - startedAt;
        done();
        if (ms > 1500) {
          console.log(`[voice:${this.guildId}] media link ready in ${ms}ms`);
          this.onEvent('voiceReady', { guildId: this.guildId, ms });
        }
        return;
      }
      const elapsed = Date.now() - startedAt;
      if (nextRetry >= retriesAt.length || elapsed < retriesAt[nextRetry]) return;
      nextRetry++;
      const v = lp.voice;
      if (!v?.token || !v?.endpoint || !v?.sessionId) {
        console.warn(`[voice:${this.guildId}] no stored voice credentials to re-send`);
        this.onEvent('voiceRetrySkipped', { guildId: this.guildId, ms: elapsed, attempt: nextRetry });
        return;
      }
      console.warn(`[voice:${this.guildId}] no media link after ${elapsed}ms — re-sending voice state (${nextRetry}/${retriesAt.length})`);
      this.onEvent('voiceRetry', { guildId: this.guildId, ms: elapsed, attempt: nextRetry });
      try {
        await lp.node.updatePlayer({
          guildId: lp.guildId,
          playerOptions: {
            voice: { token: v.token, endpoint: v.endpoint, sessionId: v.sessionId, channelId: v.channelId }
          }
        });
      } catch (err) {
        console.warn(`[voice:${this.guildId}] voice re-send failed: ${err.message}`);
        this.onEvent('voiceRetryFailed', { guildId: this.guildId, attempt: nextRetry, message: err.message });
      }
    }, 200);
    this._voicePoll.unref?.();

    this._voiceTimer = setTimeout(() => {
      if (this.lavalinkPlayer?.connected) return;
      const ms = Date.now() - startedAt;
      console.warn(`[voice:${this.guildId}] still no media link after ${ms}ms`);
      this.onEvent('voiceStuck', { guildId: this.guildId, ms });
    }, retriesAt[retriesAt.length - 1] + 2000);
    this._voiceTimer.unref?.();
  }

  async enqueue(track) {
    if (!this.lavalinkPlayer) throw new Error('Join a voice channel before requesting a song.');
    this.stopped = false;
    if (track?.userData?.requesterName !== 'Autoplay') this._errorTries = 0;
    await this.lavalinkPlayer.queue.add(track);
    if (!this.lavalinkPlayer.playing && !this.lavalinkPlayer.paused) {
      await this.lavalinkPlayer.play();
    }
    this.onUpdate(this);
  }

  onTrackStart(track) {
    // Only clear the failure streak after a track actually plays for a while,
    // so a stuck/broken track cannot loop retries forever.
    clearTimeout(this._errorResetTimer);
    this._errorResetTimer = setTimeout(() => { this._errorTries = 0; }, 30_000);
    this._errorResetTimer.unref?.();
    const view = trackView(track);
    if (view) {
      const replay = track.userData?.provider === 'jiosaavn'
        ? [view.title, view.artist].filter(Boolean).join(' ')
        : view.url;
      this.history = [...this.history.slice(-49), { title: view.title, url: replay }];
      console.log(`[stream:${this.guildId}] Playing: ${view.title}`);
    }
    this.onUpdate(this);
    this._prefetch();
  }

  // Resolve the next autoplay song WHILE the current one plays, so the queue is
  // already stocked the moment the track ends. This removes the dead air between
  // songs that used to appear while a search round-trip ran with silence behind it.
  _prefetch() {
    if (!this.autoplay || this.stopped || !this.lavalinkPlayer || this._prefetchPromise) return;
    if (this.lavalinkPlayer.queue.tracks.length >= 2) return;
    const seed = this.lavalinkPlayer.queue.current || this.lavalinkPlayer.queue.previous?.[0];
    if (!seed) return;
    this._prefetchPromise = media.getRelated(seed, this.history, this.lavalinkPlayer)
      .then(async next => {
        if (!next || this.stopped || !this.autoplay || !this.lavalinkPlayer) return;
        if (this.lavalinkPlayer.queue.tracks.length >= 2) return;
        next.userData = { ...next.userData, requesterName: 'Autoplay' };
        await this.enqueue(next);
        console.log(`[prefetch:${this.guildId}] Queued next: ${next.info.title}`);
      })
      .catch(err => console.warn(`[prefetch:${this.guildId}]`, err.message))
      .finally(() => { this._prefetchPromise = null; });
  }

  onTrackEnd() {
    this.onUpdate(this);
  }

  onTrackError(track, payload) {
    const view = trackView(track);
    const message = payload?.exception?.message || payload?.message || 'The Lavalink node could not play this track.';
    console.error(`[stream:${this.guildId}] Lavalink track error:`, message);
    this.onUpdate(this);

    const sourceName = String(track?.info?.sourceName || '').toLowerCase();
    const provider = String(track?.userData?.provider || '').toLowerCase();
    const uri = String(track?.info?.uri || '');
    const isYouTube = sourceName === 'youtube' || /(?:youtube\.com|youtu\.be)/i.test(uri);
    const recoverable = isYouTube || provider === 'jiosaavn';
    const tries = this._errorTries || 0;
    if (!recoverable || !this.lavalinkPlayer || this.pendingFallback || tries >= 2) {
      if (view) this.onError(this, view, new Error(message));
      return Promise.resolve(null);
    }

    this._errorTries = tries + 1;
    const fallback = { recovered: false, promise: null };
    this.pendingFallback = fallback;
    fallback.promise = media.getFallbackTrack(track, this.lavalinkPlayer)
      .then(async alternative => {
        if (!alternative || this.stopped || this.pendingFallback !== fallback) {
          if (!alternative && view) this.onError(this, view, new Error(message));
          return null;
        }

        alternative.userData = {
          ...alternative.userData,
          requesterName: view?.requester || 'Autoplay'
        };
        const lavaPlayer = this.lavalinkPlayer;
        if (lavaPlayer.queue.current || lavaPlayer.playing || lavaPlayer.queue.tracks.length) {
          await lavaPlayer.queue.add(alternative, 0);
        } else {
          await this.enqueue(alternative);
        }
        fallback.recovered = true;
        console.log(`[fallback:${this.guildId}] Trying another result: ${alternative.info.title}`);
        this.onUpdate(this);
        return alternative;
      })
      .catch(err => {
        console.warn(`[fallback:${this.guildId}] Alternative search failed: ${err.message}`);
        if (view) this.onError(this, view, new Error(message));
        return null;
      })
      .finally(() => {
        if (this.pendingFallback === fallback) this.pendingFallback = null;
      });
    return fallback.promise;
  }

  async onQueueEnd(track) {
    const pendingFallback = this.pendingFallback;
    if (pendingFallback) {
      await pendingFallback.promise;
      if (pendingFallback.recovered) {
        this.onUpdate(this);
        return;
      }
    }
    // If a prefetch is still resolving, wait for it — it may already be stocking
    // the queue. Only fall through to a fresh search if it came up empty.
    if (this._prefetchPromise) {
      await this._prefetchPromise;
      const lava = this.lavalinkPlayer;
      if (lava && (lava.playing || lava.queue.current || lava.queue.tracks.length)) {
        this.onUpdate(this);
        return;
      }
    }
    this.onUpdate(this);
    if (this.stopped || !this.autoplay || !this.canAutoplay(this)) return;
    if ((this._errorTries || 0) >= 2) {
      console.warn(`[autoplay:${this.guildId}] Pausing autoplay after repeated playback failures.`);
      return;
    }
    const seed = track || this.lavalinkPlayer?.queue.previous[0];
    if (!seed) return;

    try {
      const next = await media.getRelated(seed, this.history, this.lavalinkPlayer);
      if (!next || this.stopped || !this.autoplay || !this.canAutoplay(this)
        || this.lavalinkPlayer.queue.current || this.lavalinkPlayer.queue.tracks.length) return;
      next.userData = { ...next.userData, requesterName: 'Autoplay' };
      await this.enqueue(next);
    } catch (err) {
      console.warn(`[autoplay:${this.guildId}]`, err.message);
    }
  }

  async pause() {
    if (!this.lavalinkPlayer?.playing || this.lavalinkPlayer.paused) return false;
    await this.lavalinkPlayer.pause();
    return true;
  }

  async resume() {
    if (!this.lavalinkPlayer?.paused) return false;
    await this.lavalinkPlayer.resume();
    return true;
  }

  async skip() {
    if (!this.lavalinkPlayer?.queue.current) return false;
    await this.lavalinkPlayer.skip(0, false);
    return true;
  }

  async stop() {
    this.stopped = true;
    if (this.lavalinkPlayer) await this.lavalinkPlayer.stopPlaying(true, false);
    this.onUpdate(this);
  }

  async destroy() {
    this.stopped = true;
    clearTimeout(this._voiceTimer);
    clearInterval(this._voicePoll);
    this._voiceTimer = null;
    this._voicePoll = null;
    if (this.lavalinkPlayer) {
      await this.lavalinkPlayer.destroy('Leaving voice channel');
      this.lavalinkPlayer = null;
    }
    this.onUpdate(this);
  }

  async setVolume(percent) {
    this._volume = Math.max(0, Math.min(100, percent));
    if (this.lavalinkPlayer) await this.lavalinkPlayer.setVolume(this._volume);
    return this._volume;
  }

  async shuffle() {
    const size = this.lavalinkPlayer?.queue.tracks.length || 0;
    if (!size) return 0;
    await this.lavalinkPlayer.queue.shuffle();
    this.onUpdate(this);
    return size;
  }

  async removeAt(position) {
    const tracks = this.lavalinkPlayer?.queue.tracks || [];
    const index = position - 1;
    if (index < 0 || index >= tracks.length) throw new Error(`No track at position ${position}.`);
    const removed = await this.lavalinkPlayer.queue.splice(index, 1);
    this.onUpdate(this);
    const track = Array.isArray(removed) ? removed[0] : removed;
    return track?.info?.title || 'Track';
  }

  async clearQueue() {
    const size = this.lavalinkPlayer?.queue.tracks.length || 0;
    if (size) await this.lavalinkPlayer.queue.splice(0, size);
    this.onUpdate(this);
    return size;
  }

  async seek(seconds) {
    if (!this.lavalinkPlayer?.queue.current) throw new Error('Nothing is playing.');
    const duration = Number(this.lavalinkPlayer.queue.current.info.duration) / 1000;
    if (this.lavalinkPlayer.queue.current.info.isStream) throw new Error('Live streams cannot be seeked.');
    if (seconds < 0 || (duration && seconds > duration)) throw new Error(`Pick a time between 0 and ${formatClock(duration)}.`);
    await this.lavalinkPlayer.seek(seconds * 1000);
    return seconds;
  }
}

function formatClock(sec) {
  const m = Math.floor(sec / 60), s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

module.exports = { GuildPlayer };

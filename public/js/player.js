// StreamPlayer wraps hls.js / dash.js / mpegts.js / the native <video> behind one small API.
//
//   const player = new StreamPlayer(videoEl, { onStatus, onQualities });
//   player.load(url, 'hls');
//
// onStatus(state, text)   state: 'loading' | 'playing' | 'error'
// onQualities(levels)     hls quality levels, [] when there are none

const DRM_MESSAGE =
  'This stream looks DRM-protected (Widevine/PlayReady). Streamfare cannot play protected streams.';

export class StreamPlayer {
  constructor(video, { onStatus = () => {}, onQualities = () => {} } = {}) {
    this.video = video;
    this.onStatus = onStatus;
    this.onQualities = onQualities;
    this.hls = null;
    this.dash = null;
    this.mpegts = null;
    this.loadId = 0; // lets a slow async load notice it was replaced
  }

  load(src, type) {
    this.destroy();
    this.onStatus('loading', 'Loading...');

    switch (type) {
      case 'hls':
        return this.#loadHls(src);
      case 'dash':
        return this.#loadDash(src);
      case 'flv':
      case 'mpegts':
        return this.#loadMpegts(src, type);
      default:
        return this.#loadNative(src);
    }
  }

  destroy() {
    this.loadId++;
    this.hls?.destroy();
    this.dash?.reset();
    this.mpegts?.destroy();
    this.hls = null;
    this.dash = null;
    this.mpegts = null;
    this.onQualities([]);
  }

  setQuality(index) {
    if (this.hls) this.hls.currentLevel = index; // -1 = auto

    if (this.dash) {
      const auto = index === -1;
      this.dash.updateSettings({ streaming: { abr: { autoSwitchBitrate: { video: auto } } } });
      if (!auto) this.dash.setQualityFor('video', index);
    }
  }

  // Time (in seconds) of the newest playable position, or null if unknown
  liveEdge() {
    const { video, hls } = this;
    if (hls?.liveSyncPosition) return hls.liveSyncPosition;
    if (video.seekable.length) return video.seekable.end(video.seekable.length - 1) - 0.5;
    if (video.buffered.length) return video.buffered.end(video.buffered.length - 1) - 0.5;
    return null;
  }

  goLive() {
    const edge = this.liveEdge();
    if (edge !== null) this.video.currentTime = edge;
    this.video.play().catch(() => {});
  }

  // ---------- engines ----------

  #loadHls(src) {
    if (!window.Hls?.isSupported()) return this.#loadNative(src);

    const hls = new Hls({ maxBufferLength: 30 });
    this.hls = hls;
    hls.loadSource(src);
    hls.attachMedia(this.video);

    hls.on(Hls.Events.MANIFEST_PARSED, (_, data) => {
      this.onQualities(data.levels);
      this.video.play().catch(() => {});
      this.onStatus('playing', 'Playing (HLS)');
    });

    hls.on(Hls.Events.ERROR, (_, data) => {
      if (!data.fatal) return;

      // The playlist itself failed: retrying will not help, so stop and explain.
      const playlistFailed =
        data.details === Hls.ErrorDetails.MANIFEST_LOAD_ERROR ||
        data.details === Hls.ErrorDetails.MANIFEST_PARSING_ERROR;
      if (playlistFailed) {
        const code = data.response?.code;
        this.destroy();
        return this.onStatus('error', code
          ? `Playlist refused (HTTP ${code}). Check Referer, Origin and the link's token.`
          : 'Playlist blocked (CORS or network). Run locally with the proxy and set Referer/Origin.');
      }

      this.onStatus('error', `Error: ${data.type} / ${data.details}`);
      // other problems: try to recover before giving up
      if (data.type === Hls.ErrorTypes.NETWORK_ERROR) hls.startLoad();
      else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) hls.recoverMediaError();
    });
  }

  async #loadDash(src) {
    if (!window.dashjs) return this.onStatus('error', 'The DASH library did not load. Check your connection.');

    const loadId = this.loadId;
    const manifest = await this.#inspectManifest(src);
    if (loadId !== this.loadId) return; // another stream was loaded meanwhile

    if (manifest.status && !manifest.ok) {
      return this.onStatus('error', `Manifest refused (HTTP ${manifest.status}). Check Referer, Origin and the link's token.`);
    }
    if (manifest.protected) return this.onStatus('error', DRM_MESSAGE);

    const dash = dashjs.MediaPlayer().create();
    this.dash = dash;
    dash.initialize(this.video, src, true);

    const events = dashjs.MediaPlayer.events;
    dash.on(events.STREAM_INITIALIZED, () => {
      this.onQualities(dash.getBitrateInfoListFor('video'));
      this.onStatus('playing', 'Playing (DASH)');
    });
    dash.on(events.ERROR, (e) => {
      const message = String(e.error?.message ?? e.error ?? 'unknown error');
      const drm = /protect|license|drm|encrypt|key/i.test(message);
      this.onStatus('error', drm ? DRM_MESSAGE : `Error: ${message}`);
    });
  }

  // Reads the manifest ourselves first, so we can say why it will not play
  async #inspectManifest(src) {
    try {
      const response = await fetch(src);
      if (!response.ok) return { status: response.status, ok: false };
      const text = await response.text();
      return { status: response.status, ok: true, protected: /<ContentProtection/i.test(text) };
    } catch {
      return {}; // blocked by CORS or offline: let dash.js try and report
    }
  }

  #loadMpegts(src, type) {
    if (!window.mpegts?.isSupported()) return this.#loadNative(src);

    this.mpegts = window.mpegts.createPlayer({ type, isLive: true, url: src });
    this.mpegts.attachMediaElement(this.video);
    this.mpegts.load();
    this.mpegts.play();
    this.onStatus('playing', 'Playing (MPEG-TS/FLV)');
  }

  #loadNative(src) {
    this.video.src = src;
    this.video.play().catch(() => {});
    this.onStatus('playing', 'Playing (native)');
  }
}
import type { ChannelType } from './types';

export class AudioEngine {
  private ctx: AudioContext | null = null;
  private audio: HTMLAudioElement | null = null;
  private btAudio: HTMLAudioElement | null = null;
  private source: MediaElementAudioSourceNode | null = null;
  private panner: StereoPannerNode | null = null;
  private filter: BiquadFilterNode | null = null;
  private gain: GainNode | null = null;

  private activeChannel: ChannelType = 'all';
  private latencyOffsetMs: number = 0;
  private streamUrl: string = '';
  private currentSinkId: string = '';

  constructor() {}

  public init() {
    if (this.ctx) return;

    const AudioContextClass = window.AudioContext || (window as any).webkitAudioContext;
    this.ctx = new AudioContextClass();

    // Set crossOrigin before assigning src. Assigning the URL in the Audio
    // constructor can start a request before CORS mode is configured; when
    // that element is connected to Web Audio, browsers may then output silence.
    this.audio = new Audio();
    this.audio.crossOrigin = 'anonymous';
    this.audio.preload = 'auto';

    this.audio.addEventListener('error', () => {
      const mediaError = this.audio?.error;
      console.error('[AudioEngine] media error:', {
        code: mediaError?.code,
        message: mediaError?.message,
        src: this.audio?.currentSrc || this.audio?.src
      });
    });

    if (this.streamUrl) {
      this.audio.src = this.streamUrl;
    }

    this.source = this.ctx.createMediaElementSource(this.audio);
    this.panner = this.ctx.createStereoPanner();
    this.filter = this.ctx.createBiquadFilter();
    this.gain = this.ctx.createGain();

    this.filter.type = 'lowpass';
    this.filter.frequency.value = 120;

    this.source.connect(this.panner);
    this.panner.connect(this.filter);
    this.filter.connect(this.gain);
    this.gain.connect(this.ctx.destination);

    this.applyChannelRouting();

    if (this.currentSinkId && typeof (this.audio as any).setSinkId === 'function') {
      (this.audio as any).setSinkId(this.currentSinkId).catch(console.error);
    }
  }

  public async activate(): Promise<void> {
    this.init();
    if (!this.ctx) return;

    if (this.ctx.state !== 'running') {
      await this.ctx.resume();
    }

    if (this.ctx.state !== 'running') {
      throw new Error(`AudioContext is ${this.ctx.state} after resume`);
    }
  }

  public async setBTSink(sinkId: string): Promise<boolean> {
    if (!this.btAudio) {
      this.btAudio = new Audio();
      this.btAudio.crossOrigin = 'anonymous';
      this.btAudio.preload = 'auto';
      this.btAudio.volume = 1;
    }

    if (typeof (this.btAudio as any).setSinkId !== 'function') {
      console.warn('setSinkId not supported in this browser');
      return false;
    }

    try {
      await (this.btAudio as any).setSinkId(sinkId);
      console.log('[AudioEngine] BT sink set to:', sinkId);
      if (this.streamUrl) this._syncBT();
      return true;
    } catch (err: any) {
      console.error('[AudioEngine] BT setSinkId error:', err.name, err.message);
      this.btAudio = null;
      return false;
    }
  }

  public removeBTSink() {
    if (this.btAudio) {
      this.btAudio.pause();
      this.btAudio.src = '';
      this.btAudio = null;
    }
  }

  private _syncBT() {
    if (!this.btAudio || !this.streamUrl) return;
    this.btAudio.src = this.streamUrl;
    if (this.audio) {
      this.btAudio.currentTime = this.audio.currentTime;
      if (!this.audio.paused) this.btAudio.play().catch(console.error);
    }
  }

  public setTrack(url: string) {
    this.streamUrl = url;
    if (!this.audio) this.init();
    if (this.audio) {
      const wasPlaying = !this.audio.paused;
      this.audio.pause();
      this.audio.src = url;
      this.audio.load();
      if (wasPlaying) {
        void this.waitForMediaReady(this.audio)
          .then(() => this.audio?.play())
          .catch(err => console.error('[AudioEngine] main track load failed:', err));
      }
    }
    if (this.btAudio) {
      this.btAudio.src = url;
      this.btAudio.load();
    }
    console.log('[AudioEngine] setTrack | url:', url, '| audio:', !!this.audio, '| btAudio:', !!this.btAudio);
  }

  public async play(serverStartTime: number, triggerDelay: number, hostTime: number): Promise<void> {
    if (!this.audio || !this.ctx) this.init();
    if (!this.audio || !this.ctx) return;

    if (this.ctx.state !== 'running') {
      await this.ctx.resume();
    }
    if (this.ctx.state !== 'running') {
      throw new Error(`AudioContext is ${this.ctx.state} after resume`);
    }

    const nowServerTime = Date.now();
    const timeElapsed = (nowServerTime - serverStartTime) / 1000;
    const targetAudioTime = hostTime + timeElapsed + (this.latencyOffsetMs / 1000);
    const triggerInMs = Math.max(0, triggerDelay - (nowServerTime - serverStartTime));

    console.log('[AudioEngine] play | src:', this.audio.src, '| btSrc:', this.btAudio?.src, '| target:', targetAudioTime.toFixed(2), '| triggerMs:', triggerInMs);

    await new Promise<void>(resolve => window.setTimeout(resolve, triggerInMs));

    const mainAudio = this.audio;
    if (!mainAudio) return;

    // A streamed response has no metadata until yt-dlp has produced the
    // first bytes. Waiting here prevents a premature play() from turning a
    // transient loading state into a misleading NotSupportedError.
    await this.waitForMediaReady(mainAudio);
    mainAudio.currentTime = Math.max(0, targetAudioTime);
    await mainAudio.play();

    if (this.btAudio) {
      try {
        await this.waitForMediaReady(this.btAudio);
        this.btAudio.currentTime = Math.max(0, targetAudioTime);
        await this.btAudio.play();
      } catch (err) {
        console.error('[AudioEngine] btAudio play failed:', err);
      }
    }
  }

  private waitForMediaReady(audio: HTMLAudioElement, timeoutMs = 20000): Promise<void> {
    if (audio.error) {
      return Promise.reject(audio.error);
    }
    if (audio.readyState >= HTMLMediaElement.HAVE_METADATA) {
      return Promise.resolve();
    }

    return new Promise((resolve, reject) => {
      let timeoutId: number | undefined;

      const cleanup = () => {
        audio.removeEventListener('loadedmetadata', onReady);
        audio.removeEventListener('canplay', onReady);
        audio.removeEventListener('error', onError);
        if (timeoutId !== undefined) window.clearTimeout(timeoutId);
      };
      const onReady = () => {
        cleanup();
        resolve();
      };
      const onError = () => {
        cleanup();
        reject(audio.error || new Error('Audio stream failed to load'));
      };

      audio.addEventListener('loadedmetadata', onReady, { once: true });
      audio.addEventListener('canplay', onReady, { once: true });
      audio.addEventListener('error', onError, { once: true });
      timeoutId = window.setTimeout(() => {
        cleanup();
        reject(new Error(`Audio stream did not become playable within ${timeoutMs}ms`));
      }, timeoutMs);
    });
  }

  public pause() {
    if (this.audio) this.audio.pause();
    if (this.btAudio) this.btAudio.pause();
  }

  public seek(currentTime: number, serverStartTime: number) {
    if (!this.audio) return;
    const nowServerTime = Date.now();
    const timeElapsed = (nowServerTime - serverStartTime) / 1000;
    const targetAudioTime = currentTime + timeElapsed + (this.latencyOffsetMs / 1000);
    this.audio.currentTime = Math.max(0, targetAudioTime);
    if (this.btAudio) this.btAudio.currentTime = Math.max(0, targetAudioTime);
  }

  public setChannel(channel: ChannelType) {
    this.activeChannel = channel;
    this.applyChannelRouting();
  }

  public setLatencyOffset(offsetMs: number) {
    this.latencyOffsetMs = offsetMs;
  }

  public setVolume(volume: number) {
    if (this.audio) this.audio.volume = volume;
    if (this.btAudio) this.btAudio.volume = volume;
  }

  public async setSinkDevice(deviceId: string): Promise<boolean> {
    this.currentSinkId = deviceId;
    this.init();
    if (this.ctx && typeof (this.ctx as any).setSinkId === 'function') {
      try {
        await (this.ctx as any).setSinkId(deviceId);
        return true;
      } catch (err) {
        console.error('Failed to set audio sink:', err);
        return false;
      }
    }
    if (this.audio && typeof (this.audio as any).setSinkId === 'function') {
      try {
        await (this.audio as any).setSinkId(deviceId);
        return true;
      } catch (err) {
        console.error('Failed to set audio sink:', err);
        return false;
      }
    }
    return false;
  }

  public playTestTone() {
    if (!this.ctx) this.init();
    if (!this.ctx) return;

    if (this.ctx.state === 'suspended') this.ctx.resume();

    const osc = this.ctx.createOscillator();
    const gainNode = this.ctx.createGain();

    osc.type = 'sine';
    osc.frequency.setValueAtTime(600, this.ctx.currentTime);

    osc.connect(gainNode);
    if (this.panner) gainNode.connect(this.panner);
    else gainNode.connect(this.ctx.destination);

    gainNode.gain.setValueAtTime(0, this.ctx.currentTime);
    gainNode.gain.linearRampToValueAtTime(0.3, this.ctx.currentTime + 0.05);
    gainNode.gain.setValueAtTime(0.3, this.ctx.currentTime + 0.3);
    gainNode.gain.linearRampToValueAtTime(0, this.ctx.currentTime + 0.4);

    osc.start(this.ctx.currentTime);
    osc.stop(this.ctx.currentTime + 0.4);
  }

  public getAudioElement() {
    return this.audio;
  }

  public getAnalyser(): AnalyserNode | null {
    if (!this.ctx || !this.source) return null;
    const analyser = this.ctx.createAnalyser();
    analyser.fftSize = 256;
    this.source.disconnect();
    this.source.connect(analyser);
    if (this.panner) analyser.connect(this.panner);
    return analyser;
  }

  public syncPlaybackDrift(serverCurrentTime: number, serverLastUpdated: number, rttOffset: number) {
    if (!this.audio || this.audio.paused) return;

    const nowServerTime = Date.now() + rttOffset;
    const timeElapsed = (nowServerTime - serverLastUpdated) / 1000;
    const targetTime = serverCurrentTime + timeElapsed + (this.latencyOffsetMs / 1000);
    const drift = this.audio.currentTime - targetTime;

    if (Math.abs(drift) > 0.15) {
      this.audio.currentTime = Math.max(0, targetTime);
      if (this.btAudio) this.btAudio.currentTime = Math.max(0, targetTime);
    } else if (Math.abs(drift) > 0.02) {
      const rate = drift > 0 ? 0.97 : 1.03;
      this.audio.playbackRate = rate;
      if (this.btAudio) this.btAudio.playbackRate = rate;
    } else {
      this.audio.playbackRate = 1.0;
      if (this.btAudio) this.btAudio.playbackRate = 1.0;
    }
  }

  private applyChannelRouting() {
    if (!this.panner || !this.filter) return;

    this.filter.frequency.setValueAtTime(20000, this.ctx?.currentTime || 0);

    switch (this.activeChannel) {
      case 'left':
        this.panner.pan.setValueAtTime(-1.0, this.ctx?.currentTime || 0);
        break;
      case 'right':
        this.panner.pan.setValueAtTime(1.0, this.ctx?.currentTime || 0);
        break;
      case 'center':
        this.panner.pan.setValueAtTime(0.0, this.ctx?.currentTime || 0);
        break;
      case 'sub':
        this.panner.pan.setValueAtTime(0.0, this.ctx?.currentTime || 0);
        this.filter.frequency.setValueAtTime(120, this.ctx?.currentTime || 0);
        break;
      case 'all':
      default:
        this.panner.pan.setValueAtTime(0.0, this.ctx?.currentTime || 0);
        break;
    }
  }

  public destroy() {
    if (this.audio) {
      this.audio.pause();
      this.audio.src = '';
      this.audio = null;
    }
    if (this.btAudio) {
      this.btAudio.pause();
      this.btAudio.src = '';
      this.btAudio = null;
    }
    if (this.ctx) {
      this.ctx.close();
      this.ctx = null;
    }
    this.source = null;
    this.panner = null;
    this.filter = null;
    this.gain = null;
  }
}

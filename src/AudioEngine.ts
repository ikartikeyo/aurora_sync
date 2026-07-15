import type { ChannelType } from './types';

export class AudioEngine {
  private ctx: AudioContext | null = null;
  private audio: HTMLAudioElement | null = null;
  private source: MediaElementAudioSourceNode | null = null;
  private panner: StereoPannerNode | null = null;
  private filter: BiquadFilterNode | null = null;
  private gain: GainNode | null = null;
  
  private activeChannel: ChannelType = 'all';
  private latencyOffsetMs: number = 0; // manual correction (ms)
  private streamUrl: string = '';
  private currentSinkId: string = '';

  constructor() {
    // Audio engine initialized, needs gesture to start AudioContext
  }

  public init() {
    if (this.ctx) return;

    // Create audio context
    const AudioContextClass = window.AudioContext || (window as any).webkitAudioContext;
    this.ctx = new AudioContextClass();

    // Create HTML audio element
    this.audio = new Audio(this.streamUrl);
    this.audio.crossOrigin = 'anonymous';
    this.audio.preload = 'auto';

    // Build Web Audio node graph
    this.source = this.ctx.createMediaElementSource(this.audio);
    this.panner = this.ctx.createStereoPanner();
    this.filter = this.ctx.createBiquadFilter();
    this.gain = this.ctx.createGain();

    // Configure filter (for subwoofer role)
    this.filter.type = 'lowpass';
    this.filter.frequency.value = 120; // default subwoofer cutoff

    // Connect node graph
    // source -> panner -> filter -> gain -> destination
    this.source.connect(this.panner);
    this.panner.connect(this.filter);
    this.filter.connect(this.gain);
    this.gain.connect(this.ctx.destination);

    // Initial state
    this.applyChannelRouting();
    
    if (this.currentSinkId && typeof (this.audio as any).setSinkId === 'function') {
      (this.audio as any).setSinkId(this.currentSinkId).catch(console.error);
    }
  }

  public setTrack(url: string) {
    this.streamUrl = url;
    if (this.audio) {
      const isPlaying = !this.audio.paused;
      this.audio.src = url;
      this.audio.load();
      if (isPlaying) {
        this.audio.play().catch(console.error);
      }
    }
  }

  public play(serverStartTime: number, triggerDelay: number, hostTime: number) {
    if (!this.audio || !this.ctx) this.init();
    if (!this.audio || !this.ctx) return;

    if (this.ctx.state === 'suspended') {
      this.ctx.resume();
    }

    // Server says the playback is at hostTime.
    // It was issued at serverStartTime (absolute server clock time).
    // Let's compute how much time has elapsed since the command was issued:
    const nowServerTime = Date.now(); // Assume client-server clock is synced
    const timeElapsed = (nowServerTime - serverStartTime) / 1000;
    
    // Target playback position = hostTime + timeElapsed + (latencyOffset / 1000)
    // If we have a Bluetooth speaker, it plays sound late. So we seek slightly *ahead*
    // to compensate! E.g. if speaker is 200ms late, we seek 0.2s ahead so the audio
    // aligns in the room.
    const targetAudioTime = hostTime + timeElapsed + (this.latencyOffsetMs / 1000);

    const triggerInMs = Math.max(0, triggerDelay - (nowServerTime - serverStartTime));

    setTimeout(() => {
      if (!this.audio) return;
      
      this.audio.currentTime = Math.max(0, targetAudioTime);
      this.audio.play().catch(err => {
        console.error('Audio play failed, waiting for user gesture:', err);
      });
    }, triggerInMs);
  }

  public pause() {
    if (this.audio) {
      this.audio.pause();
    }
  }

  public seek(currentTime: number, serverStartTime: number) {
    if (!this.audio) return;
    const nowServerTime = Date.now();
    const timeElapsed = (nowServerTime - serverStartTime) / 1000;
    const targetAudioTime = currentTime + timeElapsed + (this.latencyOffsetMs / 1000);
    this.audio.currentTime = Math.max(0, targetAudioTime);
  }

  public setChannel(channel: ChannelType) {
    this.activeChannel = channel;
    this.applyChannelRouting();
  }

  public setLatencyOffset(offsetMs: number) {
    this.latencyOffsetMs = offsetMs;
  }

  public setVolume(volume: number) {
    if (this.audio) {
      this.audio.volume = volume;
    }
  }

  public async setSinkDevice(deviceId: string): Promise<boolean> {
    this.currentSinkId = deviceId;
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

    if (this.ctx.state === 'suspended') {
      this.ctx.resume();
    }

    const osc = this.ctx.createOscillator();
    const gainNode = this.ctx.createGain();

    osc.type = 'sine';
    osc.frequency.setValueAtTime(600, this.ctx.currentTime); // 600Hz tone

    // Connect oscillator to our panner and lowpass so it respects the channel routing
    osc.connect(gainNode);
    if (this.panner) {
      gainNode.connect(this.panner);
    } else {
      gainNode.connect(this.ctx.destination);
    }

    // Fade in and out quickly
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
    // Inject analyser right after source
    this.source.disconnect();
    this.source.connect(analyser);
    if (this.panner) {
      analyser.connect(this.panner);
    }
    return analyser;
  }

  public syncPlaybackDrift(serverCurrentTime: number, serverLastUpdated: number, rttOffset: number) {
    if (!this.audio || this.audio.paused) return;

    // Calculate where we should be
    const nowServerTime = Date.now() + rttOffset;
    const timeElapsed = (nowServerTime - serverLastUpdated) / 1000;
    const targetTime = serverCurrentTime + timeElapsed + (this.latencyOffsetMs / 1000);

    const drift = this.audio.currentTime - targetTime;

    // If drift is substantial (> 150ms), seek directly
    if (Math.abs(drift) > 0.15) {
      console.log(`Playback drift detected (${Math.round(drift * 1000)}ms). Seeking to sync...`);
      this.audio.currentTime = Math.max(0, targetTime);
    } 
    // If drift is minor but noticeable (20ms - 150ms), adjust playbackRate slightly to catch up smoothly!
    else if (Math.abs(drift) > 0.02) {
      if (drift > 0) {
        // We are ahead, slow down slightly
        this.audio.playbackRate = 0.97;
      } else {
        // We are behind, speed up slightly
        this.audio.playbackRate = 1.03;
      }
    } 
    // Drift is negligible, return to normal speed
    else {
      this.audio.playbackRate = 1.0;
    }
  }

  private applyChannelRouting() {
    if (!this.panner || !this.filter) return;

    // Reset lowpass bypass by default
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
        // Turn on low-pass filter to only let bass through (cutoff 120Hz)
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

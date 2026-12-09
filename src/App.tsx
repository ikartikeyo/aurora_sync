import React, { useState, useEffect, useRef } from 'react';
import { AudioEngine } from './AudioEngine';
import type { Track, Receiver, RoomState, ChannelType } from './types';

const BACKEND_URL = import.meta.env.PROD 
  ? 'https://aurora-backend-uh5v.onrender.com' 
  : ''; // relative path proxied in dev

const WS_BACKEND_URL = import.meta.env.PROD 
  ? 'wss://aurora-backend-uh5v.onrender.com/socket' 
  : null; // dynamic fallback in dev

export default function App() {
  // App Shell States
  const [role, setRole] = useState<'select' | 'host' | 'receiver'>('select');
  const [roomCode, setRoomCode] = useState<string>('');
  const [deviceName, setDeviceName] = useState<string>(() => {
    const ua = navigator.userAgent;
    let browser = 'Device';
    if (ua.includes('Chrome')) browser = 'Chrome';
    else if (ua.includes('Firefox')) browser = 'Firefox';
    else if (ua.includes('Safari')) browser = 'Safari';
    
    let platform = 'PC';
    if (ua.includes('Android')) platform = 'Android';
    else if (ua.includes('iPhone')) platform = 'iPhone';
    
    const randomId = Math.floor(100 + Math.random() * 900);
    return `${browser} ${platform} ${randomId}`;
  });
  
  // Connection and Room States
  const [connected, setConnected] = useState<boolean>(false);
  const [myDeviceId, setMyDeviceId] = useState<string>('');
  const [receivers, setReceivers] = useState<Receiver[]>([]);
  const [roomState, setRoomState] = useState<RoomState>({
    playing: false,
    currentTime: 0,
    lastUpdated: 0,
    track: null
  });

  // Bluetooth Emulation Scanning & Discoverable States
  const [isDiscoverable, setIsDiscoverable] = useState<boolean>(false);
  const [isScanning, setIsScanning] = useState<boolean>(false);
  const [scannedDevices, setScannedDevices] = useState<Array<{ id: string, deviceName: string }>>([]);
  const [pairingTarget, setPairingTarget] = useState<{ hostId: string, hostName: string } | null>(null);
  const [pairingLoading, setPairingLoading] = useState<string | null>(null); // target receiver deviceId

  // Audio Configuration
  const [activeChannel, setActiveChannel] = useState<ChannelType>('all');
  const [latencyOffset, setLatencyOffset] = useState<number>(0);
  const [localDevices, setLocalDevices] = useState<MediaDeviceInfo[]>([]);
  const [selectedLocalSink, setSelectedLocalSink] = useState<string>('');
  const [btSpeakerName, setBtSpeakerName] = useState<string | null>(null);
  const [btSinkId, setBtSinkId] = useState<string>('');
  
  // Search & Links
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [searchResults, setSearchResults] = useState<Track[]>([]);
  const [linkInput, setLinkInput] = useState<string>('');
  
  // Interface Helpers
  const [loading, setLoading] = useState<boolean>(false);
  const [searchLoading, setSearchLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [playbackTime, setPlaybackTime] = useState<number>(0);
  const [audioActivated, setAudioActivated] = useState<boolean>(false);

  // Refs
  const wsRef = useRef<WebSocket | null>(null);
  const audioEngineRef = useRef<AudioEngine | null>(null);
  const rttOffsetRef = useRef<number>(0);
  const pingIntervalRef = useRef<any>(null);
  const scanIntervalRef = useRef<any>(null);
  const visualizerAnimRef = useRef<number | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const roleRef = useRef<'select' | 'host' | 'receiver'>(role);
  const roomStateRef = useRef<RoomState>(roomState);
  const audioActivatedRef = useRef<boolean>(audioActivated);

  // Keep refs in sync with state
  useEffect(() => { roleRef.current = role; }, [role]);
  useEffect(() => { roomStateRef.current = roomState; }, [roomState]);
  useEffect(() => { audioActivatedRef.current = audioActivated; }, [audioActivated]);

  // Sync Timer for local progress bar
  useEffect(() => {
    let timer: any;
    timer = setInterval(() => {
      const audio = audioEngineRef.current?.getAudioElement();
      if (audio && !isNaN(audio.duration)) {
        setPlaybackTime(audio.currentTime);
        // Dynamically update track duration in roomState if it is 0/unknown
        if (roomState.track && roomState.track.duration === 0 && audio.duration > 0) {
          setRoomState(prev => prev.track ? {
            ...prev,
            track: { ...prev.track, duration: audio.duration }
          } : prev);
        }
      } else if (!roomState.playing) {
        setPlaybackTime(roomState.currentTime);
      } else {
        // Fallback progress tick if audio element is not active yet
        setPlaybackTime(prev => {
          if (roomState.track && prev >= roomState.track.duration) {
            return roomState.track.duration;
          }
          return prev + 0.25;
        });
      }
    }, 250);
    return () => clearInterval(timer);
  }, [roomState.playing, role, roomState.currentTime, roomState.track]);

  // Sync loop for receiver drift correction
  useEffect(() => {
    let syncTimer: any;
    if (role === 'receiver') {
      syncTimer = setInterval(() => {
        const state = roomStateRef.current;
        if (!state.playing || !state.track) return;

        audioEngineRef.current?.syncPlaybackDrift(
          state.currentTime,
          state.lastUpdated,
          rttOffsetRef.current
        );
      }, 2000); // Check every 2s
    }
    return () => clearInterval(syncTimer);
  }, [role, latencyOffset]);

  // Check URL query parameters for auto-joining a room
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const joinCode = params.get('join');
    if (joinCode) {
      setRoomCode(joinCode.toUpperCase());
      setRole('receiver');
    }
  }, []);

  // Set up Audio Engine and YouTube Iframe API
  useEffect(() => {
    audioEngineRef.current = new AudioEngine();

    return () => {
      audioEngineRef.current?.destroy();
      if (pingIntervalRef.current) clearInterval(pingIntervalRef.current);
      if (scanIntervalRef.current) clearInterval(scanIntervalRef.current);
      if (visualizerAnimRef.current) cancelAnimationFrame(visualizerAnimRef.current);
    };
  }, []);

  // Web Audio Visualizer Loop
  const startVisualizer = () => {
    if (visualizerAnimRef.current) cancelAnimationFrame(visualizerAnimRef.current);
    
    const canvas = canvasRef.current;
    if (!canvas) return;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const analyser = audioEngineRef.current?.getAnalyser();

    let bufferLength = 64;
    let dataArray = new Uint8Array(bufferLength);
    if (analyser) {
      bufferLength = analyser.frequencyBinCount;
      dataArray = new Uint8Array(bufferLength);
    }

    const draw = () => {
      visualizerAnimRef.current = requestAnimationFrame(draw);

      if (analyser) {
        analyser.getByteFrequencyData(dataArray);
      } else if (roomState.playing) {
        // Generate beautiful animated mock frequencies for YouTube playback
        for (let i = 0; i < bufferLength; i++) {
          const time = Date.now() * 0.003;
          const wave = Math.sin(time + i * 0.1) * Math.cos(time * 0.5 + i * 0.05);
          dataArray[i] = Math.max(5, Math.floor((wave + 1) * 70 + Math.random() * 20));
        }
      } else {
        // Flat line/idle wave
        for (let i = 0; i < bufferLength; i++) {
          dataArray[i] = 5;
        }
      }

      ctx.fillStyle = 'rgba(11, 15, 25, 0.2)';
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      const barWidth = (canvas.width / bufferLength) * 2.5;
      let barHeight;
      let x = 0;

      for (let i = 0; i < bufferLength; i++) {
        barHeight = dataArray[i] / 2;

        const grad = ctx.createLinearGradient(0, canvas.height, 0, 0);
        grad.addColorStop(0, '#00f2fe'); // Cyan
        grad.addColorStop(1, '#f72585'); // Magenta

        ctx.fillStyle = grad;
        ctx.fillRect(x, canvas.height - barHeight, barWidth - 2, barHeight);

        x += barWidth;
      }
    };

    draw();
  };

  const activateAudioSystem = () => {
    const audioEngine = audioEngineRef.current;
    if (!audioEngine) return;

    void audioEngine.activate().then(() => {
      setAudioActivated(true);
      setError(null);
    }).catch((err) => {
      setAudioActivated(false);
      console.error('Unable to activate browser audio:', err);
      setError('Unable to activate browser audio. Please try again.');
    });
  };

  const playOrSetupTrack = (track: Track, isPlayingState: boolean, currentTime: number = 0, serverTimestamp: number = Date.now()) => {
    let streamUrl: string;
    const isStreamUrl = track.url.startsWith('/api/stream') || track.url.includes('/api/stream?url=');

    if (isStreamUrl) {
      // Search/Spotify responses can contain an absolute URL generated behind
      // Render's proxy. Normalize that URL to the HTTPS backend configured by
      // the frontend so Chrome does not attempt a mixed-content media request.
      const parsed = new URL(track.url, window.location.origin);
      const streamPath = `${parsed.pathname}${parsed.search}`;
      streamUrl = BACKEND_URL ? `${BACKEND_URL}${streamPath}` : streamPath;
    } else {
      streamUrl = `${BACKEND_URL}/api/stream?url=${encodeURIComponent(track.url)}`;
    }

    audioEngineRef.current?.setTrack(streamUrl);
    if (isPlayingState) {
      const audioEngine = audioEngineRef.current;
      if (audioEngine) {
        void audioEngine.play(serverTimestamp, 250, currentTime).catch((err) => {
          console.error('[AudioEngine] playback failed:', err);
        });
      }
    } else {
      audioEngineRef.current?.pause();
    }
  };

  // Start WebSocket connection
  const connectWebSocket = (code: string, isHostRole: boolean, autoScan: boolean = false) => {
    setLoading(true);
    setError(null);

    const loc = window.location;
    const wsUrl = WS_BACKEND_URL || `${loc.protocol === 'https:' ? 'wss:' : 'ws:'}//${loc.host}/socket`;

    const ws = new WebSocket(wsUrl);
    wsRef.current = ws;

    ws.onopen = () => {
      setConnected(true);
      console.log('WS Connection established');
      
      audioEngineRef.current?.init();

      if (isHostRole) {
        // Create the room before scanning so the host can queue and play music
        // even when no receiver has been paired yet.
        ws.send(JSON.stringify({ type: 'create_room' }));
        if (autoScan) startDiscoveryScanning();
      } else {
        // If receiver has a room code, join it. If not, they wait in discoverable pairing mode
        if (code) {
          ws.send(JSON.stringify({
            type: 'join_room',
            code,
            deviceName,
            channel: activeChannel
          }));
        } else {
          setLoading(false);
          // Auto register as discoverable if joining discoverable pool
          ws.send(JSON.stringify({
            type: 'register_discoverable',
            deviceName,
            discoverable: true
          }));
          setIsDiscoverable(true);
        }
      }

      // Start ping loop for time sync
      if (pingIntervalRef.current) clearInterval(pingIntervalRef.current);
      pingIntervalRef.current = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'ping', timestamp: Date.now() }));
        }
      }, 3000);
    };

    ws.onmessage = (event) => {
      const data = JSON.parse(event.data);

      switch (data.type) {
        case 'connected':
          setMyDeviceId(data.deviceId);
          break;

        case 'room_created':
          setRoomCode(data.code);
          setLoading(false);
          break;

        case 'room_joined':
          setRoomCode(data.code);
          setRoomState(data.state);
          setActiveChannel(data.channel);
          setIsDiscoverable(false); // turn off discoverable on pair success
          
          if (data.state.track) {
            playOrSetupTrack(data.state.track, data.state.playing, data.state.currentTime, data.state.lastUpdated);
            startVisualizer();
          }

          setPlaybackTime(data.state.currentTime);
          setLoading(false);
          enumerateDevices(); // populate output device list on join
          break;

        case 'pong': {
          const now = Date.now();
          const rtt = now - data.clientTimestamp;
          const offset = data.serverTimestamp - (data.clientTimestamp + rtt / 2);
          rttOffsetRef.current = offset;

          ws.send(JSON.stringify({ type: 'update_ping', ping: rtt }));
          break;
        }

        // Bluetooth Emulation scan results
        case 'scan_results':
          setScannedDevices(data.devices);
          break;

        // Consent request on Receiver
        case 'pair_request':
          setPairingTarget({ hostId: data.hostId, hostName: data.hostName });
          break;

        // Pairing Success notifications
        case 'pair_success':
          if (roleRef.current === 'host') {
            setPairingLoading(null);
          } else {
            setPairingTarget(null);
            setIsDiscoverable(false);
          }
          break;

        case 'pair_declined':
          if (roleRef.current === 'host') {
            setPairingLoading(null);
            alert(`${data.deviceName} declined the pairing request.`);
          }
          break;

        case 'device_connected':
          setReceivers(prev => {
            if (prev.some(r => r.id === data.deviceId)) return prev;
            return [...prev, {
              id: data.deviceId,
              deviceName: data.deviceName,
              channel: data.channel,
              ping: 0
            }];
          });
          break;

        case 'device_disconnected':
          setReceivers(prev => prev.filter(r => r.id !== data.deviceId));
          break;

        case 'device_ping_update':
          setReceivers(prev => prev.map(r => r.id === data.deviceId ? { ...r, ping: data.ping } : r));
          break;

        case 'device_channel_updated':
          setReceivers(prev => prev.map(r => r.id === data.deviceId ? { ...r, channel: data.channel } : r));
          break;

        case 'track_selected':
          setRoomState(prev => ({
            ...prev,
            track: data.track,
            playing: false,
            currentTime: 0,
            lastUpdated: Date.now()
          }));
          setPlaybackTime(0);
          playOrSetupTrack(data.track, false);
          if (audioActivatedRef.current) {
            audioEngineRef.current?.activate().catch((err) => {
              console.warn('Unable to prepare the selected track for playback:', err);
            });
          }
          startVisualizer();
          break;

        case 'play':
          setRoomState(prev => ({
            ...prev,
            playing: true,
            currentTime: data.currentTime,
            lastUpdated: data.serverTimestamp
          }));
          
          if (roomStateRef.current.track) {
            const audioEngine = audioEngineRef.current;
            if (audioEngine) {
              void audioEngine.play(data.serverTimestamp, data.triggerDelay, data.currentTime).catch((err) => {
                console.error('[AudioEngine] playback failed:', err);
              });
            }
          }
          break;

        case 'pause':
          setRoomState(prev => ({ ...prev, playing: false, currentTime: data.currentTime }));
          
          if (roomStateRef.current.track) audioEngineRef.current?.pause();
          break;

        case 'seek':
          setRoomState(prev => ({
            ...prev,
            currentTime: data.currentTime,
            lastUpdated: data.serverTimestamp
          }));
          
          if (roomStateRef.current.track) audioEngineRef.current?.seek(data.currentTime, data.serverTimestamp);
          break;

        case 'channel_updated':
          setActiveChannel(data.channel);
          audioEngineRef.current?.setChannel(data.channel);
          break;

        case 'play_test_tone':
          audioEngineRef.current?.playTestTone();
          break;

        case 'host_disconnected':
          setError('Host disconnected. Sync session closed.');
          disconnect();
          break;

        case 'error':
          setError(data.message);
          setLoading(false);
          disconnect();
          break;
      }
    };

    ws.onerror = (err) => {
      console.error('WebSocket error:', err);
      setError('Connection failed. Please ensure the server is running.');
      setLoading(false);
    };

    ws.onclose = () => {
      setConnected(false);
      if (pingIntervalRef.current) clearInterval(pingIntervalRef.current);
      if (scanIntervalRef.current) clearInterval(scanIntervalRef.current);
    };
  };



  // Host clicks "Scan for Nearby speakers"
  const startDiscoveryScanning = () => {
    setIsScanning(true);
    setScannedDevices([]);
    
    const performScan = () => {
      if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
        wsRef.current.send(JSON.stringify({ type: 'scan_devices' }));
      }
    };

    performScan();
    if (scanIntervalRef.current) clearInterval(scanIntervalRef.current);
    scanIntervalRef.current = setInterval(performScan, 2000); // Scan every 2s
  };

  const stopDiscoveryScanning = () => {
    setIsScanning(false);
    if (scanIntervalRef.current) {
      clearInterval(scanIntervalRef.current);
      scanIntervalRef.current = null;
    }
  };

  const handleScanInit = () => {
    setRole('host');
    connectWebSocket('', true, true);
  };

  const handleJoinRoom = (e: React.FormEvent) => {
    e.preventDefault();
    if (!roomCode) {
      setError('Please enter a room code');
      return;
    }
    setRole('receiver');
    connectWebSocket(roomCode, false);
  };

  // Receiver registers discoverable mode
  const handleDiscoverableInit = () => {
    setRole('receiver');
    connectWebSocket('', false);
  };

  const toggleDiscoverableMode = (enabled: boolean) => {
    setIsDiscoverable(enabled);
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({
        type: 'register_discoverable',
        deviceName,
        discoverable: enabled
      }));
    }
  };

  // Pairing requests
  const requestPairing = (targetId: string) => {
    setPairingLoading(targetId);
    wsRef.current?.send(JSON.stringify({
      type: 'pair_request',
      targetId,
      hostName: deviceName
    }));
  };

  const respondPairingRequest = (accepted: boolean) => {
    if (!pairingTarget) return;
    wsRef.current?.send(JSON.stringify({
      type: 'pair_response',
      hostId: pairingTarget.hostId,
      accepted
    }));
    setPairingTarget(null);
  };

  const disconnect = () => {
    if (wsRef.current) wsRef.current.close();
    if (pingIntervalRef.current) clearInterval(pingIntervalRef.current);
    if (scanIntervalRef.current) clearInterval(scanIntervalRef.current);
    if (visualizerAnimRef.current) cancelAnimationFrame(visualizerAnimRef.current);
    
    audioEngineRef.current?.destroy();
    audioEngineRef.current = new AudioEngine();

    setConnected(false);
    setIsDiscoverable(false);
    setIsScanning(false);
    setScannedDevices([]);
    setPairingTarget(null);
    setPairingLoading(null);
    setReceivers([]);
    setRoomState({ playing: false, currentTime: 0, lastUpdated: 0, track: null });
    setPlaybackTime(0);
    setSearchResults([]);
    setLinkInput('');
    setBtSinkId('');
    setBtSpeakerName(null);
    setSelectedLocalSink('');
    setLocalDevices([]);
  };

  // Host Sync Actions
  const hostSelectTrack = (track: Track) => {
    // Prepare both output elements during the queue click user gesture.
    playOrSetupTrack(track, false);
    void audioEngineRef.current?.activate().catch((err) => {
      console.warn('Unable to unlock audio for the selected track:', err);
    });
    wsRef.current?.send(JSON.stringify({
      type: 'select_track',
      track
    }));
    setSearchResults([]);
    setSearchQuery('');
  };

  const hostPlay = () => {
    void audioEngineRef.current?.activate().catch((err) => {
      console.warn('Unable to unlock audio for playback:', err);
    });
    wsRef.current?.send(JSON.stringify({
      type: 'play',
      currentTime: playbackTime
    }));
  };

  const hostPause = () => {
    wsRef.current?.send(JSON.stringify({
      type: 'pause',
      currentTime: playbackTime
    }));
  };

  const hostSeek = (time: number) => {
    setPlaybackTime(time);
    wsRef.current?.send(JSON.stringify({
      type: 'seek',
      currentTime: time
    }));
  };

  const handleChannelChange = (channel: ChannelType, targetDeviceId?: string) => {
    if (role === 'host' && targetDeviceId) {
      wsRef.current?.send(JSON.stringify({
        type: 'change_channel',
        deviceId: targetDeviceId,
        channel
      }));
    } else {
      setActiveChannel(channel);
      audioEngineRef.current?.setChannel(channel);
      if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
        wsRef.current.send(JSON.stringify({
          type: 'change_channel',
          channel
        }));
      }
    }
  };

  const testReceiverTone = (rxId: string) => {
    wsRef.current?.send(JSON.stringify({
      type: 'test_channel',
      deviceId: rxId
    }));
  };

  const adjustLatencyOffset = (delta: number) => {
    setLatencyOffset(prev => {
      const newVal = Math.max(-300, Math.min(300, prev + delta));
      audioEngineRef.current?.setLatencyOffset(newVal);

      if (roomStateRef.current.playing) {
        audioEngineRef.current?.seek(playbackTime, Date.now() - rttOffsetRef.current);
      }
      return newVal;
    });
  };

  const handleLatencyChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = parseInt(e.target.value, 10);
    setLatencyOffset(val);
  };

  const commitLatencyOffset = () => {
    audioEngineRef.current?.setLatencyOffset(latencyOffset);

    if (roomStateRef.current.playing) {
      audioEngineRef.current?.seek(playbackTime, Date.now() - rttOffsetRef.current);
    }
  };

  const handleUrlSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!linkInput) return;

    void audioEngineRef.current?.activate().catch((err) => {
      console.warn('Unable to unlock audio from the Load action:', err);
    });
    setSearchLoading(true);
    setError(null);
    try {
      if (linkInput.startsWith('http://') || linkInput.startsWith('https://')) {
        const urlObj = new URL(linkInput);
        const filename = urlObj.pathname.split('/').pop() || '';
        const isAudioExt = /\.(mp3|m4a|wav|ogg|aac|flac|webm)(\?.*)?$/i.test(filename);
        const isCommonAudioHost = urlObj.hostname.includes('archive.org') || urlObj.hostname.includes('soundcloud.com') || urlObj.pathname.includes('/stream') || urlObj.pathname.includes('/audio');
        
        if (isAudioExt || isCommonAudioHost) {
          const directTrack: Track = {
            url: linkInput,
            title: decodeURIComponent(filename.split('?')[0]) || 'Direct Audio Stream',
            artist: urlObj.hostname || 'External URL',
            duration: 0,
            thumbnail: 'https://images.unsplash.com/photo-1614680376593-902f74fa0d41?w=150'
          };
          hostSelectTrack(directTrack);
          setLinkInput('');
          return;
        }
      }

      let endpoint = '';
      if (linkInput.includes('spotify.com')) {
        endpoint = `${BACKEND_URL}/api/spotify?url=${encodeURIComponent(linkInput)}`;
      } else {
        endpoint = `${BACKEND_URL}/api/search?q=${encodeURIComponent(linkInput)}`;
      }

      const res = await fetch(endpoint);
      const data = await res.json();

      if (data.error) {
        setError(data.error);
      } else if (data.videos && data.videos.length > 0) {
        // Always show results list — let user pick, even for YouTube URLs
        setSearchResults(data.videos);
      } else if (data.title) {
        hostSelectTrack(data);
      } else {
        setError('No results found');
      }
    } catch (err) {
      console.error(err);
      setError('Failed to load. Check network.');
    } finally {
      setSearchLoading(false);
      setLinkInput('');
    }
  };

  const handleQuerySearch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!searchQuery) return;

    setSearchLoading(true);
    setError(null);
    try {
      const res = await fetch(`${BACKEND_URL}/api/search?q=${encodeURIComponent(searchQuery)}`);
      const data = await res.json();
      if (data.error) {
        setError(data.error);
      } else {
        setSearchResults(data.videos || []);
      }
    } catch (err) {
      console.error(err);
      setError('Search failed');
    } finally {
      setSearchLoading(false);
    }
  };

  // Enumerate speaker outputs — must be called after a user gesture for mic permission
  const enumerateDevices = async () => {
    try {
      // Chrome requires mic permission before it reveals real device labels
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true }).catch(() => null);
      if (stream) stream.getTracks().forEach(t => t.stop());

      const devices = await navigator.mediaDevices.enumerateDevices();
      const outputs = devices.filter(d => d.kind === 'audiooutput');
      setLocalDevices(outputs);
      return outputs;
    } catch (err) {
      console.warn('Speaker enumeration failed', err);
      return [];
    }
  };

  // Route the MAIN audio element (laptop speaker) to a chosen output
  const changeLocalAudioSink = async (deviceId: string, label: string) => {
    setSelectedLocalSink(deviceId);
    if (!audioEngineRef.current) return;
    try {
      const routed = await audioEngineRef.current.setSinkDevice(deviceId);
      if (routed) {
        console.log('Main audio routed to:', label);
      } else {
        setError('Audio output selection is not supported in this browser.');
      }
    } catch (err: any) {
      setError('Failed to route main audio: ' + err.message);
    }
  };

  // Connect BT speaker as a SECOND parallel output (mirrors same stream)
  const connectBTSpeaker = async (deviceId: string, label: string) => {
    if (!audioEngineRef.current) return;
    // Do NOT call init() here — setBTSink uses a plain Audio element
    // outside the Web Audio graph. init() is not needed for setSinkId.
    const ok = await audioEngineRef.current.setBTSink(deviceId);
    if (ok) {
      setBtSinkId(deviceId);
      setBtSpeakerName(label);
    } else {
      const hasSinkId = typeof (document.createElement('audio') as any).setSinkId === 'function';
      if (!hasSinkId) {
        setError('setSinkId not supported in this browser. Use Chrome 110+ on desktop.');
      } else {
        setError(`Could not route to "${label}". Check browser console (F12) for the exact error. Common fix: serve the app over https:// or localhost.`);
      }
    }
  };

  const disconnectBTSpeaker = () => {
    audioEngineRef.current?.removeBTSink();
    setBtSinkId('');
    setBtSpeakerName(null);
  };

  const formatTime = (seconds: number) => {
    if (isNaN(seconds) || seconds === Infinity) return '0:00';
    const m = Math.floor(seconds / 60);
    const s = Math.floor(seconds % 60);
    return `${m}:${s < 10 ? '0' : ''}${s}`;
  };



  return (
    <div className="container">
      <header>
        <div className="logo">
          <div className="logo-icon" />
          AuraSync Surround
        </div>
        {connected && (
          <button className="btn-secondary" style={{ padding: '0.4rem 1.2rem', fontSize: '0.85rem' }} onClick={disconnect}>
            Disconnect Device
          </button>
        )}
      </header>

      {connected && !audioActivated && (
        <div className="glass-panel" style={{
          padding: '1rem',
          marginBottom: '2rem',
          background: 'rgba(0, 242, 254, 0.05)',
          borderColor: 'var(--accent-cyan)',
          borderRadius: '12px',
          textAlign: 'center',
          boxShadow: 'var(--neon-cyan-glow)',
          display: 'flex',
          justifyContent: 'center',
          alignItems: 'center',
          gap: '1rem'
        }}>
          <span style={{ fontSize: '0.95rem', fontWeight: 'bold', color: 'var(--accent-cyan)' }}>
            🔊 Browser Audio System in Standby
          </span>
          <button className="btn-primary" onClick={activateAudioSystem} style={{ padding: '0.4rem 1.2rem', fontSize: '0.85rem' }}>
            Activate Speaker
          </button>
        </div>
      )}

      {error && (
        <div className="glass-panel" style={{ padding: '1rem 1.5rem', marginBottom: '2rem', borderColor: 'var(--accent-pink)', background: 'rgba(247,37,133,0.05)', color: 'var(--accent-pink)', borderRadius: '12px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span>{error}</span>
          <button style={{ background: 'none', border: 'none', color: 'var(--accent-pink)', cursor: 'pointer', fontWeight: 'bold' }} onClick={() => setError(null)}>X</button>
        </div>
      )}

      {/* PAIRING REQUEST MODAL (RECEIVER) */}
      {pairingTarget && (
        <div style={{ position: 'fixed', top: 0, left: 0, width: '100vw', height: '100vh', background: 'rgba(5, 7, 18, 0.85)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 999, backdropFilter: 'blur(8px)' }}>
          <div className="glass-panel panel-card" style={{ maxWidth: '400px', width: '90%', textAlign: 'center', padding: '2rem', borderColor: 'var(--accent-cyan)', boxShadow: '0 0 30px rgba(0,242,254,0.15)' }}>
            <div className="logo-icon" style={{ width: '40px', height: '40px', margin: '0 auto 1.5rem auto' }} />
            <h3 style={{ fontSize: '1.4rem', margin: '0 0 1rem 0' }}>Incoming Speaker Pairing Request</h3>
            <p style={{ color: 'var(--text-secondary)', marginBottom: '2rem' }}>
              <strong>{pairingTarget.hostName}</strong> wants to connect to this device to use it as a synchronized surround speaker.
            </p>
            <div style={{ display: 'flex', gap: '1rem' }}>
              <button className="btn-secondary" style={{ flex: 1 }} onClick={() => respondPairingRequest(false)}>Deny</button>
              <button className="btn-primary" style={{ flex: 1 }} onClick={() => respondPairingRequest(true)}>Allow Pairing</button>
            </div>
          </div>
        </div>
      )}

      {/* 1. SELECTION & DISCOVERY INITIATION */}
      {role === 'select' && (
        <div className="tab-container" style={{ margin: 'auto 0', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '2.5rem' }}>
          <h1 style={{ fontSize: '2.6rem', fontWeight: 800, textAlign: 'center', margin: 0, background: 'linear-gradient(135deg, white, var(--text-secondary))', WebkitBackgroundClip: 'text', WebkitTextFillColor: 'transparent', maxWidth: '800px', lineHeight: 1.2 }}>
            Distributed Multi-Speaker Sound System.
          </h1>
          <p style={{ color: 'var(--text-secondary)', textAlign: 'center', maxWidth: '600px', fontSize: '1.1rem', marginTop: '-1rem' }}>
            Open this page on multiple devices (phones, tablets, PCs). Scan for discoverable devices over your Wi-Fi and pair them to route spatial channels (Left, Right, Subwoofer) in sync.
          </p>

          <div className="input-group" style={{ width: '100%', maxWidth: '400px' }}>
            <label className="input-label" style={{ textAlign: 'center' }}>Set Your Device Name</label>
            <input
              type="text"
              value={deviceName}
              onChange={(e) => setDeviceName(e.target.value)}
              className="text-input"
              style={{ textAlign: 'center', fontWeight: 'bold' }}
            />
          </div>

          <div style={{ display: 'flex', gap: '1.5rem', width: '100%', maxWidth: '600px', flexWrap: 'wrap' }}>
            {/* Host: Scan & Pair */}
            <button className="glass-panel tab-btn active" style={{ flex: 1, padding: '2rem 1rem', height: '150px', display: 'flex', flexDirection: 'column', justifyContent: 'center', alignItems: 'center', gap: '0.5rem', minWidth: '250px' }} onClick={handleScanInit}>
              <span style={{ fontSize: '1.4rem', fontWeight: 800 }}>Host & Scan Speakers</span>
              <span style={{ fontSize: '0.85rem', color: '#0b0f19', fontWeight: 500, opacity: 0.8 }}>Scan Wi-Fi devices & control audio</span>
            </button>

            {/* Receiver: Pair Mode */}
            <button className="glass-panel tab-btn active-receiver" style={{ flex: 1, padding: '2rem 1rem', height: '150px', display: 'flex', flexDirection: 'column', justifyContent: 'center', alignItems: 'center', gap: '0.5rem', minWidth: '250px' }} onClick={handleDiscoverableInit}>
              <span style={{ fontSize: '1.4rem', fontWeight: 800 }}>Enter Pairing Mode</span>
              <span style={{ fontSize: '0.85rem', color: 'white', fontWeight: 500, opacity: 0.8 }}>Make discoverable as sync speaker</span>
            </button>
          </div>

          {/* Legacy Room Code join fallback */}
          <div className="glass-panel" style={{ width: '100%', maxWidth: '400px', padding: '1.5rem', marginTop: '1rem' }}>
            <h4 style={{ margin: '0 0 1rem 0', textAlign: 'center', fontSize: '0.95rem', color: 'var(--text-secondary)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>Legacy Room Connect</h4>
            <form onSubmit={handleJoinRoom} style={{ display: 'flex', gap: '0.75rem' }}>
              <input
                type="text"
                placeholder="ROOM CODE"
                className="text-input"
                value={roomCode}
                onChange={(e) => setRoomCode(e.target.value.toUpperCase())}
                style={{ textAlign: 'center', fontWeight: 'bold' }}
              />
              <button type="submit" className="btn-primary">Join Room</button>
            </form>
          </div>
        </div>
      )}

      {/* 2. LOADING STATE */}
      {loading && (
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', flex: 1, gap: '1.5rem' }}>
          <div className="spinner" />
          <p style={{ color: 'var(--text-secondary)' }}>Initiating AuraSync routing channel...</p>
        </div>
      )}

      {/* 3. HOST INTERFACE */}
      {role === 'host' && connected && !loading && (
        <div className="dashboard-grid">
          <div>
            {/* YouTube / Spotify Input */}
            <div className="glass-panel panel-card">
              <h2 className="card-title">
                <span className="logo-icon" style={{ width: '14px', height: '14px' }} />
                Queue Track
              </h2>
              
              <form onSubmit={handleUrlSubmit} className="input-group">
                <label className="input-label">Paste Spotify Track / YouTube URL or Query</label>
                <div style={{ display: 'flex', gap: '0.75rem' }}>
                  <input
                    type="text"
                    placeholder="Spotify URL, YouTube URL, or search..."
                    className="text-input"
                    value={linkInput}
                    onChange={(e) => setLinkInput(e.target.value)}
                  />
                  <button type="submit" className="btn-primary" disabled={searchLoading}>
                    {searchLoading ? '...' : 'Load'}
                  </button>
                </div>
              </form>

              <form onSubmit={handleQuerySearch} className="input-group" style={{ marginTop: '1rem' }}>
                <label className="input-label">Search YouTube directly</label>
                <div style={{ display: 'flex', gap: '0.75rem' }}>
                  <input
                    type="text"
                    placeholder="Search song title, artist, mix..."
                    className="text-input"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                  />
                  <button type="submit" className="btn-secondary" disabled={searchLoading}>
                    {searchLoading ? '...' : 'Search'}
                  </button>
                </div>
              </form>

              {searchResults.length > 0 && (
                <div className="search-results-list">
                  {searchResults.map((track, i) => (
                    <div key={i} className="search-item" onClick={() => hostSelectTrack(track)}>
                      <img src={track.thumbnail} alt={track.title} className="search-item-thumb" />
                      <div className="search-item-info">
                        <div className="search-item-title">{track.title}</div>
                        <div className="search-item-artist">{track.artist}</div>
                      </div>
                      <div className="search-item-duration">{formatTime(track.duration)}</div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Now Playing Panel */}
            {roomState.track ? (
              <div className="glass-panel panel-card" style={{ padding: '1.5rem' }}>
                <div className="now-playing-panel" style={{ margin: 0, padding: 0 }}>
                  <img src={roomState.track.thumbnail} alt={roomState.track.title} className="now-playing-art" />
                  <div className="now-playing-info">
                    <div className="now-playing-title">{roomState.track.title}</div>
                    <div className="now-playing-artist">{roomState.track.artist}</div>
                    
                    <div className="playback-controls">
                      {roomState.playing ? (
                        <button className="btn-secondary" onClick={hostPause} style={{ borderRadius: '50%', width: '48px', height: '48px', padding: 0 }}>
                          ⏸
                        </button>
                      ) : (
                        <button className="btn-primary" onClick={hostPlay} style={{ borderRadius: '50%', width: '48px', height: '48px', padding: 0 }}>
                          ▶
                        </button>
                      )}
                      
                      <div className="play-bar-container">
                        <span className="time-display">{formatTime(playbackTime)}</span>
                        <input
                          type="range"
                          min="0"
                          max={roomState.track.duration}
                          value={playbackTime}
                          onChange={(e) => hostSeek(parseFloat(e.target.value))}
                          className="progress-bar"
                        />
                        <span className="time-display">{formatTime(roomState.track.duration)}</span>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            ) : (
              <div className="glass-panel panel-card" style={{ textAlign: 'center', padding: '3rem', color: 'var(--text-secondary)' }}>
                <p style={{ fontSize: '1.2rem', margin: 0 }}>No song queued. Paste a link or search above to begin!</p>
              </div>
            )}

            {/* Panel 1: Laptop Speaker (main sink) */}
            <div className="glass-panel panel-card">
              <h2 className="card-title">💻 Laptop Speaker</h2>
              <p style={{ fontSize: '0.85rem', color: 'var(--text-secondary)', marginTop: '-0.75rem', marginBottom: '1.25rem' }}>
                This is your laptop's built-in or default output. Audio plays here by default.
              </p>
              <button className="btn-secondary" onClick={enumerateDevices} style={{ width: '100%', marginBottom: '0.75rem' }}>
                🔍 Scan Audio Outputs
              </button>
              {localDevices.length > 0 ? (
                <div className="local-device-list">
                  {localDevices.map((device, i) => (
                    <div key={device.deviceId} className={`local-device-item ${selectedLocalSink === device.deviceId ? 'mapped' : ''}`}>
                      <div>
                        <span style={{ fontWeight: 'bold', display: 'block' }}>{device.label || `Output ${i + 1}`}</span>
                        <span style={{ fontSize: '0.7rem', color: 'var(--text-muted)', fontFamily: 'monospace' }}>{device.deviceId.slice(0, 24)}...</span>
                      </div>
                      <button
                        className={selectedLocalSink === device.deviceId ? 'btn-secondary' : 'btn-primary'}
                        style={{ padding: '0.3rem 0.8rem', fontSize: '0.8rem', whiteSpace: 'nowrap' }}
                        onClick={() => changeLocalAudioSink(device.deviceId, device.label || `Output ${i + 1}`)}
                        disabled={btSinkId === device.deviceId}
                      >
                        {selectedLocalSink === device.deviceId ? 'Active ✓' : 'Set as Main'}
                      </button>
                    </div>
                  ))}
                </div>
              ) : (
                <p style={{ fontSize: '0.8rem', color: 'var(--text-muted)', textAlign: 'center', marginTop: '0.5rem' }}>
                  Click "Scan Audio Outputs" — allow mic permission so Chrome reveals device names.
                </p>
              )}
            </div>

            {/* Panel 2: Bluetooth Speaker (parallel second output) */}
            <div className="glass-panel panel-card" style={{ borderColor: btSpeakerName ? 'var(--accent-cyan)' : undefined }}>
              <h2 className="card-title">🔵 Bluetooth Speaker (Parallel)</h2>
              <p style={{ fontSize: '0.85rem', color: 'var(--text-secondary)', marginTop: '-0.75rem', marginBottom: '1.25rem' }}>
                Select your HBT100 or any BT speaker paired in Windows. It will play the <strong>same audio simultaneously</strong> alongside your laptop speaker.
              </p>

              {btSpeakerName ? (
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', background: 'rgba(0,242,254,0.05)', border: '1px solid var(--accent-cyan)', borderRadius: '10px', padding: '0.75rem 1rem', marginBottom: '0.75rem' }}>
                  <span style={{ color: 'var(--accent-cyan)', fontWeight: 'bold' }}>✅ {btSpeakerName}</span>
                  <button className="btn-secondary" style={{ padding: '0.3rem 0.8rem', fontSize: '0.8rem' }} onClick={disconnectBTSpeaker}>Disconnect</button>
                </div>
              ) : (
                <p style={{ fontSize: '0.8rem', color: 'var(--text-muted)', textAlign: 'center', marginBottom: '0.75rem' }}>
                  No BT speaker connected. Scan outputs above then click "Add as BT" next to your speaker.
                </p>
              )}

              {localDevices.length > 0 && (
                <div className="local-device-list">
                  {localDevices.filter(d => d.deviceId !== 'default' && d.deviceId !== 'communications').map((device, i) => (
                    <div key={device.deviceId} className={`local-device-item ${btSinkId === device.deviceId ? 'mapped' : ''}`}>
                      <div>
                        <span style={{ fontWeight: 'bold', display: 'block' }}>{device.label || `Output ${i + 1}`}</span>
                      </div>
                      <button
                        className={btSinkId === device.deviceId ? 'btn-secondary' : 'btn-primary'}
                        style={{ padding: '0.3rem 0.8rem', fontSize: '0.8rem', whiteSpace: 'nowrap' }}
                        onClick={() => btSinkId === device.deviceId ? disconnectBTSpeaker() : connectBTSpeaker(device.deviceId, device.label || `Output ${i + 1}`)}
                        disabled={selectedLocalSink === device.deviceId}
                      >
                        {btSinkId === device.deviceId ? 'BT Active ✓' : 'Add as BT'}
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          <div>
            {/* Bluetooth Discovery Radar Scanning */}
            <div className="glass-panel panel-card" style={{ textAlign: 'center', position: 'relative', overflow: 'hidden' }}>
              <h3 className="card-title" style={{ justifyContent: 'center' }}>
                Wi-Fi Speaker Search
              </h3>

              {isScanning ? (
                <div style={{ padding: '2rem 1rem' }}>
                  {/* Pulsing Radar Animation */}
                  <div style={{ width: '100px', height: '100px', borderRadius: '50%', border: '2px solid var(--accent-cyan)', margin: '0 auto 1.5rem auto', position: 'relative', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                    <div style={{ position: 'absolute', width: '100%', height: '100%', borderRadius: '50%', border: '4px solid var(--accent-cyan)', opacity: 0.5, animation: 'radar-pulse 2s infinite' }} />
                    <div className="logo-icon" style={{ width: '30px', height: '30px', animation: 'radar-spin 4s linear infinite' }} />
                  </div>
                  
                  <p style={{ color: 'var(--text-secondary)', fontSize: '0.9rem', marginBottom: '1rem' }}>
                    Scanning same Wi-Fi network for discoverable speakers...
                  </p>
                  
                  <button className="btn-secondary" style={{ width: '100%' }} onClick={stopDiscoveryScanning}>
                    Stop Scanning
                  </button>
                </div>
              ) : (
                <div style={{ padding: '2rem 1rem' }}>
                  <p style={{ color: 'var(--text-secondary)', fontSize: '0.9rem', marginBottom: '1.5rem' }}>
                    Scan for other devices (phones, tablets) connected on the same Wi-Fi who have opened the app in pairing mode.
                  </p>
                  <button className="btn-primary" style={{ width: '100%' }} onClick={startDiscoveryScanning}>
                    Scan for Speakers
                  </button>
                </div>
              )}

              {/* Scanned devices list */}
              {scannedDevices.length > 0 && (
                <div style={{ marginTop: '1.5rem', textAlign: 'left', borderTop: '1px solid rgba(255,255,255,0.05)', paddingTop: '1.5rem' }}>
                  <span className="input-label">Discovered Speakers</span>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem', marginTop: '0.5rem' }}>
                    {scannedDevices.map((device) => (
                      <div key={device.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', background: 'rgba(255,255,255,0.02)', border: '1px solid var(--panel-border)', padding: '0.75rem 1rem', borderRadius: '12px' }}>
                        <div>
                          <strong style={{ display: 'block', fontSize: '0.95rem' }}>{device.deviceName}</strong>
                          <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>Ready to pair</span>
                        </div>
                        <button
                          className="btn-primary"
                          style={{ padding: '0.4rem 1rem', fontSize: '0.85rem' }}
                          disabled={pairingLoading === device.id}
                          onClick={() => requestPairing(device.id)}
                        >
                          {pairingLoading === device.id ? 'Pairing...' : 'Pair'}
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {/* Connected devices grid */}
            <div className="glass-panel panel-card">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem', borderBottom: '1px solid rgba(255,255,255,0.05)', paddingBottom: '0.75rem' }}>
                <h2 className="card-title" style={{ margin: 0, border: 'none' }}>Connected Speakers ({receivers.length})</h2>
                {roomCode && (
                  <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>
                    Room Code: <strong style={{ color: 'var(--accent-cyan)' }}>{roomCode}</strong>
                  </span>
                )}
              </div>
              
              {receivers.length === 0 ? (
                <p style={{ color: 'var(--text-muted)', textAlign: 'center', margin: '2rem 0' }}>
                  No speakers paired. Use the scan option above to pair devices.
                </p>
              ) : (
                <div className="device-grid" style={{ gridTemplateColumns: '1fr' }}>
                  {receivers.map((rx) => (
                    <div key={rx.id} className={`device-card active-${rx.channel}`}>
                      <div className="device-card-header">
                        <span className="device-name">{rx.deviceName}</span>
                        <span className="device-badge">{rx.channel}</span>
                      </div>
                      <div className="ping-display">
                        <span className={`ping-indicator ${rx.ping > 150 ? 'danger' : rx.ping > 80 ? 'warning' : ''}`} />
                        Ping: {rx.ping} ms
                      </div>
                      <div className="channel-selector-compact">
                        <span className="input-label" style={{ fontSize: '0.7rem' }}>Assign Channel</span>
                        <div style={{ display: 'flex', gap: '0.5rem' }}>
                          <select
                            value={rx.channel}
                            onChange={(e) => handleChannelChange(e.target.value as ChannelType, rx.id)}
                            className="device-select"
                            style={{ flex: 1 }}
                          >
                            <option value="all">Mono (All)</option>
                            <option value="left">Left Channel</option>
                            <option value="right">Right Channel</option>
                            <option value="center">Center / Vocal</option>
                            <option value="sub">Subwoofer / Bass</option>
                          </select>
                          <button className="btn-secondary" style={{ padding: '0.4rem', fontSize: '0.85rem' }} onClick={() => testReceiverTone(rx.id)} title="Test audio output">
                            🔊
                          </button>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* 4. RECEIVER INTERFACE */}
      {role === 'receiver' && connected && !loading && (
        <div className="dashboard-grid" style={{ gridTemplateColumns: '1fr' }}>
          <div className="glass-panel panel-card" style={{ textAlign: 'center' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1.5rem', borderBottom: '1px solid rgba(255,255,255,0.05)', paddingBottom: '0.75rem' }}>
              <h2 className="card-title" style={{ margin: 0, border: 'none' }}>Active Sync Speaker</h2>
              {roomCode ? (
                <span className="btn-primary" style={{ padding: '0.3rem 0.8rem', fontSize: '0.8rem', cursor: 'default' }}>
                  Paired (RTT: {receivers.find(r => r.id === myDeviceId)?.ping || 0}ms)
                </span>
              ) : (
                <span className="btn-secondary" style={{ padding: '0.3rem 0.8rem', fontSize: '0.8rem', cursor: 'default' }}>
                  Pairing Mode Active
                </span>
              )}
            </div>

            {/* Discoverable toggle beacon when not paired */}
            {!roomCode && (
              <div style={{ padding: '2rem 1rem', marginBottom: '1.5rem' }}>
                <div style={{ position: 'relative', width: '120px', height: '120px', margin: '0 auto 2rem auto', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                  {isDiscoverable && (
                    <>
                      <div style={{ position: 'absolute', width: '100%', height: '100%', borderRadius: '50%', background: 'var(--accent-pink)', opacity: 0.15, animation: 'radar-pulse 2s infinite' }} />
                      <div style={{ position: 'absolute', width: '80%', height: '80%', borderRadius: '50%', background: 'var(--accent-pink)', opacity: 0.25, animation: 'radar-pulse 2s infinite 0.5s' }} />
                    </>
                  )}
                  <div style={{ width: '40px', height: '40px', borderRadius: '50%', background: 'linear-gradient(135deg, var(--accent-pink), var(--accent-purple))', boxShadow: 'var(--neon-pink-glow)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'white', fontWeight: 'bold' }}>
                    📡
                  </div>
                </div>

                <h3 style={{ fontSize: '1.3rem', margin: '0 0 0.5rem 0' }}>Advertising Discoverable Speaker</h3>
                <p style={{ color: 'var(--text-secondary)', fontSize: '0.95rem', maxWidth: '400px', margin: '0 auto 1.5rem auto' }}>
                  Your device is advertising itself as <strong>"{deviceName}"</strong> to AuraSync hosts connected to the same Wi-Fi.
                </p>

                <div className="input-group" style={{ maxWidth: '300px', margin: '0 auto' }}>
                  <button className={isDiscoverable ? 'btn-pink' : 'btn-secondary'} style={{ width: '100%' }} onClick={() => toggleDiscoverableMode(!isDiscoverable)}>
                    {isDiscoverable ? 'Stop Advertising' : 'Make Discoverable'}
                  </button>
                </div>
              </div>
            )}

            {roomState.track && roomCode ? (
              <div style={{ margin: '1.5rem 0' }}>
                <p style={{ color: 'var(--text-muted)', fontSize: '0.85rem', textTransform: 'uppercase', letterSpacing: '0.05em', margin: 0 }}>Streaming</p>
                <h3 style={{ fontSize: '1.5rem', margin: '0.25rem 0 0.5rem 0', fontWeight: 'bold' }}>{roomState.track.title}</h3>
                <p style={{ color: 'var(--text-secondary)', margin: 0 }}>{roomState.track.artist}</p>
                
                <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', gap: '1rem', marginTop: '1rem' }}>
                  <span style={{ fontSize: '2rem', filter: roomState.playing ? 'none' : 'grayscale(1)' }}>
                    {roomState.playing ? '⚡ Sync Playing' : '⏸ Paused'}
                  </span>
                </div>
              </div>
            ) : roomCode ? (
              <p style={{ color: 'var(--text-secondary)', margin: '2rem 0' }}>
                Successfully paired to Host! Waiting for them to play a track...
              </p>
            ) : null}

            {roomCode && (
              <>
                <canvas ref={canvasRef} className="visualizer-canvas" height="120" style={{ width: '100%', marginBottom: '2rem' }} />

                <div className="channel-map-container">
                  <span className="input-label" style={{ marginBottom: '1.5rem' }}>Select your room location / channel</span>
                  
                  <div className="speaker-stage">
                    <div className="stage-listener">Host</div>

                    <div className={`speaker-node sp-left ${activeChannel === 'left' ? 'active-channel' : ''}`} onClick={() => handleChannelChange('left')}>
                      <span>L</span>Left
                    </div>

                    <div className={`speaker-node sp-right ${activeChannel === 'right' ? 'active-channel' : ''}`} onClick={() => handleChannelChange('right')}>
                      <span>R</span>Right
                    </div>

                    <div className={`speaker-node sp-center ${activeChannel === 'center' ? 'active-channel' : ''}`} onClick={() => handleChannelChange('center')}>
                      <span>C</span>Center
                    </div>

                    <div className={`speaker-node sp-sub ${activeChannel === 'sub' ? 'active-channel' : ''}`} onClick={() => handleChannelChange('sub')}>
                      <span>Sub</span>Bass
                    </div>

                    <div className={`speaker-node sp-all ${activeChannel === 'all' ? 'active-channel' : ''}`} onClick={() => handleChannelChange('all')}>
                      Mono
                    </div>
                  </div>
                </div>

                <div className="latency-slider-container">
                  <div className="latency-slider-header">
                    <div style={{ textAlign: 'left' }}>
                      <h4 style={{ margin: 0, fontWeight: 'bold' }}>Bluetooth Latency Calibration</h4>
                      <span style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
                        Adjust if speaker is slightly out of phase with others
                      </span>
                    </div>
                    <div className="latency-value">{latencyOffset > 0 ? `+${latencyOffset}` : latencyOffset} ms</div>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', margin: '0.75rem 0' }}>
                    <button 
                      className="btn-secondary" 
                      onClick={() => adjustLatencyOffset(-1)}
                      style={{ padding: '0.25rem 0.75rem', minWidth: '36px', height: '36px', fontWeight: 'bold', fontSize: '1.2rem', borderRadius: '8px', display: 'flex', alignItems: 'center', justifyContent: 'center' }}
                      title="Decrease by 1ms"
                    >
                      -
                    </button>
                    
                    <input
                      type="range"
                      min="-300"
                      max="300"
                      step="1"
                      value={latencyOffset}
                      onChange={handleLatencyChange}
                      onMouseUp={commitLatencyOffset}
                      onTouchEnd={commitLatencyOffset}
                      className="slider-input"
                      style={{ flex: 1, margin: 0 }}
                    />
                    
                    <button 
                      className="btn-secondary" 
                      onClick={() => adjustLatencyOffset(1)}
                      style={{ padding: '0.25rem 0.75rem', minWidth: '36px', height: '36px', fontWeight: 'bold', fontSize: '1.2rem', borderRadius: '8px', display: 'flex', alignItems: 'center', justifyContent: 'center' }}
                      title="Increase by 1ms"
                    >
                      +
                    </button>
                  </div>
                  <div className="calibration-box">
                    <p>💡 **Quick Calibrate**: If this speaker sounds **behind** the others, slide to the right (+ ms) to seek it forward. If it sounds **ahead**, slide left.</p>
                    <button className="btn-secondary" onClick={() => audioEngineRef.current?.playTestTone()} style={{ padding: '0.5rem 1rem', fontSize: '0.85rem', width: '100%', marginTop: '0.5rem' }}>
                      Play Test Beep Tone
                    </button>
                  </div>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      <footer>
        AuraSync Surround. Synchronized multi-speaker acoustics via browser WebSockets.
      </footer>

    </div>
  );
}

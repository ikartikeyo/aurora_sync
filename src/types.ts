export interface Track {
  url: string;
  title: string;
  artist: string;
  duration: number;
  thumbnail: string;
}

export interface Receiver {
  id: string;
  deviceName: string;
  channel: string; // 'left' | 'right' | 'center' | 'sub' | 'all'
  ping: number;
}

export interface RoomState {
  playing: boolean;
  currentTime: number;
  lastUpdated: number;
  track: Track | null;
}

export type ChannelType = 'left' | 'right' | 'center' | 'sub' | 'all';

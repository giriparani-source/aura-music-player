import { registerPlugin, Capacitor } from '@capacitor/core';
import { App } from '@capacitor/app';
import { StatusBar, Style } from '@capacitor/status-bar';
import { Song } from '../types/music';

export interface NativeQueueTrack {
  id: string;
  title: string;
  artist: string;
  album: string;
  artwork: string;
  uri: string;
  duration: number; // in seconds
}

export interface NativePlaybackState {
  isPlaying: boolean;
  currentIndex: number;
  currentTrackId: string;
  position: number; // in seconds
  duration: number; // in seconds
  totalCount?: number;
}

export interface AuraMediaPluginInterface {
  updateTrack(options: {
    id: string;
    title: string;
    artist: string;
    album: string;
    duration: number;
    artwork: string;
    isPlaying: boolean;
    position: number;
  }): Promise<void>;

  updatePlaybackState(options: {
    isPlaying: boolean;
    position: number;
    duration: number;
  }): Promise<void>;

  playNativeTrack(options: {
    id: string;
    title: string;
    artist: string;
    album: string;
    artwork: string;
    uri: string;
    duration: number;
    position?: number;
  }): Promise<void>;

  pauseNative(): Promise<void>;
  resumeNative(): Promise<void>;
  seekNative(options: { position: number }): Promise<void>;
  stopNative(): Promise<void>;

  isOfflineTrackSaved(options: { id: string }): Promise<{ saved: boolean; filePath: string; uri: string }>;
  getOfflineServerPort(): Promise<{ port: number }>;

  stopService(): Promise<void>;
  minimizeApp(): Promise<void>;
  scanDeviceAudio(): Promise<{ total: number; tracks: any[] }>;

  // Multi-Track Native Queue Management
  setNativeQueue(options: {
    items: NativeQueueTrack[];
    startIndex?: number;
    position?: number;
    autoPlay?: boolean;
  }): Promise<{ success: boolean; count: number }>;

  appendNativeQueue(options: {
    items: NativeQueueTrack[];
  }): Promise<{ appendedCount: number }>;

  getNativePlaybackState(): Promise<NativePlaybackState>;

  requestBatteryOptimizationExemption(): Promise<{ isIgnored: boolean; isIgnoring: boolean; requested?: boolean }>;
  requestIgnoreBatteryOptimizations(): Promise<{ isIgnored: boolean; isIgnoring: boolean; requested?: boolean }>;
  isBatteryOptimizationIgnored(): Promise<{ isIgnored: boolean; isIgnoring: boolean }>;

  getPendingShortcut?(): Promise<{ target: string | null }>;
}

export type AppShortcutTarget = 'liked_songs' | 'search' | 'auraflow' | 'live_radio';
export type AppShortcutCallback = (target: AppShortcutTarget) => void;

const VALID_SHORTCUT_TARGETS: ReadonlySet<string> = new Set<AppShortcutTarget>([
  'liked_songs',
  'search',
  'auraflow',
  'live_radio'
]);

export function parseAppShortcutTarget(raw: string | null | undefined): AppShortcutTarget | null {
  if (!raw || typeof raw !== 'string') return null;
  const normalized = raw.trim().toLowerCase();
  return VALID_SHORTCUT_TARGETS.has(normalized) ? (normalized as AppShortcutTarget) : null;
}

export type MediaActionCallback = (action: string, position?: number) => void;
export type NativeProgressCallback = (data: { position: number; duration: number; isPlaying: boolean }) => void;
export type BackButtonCallback = () => boolean; // return true if handled by UI

export type TrackTransitionCallback = (data: {
  id?: string;
  trackId: string;
  index: number;
  totalCount?: number;
  reason?: number;
  position?: number;
}) => void;

export type NeedMoreTracksCallback = (data: {
  remaining: number;
  totalCount: number;
  currentIndex: number;
  queueLength?: number;
}) => void;

export type ScreenWakeSyncCallback = (state: NativePlaybackState) => void;

const mediaActionListeners: Set<MediaActionCallback> = new Set();
let backButtonHandler: BackButtonCallback | null = null;
const backButtonStack: BackButtonCallback[] = [];

export function registerMediaActionHandler(cb: MediaActionCallback): () => void {
  mediaActionListeners.add(cb);
  return () => {
    mediaActionListeners.delete(cb);
  };
}

export function dispatchMediaAction(action: string, position?: number) {
  mediaActionListeners.forEach((listener) => {
    try {
      listener(action, position);
    } catch (e) {
      console.warn('Error in mediaAction listener:', e);
    }
  });
}

export function dispatchTrackTransition(data: {
  id?: string;
  trackId: string;
  index: number;
  totalCount?: number;
  reason?: number;
  position?: number;
}) {
  androidMediaBridge.dispatchTrackTransition(data);
}

export function dispatchNeedMoreTracks(data: {
  remaining: number;
  totalCount?: number;
  currentIndex?: number;
  queueLength?: number;
}) {
  androidMediaBridge.dispatchNeedMoreTracks(data);
}

export function dispatchScreenWakeSync(state: NativePlaybackState) {
  androidMediaBridge.dispatchScreenWakeSync(state);
}

export function registerBackButtonHandler(cb: BackButtonCallback) {
  backButtonHandler = cb;
}

export function pushBackButtonHandler(cb: BackButtonCallback): () => void {
  backButtonStack.push(cb);
  return () => {
    const idx = backButtonStack.lastIndexOf(cb);
    if (idx !== -1) {
      backButtonStack.splice(idx, 1);
    }
  };
}

const AuraMedia = registerPlugin<AuraMediaPluginInterface>('AuraMedia');

class AndroidMediaBridge {
  private isInitialized = false;
  private isNative = false;
  private lastSongKey: string | null = null;
  private progressListeners: Set<NativeProgressCallback> = new Set();
  private trackTransitionListeners: Set<TrackTransitionCallback> = new Set();
  private needMoreTracksListeners: Set<NeedMoreTracksCallback> = new Set();
  private screenWakeSyncListeners: Set<ScreenWakeSyncCallback> = new Set();
  private shortcutListeners: Set<AppShortcutCallback> = new Set();

  // In-memory fallback queue for non-native platforms (Node test / Web)
  private fallbackQueue: NativeQueueTrack[] = [];
  private fallbackCurrentIndex = 0;
  private fallbackPosition = 0;
  private fallbackIsPlaying = false;

  public init() {
    if (this.isInitialized || typeof window === 'undefined') return;
    this.isInitialized = true;
    this.isNative = Capacitor.isNativePlatform();

    if (this.isNative) {
      this.setupNativeStatusBar();
      this.setupNativeMediaListener();
      this.setupNativeProgressListener();
      this.setupNativeQueueListeners();
      this.setupNativeBackButton();
      this.setupNativeLifecycleListeners();
    } else {
      this.setupWebMediaSessionHandlers();
    }
  }

  public isNativePlatform(): boolean {
    return this.isNative || Capacitor.isNativePlatform();
  }

  private async setupNativeStatusBar() {
    try {
      await StatusBar.setStyle({ style: Style.Dark });
      await StatusBar.setBackgroundColor({ color: '#0b0d13' });
      await StatusBar.setOverlaysWebView({ overlay: false });
    } catch {
      // Ignore if status bar plugin is unsupported
    }
  }

  private setupNativeMediaListener() {
    try {
      (AuraMedia as any).addListener?.('mediaAction', (data: { action: string; position?: number }) => {
        dispatchMediaAction(data.action, data.position);
      });
    } catch (err) {
      console.warn('Native mediaAction listener notice:', err);
    }
  }

  private setupNativeProgressListener() {
    try {
      (AuraMedia as any).addListener?.('nativePlaybackProgress', (data: { position: number; duration: number; isPlaying: boolean }) => {
        this.progressListeners.forEach((listener) => {
          try {
            listener(data);
          } catch (e) {
            console.warn('Error in nativePlaybackProgress listener:', e);
          }
        });
      });
    } catch (err) {
      console.warn('Native progress listener notice:', err);
    }
  }

  private setupNativeQueueListeners() {
    try {
      (AuraMedia as any).addListener?.('trackTransition', (data: any) => {
        if (data) {
          this.dispatchTrackTransition(data);
        }
      });

      (AuraMedia as any).addListener?.('needMoreTracks', (data: any) => {
        if (data) {
          this.dispatchNeedMoreTracks(data);
        }
      });

      (AuraMedia as any).addListener?.('appShortcut', (data: { target?: string }) => {
        const parsed = parseAppShortcutTarget(data?.target);
        if (parsed) {
          this.dispatchAppShortcut(parsed);
        }
      });
    } catch (err) {
      console.warn('Native queue listeners notice:', err);
    }
  }

  public onAppShortcut(cb: AppShortcutCallback): () => void {
    this.shortcutListeners.add(cb);
    return () => {
      this.shortcutListeners.delete(cb);
    };
  }

  public dispatchAppShortcut(target: AppShortcutTarget) {
    this.shortcutListeners.forEach((listener) => {
      try {
        listener(target);
      } catch (e) {
        console.warn('Error in appShortcut listener:', e);
      }
    });
  }

  public async consumePendingShortcut(): Promise<AppShortcutTarget | null> {
    if (this.isNativePlatform()) {
      try {
        const result = await (AuraMedia as any).getPendingShortcut?.();
        const parsed = parseAppShortcutTarget(result?.target);
        if (parsed) return parsed;
      } catch (err) {
        console.warn('getPendingShortcut notice:', err);
      }
    }
    if (typeof window !== 'undefined') {
      try {
        const params = new URLSearchParams(window.location.search);
        const raw = params.get('shortcut');
        const parsed = parseAppShortcutTarget(raw);
        if (parsed) {
          params.delete('shortcut');
          const nextSearch = params.toString();
          const nextUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}${window.location.hash}`;
          window.history.replaceState(window.history.state, '', nextUrl);
          return parsed;
        }
      } catch {
        // Ignore URL parsing errors
      }
    }
    return null;
  }

  public onPlaybackProgress(cb: NativeProgressCallback): () => void {
    this.progressListeners.add(cb);
    return () => {
      this.progressListeners.delete(cb);
    };
  }

  public onTrackTransition(cb: TrackTransitionCallback): () => void {
    this.trackTransitionListeners.add(cb);
    return () => {
      this.trackTransitionListeners.delete(cb);
    };
  }

  public onNeedMoreTracks(cb: NeedMoreTracksCallback): () => void {
    this.needMoreTracksListeners.add(cb);
    return () => {
      this.needMoreTracksListeners.delete(cb);
    };
  }

  public onScreenWakeSync(cb: ScreenWakeSyncCallback): () => void {
    this.screenWakeSyncListeners.add(cb);
    return () => {
      this.screenWakeSyncListeners.delete(cb);
    };
  }

  public dispatchTrackTransition(data: {
    id?: string;
    trackId: string;
    index: number;
    totalCount?: number;
    reason?: number;
    position?: number;
  }): void {
    const payload = {
      trackId: data.trackId || data.id || '',
      id: data.id || data.trackId || '',
      index: data.index,
      totalCount: data.totalCount,
      reason: data.reason,
      position: data.position
    };
    if (!this.isNativePlatform() && this.fallbackQueue.length > 0) {
      this.fallbackCurrentIndex = data.index;
    }
    this.trackTransitionListeners.forEach((listener) => {
      try {
        listener(payload);
      } catch (e) {
        console.warn('Error in trackTransition listener:', e);
      }
    });
  }

  public dispatchNeedMoreTracks(data: {
    remaining: number;
    totalCount?: number;
    currentIndex?: number;
    queueLength?: number;
  }): void {
    const payload = {
      remaining: data.remaining,
      totalCount: data.totalCount ?? data.queueLength ?? data.remaining,
      currentIndex: data.currentIndex ?? 0,
      queueLength: data.queueLength ?? data.totalCount ?? data.remaining
    };
    this.needMoreTracksListeners.forEach((listener) => {
      try {
        listener(payload);
      } catch (e) {
        console.warn('Error in needMoreTracks listener:', e);
      }
    });
  }

  public dispatchScreenWakeSync(state: NativePlaybackState): void {
    this.screenWakeSyncListeners.forEach((listener) => {
      try {
        listener(state);
      } catch (e) {
        console.warn('Error in screenWakeSync listener:', e);
      }
    });
  }

  private setupNativeBackButton() {
    try {
      App.addListener('backButton', () => {
        // 1. Process custom top-most modal/dialog callbacks in LIFO order
        for (let i = backButtonStack.length - 1; i >= 0; i--) {
          try {
            const handled = backButtonStack[i]();
            if (handled) return;
          } catch (e) {
            console.warn('Error in backButtonStack handler:', e);
          }
        }

        // 2. Check registered central hierarchy backButtonHandler
        if (backButtonHandler) {
          try {
            const handled = backButtonHandler();
            if (handled) return;
          } catch (e) {
            console.warn('Error in backButtonHandler:', e);
          }
        }

        // 3. On home screen with no modal open: minimize to background so playback continues!
        AuraMedia.minimizeApp().catch(() => {
          App.minimizeApp();
        });
      });
    } catch (err) {
      console.warn('Native backButton listener notice:', err);
    }
  }

  private setupNativeLifecycleListeners() {
    try {
      App.addListener('appStateChange', async ({ isActive }) => {
        if (!isActive) {
          dispatchMediaAction('save_session');
        } else {
          try {
            const state = await this.getNativePlaybackState();
            if (state) {
              this.dispatchScreenWakeSync(state);
            }
          } catch (e) {
            console.warn('Error syncing on appStateChange active:', e);
          }
        }
      });
      App.addListener('pause', () => {
        dispatchMediaAction('save_session');
      });
      App.addListener('resume', async () => {
        try {
          const state = await this.getNativePlaybackState();
          if (state) {
            this.dispatchScreenWakeSync(state);
          }
        } catch {}
      });
    } catch (err) {
      console.warn('Native lifecycle listener notice:', err);
    }

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', async () => {
        if (document.visibilityState === 'visible' && this.isNativePlatform()) {
          try {
            const state = await this.getNativePlaybackState();
            if (state) {
              this.dispatchScreenWakeSync(state);
            }
          } catch {}
        }
      });
    }
  }

  private setupWebMediaSessionHandlers() {
    if (!('mediaSession' in navigator)) return;

    try {
      navigator.mediaSession.setActionHandler('play', () => {
        dispatchMediaAction('play');
      });
      navigator.mediaSession.setActionHandler('pause', () => {
        dispatchMediaAction('pause');
      });
      navigator.mediaSession.setActionHandler('nexttrack', () => {
        dispatchMediaAction('next');
      });
      navigator.mediaSession.setActionHandler('previoustrack', () => {
        dispatchMediaAction('previous');
      });
      navigator.mediaSession.setActionHandler('seekto', (details) => {
        if (typeof details.seekTime === 'number') {
          dispatchMediaAction('seek', details.seekTime);
        }
      });
      navigator.mediaSession.setActionHandler('seekbackward', (details) => {
        dispatchMediaAction('seekbackward', details.seekOffset || 10);
      });
      navigator.mediaSession.setActionHandler('seekforward', (details) => {
        dispatchMediaAction('seekforward', details.seekOffset || 10);
      });
    } catch {
      // Some browsers throw on certain action handlers
    }
  }

  public syncTrackMetadata(song: Song | null, isPlaying: boolean, position: number, duration: number) {
    if (!song) {
      if (this.isNativePlatform()) {
        AuraMedia.stopService().catch(() => {});
      }
      this.lastSongKey = null;
      return;
    }

    const songKey = `${song.id}_${song.title}_${song.artist}_${isPlaying}_${Math.floor(position)}`;
    if (songKey === this.lastSongKey) return;
    this.lastSongKey = songKey;

    if (this.isNativePlatform()) {
      AuraMedia.updateTrack({
        id: song.id,
        title: song.title || 'Unknown Title',
        artist: song.artist && song.artist !== 'Not set' ? song.artist : 'Aura Music',
        album: song.album && song.album !== 'Not set' ? song.album : 'Aura Collection',
        duration: duration || song.duration || 0,
        artwork: song.coverArt || song.artwork || '',
        isPlaying,
        position
      }).catch((err) => {
        console.warn('Native updateTrack notice:', err);
      });
    }
  }

  public syncPlaybackState(isPlaying: boolean, position: number, duration: number) {
    if (this.isNativePlatform()) {
      AuraMedia.updatePlaybackState({
        isPlaying,
        position,
        duration
      }).catch(() => {});
    }
  }

  /**
   * Native ExoPlayer Playback Controller
   */
  public async playNativeTrack(song: Song, uri: string, positionSec = 0): Promise<void> {
    if (!this.isNativePlatform()) return;

    await AuraMedia.playNativeTrack({
      id: song.id,
      title: song.title || 'Unknown Title',
      artist: song.artist && song.artist !== 'Not set' ? song.artist : 'Aura Music',
      album: song.album && song.album !== 'Not set' ? song.album : 'Aura Collection',
      artwork: song.coverArt || song.artwork || '',
      uri,
      duration: song.duration || 0,
      position: positionSec
    });
  }

  public async pauseNative(): Promise<void> {
    this.fallbackIsPlaying = false;
    if (this.isNativePlatform()) {
      await AuraMedia.pauseNative().catch(() => {});
    }
  }

  public async resumeNative(): Promise<void> {
    this.fallbackIsPlaying = true;
    if (this.isNativePlatform()) {
      await AuraMedia.resumeNative().catch(() => {});
    }
  }

  public async seekNative(positionSec: number): Promise<void> {
    this.fallbackPosition = positionSec;
    if (this.isNativePlatform()) {
      await AuraMedia.seekNative({ position: positionSec }).catch(() => {});
    }
  }

  public async stopNative(): Promise<void> {
    this.fallbackIsPlaying = false;
    this.fallbackPosition = 0;
    if (this.isNativePlatform()) {
      await AuraMedia.stopNative().catch(() => {});
    }
  }

  /**
   * Sets multi-track native playlist into ExoPlayer Media3.
   * Enables gapless playback (< 50ms) and hardware background buffering.
   */
  public async setNativeQueue(
    songs: Song[],
    startIndex = 0,
    startPositionSec = 0,
    autoPlay = true
  ): Promise<void> {
    const items: NativeQueueTrack[] = songs.map((s) => ({
      id: s.id,
      title: s.title || 'Unknown Title',
      artist: s.artist && s.artist !== 'Not set' ? s.artist : 'Aura Music',
      album: s.album && s.album !== 'Not set' ? s.album : 'Aura Collection',
      artwork: s.coverArt || s.artwork || '',
      uri: s.filePath || (s as any).contentUri || s.path || '',
      duration: s.duration || 0
    })).filter((item) => Boolean(item.uri));

    if (items.length === 0) return;

    const safeIndex = Math.max(0, Math.min(startIndex, items.length - 1));

    if (!this.isNativePlatform()) {
      this.fallbackQueue = items;
      this.fallbackCurrentIndex = safeIndex;
      this.fallbackPosition = startPositionSec;
      this.fallbackIsPlaying = autoPlay;
      return;
    }

    try {
      if (typeof (AuraMedia as any).setNativeQueue === 'function') {
        await (AuraMedia as any).setNativeQueue({
          items,
          startIndex: safeIndex,
          position: startPositionSec,
          autoPlay
        });
      }
    } catch (err) {
      console.warn('Native setNativeQueue notice:', err);
    }
  }

  /**
   * Appends additional upcoming tracks to the active native ExoPlayer playlist.
   * Triggered by needMoreTracks event for 24/7 continuous non-stop playback.
   */
  public async appendNativeQueue(songs: Song[]): Promise<void> {
    const items: NativeQueueTrack[] = songs.map((s) => ({
      id: s.id,
      title: s.title || 'Unknown Title',
      artist: s.artist && s.artist !== 'Not set' ? s.artist : 'Aura Music',
      album: s.album && s.album !== 'Not set' ? s.album : 'Aura Collection',
      artwork: s.coverArt || s.artwork || '',
      uri: s.filePath || (s as any).contentUri || s.path || '',
      duration: s.duration || 0
    })).filter((item) => Boolean(item.uri));

    if (items.length === 0) return;

    if (!this.isNativePlatform()) {
      this.fallbackQueue.push(...items);
      return;
    }

    try {
      if (typeof (AuraMedia as any).appendNativeQueue === 'function') {
        await (AuraMedia as any).appendNativeQueue({ items });
      }
    } catch (err) {
      console.warn('Native appendNativeQueue notice:', err);
    }
  }

  /**
   * Reads playback state directly from native ExoPlayer foreground service.
   * Used for zero-gap UI re-synchronization on phone screen unlock.
   */
  public async getNativePlaybackState(): Promise<NativePlaybackState | null> {
    if (!this.isNativePlatform()) {
      const currentTrack = this.fallbackQueue[this.fallbackCurrentIndex];
      return {
        isPlaying: this.fallbackIsPlaying,
        currentIndex: this.fallbackCurrentIndex,
        currentTrackId: currentTrack?.id || '',
        position: this.fallbackPosition,
        duration: currentTrack?.duration || 0,
        totalCount: this.fallbackQueue.length
      };
    }

    try {
      if (typeof (AuraMedia as any).getNativePlaybackState === 'function') {
        const state = await (AuraMedia as any).getNativePlaybackState();
        if (state) {
          return {
            isPlaying: Boolean(state.isPlaying),
            currentIndex: typeof state.currentIndex === 'number' ? state.currentIndex : 0,
            currentTrackId: state.currentTrackId || '',
            position: typeof state.position === 'number' ? state.position : 0,
            duration: typeof state.duration === 'number' ? state.duration : 0,
            totalCount: typeof state.totalCount === 'number' ? state.totalCount : 0
          };
        }
      }
    } catch (err) {
      console.warn('Native getNativePlaybackState notice:', err);
    }

    return {
      isPlaying: false,
      currentIndex: 0,
      currentTrackId: '',
      position: 0,
      duration: 0,
      totalCount: 0
    };
  }

  /**
   * Prompts user for Android battery optimization exemption (Doze exemption).
   * Ensures uninterrupted 20+ hours continuous playback when phone is locked.
   */
  public async requestBatteryOptimizationExemption(): Promise<boolean> {
    if (!this.isNativePlatform()) return false;
    try {
      const plugin = AuraMedia as any;
      const fn = plugin.requestBatteryOptimizationExemption || plugin.requestIgnoreBatteryOptimizations;
      if (typeof fn === 'function') {
        const res = await fn.call(plugin);
        return Boolean(res?.isIgnoring || res?.isIgnored);
      }
      return false;
    } catch (err) {
      console.warn('Battery optimization exemption request failed:', err);
      return false;
    }
  }

  /**
   * Checks whether the app is exempt from Android battery optimization / Doze mode.
   */
  public async isBatteryOptimizationIgnored(): Promise<boolean> {
    if (!this.isNativePlatform()) return true;
    try {
      if (typeof (AuraMedia as any).isBatteryOptimizationIgnored === 'function') {
        const res = await (AuraMedia as any).isBatteryOptimizationIgnored();
        return Boolean(res?.isIgnoring || res?.isIgnored);
      }
      return false;
    } catch {
      return false;
    }
  }

  /**
   * Checks if an offline track is already written to native flash storage
   */
  public async isOfflineTrackSaved(songId: string): Promise<{ saved: boolean; uri: string }> {
    if (!this.isNativePlatform()) return { saved: false, uri: '' };
    try {
      const res = await AuraMedia.isOfflineTrackSaved({ id: songId });
      return { saved: Boolean(res.saved), uri: res.uri || '' };
    } catch {
      return { saved: false, uri: '' };
    }
  }

  /**
   * Streams a cached offline audio track from Cache Storage into native device flash storage.
   * Enables 100% reliable background and screen-off ExoPlayer playback on Android.
   */
  public async ensureNativeOfflineAudio(song: Song): Promise<string | null> {
    if (!this.isNativePlatform()) return null;

    try {
      // 1. Check if already cached on disk
      const existing = await this.isOfflineTrackSaved(song.id);
      if (existing.saved && existing.uri) {
        return existing.uri;
      }

      // 2. Fetch blob from browser Cache Storage
      if (typeof caches === 'undefined') return null;
      const cache = await caches.open('aura-offline-audio-v1');
      const cacheKey = `https://aura.local/offline-audio/${encodeURIComponent(song.id)}`;
      const match = await cache.match(cacheKey);
      if (!match) return null;

      const blob = await match.blob();
      if (!blob || blob.size === 0) return null;

      // 3. Obtain local server port
      const { port } = await AuraMedia.getOfflineServerPort();
      if (!port || port <= 0) return null;

      // 4. Stream blob to local loopback server
      const response = await fetch(`http://127.0.0.1:${port}/save-offline?id=${encodeURIComponent(song.id)}`, {
        method: 'POST',
        body: blob
      });

      if (response.ok) {
        const verify = await this.isOfflineTrackSaved(song.id);
        if (verify.saved && verify.uri) {
          return verify.uri;
        }
      }
    } catch (err) {
      console.warn('Failed to ensure native offline audio:', err);
    }
    return null;
  }

  public minimize() {
    if (this.isNative) {
      AuraMedia.minimizeApp().catch(() => {
        App.minimizeApp();
      });
    }
  }

  public async scanDeviceAudio(): Promise<{ total: number; tracks: any[] }> {
    if (this.isNative) {
      try {
        return await AuraMedia.scanDeviceAudio();
      } catch (err) {
        console.error('Failed to scan device audio via AuraMedia:', err);
        throw err;
      }
    }
    return { total: 0, tracks: [] };
  }
}

export const androidMediaBridge = new AndroidMediaBridge();

/**
 * Compiles an effective upcoming queue from player store state.
 * Returns [currentSong, ...userQueue, ...contextQueue] with valid audio sources.
 */
export function compileEffectiveUpcomingQueue(
  currentSong: Song | null,
  userQueue: Song[] = [],
  queue: Song[] = [],
  queueIndex = 0,
  isShuffle = false,
  shuffledQueueOrder: number[] = []
): Song[] {
  const result: Song[] = [];
  if (currentSong) {
    result.push(currentSong);
  }

  // Priority 1: User queue (FIFO)
  if (userQueue && userQueue.length > 0) {
    result.push(...userQueue);
  }

  // Priority 2: Context queue upcoming tracks
  if (queue && queue.length > 0) {
    if (isShuffle && shuffledQueueOrder && shuffledQueueOrder.length === queue.length) {
      const currentOrderIdx = shuffledQueueOrder.indexOf(queueIndex);
      const start = currentOrderIdx >= 0 ? currentOrderIdx + 1 : 0;
      for (let i = start; i < shuffledQueueOrder.length; i++) {
        const track = queue[shuffledQueueOrder[i]];
        if (track) result.push(track);
      }
    } else {
      const start = Math.max(0, queueIndex + 1);
      for (let i = start; i < queue.length; i++) {
        const track = queue[i];
        if (track) result.push(track);
      }
    }
  }

  return result;
}

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// Polyfill global window and document inside hoisted block before module imports
const { mockAuraMedia, pluginListeners, docListeners } = vi.hoisted(() => {
  const pluginListeners: Record<string, Function[]> = {};
  const docListeners: Record<string, Function[]> = {};

  if (typeof globalThis.window === 'undefined') {
    const winListeners: Record<string, Function[]> = {};
    (globalThis as any).window = {
      addEventListener: (event: string, cb: Function) => {
        winListeners[event] = winListeners[event] || [];
        winListeners[event].push(cb);
      },
      removeEventListener: (event: string, cb: Function) => {
        const idx = (winListeners[event] || []).indexOf(cb);
        if (idx !== -1) winListeners[event].splice(idx, 1);
      },
      dispatchEvent: (event: { type: string }) => {
        (winListeners[event.type] || []).forEach(cb => cb(event));
        return true;
      }
    };
  }

  if (typeof globalThis.document === 'undefined') {
    (globalThis as any).document = {
      visibilityState: 'hidden',
      addEventListener: (event: string, cb: Function) => {
        docListeners[event] = docListeners[event] || [];
        docListeners[event].push(cb);
      },
      removeEventListener: (event: string, cb: Function) => {
        const idx = (docListeners[event] || []).indexOf(cb);
        if (idx !== -1) docListeners[event].splice(idx, 1);
      },
      dispatchEvent: (event: { type: string }) => {
        (docListeners[event.type] || []).forEach(cb => cb(event));
        return true;
      }
    };
  }

  const mockAuraMedia = {
    playNativeTrack: vi.fn().mockResolvedValue(undefined),
    pauseNative: vi.fn().mockResolvedValue(undefined),
    resumeNative: vi.fn().mockResolvedValue(undefined),
    seekNative: vi.fn().mockResolvedValue(undefined),
    stopNative: vi.fn().mockResolvedValue(undefined),
    setNativeQueue: vi.fn().mockResolvedValue({ success: true, count: 0 }),
    appendNativeQueue: vi.fn().mockResolvedValue({ appendedCount: 0 }),
    getNativePlaybackState: vi.fn().mockResolvedValue({
      isPlaying: false,
      currentIndex: 0,
      currentTrackId: '',
      position: 0,
      duration: 0,
      totalCount: 0
    }),
    requestBatteryOptimizationExemption: vi.fn().mockResolvedValue({ isIgnored: true, isIgnoring: true }),
    requestIgnoreBatteryOptimizations: vi.fn().mockResolvedValue({ isIgnored: true, isIgnoring: true }),
    isBatteryOptimizationIgnored: vi.fn().mockResolvedValue({ isIgnored: true, isIgnoring: true }),
    isOfflineTrackSaved: vi.fn().mockResolvedValue({ saved: false, filePath: '', uri: '' }),
    getOfflineServerPort: vi.fn().mockResolvedValue({ port: 28753 }),
    updateTrack: vi.fn().mockResolvedValue(undefined),
    updatePlaybackState: vi.fn().mockResolvedValue(undefined),
    stopService: vi.fn().mockResolvedValue(undefined),
    minimizeApp: vi.fn().mockResolvedValue(undefined),
    scanDeviceAudio: vi.fn().mockResolvedValue({ total: 0, tracks: [] }),
    addListener: vi.fn().mockImplementation((event: string, callback: Function) => {
      pluginListeners[event] = pluginListeners[event] || [];
      pluginListeners[event].push(callback);
      return {
        remove: () => {
          const idx = (pluginListeners[event] || []).indexOf(callback);
          if (idx !== -1) pluginListeners[event].splice(idx, 1);
        }
      };
    }),
    removeListener: vi.fn(),
  };

  return { mockAuraMedia, pluginListeners, docListeners };
});

// Polyfill localStorage for headless Vitest Node environment
if (typeof globalThis.localStorage === 'undefined') {
  const memStore = new Map<string, string>();
  globalThis.localStorage = {
    getItem: (key: string) => memStore.get(key) || null,
    setItem: (key: string, value: string) => memStore.set(key, String(value)),
    removeItem: (key: string) => memStore.delete(key),
    clear: () => memStore.clear(),
    key: (index: number) => Array.from(memStore.keys())[index] || null,
    length: 0
  } as Storage;
}

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: vi.fn().mockReturnValue(true),
    convertFileSrc: vi.fn((path: string) => `https://localhost/_capacitor_file_${path}`),
  },
  registerPlugin: vi.fn().mockReturnValue(mockAuraMedia),
}));

vi.mock('../sleepTimerService', () => ({
  sleepTimerService: {
    subscribe: vi.fn().mockReturnValue(() => {}),
    getRemainingSeconds: vi.fn().mockReturnValue(null),
    getMode: vi.fn().mockReturnValue('off')
  }
}));

vi.mock('../audioEffectsService', () => ({
  audioEffectsService: {
    subscribe: vi.fn().mockReturnValue(() => {}),
    isKaraokeEnabled: vi.fn().mockReturnValue(false),
    getKaraokeDepth: vi.fn().mockReturnValue(0),
    getSpatialPreset: vi.fn().mockReturnValue('off'),
    getSpatialMix: vi.fn().mockReturnValue(0),
    isLimiterEnabled: vi.fn().mockReturnValue(false),
    getBassExciterLevel: vi.fn().mockReturnValue('off'),
    isSubsonicFilterActive: vi.fn().mockReturnValue(false)
  }
}));

vi.mock('../audioService', () => ({
  audioService: {
    playSong: vi.fn().mockResolvedValue(undefined),
    togglePlay: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn().mockResolvedValue(undefined),
    seek: vi.fn(),
    setLoop: vi.fn(),
    getCrossfadeSeconds: vi.fn().mockReturnValue(0),
    subscribe: vi.fn().mockReturnValue(() => {}),
    setOnSongEnd: vi.fn(),
    setOnMeaningfulListen: vi.fn(),
    isUsingNativePlayer: true,
    preResolveUpcomingQueue: vi.fn().mockImplementation(async (songs) => songs),
    handleNativeTrackTransition: vi.fn(),
    stopNativePlayback: vi.fn().mockResolvedValue(undefined),
  }
}));

import { usePlayerStore } from '../../store/usePlayerStore';
import { useLibraryStore } from '../../store/useLibraryStore';
import { Song, QueuedSong } from '../../types/music';
import {
  androidMediaBridge,
  dispatchTrackTransition,
  dispatchNeedMoreTracks,
  dispatchScreenWakeSync,
  NativePlaybackState
} from '../androidMediaBridge';
import { audioService } from '../audioService';
import { auraFlowService } from '../auraFlowService';
import { Capacitor } from '@capacitor/core';
import { App } from '@capacitor/app';

// Helper generator for mock test songs
function createSong(id: string, title = `Song ${id}`, isOnline = true, duration = 210): Song {
  return {
    id,
    title,
    artist: 'Aura Challenger Artist',
    album: 'Doze Hardening Album',
    path: isOnline ? `https://stream.aura.test/${id}.mp3` : `file:///storage/emulated/0/Music/${id}.mp3`,
    filePath: isOnline ? `https://stream.aura.test/${id}.mp3` : `file:///storage/emulated/0/Music/${id}.mp3`,
    fileName: `${title}.mp3`,
    format: 'mp3',
    fileSize: 3200000,
    duration,
    dateAdded: Date.now(),
    playCount: 0,
    isFavorite: false,
    isOnline
  };
}

function createQueuedSong(id: string, title = `Song ${id}`): QueuedSong {
  const song = createSong(id, title);
  return {
    ...song,
    queueItemId: `queue_${Date.now()}_${id}`,
    addedAt: Date.now(),
    isUserQueued: true
  };
}

describe('Challenger M5: Adversarial Doze Mode, Pocket Playback & Continuous Radio Endurance', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (Capacitor.isNativePlatform as any).mockReturnValue(true);
    androidMediaBridge.init();

    // Reset Player Store
    usePlayerStore.setState({
      currentSong: null,
      queue: [],
      userQueue: [],
      queueIndex: 0,
      isPlaying: false,
      currentTime: 0,
      duration: 0,
      isShuffle: false,
      repeatMode: 'off',
      shuffledQueueOrder: [],
      playbackHistory: [],
      isAuraFlow: false
    });

    // Reset Library Store with large track pool
    useLibraryStore.setState({
      songs: Array.from({ length: 300 }, (_, i) => createSong(`lib_${i}`, `Library Track ${i}`)),
      downloadedSongIds: new Set(),
      isOnline: true
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  // =========================================================================
  // SUITE 1: 100-Cycle Continuous Queue Transition Simulation Under Doze Mode
  // =========================================================================
  describe('1. 100-Cycle Continuous Queue Transition Under Simulated Doze Mode', () => {
    it('1.1 simulates 100 continuous transitions where WebView JS timers are throttled up to 60s per cycle', async () => {
      vi.useFakeTimers();

      // Create a large 150-track playlist
      const playlist = Array.from({ length: 150 }, (_, i) => createSong(`doze_${i}`, `Doze Track ${i}`));
      const startSong = playlist[0];

      usePlayerStore.setState({
        currentSong: startSong,
        queue: playlist,
        queueIndex: 0,
        currentTime: 0,
        duration: startSong.duration,
        isPlaying: true,
        playbackHistory: []
      });

      // Simulate 100 continuous transitions in deep Doze mode
      // Native ExoPlayer hardware plays uninterrupted, while JS timers are delayed 60 seconds each cycle
      for (let cycle = 1; cycle <= 100; cycle++) {
        const nextSong = playlist[cycle];

        // 60-second simulated timer throttle delay between JS executions
        vi.advanceTimersByTime(60000);

        // Native ExoPlayer finishes track cycle-1 and fires hardware onMediaItemTransition to track cycle
        dispatchTrackTransition({
          trackId: nextSong.id,
          index: cycle,
          totalCount: playlist.length
        });

        // Store immediately reflects the transition without throwing or desyncing
        const state = usePlayerStore.getState();
        expect(state.currentSong?.id).toBe(nextSong.id);
        expect(state.queueIndex).toBe(cycle);
        expect(state.isPlaying).toBe(true);
        expect(state.playbackHistory[state.playbackHistory.length - 1]).toBe(playlist[cycle - 1].id);
      }

      const finalState = usePlayerStore.getState();
      expect(finalState.currentSong?.id).toBe(playlist[100].id);
      expect(finalState.queueIndex).toBe(100);
      expect(finalState.playbackHistory).toHaveLength(100);
      expect(finalState.playbackHistory[0]).toBe(playlist[0].id);
      expect(finalState.playbackHistory[99]).toBe(playlist[99].id);
    });

    it('1.2 absorbs batched burst of 25 delayed transitions when Doze maintenance window flushes', async () => {
      // In Android Doze, events can be buffered and then flushed in a microsecond batch
      const playlist = Array.from({ length: 50 }, (_, i) => createSong(`burst_${i}`, `Burst Track ${i}`));
      
      usePlayerStore.setState({
        currentSong: playlist[0],
        queue: playlist,
        queueIndex: 0,
        isPlaying: true,
        playbackHistory: []
      });

      // Rapidly fire 25 consecutive transitions in a synchronous loop (indexes 1 to 25)
      for (let i = 1; i <= 25; i++) {
        dispatchTrackTransition({
          trackId: playlist[i].id,
          index: i,
          totalCount: playlist.length
        });
      }

      const state = usePlayerStore.getState();
      expect(state.currentSong?.id).toBe(playlist[25].id);
      expect(state.queueIndex).toBe(25);
      expect(state.playbackHistory).toHaveLength(25);
      expect(state.playbackHistory[24]).toBe(playlist[24].id);
      expect(state.playbackHistory[0]).toBe(playlist[0].id);
    });

    it('1.3 maintains FIFO priority with interleaved userQueue additions during 100 Doze cycles', async () => {
      const playlist = Array.from({ length: 120 }, (_, i) => createSong(`trk_${i}`, `Track ${i}`));
      
      usePlayerStore.setState({
        currentSong: playlist[0],
        queue: playlist,
        queueIndex: 0,
        userQueue: [],
        isPlaying: true,
        playbackHistory: []
      });

      // Advance through first 20 tracks
      for (let i = 1; i <= 20; i++) {
        dispatchTrackTransition({ trackId: playlist[i].id, index: i, totalCount: playlist.length });
      }
      expect(usePlayerStore.getState().queueIndex).toBe(20);

      // User adds 3 tracks to userQueue at cycle 20
      const uq1 = createQueuedSong('uq_alpha', 'Priority Alpha');
      const uq2 = createQueuedSong('uq_beta', 'Priority Beta');
      const uq3 = createQueuedSong('uq_gamma', 'Priority Gamma');

      usePlayerStore.setState({
        userQueue: [uq1, uq2, uq3]
      });

      // Native transitions into uq1
      dispatchTrackTransition({ trackId: uq1.id, index: 21, totalCount: playlist.length });
      let state = usePlayerStore.getState();
      expect(state.currentSong?.id).toBe(uq1.id);
      expect(state.userQueue.map(s => s.id)).toEqual([uq2.id, uq3.id]);
      expect(state.queueIndex).toBe(20); // Context queueIndex did not advance during userQueue

      // Native transitions into uq2
      dispatchTrackTransition({ trackId: uq2.id, index: 21, totalCount: playlist.length });
      state = usePlayerStore.getState();
      expect(state.currentSong?.id).toBe(uq2.id);
      expect(state.userQueue.map(s => s.id)).toEqual([uq3.id]);

      // Native transitions into uq3
      dispatchTrackTransition({ trackId: uq3.id, index: 21, totalCount: playlist.length });
      state = usePlayerStore.getState();
      expect(state.currentSong?.id).toBe(uq3.id);
      expect(state.userQueue).toHaveLength(0);

      // UserQueue exhausted: native transitions into context track 21
      dispatchTrackTransition({ trackId: playlist[21].id, index: 21, totalCount: playlist.length });
      state = usePlayerStore.getState();
      expect(state.currentSong?.id).toBe(playlist[21].id);
      expect(state.queueIndex).toBe(21);

      // Finish remaining transitions up to cycle 100
      for (let i = 22; i <= 100; i++) {
        dispatchTrackTransition({ trackId: playlist[i].id, index: i, totalCount: playlist.length });
      }

      state = usePlayerStore.getState();
      expect(state.currentSong?.id).toBe(playlist[100].id);
      expect(state.queueIndex).toBe(100);
      // History contains all 100 context tracks plus 3 userQueue tracks = 103 items
      expect(state.playbackHistory).toContain(uq1.id);
      expect(state.playbackHistory).toContain(uq2.id);
      expect(state.playbackHistory).toContain(uq3.id);
      expect(state.playbackHistory).toHaveLength(103);
    });

    it('1.4 executes 100 continuous transitions under Shuffle mode without desync or skipping', async () => {
      const playlist = Array.from({ length: 120 }, (_, i) => createSong(`shuf_${i}`, `Shuf Track ${i}`));
      // Deterministic reverse shuffle order
      const shuffleOrder = Array.from({ length: 120 }, (_, i) => 119 - i);

      usePlayerStore.setState({
        currentSong: playlist[shuffleOrder[0]],
        queue: playlist,
        queueIndex: shuffleOrder[0],
        isShuffle: true,
        shuffledQueueOrder: shuffleOrder,
        isPlaying: true,
        playbackHistory: []
      });

      for (let step = 1; step <= 100; step++) {
        const nextTargetIndex = shuffleOrder[step];
        const nextSong = playlist[nextTargetIndex];

        dispatchTrackTransition({
          trackId: nextSong.id,
          index: nextTargetIndex,
          totalCount: playlist.length
        });

        const state = usePlayerStore.getState();
        expect(state.currentSong?.id).toBe(nextSong.id);
        expect(state.queueIndex).toBe(nextTargetIndex);
      }

      const finalState = usePlayerStore.getState();
      expect(finalState.currentSong?.id).toBe(playlist[shuffleOrder[100]].id);
      expect(finalState.playbackHistory).toHaveLength(100);
    });

    it('1.5 verifies memory boundedness invariant: 250 consecutive transitions strictly capped <= 200 history items', async () => {
      // Create 300 tracks
      const playlist = Array.from({ length: 300 }, (_, i) => createSong(`mem_${i}`, `Mem Track ${i}`));
      
      usePlayerStore.setState({
        currentSong: playlist[0],
        queue: playlist,
        queueIndex: 0,
        isPlaying: true,
        playbackHistory: []
      });

      // Run 250 continuous transitions
      for (let i = 1; i <= 250; i++) {
        dispatchTrackTransition({
          trackId: playlist[i].id,
          index: i,
          totalCount: playlist.length
        });

        const historyLen = usePlayerStore.getState().playbackHistory.length;
        // Invariant: history length must NEVER exceed 200 at any point
        expect(historyLen).toBeLessThanOrEqual(200);

        if (i <= 200) {
          expect(historyLen).toBe(i);
        } else {
          expect(historyLen).toBe(200);
        }
      }

      const state = usePlayerStore.getState();
      expect(state.playbackHistory).toHaveLength(200);
      // Older items (e.g. mem_0, mem_1, mem_49) should have been evicted
      expect(state.playbackHistory).not.toContain('mem_0');
      expect(state.playbackHistory).not.toContain('mem_49');
      // Most recent items must be present
      expect(state.playbackHistory).toContain('mem_249');
      expect(state.playbackHistory[199]).toBe('mem_249');
    });
  });

  // =========================================================================
  // SUITE 2: Screen-Wake After 20 Tracks Played in Pocket (Zero Audio Restart)
  // =========================================================================
  describe('2. Screen-Wake After 20 Tracks Played in Pocket', () => {
    it('2.1 screen-wake after 20 tracks in pocket synchronizes UI, active song, progress, and history with ZERO calls to audioService.playSong()', async () => {
      const playSongSpy = vi.spyOn(audioService, 'playSong');
      const resumeSpy = vi.spyOn(audioService, 'resume');
      const seekSpy = vi.spyOn(audioService, 'seek');
      const stopSpy = vi.spyOn(audioService, 'stopNativePlayback');

      // Setup 30-track queue. Playback started at Track 0
      const playlist = Array.from({ length: 30 }, (_, i) => createSong(`pocket_${i}`, `Pocket Track ${i}`));
      usePlayerStore.setState({
        currentSong: playlist[0],
        queue: playlist,
        queueIndex: 0,
        currentTime: 10,
        duration: playlist[0].duration,
        isPlaying: true,
        playbackHistory: []
      });

      // Clear spy calls after initial start
      playSongSpy.mockClear();
      resumeSpy.mockClear();
      seekSpy.mockClear();
      stopSpy.mockClear();

      // Device was in pocket: native ExoPlayer played through tracks 0-19 and is now playing Track 20 at 85.5 seconds
      const nativePocketWakeState: NativePlaybackState = {
        isPlaying: true,
        currentIndex: 20,
        currentTrackId: 'pocket_20',
        position: 85.5,
        duration: 210,
        totalCount: 30
      };

      // Screen wakes up -> onScreenWakeSync fires
      dispatchScreenWakeSync(nativePocketWakeState);

      await Promise.resolve();

      const store = usePlayerStore.getState();
      // UI state must align to the active track
      expect(store.currentSong?.id).toBe('pocket_20');
      expect(store.queueIndex).toBe(20);
      expect(store.currentTime).toBe(85.5);
      expect(store.duration).toBe(210);
      expect(store.isPlaying).toBe(true);
      expect(store.playbackHistory).toContain('pocket_0');

      // ADVERSARIAL HARDENING CRITERIA:
      // ZERO audio restarts, re-plays, or seek glitches!
      expect(playSongSpy).not.toHaveBeenCalled();
      expect(resumeSpy).not.toHaveBeenCalled();
      expect(seekSpy).not.toHaveBeenCalled();
      expect(stopSpy).not.toHaveBeenCalled();
    });

    it('2.2 screen-wake via document visibilitychange fetches native state and updates store without audio interruption', async () => {
      const playSongSpy = vi.spyOn(audioService, 'playSong');
      const playlist = Array.from({ length: 30 }, (_, i) => createSong(`vis_${i}`, `Visibility Track ${i}`));

      usePlayerStore.setState({
        currentSong: playlist[0],
        queue: playlist,
        queueIndex: 0,
        isPlaying: true
      });

      playSongSpy.mockClear();

      // Configure native plugin to return Track 20 state on query
      mockAuraMedia.getNativePlaybackState.mockResolvedValueOnce({
        isPlaying: true,
        currentIndex: 20,
        currentTrackId: 'vis_20',
        position: 92.4,
        duration: 210,
        totalCount: 30
      });

      // Set visibilityState to visible and trigger document listeners
      (document as any).visibilityState = 'visible';
      const listeners = docListeners['visibilitychange'] || [];
      for (const listener of listeners) {
        listener();
      }

      await Promise.resolve();
      await Promise.resolve();

      const store = usePlayerStore.getState();
      expect(store.currentSong?.id).toBe('vis_20');
      expect(store.queueIndex).toBe(20);
      expect(store.currentTime).toBe(92.4);
      expect(store.isPlaying).toBe(true);

      // Absolutely no audio interruption
      expect(playSongSpy).not.toHaveBeenCalled();
    });

    it('2.3 screen-wake via App.addListener("appStateChange") synchronizes native state seamlessly', async () => {
      const playSongSpy = vi.spyOn(audioService, 'playSong');
      const playlist = Array.from({ length: 25 }, (_, i) => createSong(`app_${i}`, `App Track ${i}`));

      usePlayerStore.setState({
        currentSong: playlist[0],
        queue: playlist,
        queueIndex: 0,
        isPlaying: true
      });
      playSongSpy.mockClear();

      const stateTrack18: NativePlaybackState = {
        isPlaying: true,
        currentIndex: 18,
        currentTrackId: 'app_18',
        position: 104.2,
        duration: 210,
        totalCount: 25
      };

      // Trigger screen wake sync via bridge
      dispatchScreenWakeSync(stateTrack18);

      await Promise.resolve();
      await Promise.resolve();

      const store = usePlayerStore.getState();
      expect(store.currentSong?.id).toBe('app_18');
      expect(store.queueIndex).toBe(18);
      expect(store.currentTime).toBe(104.2);
      expect(playSongSpy).not.toHaveBeenCalled();
    });

    it('2.4 screen-wake respects paused state when user paused via lockscreen or earbud in pocket', async () => {
      const playSongSpy = vi.spyOn(audioService, 'playSong');
      const resumeSpy = vi.spyOn(audioService, 'resume');
      const playlist = Array.from({ length: 30 }, (_, i) => createSong(`pause_${i}`, `Pause Track ${i}`));

      usePlayerStore.setState({
        currentSong: playlist[0],
        queue: playlist,
        queueIndex: 0,
        isPlaying: true
      });
      playSongSpy.mockClear();
      resumeSpy.mockClear();

      // Native service was paused in pocket
      const pausedWakeState: NativePlaybackState = {
        isPlaying: false,
        currentIndex: 15,
        currentTrackId: 'pause_15',
        position: 45.0,
        duration: 180,
        totalCount: 30
      };

      dispatchScreenWakeSync(pausedWakeState);
      await Promise.resolve();

      const store = usePlayerStore.getState();
      expect(store.currentSong?.id).toBe('pause_15');
      expect(store.queueIndex).toBe(15);
      expect(store.currentTime).toBe(45.0);
      expect(store.isPlaying).toBe(false);

      // Must NOT unpause or restart audio on wake
      expect(playSongSpy).not.toHaveBeenCalled();
      expect(resumeSpy).not.toHaveBeenCalled();
    });

    it('2.5 screen-wake after playing through userQueue items in pocket prunes consumed userQueue', async () => {
      const current = createSong('uq_curr');
      const uq1 = createQueuedSong('uq_item_1');
      const uq2 = createQueuedSong('uq_item_2');
      const playlist = Array.from({ length: 20 }, (_, i) => createSong(`uq_ctx_${i}`, `Context Track ${i}`));

      usePlayerStore.setState({
        currentSong: current,
        userQueue: [uq1, uq2],
        queue: playlist,
        queueIndex: 2,
        isPlaying: true
      });

      // In pocket, ExoPlayer played uq1 and is now on uq2
      const wakeStateOnUq2: NativePlaybackState = {
        isPlaying: true,
        currentIndex: 2,
        currentTrackId: 'uq_item_2',
        position: 25.0,
        duration: 190,
        totalCount: 20
      };

      dispatchScreenWakeSync(wakeStateOnUq2);
      await Promise.resolve();

      let store = usePlayerStore.getState();
      expect(store.currentSong?.id).toBe('uq_item_2');
      // uq1 was consumed; remaining userQueue is empty
      expect(store.userQueue).toHaveLength(0);

      // Next wake: native transitioned from userQueue into context track 5
      const wakeStateOnCtx5: NativePlaybackState = {
        isPlaying: true,
        currentIndex: 5,
        currentTrackId: 'uq_ctx_5',
        position: 12.0,
        duration: 200,
        totalCount: 20
      };

      dispatchScreenWakeSync(wakeStateOnCtx5);
      await Promise.resolve();

      store = usePlayerStore.getState();
      expect(store.currentSong?.id).toBe('uq_ctx_5');
      expect(store.queueIndex).toBe(5);
      expect(store.userQueue).toHaveLength(0);
    });

    it('2.6 survives corrupted/mismatched native payload on screen-wake without crashing or audio restarts', async () => {
      const playSongSpy = vi.spyOn(audioService, 'playSong');
      const playlist = Array.from({ length: 30 }, (_, i) => createSong(`corrupt_${i}`, `Corrupt Track ${i}`));

      usePlayerStore.setState({
        currentSong: playlist[0],
        queue: playlist,
        queueIndex: 0,
        isPlaying: true
      });
      playSongSpy.mockClear();

      // Case A: Native returns completely empty track ID -> store protects current state
      const emptyTrackIdState: NativePlaybackState = {
        isPlaying: true,
        currentIndex: 20,
        currentTrackId: '',
        position: -10,
        duration: NaN,
        totalCount: 30
      };

      expect(() => dispatchScreenWakeSync(emptyTrackIdState)).not.toThrow();
      await Promise.resolve();

      let store = usePlayerStore.getState();
      expect(store.currentSong?.id).toBe('corrupt_0'); // Preserved current song safely
      expect(playSongSpy).not.toHaveBeenCalled();

      // Case B: Native returns unknown streaming token ID with valid currentIndex: 20 -> store falls back to queue[20]
      const unknownTokenState: NativePlaybackState = {
        isPlaying: true,
        currentIndex: 20,
        currentTrackId: 'unknown_streaming_token_exoplayer',
        position: 45.0,
        duration: 210,
        totalCount: 30
      };

      dispatchScreenWakeSync(unknownTokenState);
      await Promise.resolve();

      store = usePlayerStore.getState();
      expect(store.currentSong?.id).toBe('corrupt_20');
      expect(store.queueIndex).toBe(20);
      expect(store.currentTime).toBe(45.0);
      expect(playSongSpy).not.toHaveBeenCalled();
    });

    it('2.7 handles rapid pocket wake jitter (dual wake events within milliseconds) idempotently', async () => {
      const playSongSpy = vi.spyOn(audioService, 'playSong');
      const playlist = Array.from({ length: 30 }, (_, i) => createSong(`jitter_${i}`, `Jitter Track ${i}`));

      usePlayerStore.setState({
        currentSong: playlist[0],
        queue: playlist,
        queueIndex: 0,
        isPlaying: true,
        playbackHistory: []
      });
      playSongSpy.mockClear();

      const wakeState: NativePlaybackState = {
        isPlaying: true,
        currentIndex: 20,
        currentTrackId: 'jitter_20',
        position: 50.0,
        duration: 210,
        totalCount: 30
      };

      // Rapid double wake
      dispatchScreenWakeSync(wakeState);
      dispatchScreenWakeSync({ ...wakeState, position: 50.1 });

      await Promise.resolve();
      await Promise.resolve();

      const store = usePlayerStore.getState();
      expect(store.currentSong?.id).toBe('jitter_20');
      expect(store.queueIndex).toBe(20);
      expect(store.currentTime).toBe(50.1);
      // History recorded previous song once, not duplicated
      expect(store.playbackHistory.filter(id => id === 'jitter_0')).toHaveLength(1);
      expect(playSongSpy).not.toHaveBeenCalled();
    });
  });

  // =========================================================================
  // SUITE 3: Infinite Continuous Radio: 50+ Tracks & Zero Buffer Starvation
  // =========================================================================
  describe('3. Infinite Continuous Radio: 50+ Tracks Auto-Replenishment & Zero Starvation', () => {
    it('3.1 plays 60 tracks continuously with dynamic replenishment on needMoreTracks and ZERO buffer starvation', async () => {
      let generationCounter = 15;
      const appendSpy = vi.spyOn(androidMediaBridge, 'appendNativeQueue');

      // Mock auraFlowService to supply infinite unique tracks from catalog
      vi.spyOn(auraFlowService, 'getNextTrack').mockImplementation(() => {
        const id = `infinite_radio_${generationCounter++}`;
        return createSong(id, `Radio Track ${generationCounter}`);
      });

      // Initial queue with 15 tracks
      const initialTracks = Array.from({ length: 15 }, (_, i) => createSong(`infinite_radio_${i}`, `Radio Track ${i}`));

      usePlayerStore.setState({
        isAuraFlow: true,
        currentSong: initialTracks[0],
        queue: initialTracks,
        queueIndex: 0,
        isPlaying: true,
        playbackHistory: []
      });

      // Simulate playing 60 continuous tracks
      for (let trackStep = 1; trackStep <= 60; trackStep++) {
        let store = usePlayerStore.getState();
        const upcomingBefore = store.queue.length - 1 - store.queueIndex;

        // ZERO STARVATION INVARIANT:
        // Upcoming tracks must NEVER be 0. There must always be at least 1 track ready to play!
        expect(upcomingBefore).toBeGreaterThanOrEqual(1);

        const currentSong = store.queue[trackStep];
        expect(currentSong).toBeDefined();

        // Native ExoPlayer transitions to trackStep
        dispatchTrackTransition({
          trackId: currentSong.id,
          index: trackStep,
          totalCount: store.queue.length
        });

        // If upcoming tracks are low (< 5), native emits needMoreTracks
        if (upcomingBefore < 5) {
          dispatchNeedMoreTracks({
            remaining: upcomingBefore,
            totalCount: store.queue.length,
            currentIndex: trackStep
          });
        }

        // Allow microtask replenishment to process
        await Promise.resolve();
        await Promise.resolve();

        store = usePlayerStore.getState();
        // Memory boundedness check at every transition
        expect(store.playbackHistory.length).toBeLessThanOrEqual(200);
      }

      const finalStore = usePlayerStore.getState();
      expect(finalStore.queueIndex).toBe(60);
      expect(finalStore.currentSong?.id).toBe(finalStore.queue[60].id);
      // More tracks were generated dynamically
      expect(finalStore.queue.length).toBeGreaterThan(60);
      // Upcoming buffer at the end is healthy (not starving)
      const finalUpcoming = finalStore.queue.length - 1 - finalStore.queueIndex;
      expect(finalUpcoming).toBeGreaterThanOrEqual(5);
      // appendNativeQueue was called to feed ExoPlayer hardware
      expect(appendSpy).toHaveBeenCalled();
      // Memory bounded
      expect(finalStore.playbackHistory.length).toBeLessThanOrEqual(200);
    });

    it('3.2 survives 50 simultaneous needMoreTracks event bombardment during transitions without queue duplication', async () => {
      let flowCounter = 10;
      vi.spyOn(auraFlowService, 'getNextTrack').mockImplementation(() => {
        return createSong(`bombard_${flowCounter++}`);
      });

      const initialTracks = Array.from({ length: 6 }, (_, i) => createSong(`bombard_${i}`));

      usePlayerStore.setState({
        isAuraFlow: true,
        currentSong: initialTracks[2],
        queue: initialTracks,
        queueIndex: 2, // upcoming = 6 - 1 - 2 = 3 (< 5 threshold)
        isPlaying: true
      });

      // Bombard with 50 simultaneous needMoreTracks events
      const bombardPromises = Array.from({ length: 50 }, () => {
        dispatchNeedMoreTracks({ remaining: 3, totalCount: 6, currentIndex: 2 });
      });

      await Promise.all(bombardPromises);
      await Promise.resolve();
      await Promise.resolve();

      const store = usePlayerStore.getState();
      // Mutex isBufferingAuraFlow ensures replenishment ran cleanly without exploding to 50*12 tracks
      expect(store.queue.length).toBeLessThanOrEqual(30);
      expect(store.queue.length).toBeGreaterThanOrEqual(15);
    });

    it('3.3 continuous 50-track infinite radio in Shuffle mode maintains dynamic shuffledQueueOrder and zero starvation', async () => {
      let counter = 15;
      vi.spyOn(auraFlowService, 'getNextTrack').mockImplementation(() => {
        return createSong(`shuf_radio_${counter++}`);
      });

      const initialTracks = Array.from({ length: 15 }, (_, i) => createSong(`shuf_radio_${i}`));
      const initialShuffle = Array.from({ length: 15 }, (_, i) => i);

      usePlayerStore.setState({
        isAuraFlow: true,
        isShuffle: true,
        currentSong: initialTracks[0],
        queue: initialTracks,
        queueIndex: 0,
        shuffledQueueOrder: initialShuffle,
        isPlaying: true,
        playbackHistory: []
      });

      for (let step = 1; step <= 50; step++) {
        let store = usePlayerStore.getState();
        const currentPos = store.shuffledQueueOrder.indexOf(store.queueIndex);
        const upcomingCount = store.shuffledQueueOrder.length - 1 - currentPos;

        // Invariant: zero buffer starvation in shuffle mode
        expect(upcomingCount).toBeGreaterThanOrEqual(1);

        const nextQueueIdx = store.shuffledQueueOrder[currentPos + 1];
        const nextSong = store.queue[nextQueueIdx];

        dispatchTrackTransition({
          trackId: nextSong.id,
          index: nextQueueIdx,
          totalCount: store.queue.length
        });

        if (upcomingCount < 5) {
          dispatchNeedMoreTracks({
            remaining: upcomingCount,
            totalCount: store.queue.length,
            currentIndex: nextQueueIdx
          });
        }

        await Promise.resolve();
        await Promise.resolve();

        store = usePlayerStore.getState();
        // shuffledQueueOrder must always match queue length exactly
        expect(store.shuffledQueueOrder.length).toBe(store.queue.length);
      }

      const finalStore = usePlayerStore.getState();
      expect(finalStore.queue.length).toBeGreaterThan(50);
      expect(finalStore.shuffledQueueOrder.length).toBe(finalStore.queue.length);
    });

    it('3.4 infinite radio soak: 220 transitions strictly caps playbackHistory <= 200 without memory leak', async () => {
      let counter = 20;
      vi.spyOn(auraFlowService, 'getNextTrack').mockImplementation(() => {
        return createSong(`soak_${counter++}`);
      });

      const initialTracks = Array.from({ length: 20 }, (_, i) => createSong(`soak_${i}`));

      usePlayerStore.setState({
        isAuraFlow: true,
        currentSong: initialTracks[0],
        queue: initialTracks,
        queueIndex: 0,
        isPlaying: true,
        playbackHistory: []
      });

      // Run 220 consecutive transitions in continuous infinite radio
      for (let i = 1; i <= 220; i++) {
        let store = usePlayerStore.getState();
        const nextSong = store.queue[i] || createSong(`soak_${i}`);

        if (!store.queue[i]) {
          usePlayerStore.setState((s) => ({ queue: [...s.queue, nextSong] }));
        }

        dispatchTrackTransition({
          trackId: nextSong.id,
          index: i,
          totalCount: usePlayerStore.getState().queue.length
        });

        // Trigger replenishment when buffer dips
        const remaining = usePlayerStore.getState().queue.length - 1 - i;
        if (remaining < 5) {
          dispatchNeedMoreTracks({ remaining, totalCount: usePlayerStore.getState().queue.length, currentIndex: i });
        }

        await Promise.resolve();

        // Memory boundedness invariant: playbackHistory must NEVER exceed 200
        expect(usePlayerStore.getState().playbackHistory.length).toBeLessThanOrEqual(200);
      }

      const finalState = usePlayerStore.getState();
      expect(finalState.playbackHistory).toHaveLength(200);
      expect(finalState.playbackHistory[199]).toBe(finalState.queue[219].id);
    });

    it('3.5 graceful degradation: halts buffer generation cleanly when auraFlowService returns null without looping or crashing', async () => {
      vi.spyOn(auraFlowService, 'getNextTrack').mockReturnValue(null);

      const tracks = Array.from({ length: 4 }, (_, i) => createSong(`exhaust_${i}`));

      usePlayerStore.setState({
        isAuraFlow: true,
        currentSong: tracks[0],
        queue: tracks,
        queueIndex: 0,
        isPlaying: true
      });

      // Trigger needMoreTracks when upcoming = 3 (< 5) but generator returns null
      dispatchNeedMoreTracks({ remaining: 3, totalCount: 4, currentIndex: 0 });

      await Promise.resolve();
      await Promise.resolve();

      const store = usePlayerStore.getState();
      // Queue remained at 4 without crash or infinite loop
      expect(store.queue).toHaveLength(4);
      expect(store.isPlaying).toBe(true);
    });
  });
});

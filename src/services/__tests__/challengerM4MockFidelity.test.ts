import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { usePlayerStore } from '../../store/usePlayerStore';
import { useLibraryStore } from '../../store/useLibraryStore';
import { Song, QueuedSong } from '../../types/music';
import {
  androidMediaBridge,
  compileEffectiveUpcomingQueue,
  dispatchScreenWakeSync,
  NativePlaybackState,
  NativeQueueTrack
} from '../androidMediaBridge';
import { audioService } from '../audioService';
import { auraFlowService } from '../auraFlowService';
import { formatTime } from '../../utils/formatters';
import { Capacitor, registerPlugin } from '@capacitor/core';

// Polyfill localStorage in Node test environment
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

// Hoisted mock for AuraMedia Capacitor plugin
const { mockAuraMedia } = vi.hoisted(() => {
  const listeners: Record<string, Function[]> = {};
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
      listeners[event] = listeners[event] || [];
      listeners[event].push(callback);
      return { remove: () => {} };
    }),
    removeListener: vi.fn(),
  };
  return { mockAuraMedia };
});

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
    playSong: vi.fn().mockImplementation(async () => {
      usePlayerStore.setState({ isPlaying: true });
    }),
    togglePlay: vi.fn(),
    pause: vi.fn().mockImplementation(() => {
      usePlayerStore.setState({ isPlaying: false });
    }),
    resume: vi.fn().mockImplementation(async () => {
      usePlayerStore.setState({ isPlaying: true });
    }),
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

// Helper generators
function createSong(id: string, overrides: Partial<Song> = {}): Song {
  return {
    id,
    title: `Song ${id}`,
    artist: 'Aura Artist',
    album: 'Aura Album',
    path: `https://test.stream/${id}.mp3`,
    filePath: `https://test.stream/${id}.mp3`,
    fileName: `${id}.mp3`,
    format: 'mp3',
    fileSize: 3200000,
    duration: 200,
    dateAdded: Date.now(),
    playCount: 0,
    isFavorite: false,
    isOnline: true,
    ...overrides
  };
}

function createQueuedSong(id: string, overrides: Partial<QueuedSong> = {}): QueuedSong {
  const song = createSong(id);
  return {
    ...song,
    queueItemId: `queue_${id}_${Date.now()}_${Math.random()}`,
    addedAt: Date.now(),
    isUserQueued: true,
    ...overrides
  };
}

describe('Challenger Suite: Milestone 4 Mock Fidelity & Adversarial Verification', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (Capacitor.isNativePlatform as any).mockReturnValue(true);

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

    // Reset Library Store
    useLibraryStore.setState({
      songs: Array.from({ length: 50 }, (_, i) => createSong(`lib_${i}`)),
      downloadedSongIds: new Set(),
      isOnline: true
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // =========================================================================
  // SECTION 1: Edge Case Queue Sync Stress & Resiliency
  // =========================================================================
  describe('1. Edge Case Queue Sync Stress & Resiliency', () => {
    it('1.1 compiles and syncs a massive 1,000-song playlist without track loss, lag, or memory crash', async () => {
      const totalSongs = 1000;
      const massiveQueue: Song[] = [];
      for (let i = 0; i < totalSongs; i++) {
        massiveQueue.push(createSong(`track_${i}`, { title: `Track ${i}` }));
      }

      const currentIdx = 350;
      const currentSong = massiveQueue[currentIdx];
      const userQueue = [
        createQueuedSong('urgent_1'),
        createQueuedSong('urgent_2'),
        createQueuedSong('urgent_3')
      ];

      const startTime = performance.now();
      const compiled = compileEffectiveUpcomingQueue(
        currentSong,
        userQueue,
        massiveQueue,
        currentIdx,
        false,
        []
      );
      const compileDuration = performance.now() - startTime;

      // Current (1) + userQueue (3) + upcoming context (649) = 653 tracks
      expect(compiled.length).toBe(1 + 3 + (1000 - currentIdx - 1));
      expect(compiled[0].id).toBe('track_350');
      expect(compiled[1].id).toBe('urgent_1');
      expect(compiled[2].id).toBe('urgent_2');
      expect(compiled[3].id).toBe('urgent_3');
      expect(compiled[4].id).toBe('track_351');
      expect(compiled[compiled.length - 1].id).toBe('track_999');

      // Processing duration should be sub-50ms
      expect(compileDuration).toBeLessThan(50);

      // Push to native bridge
      mockAuraMedia.setNativeQueue.mockResolvedValueOnce({ success: true, count: compiled.length });
      await androidMediaBridge.setNativeQueue(compiled, 0, 15, true);

      expect(mockAuraMedia.setNativeQueue).toHaveBeenCalledTimes(1);
      const callArgs = mockAuraMedia.setNativeQueue.mock.calls[0][0];
      expect(callArgs.items.length).toBe(compiled.length);
      expect(callArgs.startIndex).toBe(0);
      expect(callArgs.position).toBe(15);
      expect(callArgs.autoPlay).toBe(true);
    });

    it('1.2 survives 100 rapid consecutive concurrent queue mutations and syncs without state corruption', async () => {
      const initialSong = createSong('initial');
      usePlayerStore.setState({
        currentSong: initialSong,
        queue: [initialSong],
        queueIndex: 0,
        isPlaying: true,
        userQueue: []
      });

      const promises: Promise<any>[] = [];

      // Burst 100 concurrent asynchronous mutations
      for (let i = 0; i < 100; i++) {
        if (i % 4 === 0) {
          promises.push(
            Promise.resolve().then(() => {
              usePlayerStore.getState().addToUserQueue(createSong(`burst_uq_${i}`));
            })
          );
        } else if (i % 4 === 1) {
          promises.push(
            Promise.resolve().then(() => {
              usePlayerStore.getState().addToQueueEnd(createSong(`burst_end_${i}`));
            })
          );
        } else if (i % 4 === 2) {
          promises.push(
            Promise.resolve().then(() => {
              const uq = usePlayerStore.getState().userQueue;
              if (uq.length > 0) {
                usePlayerStore.getState().removeFromUserQueue(uq[0].queueItemId);
              }
            })
          );
        } else {
          promises.push(
            Promise.resolve().then(() => {
              dispatchScreenWakeSync({
                isPlaying: true,
                currentIndex: 0,
                currentTrackId: 'initial',
                position: i * 0.5,
                duration: 200,
                totalCount: 10
              });
            })
          );
        }
      }

      const results = await Promise.allSettled(promises);
      expect(results.every((r) => r.status === 'fulfilled')).toBe(true);

      const finalState = usePlayerStore.getState();
      expect(finalState.currentSong).not.toBeNull();
      expect(Array.isArray(finalState.userQueue)).toBe(true);
      expect(Array.isArray(finalState.queue)).toBe(true);
      expect(typeof finalState.currentTime).toBe('number');
      expect(finalState.isPlaying).toBe(true);
    });

    it('1.3 safely maps songs with missing/undefined/null properties without throwing TypeError', async () => {
      const corruptedSongs: any[] = [
        {
          id: 'corrupt_1',
          title: undefined,
          artist: null,
          album: 'Not set',
          filePath: undefined,
          path: 'https://cdn.example.com/stream1.mp3',
          duration: undefined,
          artwork: undefined,
          coverArt: null
        },
        {
          id: 'corrupt_2',
          title: '',
          artist: 'Not set',
          album: undefined,
          filePath: 'file:///storage/emulated/0/track2.mp3',
          duration: null,
          artwork: ''
        }
      ];

      await expect(
        androidMediaBridge.setNativeQueue(corruptedSongs, 0, 0, true)
      ).resolves.not.toThrow();

      expect(mockAuraMedia.setNativeQueue).toHaveBeenCalledTimes(1);
      const passedItems = mockAuraMedia.setNativeQueue.mock.calls[0][0].items as NativeQueueTrack[];

      expect(passedItems[0]).toEqual({
        id: 'corrupt_1',
        title: 'Unknown Title',
        artist: 'Aura Music',
        album: 'Aura Collection',
        artwork: '',
        uri: 'https://cdn.example.com/stream1.mp3',
        duration: 0
      });

      expect(passedItems[1]).toEqual({
        id: 'corrupt_2',
        title: 'Unknown Title',
        artist: 'Aura Music',
        album: 'Aura Collection',
        artwork: '',
        uri: 'file:///storage/emulated/0/track2.mp3',
        duration: 0
      });
    });

    it('1.4 filters out tracks lacking playable URIs and avoids IPC calls when payload is empty', async () => {
      const emptyUriSongs: any[] = [
        { id: 'nourl_1', title: 'No URI 1', filePath: '', path: '' },
        { id: 'nourl_2', title: 'No URI 2', filePath: null, path: undefined },
        { id: 'nourl_3', title: 'No URI 3' }
      ];

      await androidMediaBridge.setNativeQueue(emptyUriSongs, 0, 0, true);
      // Because all songs had empty URIs, items array was empty and bridge returned early
      expect(mockAuraMedia.setNativeQueue).not.toHaveBeenCalled();

      // If one song has a valid URI among empty ones, only valid track is sent
      const mixedSongs: any[] = [
        { id: 'nourl_1', title: 'No URI 1' },
        createSong('valid_1', { filePath: 'https://cdn.stream/1.mp3' }),
        { id: 'nourl_2', title: 'No URI 2' }
      ];

      await androidMediaBridge.setNativeQueue(mixedSongs, 0, 0, true);
      expect(mockAuraMedia.setNativeQueue).toHaveBeenCalledTimes(1);
      const items = mockAuraMedia.setNativeQueue.mock.calls[0][0].items;
      expect(items.length).toBe(1);
      expect(items[0].id).toBe('valid_1');
    });

    it('1.5 safely handles extreme durations and startIndex out of bounds', async () => {
      const songs = [
        createSong('extreme_1', { duration: -100 }),
        createSong('extreme_2', { duration: Number.MAX_SAFE_INTEGER })
      ];

      // startIndex is 999 (far beyond songs.length)
      await androidMediaBridge.setNativeQueue(songs, 999, 10, true);

      expect(mockAuraMedia.setNativeQueue).toHaveBeenCalledTimes(1);
      const args = mockAuraMedia.setNativeQueue.mock.calls[0][0];
      // Clamped to items.length - 1 (1)
      expect(args.startIndex).toBe(1);
      expect(args.items[0].duration).toBe(-100);
      expect(args.items[1].duration).toBe(Number.MAX_SAFE_INTEGER);
    });
  });

  // =========================================================================
  // SECTION 2: Mock Fidelity Under Simulated Failures
  // =========================================================================
  describe('2. Mock Fidelity Under Simulated Failures', () => {
    it('2.1 accurately validates native AuraMediaPlugin method signatures and response contracts', async () => {
      // Test setNativeQueue contract
      const testSongs = [createSong('s1'), createSong('s2')];
      mockAuraMedia.setNativeQueue.mockResolvedValueOnce({ success: true, count: 2 });
      await androidMediaBridge.setNativeQueue(testSongs, 0, 0, true);
      expect(mockAuraMedia.setNativeQueue).toHaveBeenCalledWith({
        items: expect.any(Array),
        startIndex: 0,
        position: 0,
        autoPlay: true
      });

      // Test appendNativeQueue contract
      mockAuraMedia.appendNativeQueue.mockResolvedValueOnce({ appendedCount: 1 });
      await androidMediaBridge.appendNativeQueue([createSong('s3')]);
      expect(mockAuraMedia.appendNativeQueue).toHaveBeenCalledWith({
        items: expect.any(Array)
      });

      // Test getNativePlaybackState contract
      mockAuraMedia.getNativePlaybackState.mockResolvedValueOnce({
        isPlaying: true,
        currentIndex: 1,
        currentTrackId: 's2',
        position: 45.2,
        duration: 210,
        totalCount: 3
      });
      const state = await androidMediaBridge.getNativePlaybackState();
      expect(state).toEqual({
        isPlaying: true,
        currentIndex: 1,
        currentTrackId: 's2',
        position: 45.2,
        duration: 210,
        totalCount: 3
      });

      // Test battery optimization contracts
      mockAuraMedia.requestBatteryOptimizationExemption.mockResolvedValueOnce({ isIgnored: true, isIgnoring: true });
      const batteryRes = await androidMediaBridge.requestBatteryOptimizationExemption();
      expect(batteryRes).toBe(true);

      mockAuraMedia.isBatteryOptimizationIgnored.mockResolvedValueOnce({ isIgnored: true, isIgnoring: true });
      const isIgnored = await androidMediaBridge.isBatteryOptimizationIgnored();
      expect(isIgnored).toBe(true);
    });

    it('2.2 player store catches setNativeQueue rejection and remains completely stable', async () => {
      const song1 = createSong('song_fail_1');
      const song2 = createSong('song_fail_2');

      // Simulate native binder crash / IPC failure
      mockAuraMedia.setNativeQueue.mockRejectedValue(
        new Error('TransactionFailedException: Binder transaction buffer exhausted')
      );

      // Verify playSong does not throw unhandled rejection
      await expect(
        usePlayerStore.getState().playSong(song1, [song1, song2], 0)
      ).resolves.not.toThrow();

      const state = usePlayerStore.getState();
      expect(state.currentSong?.id).toBe('song_fail_1');
      expect(state.isPlaying).toBe(true);
      expect(state.queue.length).toBe(2);

      // Verify adding to queue also does not crash despite setNativeQueue failure
      expect(() => {
        usePlayerStore.getState().addToUserQueue(createSong('song_fail_3'));
      }).not.toThrow();

      expect(usePlayerStore.getState().userQueue.length).toBe(1);
    });

    it('2.3 catches appendNativeQueue rejection without breaking bridge or throwing uncaught exceptions', async () => {
      mockAuraMedia.appendNativeQueue.mockRejectedValue(
        new Error('ExoPlayer internal playlist error: out of memory')
      );

      await expect(
        androidMediaBridge.appendNativeQueue([createSong('append_fail')])
      ).resolves.not.toThrow();
    });

    it('2.4 androidMediaBridge returns safe fallback state when getNativePlaybackState rejects', async () => {
      mockAuraMedia.getNativePlaybackState.mockRejectedValue(
        new Error('DeadObjectException: AuraAudioService has terminated')
      );

      const fallbackState = await androidMediaBridge.getNativePlaybackState();

      expect(fallbackState).toEqual({
        isPlaying: false,
        currentIndex: 0,
        currentTrackId: '',
        position: 0,
        duration: 0,
        totalCount: 0
      });
    });

    it('2.5 battery optimization methods catch native SecurityException and return safe booleans', async () => {
      mockAuraMedia.requestBatteryOptimizationExemption.mockRejectedValue(
        new Error('SecurityException: Permission denial for REQUEST_IGNORE_BATTERY_OPTIMIZATIONS')
      );
      mockAuraMedia.requestIgnoreBatteryOptimizations.mockRejectedValue(
        new Error('SecurityException: Permission denial')
      );

      const reqResult = await androidMediaBridge.requestBatteryOptimizationExemption();
      expect(reqResult).toBe(false);

      mockAuraMedia.isBatteryOptimizationIgnored.mockRejectedValue(
        new Error('RemoteException during power manager check')
      );

      const checkResult = await androidMediaBridge.isBatteryOptimizationIgnored();
      expect(checkResult).toBe(false);
    });
  });

  // =========================================================================
  // SECTION 3: Screen Wake Sync with Mismatched Native State
  // =========================================================================
  describe('3. Screen Wake Sync with Mismatched Native State', () => {
    it('3.1 handles native state with currentIndex out of bounds and unknown track ID without crashing', async () => {
      const s1 = createSong('valid_s1');
      const s2 = createSong('valid_s2');

      usePlayerStore.setState({
        currentSong: s1,
        queue: [s1, s2],
        queueIndex: 0,
        isPlaying: true,
        currentTime: 30,
        duration: 200
      });

      // Native state has unknown track ID AND index 99999 (far beyond queue length)
      const mismatchedState: NativePlaybackState = {
        isPlaying: true,
        currentIndex: 99999,
        currentTrackId: 'alien_track_id_999',
        position: 50,
        duration: 180,
        totalCount: 10
      };

      await expect(
        usePlayerStore.getState().syncFromNativeState(mismatchedState)
      ).resolves.not.toThrow();

      // Store should gracefully keep s1 as currentSong rather than becoming undefined or null
      const state = usePlayerStore.getState();
      expect(state.currentSong?.id).toBe('valid_s1');
      expect(state.queueIndex).toBe(0);
    });

    it('3.2 handles native state with unknown track ID but valid currentIndex by falling back to queue index', async () => {
      const s0 = createSong('track_0');
      const s1 = createSong('track_1');
      const s2 = createSong('track_2');

      usePlayerStore.setState({
        currentSong: s0,
        queue: [s0, s1, s2],
        queueIndex: 0,
        isPlaying: true,
        currentTime: 10
      });

      // Track ID is unknown (e.g. transient online ID) but currentIndex is 2
      const mismatchedState: NativePlaybackState = {
        isPlaying: true,
        currentIndex: 2,
        currentTrackId: 'unknown_streaming_token_abc',
        position: 40,
        duration: 200,
        totalCount: 3
      };

      await usePlayerStore.getState().syncFromNativeState(mismatchedState);

      const state = usePlayerStore.getState();
      expect(state.currentSong?.id).toBe('track_2');
      expect(state.queueIndex).toBe(2);
      expect(state.currentTime).toBe(40);
    });

    it('3.3 handles negative native position safely without crashing or breaking formatters', async () => {
      const s1 = createSong('neg_pos_song');
      usePlayerStore.setState({
        currentSong: s1,
        queue: [s1],
        queueIndex: 0,
        isPlaying: true,
        currentTime: 10,
        duration: 200
      });

      const negativePositionState: NativePlaybackState = {
        isPlaying: true,
        currentIndex: 0,
        currentTrackId: 'neg_pos_song',
        position: -15.5, // e.g. Pre-buffer negative timestamp offset
        duration: 200,
        totalCount: 1
      };

      await usePlayerStore.getState().syncFromNativeState(negativePositionState);

      const state = usePlayerStore.getState();
      expect(state.currentTime).toBe(-15.5);
      // formatTime must safely format negative seconds to '0:00'
      expect(formatTime(state.currentTime)).toBe('0:00');
    });

    it('3.4 normalizes corrupted native state payload (strings, null, undefined) in bridge layer', async () => {
      // Simulate raw corrupted payload returned from native layer
      mockAuraMedia.getNativePlaybackState.mockResolvedValueOnce({
        isPlaying: 1 as any,
        currentIndex: 'not-a-number' as any,
        currentTrackId: null as any,
        position: 'corrupted-pos' as any,
        duration: undefined as any,
        totalCount: 'three' as any
      });

      const normalized = await androidMediaBridge.getNativePlaybackState();

      expect(normalized).toEqual({
        isPlaying: true,
        currentIndex: 0,
        currentTrackId: '',
        position: 0,
        duration: 0,
        totalCount: 0
      });
    });

    it('3.5 survives NaN position from native state without crashing UI formatters', async () => {
      const s1 = createSong('nan_song');
      usePlayerStore.setState({
        currentSong: s1,
        queue: [s1],
        queueIndex: 0,
        isPlaying: true,
        currentTime: 0
      });

      mockAuraMedia.getNativePlaybackState.mockResolvedValueOnce({
        isPlaying: true,
        currentIndex: 0,
        currentTrackId: 'nan_song',
        position: NaN,
        duration: 200,
        totalCount: 1
      });

      const state = await androidMediaBridge.getNativePlaybackState();
      await usePlayerStore.getState().syncFromNativeState(state ?? undefined);

      // formatTime safely returns '0:00' when currentTime is NaN
      expect(formatTime(usePlayerStore.getState().currentTime)).toBe('0:00');
    });

    it('3.6 screen wake sync when store is completely idle (currentSong is null) does not throw', async () => {
      usePlayerStore.setState({
        currentSong: null,
        queue: [],
        queueIndex: 0,
        isPlaying: false,
        currentTime: 0
      });

      const state: NativePlaybackState = {
        isPlaying: false,
        currentIndex: 0,
        currentTrackId: 'stale_id_from_earlier_session',
        position: 0,
        duration: 0,
        totalCount: 0
      };

      await expect(
        usePlayerStore.getState().syncFromNativeState(state)
      ).resolves.not.toThrow();

      expect(usePlayerStore.getState().currentSong).toBeNull();
    });

    it('3.7 screen wake sync with userQueue prioritizes matching item and consumes prior items', async () => {
      const cur = createSong('cur');
      const uq1 = createQueuedSong('uq1');
      const uq2 = createQueuedSong('uq2');
      const uq3 = createQueuedSong('uq3');

      usePlayerStore.setState({
        currentSong: cur,
        userQueue: [uq1, uq2, uq3],
        queue: [cur],
        queueIndex: 0,
        isPlaying: true,
        currentTime: 50
      });

      // User locked screen during 'cur', and native playback transitioned through uq1 to uq2
      const wakeState: NativePlaybackState = {
        isPlaying: true,
        currentIndex: 0,
        currentTrackId: 'uq2',
        position: 12,
        duration: 180,
        totalCount: 4
      };

      await usePlayerStore.getState().syncFromNativeState(wakeState);

      const state = usePlayerStore.getState();
      expect(state.currentSong?.id).toBe('uq2');
      // uq1 was consumed; remaining userQueue is only [uq3]
      expect(state.userQueue.map((s) => s.id)).toEqual(['uq3']);
      expect(state.currentTime).toBe(12);
    });
  });

  // =========================================================================
  // SECTION 4: Platform Switch & Fallback Fidelity (Web/PWA vs Native)
  // =========================================================================
  describe('4. Platform Switch & Fallback Fidelity (Web vs Native)', () => {
    it('4.1 in non-native (web/PWA) mode, fallback queue maintains state without calling AuraMedia plugin', async () => {
      (Capacitor.isNativePlatform as any).mockReturnValue(false);

      const songs = [createSong('web_1'), createSong('web_2'), createSong('web_3')];

      // Set fallback queue
      await androidMediaBridge.setNativeQueue(songs, 1, 25, true);

      // Verify native AuraMedia plugin was NOT touched
      expect(mockAuraMedia.setNativeQueue).not.toHaveBeenCalled();

      // Read state from web fallback
      const state = await androidMediaBridge.getNativePlaybackState();
      expect(state).toEqual({
        isPlaying: true,
        currentIndex: 1,
        currentTrackId: 'web_2',
        position: 25,
        duration: 200,
        totalCount: 3
      });

      // Append tracks to web fallback
      const extraSongs = [createSong('web_4'), createSong('web_5')];
      await androidMediaBridge.appendNativeQueue(extraSongs);
      expect(mockAuraMedia.appendNativeQueue).not.toHaveBeenCalled();

      const updatedState = await androidMediaBridge.getNativePlaybackState();
      expect(updatedState?.totalCount).toBe(5);
    });
  });
});

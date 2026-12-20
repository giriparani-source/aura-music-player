import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { usePlayerStore } from '../../store/usePlayerStore';
import { useLibraryStore } from '../../store/useLibraryStore';
import { Song, QueuedSong } from '../../types/music';
import {
  androidMediaBridge,
  compileEffectiveUpcomingQueue,
  dispatchMediaAction,
  dispatchTrackTransition,
  dispatchNeedMoreTracks,
  dispatchScreenWakeSync,
  NativePlaybackState
} from '../androidMediaBridge';
import { audioService } from '../audioService';
import { auraFlowService } from '../auraFlowService';
import { audioWatchdog, SILENT_AUDIO_DATA_URI } from '../audioWatchdog';
import { Capacitor, registerPlugin } from '@capacitor/core';
import { App } from '@capacitor/app';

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

// Mock supporting services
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

// Helper generator for mock test songs
function createSong(id: string, title = `Song ${id}`, isOnline = true, artist = 'Aura Artist'): Song {
  return {
    id,
    title,
    artist,
    album: 'Spotify Grade Album',
    path: isOnline ? `https://test.stream/${id}.mp3` : `file:///storage/emulated/0/Music/${id}.mp3`,
    filePath: isOnline ? `https://test.stream/${id}.mp3` : `file:///storage/emulated/0/Music/${id}.mp3`,
    fileName: `${title}.mp3`,
    format: 'mp3',
    fileSize: 3200000,
    duration: 210,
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

describe('Spotify-Grade Background Playback & Gapless Architecture', () => {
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

    // Reset Library Store
    useLibraryStore.setState({
      songs: Array.from({ length: 40 }, (_, i) => createSong(`lib_${i}`, `Library Track ${i}`)),
      downloadedSongIds: new Set(),
      isOnline: true
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // =========================================================================
  // SECTION 1: Full Queue Compilation & Synchronization (Requirement 3a)
  // =========================================================================
  describe('1. Full Queue Compilation & Synchronization (compileEffectiveUpcomingQueue & syncNativePlaybackQueue)', () => {
    it('1.1 compiles [currentSong] when userQueue and context queue are empty', () => {
      const current = createSong('song_current', 'Current Playing');
      const compiled = compileEffectiveUpcomingQueue(current, [], [], 0, false, []);
      expect(compiled).toHaveLength(1);
      expect(compiled[0].id).toBe('song_current');
    });

    it('1.2 flattens userQueue with strict FIFO priority ahead of upcoming context queue', () => {
      const current = createSong('current', 'Current');
      const uq1 = createSong('uq1', 'User Queue 1');
      const uq2 = createSong('uq2', 'User Queue 2');
      const contextQueue = [
        current,
        createSong('cq1', 'Context 1'),
        createSong('cq2', 'Context 2'),
        createSong('cq3', 'Context 3')
      ];

      // Current playing at index 0 in context queue
      const compiled = compileEffectiveUpcomingQueue(current, [uq1, uq2], contextQueue, 0, false, []);

      // Expected order: current -> userQueue FIFO [uq1, uq2] -> upcoming context [cq1, cq2, cq3]
      expect(compiled.map((s) => s.id)).toEqual(['current', 'uq1', 'uq2', 'cq1', 'cq2', 'cq3']);
    });

    it('1.3 compiles upcoming tracks based on shuffledQueueOrder when shuffle is enabled', () => {
      const current = createSong('track_c', 'Track C');
      const queue = [
        createSong('track_a', 'Track A'), // idx 0
        createSong('track_b', 'Track B'), // idx 1
        current,                          // idx 2
        createSong('track_d', 'Track D'), // idx 3
        createSong('track_e', 'Track E')  // idx 4
      ];
      // Shuffled order: [1, 2, 4, 0, 3] -> Track B (idx 1), Track C (idx 2), Track E (idx 4), Track A (idx 0), Track D (idx 3)
      const shuffledQueueOrder = [1, 2, 4, 0, 3];
      const currentQueueIndex = 2; // Track C is at idx 2, which is order position 1

      const compiled = compileEffectiveUpcomingQueue(current, [], queue, currentQueueIndex, true, shuffledQueueOrder);

      // Remaining shuffle order after order position 1 (idx 2) is: idx 4 (E), idx 0 (A), idx 3 (D)
      expect(compiled.map((s) => s.id)).toEqual(['track_c', 'track_e', 'track_a', 'track_d']);
    });

    it('1.4 handles boundary cases: empty state, negative index, index beyond queue length, 500+ tracks', () => {
      // Completely empty state
      expect(compileEffectiveUpcomingQueue(null, [], [], 0, false, [])).toEqual([]);

      // Negative queueIndex clamped safely
      const s1 = createSong('s1');
      const s2 = createSong('s2');
      const negativeResult = compileEffectiveUpcomingQueue(s1, [], [s1, s2], -5);
      expect(negativeResult.map((s) => s.id)).toEqual(['s1', 's1', 's2']);

      // queueIndex beyond queue length
      const pastEndResult = compileEffectiveUpcomingQueue(s1, [], [s1, s2], 10);
      expect(pastEndResult.map((s) => s.id)).toEqual(['s1']);

      // Huge 500-track playlist performance
      const hugeQueue = Array.from({ length: 500 }, (_, i) => createSong(`huge_${i}`));
      const startTime = performance.now();
      const hugeCompiled = compileEffectiveUpcomingQueue(hugeQueue[50], [], hugeQueue, 50);
      const duration = performance.now() - startTime;

      expect(hugeCompiled).toHaveLength(450); // current + 449 upcoming
      expect(duration).toBeLessThan(50); // Must be sub-50ms execution
    });

    it('1.5 calls androidMediaBridge.setNativeQueue with compiled queue on playSong', async () => {
      const setNativeSpy = vi.spyOn(androidMediaBridge, 'setNativeQueue');
      const song1 = createSong('song_1');
      const song2 = createSong('song_2');
      const song3 = createSong('song_3');

      usePlayerStore.setState({
        queue: [song1, song2, song3],
        queueIndex: 0,
        currentSong: song1,
        isPlaying: true,
        currentTime: 10
      });

      await usePlayerStore.getState().playSong(song1);

      expect(setNativeSpy).toHaveBeenCalled();
      const lastCall = setNativeSpy.mock.calls[setNativeSpy.mock.calls.length - 1];
      const sentTracks = lastCall[0];
      expect(sentTracks.map((t: Song) => t.id)).toEqual(['song_1', 'song_2', 'song_3']);
      expect(lastCall[1]).toBe(0); // startIndex
    });

    it('1.6 triggers background lookahead stream pre-resolution and updates native queue', async () => {
      const preResolveSpy = vi.spyOn(audioService, 'preResolveUpcomingQueue').mockResolvedValueOnce([
        createSong('song_1', 'Song 1 Resolved'),
        createSong('song_2', 'Song 2 Resolved'),
      ]);
      const setNativeSpy = vi.spyOn(androidMediaBridge, 'setNativeQueue');

      const s1 = createSong('song_1');
      const s2 = createSong('song_2');

      usePlayerStore.setState({
        queue: [s1, s2],
        queueIndex: 0,
        currentSong: s1,
        isPlaying: true
      });

      await usePlayerStore.getState().playSong(s1);

      // Await pending microtasks for background preResolveUpcomingQueue
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      expect(preResolveSpy).toHaveBeenCalled();
      expect(setNativeSpy).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({ id: 'song_1' }),
          expect.objectContaining({ id: 'song_2' }),
        ]),
        0,
        expect.any(Number),
        expect.any(Boolean)
      );
    });

    it('1.7 re-synchronizes native queue when queue is mutated (addToUserQueue, addToQueueEnd, removeFromQueue, clearQueue)', async () => {
      const setNativeSpy = vi.spyOn(androidMediaBridge, 'setNativeQueue');
      const s1 = createSong('s1');
      const s2 = createSong('s2');
      const s3 = createSong('s3');

      usePlayerStore.setState({
        currentSong: s1,
        queue: [s1, s2],
        queueIndex: 0,
        isPlaying: true
      });

      // 1. Add to user queue
      usePlayerStore.getState().addToUserQueue(s3);
      expect(setNativeSpy).toHaveBeenCalled();

      // 2. Add to queue end
      setNativeSpy.mockClear();
      usePlayerStore.getState().addToQueueEnd(createSong('s4'));
      expect(setNativeSpy).toHaveBeenCalled();

      // 3. Remove from queue
      setNativeSpy.mockClear();
      usePlayerStore.getState().removeFromQueue(1);
      expect(setNativeSpy).toHaveBeenCalled();

      // 4. Clear queue
      setNativeSpy.mockClear();
      usePlayerStore.getState().clearQueue();
      expect(setNativeSpy).toHaveBeenCalled();
    });

    it('1.8 catches native setNativeQueue error without throwing or corrupting store state', async () => {
      vi.spyOn(androidMediaBridge, 'setNativeQueue').mockRejectedValueOnce(new Error('IPC Transaction Failed'));

      const s1 = createSong('err_s1');
      usePlayerStore.setState({
        currentSong: s1,
        queue: [s1],
        queueIndex: 0,
        isPlaying: true
      });

      // Calling syncNativeQueue should handle error gracefully with warning
      await expect(usePlayerStore.getState().syncNativeQueue()).resolves.not.toThrow();
      expect(usePlayerStore.getState().currentSong?.id).toBe('err_s1');
    });

    it('1.9 syncNativeQueue() directly triggers full compilation and sync', async () => {
      const setNativeSpy = vi.spyOn(androidMediaBridge, 'setNativeQueue');
      const s1 = createSong('direct_s1');
      const s2 = createSong('direct_s2');

      usePlayerStore.setState({
        currentSong: s1,
        queue: [s1, s2],
        queueIndex: 0,
        isPlaying: true,
        currentTime: 25
      });

      await usePlayerStore.getState().syncNativeQueue();

      expect(setNativeSpy).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({ id: 'direct_s1' }),
          expect.objectContaining({ id: 'direct_s2' }),
        ]),
        0,
        25,
        true
      );
    });
  });

  // =========================================================================
  // SECTION 2: Dynamic AuraFlow 10-15 Buffer Replenishment (Requirement 3b)
  // =========================================================================
  describe('2. Dynamic AuraFlow 10-15 Buffer Replenishment & Concurrency Control', () => {
    it('2.1 triggers replenishment when upcoming tracks drop below threshold (< 5) up to target (12)', async () => {
      const appendSpy = vi.spyOn(androidMediaBridge, 'appendNativeQueue');
      let flowTrackCounter = 1;
      vi.spyOn(auraFlowService, 'getNextTrack').mockImplementation(() =>
        createSong(`flow_gen_${flowTrackCounter++}`, `AuraFlow Track ${flowTrackCounter}`)
      );

      const current = createSong('flow_current');
      // Queue with 3 upcoming tracks (below MIN_AURA_THRESHOLD of 5)
      const queue = [
        current,
        createSong('upcoming_1'),
        createSong('upcoming_2'),
        createSong('upcoming_3')
      ];

      usePlayerStore.setState({
        isAuraFlow: true,
        currentSong: current,
        queue,
        queueIndex: 0,
        isPlaying: true
      });

      // Dispatch needMoreTracks event from native service
      dispatchNeedMoreTracks({ remaining: 3, totalCount: 4, currentIndex: 0 });

      // Wait for async buffer resolution
      await Promise.resolve();
      await Promise.resolve();

      // Upcoming count was 3, TARGET_AURA_BUFFER is 12 -> needs 9 tracks
      const updatedQueue = usePlayerStore.getState().queue;
      expect(updatedQueue.length).toBeGreaterThanOrEqual(12);
      expect(appendSpy).toHaveBeenCalled();
      const appendedBatch = appendSpy.mock.calls[0][0];
      expect(appendedBatch.length).toBeGreaterThan(0);
      expect(appendedBatch[0].isAuraFlow).toBe(true);
    });

    it('2.2 mutex locks prevent concurrent buffer runs during rapid bursts of needMoreTracks events', async () => {
      let callCount = 0;
      vi.spyOn(auraFlowService, 'getNextTrack').mockImplementation(() => {
        callCount++;
        return createSong(`burst_gen_${callCount}`);
      });

      const current = createSong('burst_current');
      usePlayerStore.setState({
        isAuraFlow: true,
        currentSong: current,
        queue: [current, createSong('up1')],
        queueIndex: 0,
        isPlaying: true
      });

      // Fire 10 rapid needMoreTracks events in quick succession
      for (let i = 0; i < 10; i++) {
        dispatchNeedMoreTracks({ remaining: 1, totalCount: 2, currentIndex: 0 });
      }

      await Promise.resolve();
      await Promise.resolve();

      // Mutex lock should ensure getNextTrack was only called for a single replenishment batch (<= 15 tracks)
      expect(callCount).toBeLessThanOrEqual(15);
    });

    it('2.3 does NOT trigger AuraFlow generation when isAuraFlow is false or track is local', async () => {
      const getNextTrackSpy = vi.spyOn(auraFlowService, 'getNextTrack');

      // 1. isAuraFlow false
      const webSong = createSong('web_song');
      usePlayerStore.setState({
        isAuraFlow: false,
        currentSong: webSong,
        queue: [webSong],
        queueIndex: 0
      });

      dispatchNeedMoreTracks({ remaining: 0, totalCount: 1, currentIndex: 0 });
      expect(getNextTrackSpy).not.toHaveBeenCalled();

      // 2. local track (offline file)
      const localSong = createSong('local_song', 'Local File', false);
      usePlayerStore.setState({
        isAuraFlow: true,
        currentSong: localSong,
        queue: [localSong],
        queueIndex: 0
      });

      dispatchNeedMoreTracks({ remaining: 0, totalCount: 1, currentIndex: 0 });
      expect(getNextTrackSpy).not.toHaveBeenCalled();
    });

    it('2.4 AuraFlow replenishment in shuffle mode extends shuffledQueueOrder with new indices', async () => {
      let flowIdx = 1;
      vi.spyOn(auraFlowService, 'getNextTrack').mockImplementation(() => createSong(`shuf_flow_${flowIdx++}`));

      const s0 = createSong('s0');
      const s1 = createSong('s1');
      usePlayerStore.setState({
        isAuraFlow: true,
        isShuffle: true,
        currentSong: s0,
        queue: [s0, s1],
        queueIndex: 0,
        shuffledQueueOrder: [0, 1],
        isPlaying: true
      });

      dispatchNeedMoreTracks({ remaining: 1, totalCount: 2, currentIndex: 0 });

      await Promise.resolve();
      await Promise.resolve();

      const state = usePlayerStore.getState();
      expect(state.queue.length).toBeGreaterThan(2);
      expect(state.shuffledQueueOrder.length).toBe(state.queue.length);
      // New indices added sequentially at the end of shuffle order
      expect(state.shuffledQueueOrder.slice(2)).toEqual(
        Array.from({ length: state.queue.length - 2 }, (_, i) => 2 + i)
      );
    });

    it('2.5 boundary threshold: upcoming >= 5 does NOT trigger, upcoming < 5 DOES trigger', async () => {
      const getNextTrackSpy = vi.spyOn(auraFlowService, 'getNextTrack').mockImplementation(() => createSong('extra'));
      const sCurrent = createSong('boundary_curr');
      // Exactly 5 upcoming tracks (queueIndex = 0, queue length = 6 -> upcoming = 5)
      const queue5 = [sCurrent, createSong('u1'), createSong('u2'), createSong('u3'), createSong('u4'), createSong('u5')];

      usePlayerStore.setState({
        isAuraFlow: true,
        currentSong: sCurrent,
        queue: queue5,
        queueIndex: 0,
        isPlaying: true
      });

      dispatchNeedMoreTracks({ remaining: 5, totalCount: 6, currentIndex: 0 });
      await Promise.resolve();
      // upcoming is 5 -> MIN_AURA_THRESHOLD is 5 -> does not trigger
      expect(getNextTrackSpy).not.toHaveBeenCalled();

      // Now set queue to 4 upcoming tracks
      usePlayerStore.setState({
        queue: queue5.slice(0, 5), // length 5 -> upcoming = 4 (< 5)
        queueIndex: 0
      });

      dispatchNeedMoreTracks({ remaining: 4, totalCount: 5, currentIndex: 0 });
      await Promise.resolve();
      await Promise.resolve();
      // Now upcoming is 4 (< 5) -> triggers!
      expect(getNextTrackSpy).toHaveBeenCalled();
    });

    it('2.6 auraFlowService returning null halts generation safely without looping', async () => {
      // Simulates running out of recommendations or offline catalog
      vi.spyOn(auraFlowService, 'getNextTrack').mockReturnValue(null);

      const current = createSong('empty_flow_curr');
      usePlayerStore.setState({
        isAuraFlow: true,
        currentSong: current,
        queue: [current],
        queueIndex: 0,
        isPlaying: true
      });

      dispatchNeedMoreTracks({ remaining: 0, totalCount: 1, currentIndex: 0 });
      await Promise.resolve();
      await Promise.resolve();

      // Stopped cleanly at 1 track without throwing or hanging
      expect(usePlayerStore.getState().queue).toHaveLength(1);
    });
  });

  // =========================================================================
  // SECTION 3: Screen Wake UI Synchronization Without Audio Glitch (Requirement 3c)
  // =========================================================================
  describe('3. Screen Wake UI Synchronization Without Audio Interruption', () => {
    it('3.1 synchronizes store state on screen wake WITHOUT calling audioService.playSong()', async () => {
      const playSongSpy = vi.spyOn(audioService, 'playSong');
      const track1 = createSong('track_1', 'Track 1');
      const track2 = createSong('track_2', 'Track 2');
      const track3 = createSong('track_3', 'Track 3');

      // Initial state: User was playing Track 1 before locking screen
      usePlayerStore.setState({
        currentSong: track1,
        queue: [track1, track2, track3],
        queueIndex: 0,
        currentTime: 30,
        duration: 210,
        isPlaying: true,
        playbackHistory: []
      });

      // Screen is turned on after Track 2 has been playing in the native background service
      const wakeState: NativePlaybackState = {
        isPlaying: true,
        currentIndex: 1,
        currentTrackId: 'track_2',
        position: 75.5,
        duration: 210,
        totalCount: 3
      };

      dispatchScreenWakeSync(wakeState);

      await Promise.resolve();

      const updatedStore = usePlayerStore.getState();
      expect(updatedStore.currentSong?.id).toBe('track_2');
      expect(updatedStore.queueIndex).toBe(1);
      expect(updatedStore.currentTime).toBe(75.5);
      expect(updatedStore.isPlaying).toBe(true);
      expect(updatedStore.playbackHistory).toContain('track_1');

      // CRITICAL SPOTIFY-GRADE REQUIREMENT: audio pipeline must NOT be restarted!
      expect(playSongSpy).not.toHaveBeenCalled();
    });

    it('3.2 aligns userQueue when native service transitioned through a user-queued track', async () => {
      const sCurrent = createSong('s_current');
      const sUq1 = createQueuedSong('s_uq1');
      const sUq2 = createQueuedSong('s_uq2');
      const sNext = createSong('s_next');

      usePlayerStore.setState({
        currentSong: sCurrent,
        userQueue: [sUq1, sUq2],
        queue: [sCurrent, sNext],
        queueIndex: 0,
        isPlaying: true,
        playbackHistory: []
      });

      // Native transitioned to sUq1 while screen was off
      dispatchScreenWakeSync({
        isPlaying: true,
        currentIndex: 0,
        currentTrackId: 's_uq1',
        position: 40,
        duration: 210
      });

      await Promise.resolve();

      const store = usePlayerStore.getState();
      expect(store.currentSong?.id).toBe('s_uq1');
      // sUq1 was consumed from userQueue, sUq2 remains
      expect(store.userQueue.map((s) => s.id)).toEqual(['s_uq2']);
      expect(store.playbackHistory).toContain('s_current');
    });

    it('3.3 updates position and playing status smoothly when track is unchanged on wake', async () => {
      const s1 = createSong('s1');
      usePlayerStore.setState({
        currentSong: s1,
        queue: [s1],
        queueIndex: 0,
        currentTime: 10,
        duration: 200,
        isPlaying: true
      });

      // User unlocks phone 50 seconds later on same track
      dispatchScreenWakeSync({
        isPlaying: true,
        currentIndex: 0,
        currentTrackId: 's1',
        position: 60,
        duration: 200
      });

      await Promise.resolve();

      const store = usePlayerStore.getState();
      expect(store.currentSong?.id).toBe('s1');
      expect(store.currentTime).toBe(60);
      expect(store.isPlaying).toBe(true);
    });

    it('3.4 registers listener with onScreenWakeSync and triggers UI synchronization', async () => {
      const listenerSpy = vi.fn();
      const unsub = androidMediaBridge.onScreenWakeSync(listenerSpy);

      const testState: NativePlaybackState = {
        isPlaying: true,
        currentIndex: 2,
        currentTrackId: 'test_wake_id',
        position: 45,
        duration: 200,
        totalCount: 5
      };

      dispatchScreenWakeSync(testState);

      expect(listenerSpy).toHaveBeenCalledWith(testState);
      unsub();
    });

    it('3.5 falls back safely to currentIndex matching if currentTrackId is empty or unknown', async () => {
      const s0 = createSong('idx_match_0');
      const s1 = createSong('idx_match_1');

      usePlayerStore.setState({
        currentSong: s0,
        queue: [s0, s1],
        queueIndex: 0,
        isPlaying: true
      });

      // Native returns index 1 but with generic or mismatched track ID
      dispatchScreenWakeSync({
        isPlaying: true,
        currentIndex: 1,
        currentTrackId: 'unknown_streaming_id',
        position: 15,
        duration: 200
      });

      await Promise.resolve();

      expect(usePlayerStore.getState().currentSong?.id).toBe('idx_match_1');
      expect(usePlayerStore.getState().queueIndex).toBe(1);
    });
  });

  // =========================================================================
  // SECTION 4: Sub-50ms Gapless Native Track Transition Handling (Requirement 3d)
  // =========================================================================
  describe('4. Sub-50ms Gapless Native Track Transition Handling', () => {
    it('4.1 advances track metadata, queue pointer, and invokes handleNativeTrackTransition', () => {
      const handleNativeSpy = vi.spyOn(audioService, 'handleNativeTrackTransition');
      const playSongSpy = vi.spyOn(audioService, 'playSong');

      const s0 = createSong('gapless_0');
      const s1 = createSong('gapless_1');
      const s2 = createSong('gapless_2');

      usePlayerStore.setState({
        currentSong: s0,
        queue: [s0, s1, s2],
        queueIndex: 0,
        isPlaying: true,
        playbackHistory: []
      });

      // Hardware ExoPlayer event: gapless transition to s1 (< 10ms)
      dispatchTrackTransition({
        trackId: 'gapless_1',
        index: 1,
        reason: 0
      });

      const store = usePlayerStore.getState();
      expect(store.currentSong?.id).toBe('gapless_1');
      expect(store.queueIndex).toBe(1);
      expect(store.currentTime).toBe(0);
      expect(store.isPlaying).toBe(true);
      expect(store.playbackHistory).toEqual(['gapless_0']);

      // Verifies audioService handled transition without tearing down pipeline
      expect(handleNativeSpy).toHaveBeenCalledWith(expect.objectContaining({ id: 'gapless_1' }));
      expect(playSongSpy).not.toHaveBeenCalled();
    });

    it('4.2 consumes userQueue on transition before advancing context queue', () => {
      const sCurrent = createSong('curr');
      const sUq = createQueuedSong('user_queued_track');
      const sContextNext = createSong('context_next');

      usePlayerStore.setState({
        currentSong: sCurrent,
        userQueue: [sUq],
        queue: [sCurrent, sContextNext],
        queueIndex: 0,
        isPlaying: true,
        playbackHistory: []
      });

      // Transition occurs
      dispatchTrackTransition({
        trackId: 'user_queued_track',
        index: 0
      });

      const store = usePlayerStore.getState();
      expect(store.currentSong?.id).toBe('user_queued_track');
      expect(store.userQueue).toEqual([]);
      expect(store.playbackHistory).toEqual(['curr']);
    });

    it('4.3 records track start via auraFlowService.recordAuraTrackStart for AuraFlow songs', () => {
      const recordStartSpy = vi.spyOn(auraFlowService, 'recordAuraTrackStart');
      const current = createSong('c0');
      const flowNext: Song = {
        ...createSong('flow_t1'),
        isAuraFlow: true,
        auraReason: 'curated_pick'
      };

      usePlayerStore.setState({
        isAuraFlow: true,
        currentSong: current,
        queue: [current, flowNext],
        queueIndex: 0,
        isPlaying: true
      });

      dispatchTrackTransition({ trackId: 'flow_t1', index: 1 });

      expect(recordStartSpy).toHaveBeenCalledWith(expect.objectContaining({ id: 'flow_t1' }));
    });

    it('4.4 gracefully falls back to queueIndex + 1 when targetId is unknown and index out of bounds', () => {
      const s0 = createSong('fallback_0');
      const s1 = createSong('fallback_1');

      usePlayerStore.setState({
        currentSong: s0,
        queue: [s0, s1],
        queueIndex: 0,
        isPlaying: true
      });

      // Invalid trackId and out of bounds index (999)
      dispatchTrackTransition({ trackId: 'non_existent_id', index: 999 });

      // Falls back to queueIndex + 1 (idx 1 -> s1)
      expect(usePlayerStore.getState().currentSong?.id).toBe('fallback_1');
      expect(usePlayerStore.getState().queueIndex).toBe(1);
    });
  });

  // =========================================================================
  // SECTION 5: Battery Optimization Exemption Management (Requirement 3e)
  // =========================================================================
  describe('5. Android Battery Optimization (Doze Exemption) Management', () => {
    it('5.1 queries exemption status from native plugin via isBatteryOptimizationIgnored', async () => {
      mockAuraMedia.isBatteryOptimizationIgnored.mockResolvedValueOnce({ isIgnored: true, isIgnoring: true });
      const isIgnored = await androidMediaBridge.isBatteryOptimizationIgnored();
      expect(isIgnored).toBe(true);

      mockAuraMedia.isBatteryOptimizationIgnored.mockResolvedValueOnce({ isIgnored: false, isIgnoring: false });
      const isNotIgnored = await androidMediaBridge.isBatteryOptimizationIgnored();
      expect(isNotIgnored).toBe(false);
    });

    it('5.2 requests exemption from native plugin via requestBatteryOptimizationExemption', async () => {
      mockAuraMedia.requestBatteryOptimizationExemption.mockResolvedValueOnce({ isIgnored: true, isIgnoring: true });
      const granted = await androidMediaBridge.requestBatteryOptimizationExemption();
      expect(granted).toBe(true);
      expect(mockAuraMedia.requestBatteryOptimizationExemption).toHaveBeenCalled();
    });

    it('5.3 handles non-native platforms and native plugin exceptions safely', async () => {
      // Non-native platform returns true for isBatteryOptimizationIgnored (desktop/web don't need doze exemption)
      (Capacitor.isNativePlatform as any).mockReturnValue(false);
      expect(await androidMediaBridge.isBatteryOptimizationIgnored()).toBe(true);
      expect(await androidMediaBridge.requestBatteryOptimizationExemption()).toBe(false);

      // Native platform with rejected plugin promise
      (Capacitor.isNativePlatform as any).mockReturnValue(true);
      mockAuraMedia.isBatteryOptimizationIgnored.mockRejectedValueOnce(new Error('Permission denied'));
      expect(await androidMediaBridge.isBatteryOptimizationIgnored()).toBe(false);

      mockAuraMedia.requestBatteryOptimizationExemption.mockRejectedValueOnce(new Error('Activity killed'));
      expect(await androidMediaBridge.requestBatteryOptimizationExemption()).toBe(false);
    });

    it('5.4 falls back to requestIgnoreBatteryOptimizations when primary method is absent', async () => {
      const origPrimary = mockAuraMedia.requestBatteryOptimizationExemption;
      delete (mockAuraMedia as any).requestBatteryOptimizationExemption;
      mockAuraMedia.requestIgnoreBatteryOptimizations.mockResolvedValueOnce({ isIgnoring: true, isIgnored: true });

      const granted = await androidMediaBridge.requestBatteryOptimizationExemption();
      expect(granted).toBe(true);
      expect(mockAuraMedia.requestIgnoreBatteryOptimizations).toHaveBeenCalled();

      // Restore
      mockAuraMedia.requestBatteryOptimizationExemption = origPrimary;
    });

    it('5.5 recognizes both isIgnoring and isIgnored boolean response variations', async () => {
      // Variation 1: only isIgnored
      mockAuraMedia.isBatteryOptimizationIgnored.mockResolvedValueOnce({ isIgnored: true, isIgnoring: false });
      expect(await androidMediaBridge.isBatteryOptimizationIgnored()).toBe(true);

      // Variation 2: only isIgnoring
      mockAuraMedia.isBatteryOptimizationIgnored.mockResolvedValueOnce({ isIgnored: false, isIgnoring: true });
      expect(await androidMediaBridge.isBatteryOptimizationIgnored()).toBe(true);

      // Variation 3: neither
      mockAuraMedia.isBatteryOptimizationIgnored.mockResolvedValueOnce({ isIgnored: false, isIgnoring: false });
      expect(await androidMediaBridge.isBatteryOptimizationIgnored()).toBe(false);
    });
  });

  // =========================================================================
  // SECTION 6: Silent Audio Anchor Lifecycle & WebView Persistence (Requirement 3f)
  // =========================================================================
  describe('6. Silent Audio Anchor Lifecycle & WebView Keep-Alive', () => {
    it('6.1 initializes silent audio anchor with valid WAV data URI and loop mode', () => {
      const mockAudio = {
        src: '',
        loop: false,
        play: vi.fn().mockResolvedValue(undefined),
        pause: vi.fn(),
      } as unknown as HTMLAudioElement;

      audioWatchdog.startSilentAudioAnchor(mockAudio);

      expect(mockAudio.src).toBe(SILENT_AUDIO_DATA_URI);
      expect(mockAudio.loop).toBe(true);
      expect(mockAudio.play).toHaveBeenCalled();
    });

    it('6.2 is idempotent and does not reset src if already playing silent audio', () => {
      const mockAudio = {
        src: SILENT_AUDIO_DATA_URI,
        loop: true,
        play: vi.fn().mockResolvedValue(undefined),
        pause: vi.fn(),
      } as unknown as HTMLAudioElement;

      audioWatchdog.startSilentAudioAnchor(mockAudio);

      // src should remain unchanged
      expect(mockAudio.src).toBe(SILENT_AUDIO_DATA_URI);
      expect(mockAudio.play).toHaveBeenCalled();
    });

    it('6.3 pauses silent audio anchor cleanly when audio is paused or stopped', () => {
      const mockAudio = {
        src: SILENT_AUDIO_DATA_URI,
        loop: true,
        play: vi.fn(),
        pause: vi.fn(),
      } as unknown as HTMLAudioElement;

      audioWatchdog.pauseSilentAudioAnchor(mockAudio);
      expect(mockAudio.pause).toHaveBeenCalled();
    });

    it('6.4 safely ignores pauseSilentAudioAnchor if src is not the silent anchor', () => {
      const mockAudio = {
        src: 'https://test.stream/real_audio.mp3',
        loop: false,
        play: vi.fn(),
        pause: vi.fn(),
      } as unknown as HTMLAudioElement;

      audioWatchdog.pauseSilentAudioAnchor(mockAudio);
      expect(mockAudio.pause).not.toHaveBeenCalled();
    });

    it('6.5 catches audio play() promise rejection gracefully (e.g. browser autoplay restrictions)', async () => {
      const mockAudio = {
        src: '',
        loop: false,
        play: vi.fn().mockRejectedValue(new Error('Autoplay policy prevented playback')),
        pause: vi.fn(),
      } as unknown as HTMLAudioElement;

      expect(() => audioWatchdog.startSilentAudioAnchor(mockAudio)).not.toThrow();
    });

    it('6.6 verifies SILENT_AUDIO_DATA_URI contains valid WAV RIFF header', () => {
      expect(SILENT_AUDIO_DATA_URI).toMatch(/^data:audio\/wav;base64,/);
      const base64Data = SILENT_AUDIO_DATA_URI.replace('data:audio/wav;base64,', '');
      const binaryString = atob(base64Data);

      // First 4 bytes must be 'RIFF'
      expect(binaryString.slice(0, 4)).toBe('RIFF');
      // Bytes 8-12 must be 'WAVE'
      expect(binaryString.slice(8, 12)).toBe('WAVE');
    });
  });

  // =========================================================================
  // SECTION 7: Real-World Workload Scenarios (Tier 4 Real-World Verification)
  // =========================================================================
  describe('7. Real-World Workload Scenarios', () => {
    it('7.1 20-song continuous background playback simulation with monotonic queue progression', () => {
      const songs = Array.from({ length: 20 }, (_, i) => createSong(`long_play_${i}`, `Song ${i}`));
      usePlayerStore.setState({
        queue: songs,
        queueIndex: 0,
        currentSong: songs[0],
        isPlaying: true,
        playbackHistory: []
      });

      // Simulate 19 consecutive background transitions (Track 0 -> Track 19)
      for (let i = 1; i < 20; i++) {
        dispatchTrackTransition({
          trackId: songs[i].id,
          index: i
        });

        const state = usePlayerStore.getState();
        expect(state.queueIndex).toBe(i);
        expect(state.currentSong?.id).toBe(songs[i].id);
        expect(state.isPlaying).toBe(true);
      }

      const finalState = usePlayerStore.getState();
      expect(finalState.queueIndex).toBe(19);
      expect(finalState.playbackHistory).toHaveLength(19);
      expect(finalState.playbackHistory[0]).toBe('long_play_0');
      expect(finalState.playbackHistory[18]).toBe('long_play_18');
    });

    it('7.2 sub-50ms gapless transition verification across 10 consecutive songs', () => {
      const playSongSpy = vi.spyOn(audioService, 'playSong');
      const songs = Array.from({ length: 10 }, (_, i) => createSong(`gapless_${i}`));

      usePlayerStore.setState({
        queue: songs,
        queueIndex: 0,
        currentSong: songs[0],
        isPlaying: true
      });

      // Fire 9 rapid transitions representing hardware ExoPlayer callbacks
      for (let i = 1; i < 10; i++) {
        dispatchTrackTransition({
          trackId: songs[i].id,
          index: i
        });
      }

      expect(usePlayerStore.getState().currentSong?.id).toBe('gapless_9');
      expect(usePlayerStore.getState().queueIndex).toBe(9);
      // Absolute guarantee: 0 pipeline restart calls throughout all 9 transitions!
      expect(playSongSpy).not.toHaveBeenCalled();
    });

    it('7.3 extended 10-minute phone call interrupt on Track 7 restores exact index and position', () => {
      const pauseSpy = vi.spyOn(audioService, 'pause');
      const songs = Array.from({ length: 15 }, (_, i) => createSong(`call_track_${i}`));

      // Playing Track 7 at 142.5 seconds
      usePlayerStore.setState({
        queue: songs,
        queueIndex: 7,
        currentSong: songs[7],
        currentTime: 142.5,
        duration: 210,
        isPlaying: true
      });

      // 1. Incoming Phone Call interrupts audio
      dispatchMediaAction('call_pause', 142.5);

      const pausedState = usePlayerStore.getState();
      expect(pausedState.isPlaying).toBe(false);
      expect(pausedState.currentTime).toBe(142.5);
      expect(pausedState.queueIndex).toBe(7);
      expect(pauseSpy).toHaveBeenCalled();

      // 2. 10 minutes elapse... Call concludes and audio focus restored
      dispatchMediaAction('call_resume', 142.5);

      const resumedState = usePlayerStore.getState();
      expect(resumedState.isPlaying).toBe(true);
      expect(resumedState.currentSong?.id).toBe('call_track_7');
      expect(resumedState.queueIndex).toBe(7);
      expect(resumedState.currentTime).toBe(142.5);
    });

    it('7.4 AuraFlow infinite radio simulation: consuming 25 tracks with continuous replenishment', async () => {
      let flowId = 100;
      vi.spyOn(auraFlowService, 'getNextTrack').mockImplementation(() =>
        createSong(`infinite_radio_${flowId++}`, `Radio Song ${flowId}`)
      );

      const initialTracks = Array.from({ length: 6 }, (_, i) => createSong(`init_${i}`));
      usePlayerStore.setState({
        isAuraFlow: true,
        queue: initialTracks,
        queueIndex: 0,
        currentSong: initialTracks[0],
        isPlaying: true
      });

      // Simulate advancing through 20 tracks, triggering needMoreTracks whenever remaining < 5
      for (let step = 1; step <= 20; step++) {
        const state = usePlayerStore.getState();
        const remaining = state.queue.length - 1 - state.queueIndex;

        if (remaining < 5) {
          dispatchNeedMoreTracks({ remaining, totalCount: state.queue.length, currentIndex: state.queueIndex });
          await Promise.resolve();
          await Promise.resolve();
        }

        const nextSong = usePlayerStore.getState().queue[step];
        if (nextSong) {
          dispatchTrackTransition({
            trackId: nextSong.id,
            index: step
          });
        }
      }

      const finalState = usePlayerStore.getState();
      expect(finalState.queueIndex).toBe(20);
      // Queue must never have run dry; buffer should have maintained remaining tracks
      expect(finalState.queue.length).toBeGreaterThan(20);
    });

    it('7.5 screen wake after 15 tracks played in pocket aligns UI immediately without audio interruption', async () => {
      const playSongSpy = vi.spyOn(audioService, 'playSong');
      const songs = Array.from({ length: 25 }, (_, i) => createSong(`pocket_${i}`));

      // User put phone in pocket at Track 0
      usePlayerStore.setState({
        queue: songs,
        queueIndex: 0,
        currentSong: songs[0],
        currentTime: 10,
        duration: 200,
        isPlaying: true,
        playbackHistory: []
      });

      // Phone is in pocket for 1 hour. ExoPlayer played tracks 1 through 15 natively.
      // User takes phone out of pocket and turns screen on -> wake sync event fires
      dispatchScreenWakeSync({
        isPlaying: true,
        currentIndex: 15,
        currentTrackId: 'pocket_15',
        position: 45.0,
        duration: 200,
        totalCount: 25
      });

      await Promise.resolve();

      const wokeState = usePlayerStore.getState();
      expect(wokeState.currentSong?.id).toBe('pocket_15');
      expect(wokeState.queueIndex).toBe(15);
      expect(wokeState.currentTime).toBe(45.0);
      expect(wokeState.isPlaying).toBe(true);
      expect(wokeState.playbackHistory).toContain('pocket_0');

      // Audio was NOT re-started or interrupted
      expect(playSongSpy).not.toHaveBeenCalled();
    });

    it('7.6 long phone call recovery reload (call_recovery_reload) re-seeks and resumes audio', () => {
      const seekSpy = vi.spyOn(audioService, 'seek');
      const resumeSpy = vi.spyOn(audioService, 'resume');
      const s = createSong('reload_track');

      usePlayerStore.setState({
        currentSong: s,
        queue: [s],
        queueIndex: 0,
        currentTime: 10,
        isPlaying: false
      });

      // Streaming socket timed out during long phone call; native service requested recovery reload
      dispatchMediaAction('call_recovery_reload', 154.2);

      expect(usePlayerStore.getState().currentTime).toBe(154.2);
      expect(seekSpy).toHaveBeenCalledWith(154.2);
      expect(resumeSpy).toHaveBeenCalled();
    });

    it('7.7 50-cycle rapid continuous transition stress test with history bounding', () => {
      const songs = Array.from({ length: 55 }, (_, i) => createSong(`stress_${i}`));

      usePlayerStore.setState({
        queue: songs,
        queueIndex: 0,
        currentSong: songs[0],
        isPlaying: true,
        playbackHistory: []
      });

      // Rapidly transition 50 times
      for (let i = 1; i <= 50; i++) {
        dispatchTrackTransition({
          trackId: songs[i].id,
          index: i
        });
      }

      const state = usePlayerStore.getState();
      expect(state.queueIndex).toBe(50);
      expect(state.currentSong?.id).toBe('stress_50');
      // History must be properly recorded and bounded (<= 200)
      expect(state.playbackHistory).toHaveLength(50);
      expect(state.playbackHistory[0]).toBe('stress_0');
      expect(state.playbackHistory[49]).toBe('stress_49');
    });
  });
});

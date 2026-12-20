import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { usePlayerStore } from '../../store/usePlayerStore';
import { useLibraryStore } from '../../store/useLibraryStore';
import { Song, QueuedSong } from '../../types/music';
import {
  androidMediaBridge,
  compileEffectiveUpcomingQueue,
  dispatchNeedMoreTracks,
  dispatchTrackTransition,
  NativePlaybackState
} from '../androidMediaBridge';
import { audioService } from '../audioService';
import { auraFlowService } from '../auraFlowService';
import { Capacitor } from '@capacitor/core';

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

function createSong(id: string, title = `Song ${id}`, isOnline = true, artist = 'Challenger Artist'): Song {
  return {
    id,
    title,
    artist,
    album: 'Challenger Stress Suite',
    path: isOnline ? `https://test.stream/${id}.mp3` : `file:///storage/emulated/0/Music/${id}.mp3`,
    filePath: isOnline ? `https://test.stream/${id}.mp3` : `file:///storage/emulated/0/Music/${id}.mp3`,
    fileName: `${title}.mp3`,
    format: 'mp3',
    fileSize: 3200000,
    duration: 200,
    dateAdded: Date.now(),
    playCount: 0,
    isFavorite: false,
    isOnline
  };
}

describe('Challenger 2 — Adversarial Stress Suite: Buffer Replenishment & Gapless Engine', () => {
  const originalDateNow = Date.now;
  let mockCurrentTime = 1700000000000;

  beforeEach(() => {
    vi.clearAllMocks();
    (Capacitor.isNativePlatform as any).mockReturnValue(true);
    androidMediaBridge.init();

    // Advance time on each Date.now() call to bypass any 250ms userQueue pop debounce
    mockCurrentTime = 1700000000000;
    Date.now = () => {
      mockCurrentTime += 500;
      return mockCurrentTime;
    };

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
      songs: Array.from({ length: 50 }, (_, i) => createSong(`lib_${i}`, `Library Track ${i}`)),
      downloadedSongIds: new Set(),
      isOnline: true
    });
  });

  afterEach(() => {
    Date.now = originalDateNow;
    vi.restoreAllMocks();
  });

  // =========================================================================
  // REQUIREMENT 1: High-Frequency needMoreTracks Bombardment (100 simultaneous events)
  // =========================================================================
  describe('Requirement 1: High-Frequency needMoreTracks Bombardment', () => {
    it('1.1 handles 100 simultaneous needMoreTracks events in a tight loop with exactly one replenishment pipeline', async () => {
      let flowCounter = 1;
      const getNextTrackSpy = vi.spyOn(auraFlowService, 'getNextTrack').mockImplementation(() => {
        return createSong(`bombard_flow_${flowCounter++}`);
      });
      const appendSpy = vi.spyOn(androidMediaBridge, 'appendNativeQueue');

      const current = createSong('bombard_curr');
      // Queue has current + 2 upcoming (upcomingCount = 2, which is < MIN_AURA_THRESHOLD of 5)
      // TARGET_AURA_BUFFER is 15. Count needed = 15 - 2 = 13.
      const initialQueue = [
        current,
        createSong('bombard_up_1'),
        createSong('bombard_up_2')
      ];

      usePlayerStore.setState({
        isAuraFlow: true,
        currentSong: current,
        queue: initialQueue,
        queueIndex: 0,
        isPlaying: true
      });

      // BOMBARDMENT: Fire 100 simultaneous events within microseconds
      for (let i = 0; i < 100; i++) {
        dispatchNeedMoreTracks({ remaining: 2, totalCount: 3, currentIndex: 0 });
      }

      await Promise.resolve();
      await Promise.resolve();

      const state = usePlayerStore.getState();

      // Exactly 1 replenishment batch should run: 13 tracks requested
      expect(getNextTrackSpy).toHaveBeenCalledTimes(13);

      // Queue should have exactly initial (3) + replenished (13) = 16 tracks (1 current + 15 upcoming)
      expect(state.queue).toHaveLength(16);

      // Verify no queue corruption: all IDs must be unique
      const ids = state.queue.map((s) => s.id);
      const uniqueIds = new Set(ids);
      expect(uniqueIds.size).toBe(16);

      // Verify order and index invariants
      expect(state.queueIndex).toBe(0);
      expect(state.currentSong?.id).toBe('bombard_curr');
      expect(state.queue[0].id).toBe('bombard_curr');

      // Native append was called for that single batch
      expect(appendSpy).toHaveBeenCalledTimes(1);
      expect(appendSpy).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({ id: 'bombard_flow_1' }),
          expect.objectContaining({ id: 'bombard_flow_13' })
        ])
      );
    });

    it('1.2 bombards 100 needMoreTracks events across a 10ms window without race conditions or queue bloat', async () => {
      let flowCounter = 1;
      const getNextTrackSpy = vi.spyOn(auraFlowService, 'getNextTrack').mockImplementation(() => {
        return createSong(`window_flow_${flowCounter++}`);
      });
      const appendSpy = vi.spyOn(androidMediaBridge, 'appendNativeQueue');

      const current = createSong('window_curr');
      usePlayerStore.setState({
        isAuraFlow: true,
        currentSong: current,
        queue: [current, createSong('win_up1'), createSong('win_up2')],
        queueIndex: 0,
        isPlaying: true
      });

      // Spread 100 calls over a 10ms timeline using Promise batches
      const bursts = Array.from({ length: 10 }, (_, burstIdx) => {
        return new Promise<void>((resolve) => {
          setTimeout(() => {
            for (let j = 0; j < 10; j++) {
              dispatchNeedMoreTracks({ remaining: 2, totalCount: 3, currentIndex: 0 });
            }
            resolve();
          }, burstIdx); // 0ms to 9ms
        });
      });

      await Promise.all(bursts);
      await new Promise((r) => setTimeout(r, 20));

      const state = usePlayerStore.getState();

      // The queue must NOT have ballooned to 1300 tracks
      expect(state.queue.length).toBe(16);
      expect(getNextTrackSpy).toHaveBeenCalledTimes(13);
      expect(appendSpy).toHaveBeenCalledTimes(1);
    });

    it('1.3 isolates concurrent requests during delayed asynchronous pre-resolution', async () => {
      let flowCounter = 1;
      vi.spyOn(auraFlowService, 'getNextTrack').mockImplementation(() => {
        return createSong(`async_flow_${flowCounter++}`);
      });
      const appendSpy = vi.spyOn(androidMediaBridge, 'appendNativeQueue');

      // Introduce an artificial 30ms async resolution delay
      let resolvePreResolution!: (songs: Song[]) => void;
      const preResolutionPromise = new Promise<Song[]>((res) => {
        resolvePreResolution = res;
      });
      vi.spyOn(audioService, 'preResolveUpcomingQueue').mockReturnValue(preResolutionPromise);

      const current = createSong('async_curr');
      usePlayerStore.setState({
        isAuraFlow: true,
        currentSong: current,
        queue: [current, createSong('a_up1')],
        queueIndex: 0,
        isPlaying: true
      });

      // Trigger first event: initiates replenishment pipeline
      dispatchNeedMoreTracks({ remaining: 1, totalCount: 2, currentIndex: 0 });
      await Promise.resolve();

      // Queue state in store was updated synchronously with new tracks
      const queueDuringPreResolve = usePlayerStore.getState().queue;
      expect(queueDuringPreResolve.length).toBe(16); // 2 initial + 14 generated

      // Now bombard with 50 more events while pre-resolution is pending
      for (let i = 0; i < 50; i++) {
        dispatchNeedMoreTracks({ remaining: 1, totalCount: 2, currentIndex: 0 });
      }
      await Promise.resolve();

      // Append should not have been called yet because pre-resolution is still pending
      expect(appendSpy).not.toHaveBeenCalled();

      // Resolve the pre-resolution
      resolvePreResolution(queueDuringPreResolve.slice(2));
      await Promise.resolve();
      await Promise.resolve();

      // Exactly one append call with the 14 tracks
      expect(appendSpy).toHaveBeenCalledTimes(1);
      expect(appendSpy.mock.calls[0][0]).toHaveLength(14);
    });

    it('1.4 guarantees post-bombardment recovery: buffer replenishes properly on subsequent drops', async () => {
      let flowCounter = 1;
      vi.spyOn(auraFlowService, 'getNextTrack').mockImplementation(() => {
        return createSong(`recovery_flow_${flowCounter++}`);
      });

      const current = createSong('rec_curr');
      usePlayerStore.setState({
        isAuraFlow: true,
        currentSong: current,
        queue: [current, createSong('rec_up1')],
        queueIndex: 0,
        isPlaying: true
      });

      // Phase 1: 100-event bombardment
      for (let i = 0; i < 100; i++) {
        dispatchNeedMoreTracks({ remaining: 1, totalCount: 2, currentIndex: 0 });
      }
      await Promise.resolve();
      await Promise.resolve();

      expect(usePlayerStore.getState().queue).toHaveLength(16);

      // Phase 2: Advance playback near the end of the buffer (e.g. index 12, leaving only 3 tracks < 5)
      usePlayerStore.setState({
        queueIndex: 12,
        currentSong: usePlayerStore.getState().queue[12]
      });

      // Buffer drops below 5 -> emit legitimate needMoreTracks
      const upcoming = usePlayerStore.getState().queue.length - 1 - 12; // 16 - 1 - 12 = 3
      expect(upcoming).toBe(3);

      dispatchNeedMoreTracks({ remaining: 3, totalCount: 16, currentIndex: 12 });
      await Promise.resolve();
      await Promise.resolve();

      // Mutex was unlocked cleanly! Buffer replenished again up to target 15 upcoming tracks
      const newQueue = usePlayerStore.getState().queue;
      const newUpcoming = newQueue.length - 1 - 12;
      expect(newUpcoming).toBe(15);
      expect(newQueue.length).toBe(12 + 1 + 15); // 28 tracks
    });

    it('1.5 prevents corruption under 100-event bombardment in Shuffle mode', async () => {
      let flowCounter = 1;
      vi.spyOn(auraFlowService, 'getNextTrack').mockImplementation(() => {
        return createSong(`shuf_bombard_${flowCounter++}`);
      });

      const s0 = createSong('s0');
      const s1 = createSong('s1');
      const s2 = createSong('s2');

      usePlayerStore.setState({
        isAuraFlow: true,
        isShuffle: true,
        currentSong: s0,
        queue: [s0, s1, s2],
        queueIndex: 0,
        shuffledQueueOrder: [0, 2, 1], // length 3, current at pos 0 (remaining = 2 < 5)
        isPlaying: true
      });

      for (let i = 0; i < 100; i++) {
        dispatchNeedMoreTracks({ remaining: 2, totalCount: 3, currentIndex: 0 });
      }
      await Promise.resolve();
      await Promise.resolve();

      const state = usePlayerStore.getState();
      expect(state.queue.length).toBe(16);
      expect(state.shuffledQueueOrder.length).toBe(16);

      // Verify shuffled indices are unique and strictly in range [0, 15]
      const orderSet = new Set(state.shuffledQueueOrder);
      expect(orderSet.size).toBe(16);
      for (let idx = 0; idx < 16; idx++) {
        expect(state.shuffledQueueOrder).toContain(idx);
      }
    });
  });

  // =========================================================================
  // REQUIREMENT 2: Transition Race During Buffer Replenishment
  // =========================================================================
  describe('Requirement 2: Transition Race During Buffer Replenishment', () => {
    it('2.1 maintains strict state consistency when trackTransition occurs while preResolveUpcomingQueue is pending', async () => {
      let flowCounter = 1;
      vi.spyOn(auraFlowService, 'getNextTrack').mockImplementation(() => {
        return createSong(`race_gen_${flowCounter++}`);
      });
      const appendSpy = vi.spyOn(androidMediaBridge, 'appendNativeQueue');
      const transitionSpy = vi.spyOn(audioService, 'handleNativeTrackTransition');

      let resolveAsyncPreResolve!: (tracks: Song[]) => void;
      const delayedPromise = new Promise<Song[]>((res) => {
        resolveAsyncPreResolve = res;
      });
      vi.spyOn(audioService, 'preResolveUpcomingQueue').mockReturnValue(delayedPromise);

      const t0 = createSong('track_0');
      const t1 = createSong('track_1');
      const t2 = createSong('track_2');

      usePlayerStore.setState({
        isAuraFlow: true,
        currentSong: t0,
        queue: [t0, t1, t2],
        queueIndex: 0,
        isPlaying: true,
        playbackHistory: []
      });

      // 1. Trigger buffer replenishment (upcoming = 2 < 5)
      dispatchNeedMoreTracks({ remaining: 2, totalCount: 3, currentIndex: 0 });
      await Promise.resolve();

      // State now has 16 tracks in queue, but appendNativeQueue is waiting for delayedPromise
      expect(usePlayerStore.getState().queue.length).toBe(16);
      expect(appendSpy).not.toHaveBeenCalled();

      // 2. RACE CONDITION: Native ExoPlayer hardware transition to Track 1 fires NOW!
      dispatchTrackTransition({ trackId: 'track_1', index: 1 });

      // Invariant check during pending resolution:
      const interState = usePlayerStore.getState();
      expect(interState.currentSong?.id).toBe('track_1');
      expect(interState.queueIndex).toBe(1);
      expect(interState.playbackHistory).toEqual(['track_0']);
      expect(transitionSpy).toHaveBeenCalledWith(expect.objectContaining({ id: 'track_1' }));

      // 3. Complete asynchronous recommendation pre-resolution
      const generated = interState.queue.slice(3);
      resolveAsyncPreResolve(generated);
      await Promise.resolve();
      await Promise.resolve();

      // Final invariant verification:
      const finalState = usePlayerStore.getState();
      // Current song must NOT be overwritten or reverted to track_0
      expect(finalState.currentSong?.id).toBe('track_1');
      expect(finalState.queueIndex).toBe(1);
      expect(finalState.queue[finalState.queueIndex].id).toBe('track_1');
      expect(finalState.isPlaying).toBe(true);
      expect(finalState.playbackHistory).toEqual(['track_0']);

      // Append must have executed with the generated tracks
      expect(appendSpy).toHaveBeenCalledTimes(1);
      expect(appendSpy.mock.calls[0][0]).toHaveLength(13);
    });

    it('2.2 handles multi-transition burst (double track transition) during async replenishment', async () => {
      let flowCounter = 1;
      vi.spyOn(auraFlowService, 'getNextTrack').mockImplementation(() => {
        return createSong(`double_race_${flowCounter++}`);
      });

      let resolveFetch!: (tracks: Song[]) => void;
      const fetchPromise = new Promise<Song[]>((res) => {
        resolveFetch = res;
      });
      vi.spyOn(audioService, 'preResolveUpcomingQueue').mockReturnValue(fetchPromise);

      const t0 = createSong('t0');
      const t1 = createSong('t1');
      const t2 = createSong('t2');

      usePlayerStore.setState({
        isAuraFlow: true,
        currentSong: t0,
        queue: [t0, t1, t2],
        queueIndex: 0,
        isPlaying: true,
        playbackHistory: []
      });

      // Start buffer replenishment
      dispatchNeedMoreTracks({ remaining: 2, totalCount: 3, currentIndex: 0 });
      await Promise.resolve();

      // ExoPlayer transitions t0 -> t1, and then immediately t1 -> t2
      dispatchTrackTransition({ trackId: 't1', index: 1 });
      dispatchTrackTransition({ trackId: 't2', index: 2 });

      // Resolve async fetch
      resolveFetch([]);
      await Promise.resolve();
      await Promise.resolve();

      const state = usePlayerStore.getState();
      expect(state.currentSong?.id).toBe('t2');
      expect(state.queueIndex).toBe(2);
      expect(state.queue[state.queueIndex].id).toBe('t2');
      expect(state.playbackHistory).toEqual(['t0', 't1']);
      expect(state.isPlaying).toBe(true);
    });

    it('2.3 preserves priority userQueue transition occurring during buffer replenishment', async () => {
      let flowCounter = 1;
      vi.spyOn(auraFlowService, 'getNextTrack').mockImplementation(() => {
        return createSong(`uq_race_${flowCounter++}`);
      });

      let resolveFetch!: (tracks: Song[]) => void;
      const fetchPromise = new Promise<Song[]>((res) => {
        resolveFetch = res;
      });
      vi.spyOn(audioService, 'preResolveUpcomingQueue').mockReturnValue(fetchPromise);

      const t0 = createSong('t0');
      const t1 = createSong('t1');
      const userTrack = createSong('user_priority');

      usePlayerStore.setState({
        isAuraFlow: true,
        currentSong: t0,
        queue: [t0, t1],
        queueIndex: 0,
        isPlaying: true,
        playbackHistory: []
      });

      // User adds priority track
      usePlayerStore.getState().addToUserQueue(userTrack);
      expect(usePlayerStore.getState().userQueue).toHaveLength(1);

      // Trigger replenishment
      dispatchNeedMoreTracks({ remaining: 1, totalCount: 2, currentIndex: 0 });
      await Promise.resolve();

      // Hardware transitions to the priority userQueue item
      dispatchTrackTransition({ trackId: 'user_priority', index: 0 });

      // Resolve async fetch
      resolveFetch([]);
      await Promise.resolve();
      await Promise.resolve();

      const state = usePlayerStore.getState();
      // userQueue was consumed
      expect(state.userQueue).toHaveLength(0);
      expect(state.currentSong?.id).toBe('user_priority');
      expect(state.playbackHistory).toEqual(['t0']);
      expect(state.isPlaying).toBe(true);
    });

    it('2.4 handles concurrent user queue mutations (addToUserQueue and clearQueue) during buffer replenishment', async () => {
      let flowCounter = 1;
      vi.spyOn(auraFlowService, 'getNextTrack').mockImplementation(() => {
        return createSong(`mutation_flow_${flowCounter++}`);
      });

      let resolveFetch!: (tracks: Song[]) => void;
      const fetchPromise = new Promise<Song[]>((res) => {
        resolveFetch = res;
      });
      vi.spyOn(audioService, 'preResolveUpcomingQueue').mockReturnValue(fetchPromise);

      const t0 = createSong('t0');
      const t1 = createSong('t1');

      usePlayerStore.setState({
        isAuraFlow: true,
        currentSong: t0,
        queue: [t0, t1],
        queueIndex: 0,
        isPlaying: true
      });

      // Trigger replenishment
      dispatchNeedMoreTracks({ remaining: 1, totalCount: 2, currentIndex: 0 });
      await Promise.resolve();

      // User adds a track then clears queue while resolution is in flight
      usePlayerStore.getState().addToUserQueue(createSong('temp_uq'));
      expect(usePlayerStore.getState().userQueue).toHaveLength(1);

      usePlayerStore.getState().clearQueue();
      expect(usePlayerStore.getState().userQueue).toHaveLength(0);

      // User adds a final urgent track
      const urgentSong = createSong('urgent_target');
      usePlayerStore.getState().addToUserQueue(urgentSong);

      // Resolve async fetch
      resolveFetch([]);
      await Promise.resolve();
      await Promise.resolve();

      const finalState = usePlayerStore.getState();
      expect(finalState.userQueue).toHaveLength(1);
      expect(finalState.userQueue[0].id).toBe('urgent_target');
      expect(finalState.queue.length).toBeGreaterThan(2);
    });
  });

  // =========================================================================
  // REQUIREMENT 3: Continuous 500-Track Gapless Transition Endurance Simulation
  // =========================================================================
  describe('Requirement 3: Continuous 500-Track Gapless Transition Endurance Simulation', () => {
    it('3.1 executes continuous 500-track gapless transitions with auto-replenishment and bounded memory', async () => {
      let flowCounter = 10;
      vi.spyOn(auraFlowService, 'getNextTrack').mockImplementation(() => {
        flowCounter++;
        return createSong(`endurance_track_${flowCounter}`);
      });
      const stopSpy = vi.spyOn(audioService, 'stopNativePlayback');

      // Initialize with 10 tracks
      const initialTracks = Array.from({ length: 10 }, (_, i) => createSong(`init_track_${i}`));
      usePlayerStore.setState({
        isAuraFlow: true,
        queue: initialTracks,
        queueIndex: 0,
        currentSong: initialTracks[0],
        isPlaying: true,
        playbackHistory: []
      });

      // Continuous 500-track transition loop
      for (let step = 1; step <= 500; step++) {
        const stateBefore = usePlayerStore.getState();
        const remaining = stateBefore.queue.length - 1 - stateBefore.queueIndex;

        // Auto-replenishment signal emitted by native ExoPlayer whenever remaining < 5
        if (remaining < 5) {
          dispatchNeedMoreTracks({
            remaining,
            totalCount: stateBefore.queue.length,
            currentIndex: stateBefore.queueIndex
          });
          await Promise.resolve();
        }

        const nextSong = usePlayerStore.getState().queue[step];
        expect(nextSong).toBeDefined();

        // Native ExoPlayer hardware transition event
        dispatchTrackTransition({
          trackId: nextSong.id,
          index: step
        });

        // Continuous Invariant Checks at every 25th step and the final step
        if (step % 25 === 0 || step === 500) {
          const state = usePlayerStore.getState();
          // Invariant 1: currentSong matches the transitioned track
          expect(state.currentSong?.id).toBe(nextSong.id);
          // Invariant 2: queueIndex points to step
          expect(state.queueIndex).toBe(step);
          // Invariant 3: queue[queueIndex] aligns with currentSong
          expect(state.queue[state.queueIndex].id).toBe(state.currentSong?.id);
          // Invariant 4: isPlaying remains true throughout
          expect(state.isPlaying).toBe(true);
          // Invariant 5: Memory protection - playbackHistory is strictly bounded to <= 200 items
          expect(state.playbackHistory.length).toBeLessThanOrEqual(200);
          // Invariant 6: Buffer never starved (upcoming count never dropped to 0)
          const upcoming = state.queue.length - 1 - state.queueIndex;
          expect(upcoming).toBeGreaterThanOrEqual(1);
        }
      }

      const finalState = usePlayerStore.getState();
      expect(finalState.queueIndex).toBe(500);
      expect(finalState.playbackHistory).toHaveLength(200);
      // History capped at 200, most recent previous track must be step 499
      expect(finalState.playbackHistory[199]).toBe(finalState.queue[499].id);

      // Critical audio continuity invariant: stopNativePlayback was NEVER invoked
      expect(stopSpy).not.toHaveBeenCalled();
    });

    it('3.2 endurance under chaotic user actions: 500 iterations of random userQueue, skips, and clears', async () => {
      let flowId = 1000;
      vi.spyOn(auraFlowService, 'getNextTrack').mockImplementation(() => {
        flowId++;
        return createSong(`chaotic_flow_${flowId}`);
      });

      // LCG Pseudo-Random Number Generator with fixed seed 42 for 100% deterministic test execution
      let prngSeed = 42;
      function deterministicRandom() {
        prngSeed = (prngSeed * 1664525 + 1013904223) % 4294967296;
        return prngSeed / 4294967296;
      }

      const initialTracks = Array.from({ length: 15 }, (_, i) => createSong(`init_c_${i}`));
      usePlayerStore.setState({
        isAuraFlow: true,
        queue: initialTracks,
        queueIndex: 0,
        currentSong: initialTracks[0],
        userQueue: [],
        isPlaying: true,
        playbackHistory: []
      });

      let userQueuedCount = 0;
      let userQueueEndCount = 0;
      let manualSkipsCount = 0;
      let clearQueueCount = 0;
      let nativeTransitionsCount = 0;

      for (let cycle = 1; cycle <= 500; cycle++) {
        const rand = deterministicRandom();

        // 1. Chaotic user interaction
        if (rand < 0.12) {
          // User enqueues priority track
          userQueuedCount++;
          const uqSong = createSong(`uq_song_${userQueuedCount}`);
          usePlayerStore.getState().addToUserQueue(uqSong);
        } else if (rand >= 0.12 && rand < 0.20) {
          // User inserts track at queue end (before aura flow tracks)
          userQueueEndCount++;
          const endSong = createSong(`end_song_${userQueueEndCount}`);
          usePlayerStore.getState().addToQueueEnd(endSong);
        } else if (rand >= 0.20 && rand < 0.24) {
          // User taps skip button (nextSong)
          manualSkipsCount++;
          usePlayerStore.getState().nextSong();
        } else if (rand >= 0.24 && rand < 0.27) {
          // User clears the user queue
          clearQueueCount++;
          usePlayerStore.getState().clearQueue();
        }

        // 2. Buffer replenishment check
        const currentState = usePlayerStore.getState();
        const remaining = currentState.queue.length - 1 - currentState.queueIndex;
        if (remaining < 5) {
          dispatchNeedMoreTracks({
            remaining,
            totalCount: currentState.queue.length,
            currentIndex: currentState.queueIndex
          });
          await Promise.resolve();
        }

        // 3. Native ExoPlayer gapless track transition
        const stateNow = usePlayerStore.getState();
        if (stateNow.userQueue.length > 0) {
          // ExoPlayer transitions to head of userQueue
          const nextTarget = stateNow.userQueue[0];
          dispatchTrackTransition({ trackId: nextTarget.id, index: 0 });
          nativeTransitionsCount++;
        } else {
          // ExoPlayer transitions to next context queue track
          const nextIndex = stateNow.queueIndex + 1;
          if (nextIndex < stateNow.queue.length) {
            const nextTarget = stateNow.queue[nextIndex];
            dispatchTrackTransition({ trackId: nextTarget.id, index: nextIndex });
            nativeTransitionsCount++;
          }
        }

        // 4. Invariant checks
        const checkState = usePlayerStore.getState();
        expect(checkState.playbackHistory.length).toBeLessThanOrEqual(200);
        expect(checkState.currentSong).not.toBeNull();
        expect(checkState.isPlaying).toBe(true);
        expect(checkState.queueIndex).toBeGreaterThanOrEqual(0);
        expect(checkState.queueIndex).toBeLessThan(checkState.queue.length);
      }

      const finalState = usePlayerStore.getState();
      expect(userQueuedCount).toBeGreaterThan(40);
      expect(userQueueEndCount).toBeGreaterThan(25);
      expect(manualSkipsCount).toBeGreaterThan(15);
      expect(clearQueueCount).toBeGreaterThan(10);
      expect(nativeTransitionsCount).toBeGreaterThan(400);

      // Memory strictly preserved
      expect(finalState.playbackHistory.length).toBe(200);
      expect(finalState.isPlaying).toBe(true);
      expect(finalState.currentSong).toBeDefined();
    });

    it('3.3 continuous 500-track transition endurance in Shuffle mode with dynamic replenishment', async () => {
      let flowId = 5000;
      vi.spyOn(auraFlowService, 'getNextTrack').mockImplementation(() => {
        flowId++;
        return createSong(`shuf_end_${flowId}`);
      });

      const initialTracks = Array.from({ length: 12 }, (_, i) => createSong(`init_shuf_${i}`));
      // Initial shuffle order
      const initialOrder = [3, 7, 0, 11, 2, 8, 1, 5, 10, 4, 9, 6];

      usePlayerStore.setState({
        isAuraFlow: true,
        isShuffle: true,
        queue: initialTracks,
        queueIndex: 3,
        currentSong: initialTracks[3],
        shuffledQueueOrder: initialOrder,
        isPlaying: true,
        playbackHistory: []
      });

      for (let step = 1; step <= 500; step++) {
        const state = usePlayerStore.getState();
        const currentPos = state.shuffledQueueOrder.indexOf(state.queueIndex);
        const upcomingInShuffle = state.shuffledQueueOrder.length - 1 - currentPos;

        if (upcomingInShuffle < 5) {
          dispatchNeedMoreTracks({
            remaining: upcomingInShuffle,
            totalCount: state.queue.length,
            currentIndex: state.queueIndex
          });
          await Promise.resolve();
        }

        const refreshedState = usePlayerStore.getState();
        const refreshedPos = refreshedState.shuffledQueueOrder.indexOf(refreshedState.queueIndex);
        const nextOrderIdx = refreshedState.shuffledQueueOrder[refreshedPos + 1];
        const nextSong = refreshedState.queue[nextOrderIdx];

        expect(nextSong).toBeDefined();

        // Native ExoPlayer transition to next track in shuffled order
        dispatchTrackTransition({
          trackId: nextSong.id,
          index: nextOrderIdx
        });

        if (step % 50 === 0) {
          const s = usePlayerStore.getState();
          expect(s.currentSong?.id).toBe(nextSong.id);
          expect(s.shuffledQueueOrder.length).toBe(s.queue.length);
          expect(s.playbackHistory.length).toBeLessThanOrEqual(200);
        }
      }

      const finalState = usePlayerStore.getState();
      expect(finalState.shuffledQueueOrder.length).toBe(finalState.queue.length);
      expect(finalState.playbackHistory).toHaveLength(200);
      expect(finalState.isPlaying).toBe(true);
    });
  });
});

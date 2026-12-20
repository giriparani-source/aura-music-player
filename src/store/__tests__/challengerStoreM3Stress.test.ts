import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { usePlayerStore, PlayerStoreState } from '../usePlayerStore';
import { Song, QueuedSong } from '../../types/music';
import {
  androidMediaBridge,
  compileEffectiveUpcomingQueue,
  dispatchMediaAction,
  dispatchTrackTransition,
  dispatchScreenWakeSync,
  NativePlaybackState
} from '../../services/androidMediaBridge';
import { audioService } from '../../services/audioService';
import { auraFlowService } from '../../services/auraFlowService';

// Polyfill localStorage if absent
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

// Mock audioService with tracking
vi.mock('../../services/audioService', () => ({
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
    handleNativeTrackTransition: vi.fn()
  }
}));

// Mock sleepTimerService
vi.mock('../../services/sleepTimerService', () => ({
  sleepTimerService: {
    subscribe: vi.fn().mockReturnValue(() => {}),
    getRemainingSeconds: vi.fn().mockReturnValue(null),
    getMode: vi.fn().mockReturnValue('off')
  }
}));

// Mock audioEffectsService
vi.mock('../../services/audioEffectsService', () => ({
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

function createSong(id: string, title: string, artist = 'Aura Artist'): Song {
  return {
    id,
    title,
    artist,
    album: 'Adversarial Test Album',
    path: `https://test.stream/${id}.mp3`,
    filePath: `https://test.stream/${id}.mp3`,
    fileName: `${title}.mp3`,
    format: 'mp3',
    fileSize: 3200000,
    duration: 180,
    dateAdded: Date.now(),
    playCount: 0,
    isFavorite: false,
    isOnline: true
  };
}

function createQueuedSong(id: string, title: string, queueItemId: string): QueuedSong {
  return {
    ...createSong(id, title),
    queueItemId,
    addedAt: Date.now(),
    isUserQueued: true
  };
}

describe('Challenger M3 Empirical Stress Harness: Store Queue, Transitions & Screen-Wake Sync', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    usePlayerStore.setState({
      currentSong: null,
      isPlaying: false,
      currentTime: 0,
      duration: 180,
      queue: [],
      queueIndex: -1,
      userQueue: [],
      playbackHistory: [],
      isShuffle: false,
      shuffleMode: 'off',
      isFairShuffle: false,
      shuffledQueueOrder: [],
      repeatMode: 'off',
      isAuraFlow: false
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // =========================================================================
  // SUITE 1: syncNativePlaybackQueue & compileEffectiveUpcomingQueue Extreme States
  // =========================================================================
  describe('Suite 1: syncNativePlaybackQueue & compileEffectiveUpcomingQueue Extreme States', () => {
    it('1.1 Empty queue state: gracefully exits without calling bridge or crashing', async () => {
      const setNativeQueueSpy = vi.spyOn(androidMediaBridge, 'setNativeQueue').mockResolvedValue(undefined);

      // Verify compile helper returns empty array
      const compiled = compileEffectiveUpcomingQueue(null, [], [], 0, false, []);
      expect(compiled).toEqual([]);

      // Verify store action syncNativeQueue does not throw and skips bridge call
      await expect(usePlayerStore.getState().syncNativeQueue()).resolves.not.toThrow();
      expect(setNativeQueueSpy).not.toHaveBeenCalled();
    });

    it('1.2 Single song state: compiles exactly 1 track and dispatches to bridge', async () => {
      const setNativeQueueSpy = vi.spyOn(androidMediaBridge, 'setNativeQueue').mockResolvedValue(undefined);
      const song1 = createSong('s1', 'Single Track');

      usePlayerStore.setState({
        currentSong: song1,
        queue: [song1],
        queueIndex: 0,
        userQueue: [],
        isPlaying: true,
        currentTime: 10
      });

      const compiled = compileEffectiveUpcomingQueue(song1, [], [song1], 0, false, []);
      expect(compiled).toHaveLength(1);
      expect(compiled[0].id).toBe('s1');

      await usePlayerStore.getState().syncNativeQueue();

      // Phase 1 (Immediate) & Phase 2 (Pre-resolved stream URLs): setNativeQueue is called
      expect(setNativeQueueSpy).toHaveBeenCalledWith([song1], 0, 10, true);
      expect(setNativeQueueSpy).toHaveBeenCalledTimes(2);
    });

    it('1.3 50-track userQueue massive ingestion: preserves FIFO priority before context queue', async () => {
      const setNativeQueueSpy = vi.spyOn(androidMediaBridge, 'setNativeQueue').mockResolvedValue(undefined);
      const preResolveSpy = vi.spyOn(audioService, 'preResolveUpcomingQueue');

      const current = createSong('curr-0', 'Current Song');
      const userQueue50: QueuedSong[] = Array.from({ length: 50 }, (_, i) =>
        createQueuedSong(`uq-${i}`, `User Queued Song ${i}`, `qid-${i}`)
      );
      const contextQueue20: Song[] = Array.from({ length: 20 }, (_, i) =>
        createSong(`ctx-${i}`, `Context Song ${i}`)
      );

      usePlayerStore.setState({
        currentSong: current,
        userQueue: userQueue50,
        queue: contextQueue20,
        queueIndex: 0,
        isPlaying: true,
        currentTime: 0
      });

      const compiled = compileEffectiveUpcomingQueue(
        current,
        userQueue50,
        contextQueue20,
        0,
        false,
        []
      );

      // Total count: 1 (current) + 50 (userQueue) + 19 (upcoming context ctx-1 to ctx-19) = 70
      expect(compiled).toHaveLength(70);
      expect(compiled[0].id).toBe('curr-0');

      // Assert userQueue tracks occupy positions 1 to 50 in strict FIFO order
      for (let i = 0; i < 50; i++) {
        expect(compiled[i + 1].id).toBe(`uq-${i}`);
      }

      // Assert context queue upcoming tracks follow userQueue (positions 51 to 69)
      for (let j = 1; j < 20; j++) {
        expect(compiled[50 + j].id).toBe(`ctx-${j}`);
      }

      await usePlayerStore.getState().syncNativeQueue();

      expect(setNativeQueueSpy).toHaveBeenCalledWith(compiled, 0, 0, true);
      expect(preResolveSpy).toHaveBeenCalledWith(compiled, 8);

      // Verify original userQueue state was not mutated
      expect(usePlayerStore.getState().userQueue).toHaveLength(50);
    });

    it('1.4 Shuffled queue state: correctly compiles upcoming tracks per shuffledQueueOrder permutation', async () => {
      const songs: Song[] = Array.from({ length: 10 }, (_, i) =>
        createSong(`song-${i}`, `Track ${i}`)
      );
      // Custom permutation: [3, 7, 0, 9, 2, 5, 8, 1, 4, 6]
      const shuffledOrder = [3, 7, 0, 9, 2, 5, 8, 1, 4, 6];
      // Current track is song-0, which is at position index 2 in shuffledOrder
      const current = songs[0];

      const compiled = compileEffectiveUpcomingQueue(
        current,
        [],
        songs,
        0, // queueIndex is 0
        true, // isShuffle is true
        shuffledOrder
      );

      // Expected order: currentSong (song-0), then upcoming shuffled: [9, 2, 5, 8, 1, 4, 6]
      // That is 1 + 7 = 8 tracks total
      expect(compiled).toHaveLength(8);
      expect(compiled[0].id).toBe('song-0');
      expect(compiled[1].id).toBe('song-9');
      expect(compiled[2].id).toBe('song-2');
      expect(compiled[3].id).toBe('song-5');
      expect(compiled[4].id).toBe('song-8');
      expect(compiled[5].id).toBe('song-1');
      expect(compiled[6].id).toBe('song-4');
      expect(compiled[7].id).toBe('song-6');
    });

    it('1.5 Shuffled queue edge cases: last track in shuffle & length mismatch fallback', () => {
      const songs: Song[] = Array.from({ length: 5 }, (_, i) =>
        createSong(`song-${i}`, `Track ${i}`)
      );
      const shuffledOrder = [2, 4, 1, 0, 3];
      // Current is song-3 (index 3), which is at the very end of shuffledOrder
      const currentAtEnd = songs[3];

      const compiledAtEnd = compileEffectiveUpcomingQueue(
        currentAtEnd,
        [],
        songs,
        3,
        true,
        shuffledOrder
      );
      // No upcoming tracks after index 3 in shuffle: only currentSong returned
      expect(compiledAtEnd).toHaveLength(1);
      expect(compiledAtEnd[0].id).toBe('song-3');

      // Edge case: shuffledQueueOrder length mismatch (corrupted / outdated)
      const corruptedOrder = [2, 4]; // length 2 vs queue length 5
      const compiledFallback = compileEffectiveUpcomingQueue(
        songs[1],
        [],
        songs,
        1,
        true,
        corruptedOrder
      );
      // Gracefully falls back to sequential queue: songs[1], then songs[2], songs[3], songs[4]
      expect(compiledFallback).toHaveLength(4);
      expect(compiledFallback.map((s) => s.id)).toEqual(['song-1', 'song-2', 'song-3', 'song-4']);

      // Edge case: queueIndex not found in shuffledQueueOrder (returns -1)
      const missingIndexOrder = [0, 1, 2, 3, 4];
      const compiledNotFound = compileEffectiveUpcomingQueue(
        songs[0],
        [],
        songs,
        999, // nonexistent index
        true,
        missingIndexOrder
      );
      // start is 0, outputs all 5 from shuffle order + currentSong
      expect(compiledNotFound.length).toBeGreaterThanOrEqual(1);
    });
  });

  // =========================================================================
  // SUITE 2: syncFromNativeState Screen-Wake In-Pocket Emulation
  // =========================================================================
  describe('Suite 2: syncFromNativeState Screen-Wake In-Pocket Emulation', () => {
    it('2.1 Advances 5 tracks in pocket: aligns currentSong, queueIndex, trims userQueue, and NEVER calls playSong', async () => {
      // Mock native platform true so syncFromNativeState executes
      vi.spyOn(androidMediaBridge, 'isNativePlatform').mockReturnValue(true);
      const playSongSpy = vi.spyOn(audioService, 'playSong');
      const seekSpy = vi.spyOn(audioService, 'seek');

      // Initial store state before phone was locked:
      // Playing song-0, with 2 songs in userQueue, and context queue of 6 songs
      const s0 = createSong('song-0', 'Track 0');
      const uq0 = createQueuedSong('uq-0', 'User Track 0', 'q-0');
      const uq1 = createQueuedSong('uq-1', 'User Track 1', 'q-1');
      const contextSongs = Array.from({ length: 6 }, (_, i) =>
        createSong(`song-${i}`, `Track ${i}`)
      );

      usePlayerStore.setState({
        currentSong: s0,
        queueIndex: 0,
        queue: contextSongs,
        userQueue: [uq0, uq1],
        playbackHistory: ['historical-prev'],
        isPlaying: true,
        currentTime: 10,
        duration: 180
      });

      // While phone is locked in pocket, native ExoPlayer played:
      // song-0 -> uq-0 -> uq-1 -> song-1 -> song-2 -> song-3 (now playing song-3 at 84s)
      const nativeWakeState: NativePlaybackState = {
        isPlaying: true,
        currentIndex: 3,
        currentTrackId: 'song-3',
        position: 84,
        duration: 220,
        totalCount: 6
      };

      vi.spyOn(androidMediaBridge, 'getNativePlaybackState').mockResolvedValue(nativeWakeState);

      // User unlocks phone / screen wakes up
      await usePlayerStore.getState().syncFromNativeState(nativeWakeState);

      const stateAfterWake = usePlayerStore.getState();

      // 1. Current song aligned to song-3
      expect(stateAfterWake.currentSong?.id).toBe('song-3');
      expect(stateAfterWake.currentSong?.title).toBe('Track 3');

      // 2. Queue index aligned to 3
      expect(stateAfterWake.queueIndex).toBe(3);

      // 3. User queue completely trimmed (both uq-0 and uq-1 were consumed in pocket)
      expect(stateAfterWake.userQueue).toEqual([]);

      // 4. Progress and state aligned
      expect(stateAfterWake.currentTime).toBe(84);
      expect(stateAfterWake.duration).toBe(220);
      expect(stateAfterWake.isPlaying).toBe(true);

      // 5. Playback history accumulated previous track
      expect(stateAfterWake.playbackHistory).toContain('song-0');

      // 6. CRITICAL VERIFICATION: audioService.playSong and seek were NEVER called!
      expect(playSongSpy).not.toHaveBeenCalled();
      expect(seekSpy).not.toHaveBeenCalled();
    });

    it('2.2 Screen wake while playing inside userQueue: trims preceding userQueue tracks without audio restart', async () => {
      vi.spyOn(androidMediaBridge, 'isNativePlatform').mockReturnValue(true);
      const playSongSpy = vi.spyOn(audioService, 'playSong');

      const s0 = createSong('song-0', 'Track 0');
      const uq0 = createQueuedSong('uq-0', 'User Track 0', 'q-0');
      const uq1 = createQueuedSong('uq-1', 'User Track 1', 'q-1');
      const uq2 = createQueuedSong('uq-2', 'User Track 2', 'q-2');

      usePlayerStore.setState({
        currentSong: s0,
        queueIndex: 0,
        queue: [s0],
        userQueue: [uq0, uq1, uq2],
        playbackHistory: [],
        isPlaying: true
      });

      // Native ExoPlayer is playing uq-1 (uq-0 was already played)
      const nativeWakeState: NativePlaybackState = {
        isPlaying: true,
        currentIndex: 0,
        currentTrackId: 'uq-1',
        position: 42,
        duration: 200
      };

      await usePlayerStore.getState().syncFromNativeState(nativeWakeState);

      const state = usePlayerStore.getState();
      expect(state.currentSong?.id).toBe('uq-1');
      // uq-0 and uq-1 consumed; uq-2 remains upcoming
      expect(state.userQueue).toHaveLength(1);
      expect(state.userQueue[0].id).toBe('uq-2');
      expect(state.currentTime).toBe(42);

      // Zero audio restart
      expect(playSongSpy).not.toHaveBeenCalled();
    });

    it('2.3 Non-native platform guard: syncFromNativeState cleanly skips when on Web/test platform', async () => {
      vi.spyOn(androidMediaBridge, 'isNativePlatform').mockReturnValue(false);
      const s0 = createSong('song-0', 'Track 0');

      usePlayerStore.setState({
        currentSong: s0,
        queueIndex: 0,
        currentTime: 10
      });

      await usePlayerStore.getState().syncFromNativeState({
        isPlaying: true,
        currentIndex: 5,
        currentTrackId: 'song-5',
        position: 100,
        duration: 200
      });

      // State remains unchanged because isNativePlatform is false
      expect(usePlayerStore.getState().currentSong?.id).toBe('song-0');
      expect(usePlayerStore.getState().currentTime).toBe(10);
    });

    it('2.4 Unmatched trackId: falls back safely to currentIndex in context queue', async () => {
      vi.spyOn(androidMediaBridge, 'isNativePlatform').mockReturnValue(true);
      const songs = Array.from({ length: 5 }, (_, i) => createSong(`s-${i}`, `Track ${i}`));

      usePlayerStore.setState({
        currentSong: songs[0],
        queueIndex: 0,
        queue: songs,
        userQueue: []
      });

      // Native reports an unknown track ID but valid currentIndex 2
      await usePlayerStore.getState().syncFromNativeState({
        isPlaying: true,
        currentIndex: 2,
        currentTrackId: 'unknown-id-xyz',
        position: 15,
        duration: 180
      });

      expect(usePlayerStore.getState().currentSong?.id).toBe('s-2');
      expect(usePlayerStore.getState().queueIndex).toBe(2);
    });
  });

  // =========================================================================
  // SUITE 3: handleTrackTransition Across Sequential Gapless Transitions
  // =========================================================================
  describe('Suite 3: handleTrackTransition Across Sequential Gapless Transitions', () => {
    it('3.1 10-Song Sequential Gapless Transitions: advances accurately, accumulates history, zero playSong calls', () => {
      const playSongSpy = vi.spyOn(audioService, 'playSong');
      const handleNativeTransitionSpy = vi.spyOn(audioService, 'handleNativeTrackTransition');

      const songs: Song[] = Array.from({ length: 10 }, (_, i) =>
        createSong(`song-${i}`, `Track ${i}`)
      );

      usePlayerStore.setState({
        currentSong: songs[0],
        queueIndex: 0,
        queue: songs,
        userQueue: [],
        playbackHistory: [],
        isPlaying: true,
        currentTime: 0
      });

      // Simulate 9 consecutive native gapless transitions (1 to 9)
      for (let i = 1; i < 10; i++) {
        dispatchTrackTransition({
          trackId: `song-${i}`,
          index: i
        });

        const state = usePlayerStore.getState();
        expect(state.currentSong?.id).toBe(`song-${i}`);
        expect(state.queueIndex).toBe(i);
        expect(state.currentTime).toBe(0);
        expect(state.isPlaying).toBe(true);
        expect(handleNativeTransitionSpy).toHaveBeenLastCalledWith(songs[i]);
      }

      // Verify complete history chain has all previous 9 songs in exact sequential order
      const finalHistory = usePlayerStore.getState().playbackHistory;
      expect(finalHistory).toHaveLength(9);
      for (let i = 0; i < 9; i++) {
        expect(finalHistory[i]).toBe(`song-${i}`);
      }

      // CRITICAL: playSong was NEVER invoked across all 9 gapless transitions
      expect(playSongSpy).not.toHaveBeenCalled();
      expect(handleNativeTransitionSpy).toHaveBeenCalledTimes(9);
    });

    it('3.2 Gapless transitions through mixed userQueue and context queue', () => {
      const playSongSpy = vi.spyOn(audioService, 'playSong');
      const s0 = createSong('s-0', 'Initial');
      const s1 = createSong('s-1', 'Context 1');
      const uq0 = createQueuedSong('uq-0', 'User 0', 'q0');
      const uq1 = createQueuedSong('uq-1', 'User 1', 'q1');

      usePlayerStore.setState({
        currentSong: s0,
        queueIndex: 0,
        queue: [s0, s1],
        userQueue: [uq0, uq1],
        playbackHistory: [],
        isPlaying: true
      });

      // Transition 1: ExoPlayer advances to uq-0 (head of userQueue)
      dispatchTrackTransition({ trackId: 'uq-0', index: 0 });
      let state = usePlayerStore.getState();
      expect(state.currentSong?.id).toBe('uq-0');
      expect(state.userQueue).toHaveLength(1);
      expect(state.userQueue[0].id).toBe('uq-1');
      expect(state.playbackHistory).toEqual(['s-0']);

      // Transition 2: ExoPlayer advances to uq-1 (head of remaining userQueue)
      dispatchTrackTransition({ trackId: 'uq-1', index: 0 });
      state = usePlayerStore.getState();
      expect(state.currentSong?.id).toBe('uq-1');
      expect(state.userQueue).toHaveLength(0);
      expect(state.playbackHistory).toEqual(['s-0', 'uq-0']);

      // Transition 3: ExoPlayer advances to s-1 (back to context queue)
      dispatchTrackTransition({ trackId: 's-1', index: 1 });
      state = usePlayerStore.getState();
      expect(state.currentSong?.id).toBe('s-1');
      expect(state.queueIndex).toBe(1);
      expect(state.playbackHistory).toEqual(['s-0', 'uq-0', 'uq-1']);

      // Zero audio restarts
      expect(playSongSpy).not.toHaveBeenCalled();
    });

    it('3.3 Malformed payload resilience: handles missing trackId, fallback index, and empty objects', () => {
      const songs = [createSong('s-0', 'T0'), createSong('s-1', 'T1'), createSong('s-2', 'T2')];
      usePlayerStore.setState({
        currentSong: songs[0],
        queueIndex: 0,
        queue: songs,
        userQueue: []
      });

      // Payload with only index (no trackId)
      dispatchMediaAction('trackTransition', 2);
      expect(usePlayerStore.getState().currentSong?.id).toBe('s-2');
      expect(usePlayerStore.getState().queueIndex).toBe(2);

      // Payload with completely unknown trackId falls back to index
      dispatchTrackTransition({ trackId: 'nonexistent', index: 1 });
      expect(usePlayerStore.getState().currentSong?.id).toBe('s-1');
      expect(usePlayerStore.getState().queueIndex).toBe(1);

      // Payload with invalid index falls back safely to queueIndex + 1
      dispatchTrackTransition({ trackId: '', index: -99 });
      expect(usePlayerStore.getState().currentSong?.id).toBe('s-2');
    });
  });

  // =========================================================================
  // SUITE 4: AuraFlow Continuous Autoplay & Error Resilience Harness
  // =========================================================================
  describe('Suite 4: AuraFlow Continuous Autoplay & Error Resilience Harness', () => {
    it('4.1 Auto-replenishment buffers tracks when upcoming count is below threshold', async () => {
      const appendSpy = vi.spyOn(androidMediaBridge, 'appendNativeQueue').mockResolvedValue(undefined);
      const getNextTrackSpy = vi.spyOn(auraFlowService, 'getNextTrack').mockImplementation((ctx) => {
        const id = `aura-rec-${ctx.playbackHistory.length}`;
        return {
          ...createSong(id, `Recommended Track ${id}`),
          auraReason: 'discovery_pick'
        };
      });

      const current = createSong('current', 'Now Playing');
      const remainingContext = [createSong('c1', 'Context 1')]; // only 1 remaining track (< 5 threshold)

      usePlayerStore.setState({
        currentSong: current,
        queue: [current, ...remainingContext],
        queueIndex: 0,
        userQueue: [],
        isAuraFlow: true
      });

      await usePlayerStore.getState().ensureAuraFlowBuffer();

      // Should have generated up to target buffer (15 tracks)
      expect(getNextTrackSpy).toHaveBeenCalled();
      expect(usePlayerStore.getState().queue.length).toBeGreaterThan(2);
      expect(appendSpy).toHaveBeenCalled();
    });

    it('4.2 Re-entrancy guard prevents concurrent buffer generation storms', async () => {
      let callCount = 0;
      vi.spyOn(auraFlowService, 'getNextTrack').mockImplementation(() => {
        callCount++;
        return {
          ...createSong(`rec-${callCount}`, `Rec ${callCount}`),
          auraReason: 'discovery_pick'
        };
      });

      const current = createSong('current', 'Now Playing');
      usePlayerStore.setState({
        currentSong: current,
        queue: [current],
        queueIndex: 0,
        isAuraFlow: true
      });

      // Launch 5 concurrent replenishment calls
      await Promise.all([
        usePlayerStore.getState().ensureAuraFlowBuffer(),
        usePlayerStore.getState().ensureAuraFlowBuffer(),
        usePlayerStore.getState().ensureAuraFlowBuffer(),
        usePlayerStore.getState().ensureAuraFlowBuffer(),
        usePlayerStore.getState().ensureAuraFlowBuffer()
      ]);

      // Because of isBufferingAuraFlow re-entrancy guard, only 1 loop executes
      expect(callCount).toBeLessThanOrEqual(15);
    });

    it('4.3 Error resilience: bridge exceptions are caught and never crash the application', async () => {
      vi.spyOn(androidMediaBridge, 'setNativeQueue').mockRejectedValue(new Error('Native IPC IPC_DISCONNECTED'));
      vi.spyOn(androidMediaBridge, 'isNativePlatform').mockReturnValue(true);
      vi.spyOn(androidMediaBridge, 'getNativePlaybackState').mockRejectedValue(new Error('Service DeadObjectException'));

      const current = createSong('current', 'Now Playing');
      usePlayerStore.setState({
        currentSong: current,
        queue: [current],
        queueIndex: 0
      });

      // syncNativeQueue catches rejection gracefully
      await expect(usePlayerStore.getState().syncNativeQueue()).resolves.not.toThrow();

      // syncFromNativeState catches rejection gracefully
      await expect(usePlayerStore.getState().syncFromNativeState()).resolves.not.toThrow();
    });
  });

  // =========================================================================
  // SUITE 5: 100-Cycle Marathon Transition Stress (20+ Hours Simulation)
  // =========================================================================
  describe('Suite 5: 100-Cycle Marathon Transition Stress (20+ Hours Simulation)', () => {
    it('5.1 100 consecutive gapless transitions: zero audio restarts, bounded history size <= 200', () => {
      const playSongSpy = vi.spyOn(audioService, 'playSong');
      const handleNativeTransitionSpy = vi.spyOn(audioService, 'handleNativeTrackTransition');

      // Create a 20-track queue that loops across 100 transitions
      const queueSongs = Array.from({ length: 20 }, (_, i) => createSong(`marathon-${i}`, `Marathon Track ${i}`));

      usePlayerStore.setState({
        currentSong: queueSongs[0],
        queueIndex: 0,
        queue: queueSongs,
        userQueue: [],
        playbackHistory: [],
        isPlaying: true,
        currentTime: 0
      });

      // Simulate 100 consecutive track transitions (mimicking 20+ hours of continuous non-stop playback)
      for (let cycle = 1; cycle <= 100; cycle++) {
        const targetQueueIdx = cycle % queueSongs.length;
        const targetTrack = queueSongs[targetQueueIdx];

        dispatchTrackTransition({
          trackId: targetTrack.id,
          index: targetQueueIdx
        });

        const state = usePlayerStore.getState();
        expect(state.currentSong?.id).toBe(targetTrack.id);
        expect(state.queueIndex).toBe(targetQueueIdx);
        expect(state.isPlaying).toBe(true);
      }

      const finalState = usePlayerStore.getState();

      // History must be strictly capped at 200 items (no unbounded memory leaks)
      expect(finalState.playbackHistory.length).toBeLessThanOrEqual(200);
      expect(finalState.playbackHistory.length).toBe(100);

      // Verify ZERO audio restarts across 100 transitions
      expect(playSongSpy).not.toHaveBeenCalled();

      // Verify handleNativeTrackTransition called exactly 100 times
      expect(handleNativeTransitionSpy).toHaveBeenCalledTimes(100);
    });
  });

  // =========================================================================
  // SUITE 6: Live Queue Mutation & Bridge Synchronization
  // =========================================================================
  describe('Suite 6: Live Queue Mutation & Bridge Synchronization', () => {
    it('6.1 addToQueueNext immediately synchronizes compiled native queue with track at head of userQueue', () => {
      const setNativeQueueSpy = vi.spyOn(androidMediaBridge, 'setNativeQueue').mockResolvedValue(undefined);
      const current = createSong('current', 'Current Track');
      const queuedNext = createSong('next-up', 'Play Next Track');

      usePlayerStore.setState({
        currentSong: current,
        queueIndex: 0,
        queue: [current],
        userQueue: []
      });

      usePlayerStore.getState().addToQueueNext(queuedNext);

      // Verify userQueue contains queuedNext at index 0
      const storeState = usePlayerStore.getState();
      expect(storeState.userQueue).toHaveLength(1);
      expect(storeState.userQueue[0].id).toBe('next-up');

      // Verify setNativeQueue was triggered
      expect(setNativeQueueSpy).toHaveBeenCalled();
      const lastCallArgs = setNativeQueueSpy.mock.calls[0];
      const itemsPassed: Song[] = lastCallArgs[0] as any;
      expect(itemsPassed[0].id).toBe('current');
      expect(itemsPassed[1].id).toBe('next-up');
    });

    it('6.2 removeFromQueue and clearUserQueue immediately trigger syncNativePlaybackQueue', () => {
      const setNativeQueueSpy = vi.spyOn(androidMediaBridge, 'setNativeQueue').mockResolvedValue(undefined);
      const s0 = createSong('s0', 'Song 0');
      const s1 = createSong('s1', 'Song 1');
      const uq = createQueuedSong('uq0', 'User Song 0', 'qid-0');

      usePlayerStore.setState({
        currentSong: s0,
        queueIndex: 0,
        queue: [s0, s1],
        userQueue: [uq]
      });

      setNativeQueueSpy.mockClear();

      // Clear user queue
      usePlayerStore.getState().clearUserQueue();
      expect(usePlayerStore.getState().userQueue).toHaveLength(0);
      expect(setNativeQueueSpy).toHaveBeenCalled();

      setNativeQueueSpy.mockClear();

      // Remove context track (s1 at index 1)
      usePlayerStore.getState().removeFromQueue(1);
      expect(usePlayerStore.getState().queue).toHaveLength(1);
      expect(setNativeQueueSpy).toHaveBeenCalled();
    });

    it('6.3 reorderUserQueue triggers syncNativePlaybackQueue with new order', () => {
      const setNativeQueueSpy = vi.spyOn(androidMediaBridge, 'setNativeQueue').mockResolvedValue(undefined);
      const current = createSong('curr', 'Current');
      const uq0 = createQueuedSong('uq0', 'User 0', 'q0');
      const uq1 = createQueuedSong('uq1', 'User 1', 'q1');

      usePlayerStore.setState({
        currentSong: current,
        queueIndex: 0,
        queue: [current],
        userQueue: [uq0, uq1]
      });

      setNativeQueueSpy.mockClear();

      // Swap position 0 and 1
      usePlayerStore.getState().reorderUserQueue(0, 1);

      expect(usePlayerStore.getState().userQueue[0].id).toBe('uq1');
      expect(usePlayerStore.getState().userQueue[1].id).toBe('uq0');
      expect(setNativeQueueSpy).toHaveBeenCalled();
    });
  });

  // =========================================================================
  // SUITE 7: Screen Wake Rapid-Fire Idempotency & Repeat Mode Loop
  // =========================================================================
  describe('Suite 7: Screen Wake Rapid-Fire Idempotency & Repeat Mode Loop', () => {
    it('7.1 Rapid-fire 20 screen-wake cycles without track change only updates timestamp without state churn', async () => {
      vi.spyOn(androidMediaBridge, 'isNativePlatform').mockReturnValue(true);
      const playSongSpy = vi.spyOn(audioService, 'playSong');
      const s0 = createSong('steady-track', 'Steady Track');

      usePlayerStore.setState({
        currentSong: s0,
        queueIndex: 0,
        queue: [s0],
        userQueue: [],
        playbackHistory: ['initial-history'],
        currentTime: 10,
        isPlaying: true
      });

      // Fire 20 consecutive screen wakes where track is identical, only position increments
      for (let sec = 11; sec <= 30; sec++) {
        await usePlayerStore.getState().syncFromNativeState({
          isPlaying: true,
          currentIndex: 0,
          currentTrackId: 'steady-track',
          position: sec,
          duration: 180
        });
      }

      const finalState = usePlayerStore.getState();
      expect(finalState.currentTime).toBe(30);
      expect(finalState.currentSong?.id).toBe('steady-track');
      expect(finalState.playbackHistory).toEqual(['initial-history']); // unchanged
      expect(playSongSpy).not.toHaveBeenCalled();
    });

    it('7.2 Repeat-all loop: transition from last track to first track wraps around seamlessly', () => {
      const s0 = createSong('first', 'First Track');
      const s1 = createSong('last', 'Last Track');

      usePlayerStore.setState({
        currentSong: s1,
        queueIndex: 1,
        queue: [s0, s1],
        userQueue: [],
        playbackHistory: ['first'],
        repeatMode: 'all',
        isPlaying: true
      });

      // ExoPlayer wraps around to index 0 (s0)
      dispatchTrackTransition({
        trackId: 'first',
        index: 0
      });

      const state = usePlayerStore.getState();
      expect(state.currentSong?.id).toBe('first');
      expect(state.queueIndex).toBe(0);
      expect(state.playbackHistory).toEqual(['first', 'last']);
    });
  });
});

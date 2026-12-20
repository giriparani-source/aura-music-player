import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { usePlayerStore } from '../usePlayerStore';
import { useLibraryStore } from '../useLibraryStore';
import { Song, QueuedSong } from '../../types/music';
import { androidMediaBridge, dispatchMediaAction } from '../../services/androidMediaBridge';
import { audioService } from '../../services/audioService';
import { auraFlowService, FlowContext } from '../../services/auraFlowService';

// Polyfill localStorage
if (typeof globalThis.localStorage === 'undefined') {
  const store = new Map<string, string>();
  globalThis.localStorage = {
    getItem: (key: string) => store.get(key) || null,
    setItem: (key: string, value: string) => store.set(key, String(value)),
    removeItem: (key: string) => store.delete(key),
    clear: () => store.clear(),
    key: (index: number) => Array.from(store.keys())[index] || null,
    length: 0
  } as Storage;
}

// Mock audioService
vi.mock('../../services/audioService', () => {
  return {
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
      isUsingNativePlayer: false,
      preResolveUpcomingQueue: vi.fn().mockImplementation((songs: Song[]) => Promise.resolve(songs)),
      handleNativeTrackTransition: vi.fn()
    }
  };
});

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

function createSong(id: string, title: string, isOnline = true, artist = 'Aura Artist'): Song {
  return {
    id,
    title,
    artist,
    album: 'Challenger Album',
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

describe('Challenger M3 Empirical Verification: AuraFlow Buffering & Queue Mutations', () => {
  let appendNativeSpy: any;
  let setNativeSpy: any;
  let getNextTrackSpy: any;

  beforeEach(() => {
    vi.clearAllMocks();
    appendNativeSpy = vi.spyOn(androidMediaBridge, 'appendNativeQueue');
    setNativeSpy = vi.spyOn(androidMediaBridge, 'setNativeQueue');
    getNextTrackSpy = vi.spyOn(auraFlowService, 'getNextTrack');

    useLibraryStore.setState({
      songs: Array.from({ length: 50 }, (_, i) => createSong(`lib_${i}`, `Library Track ${i}`)),
      downloadedSongIds: new Set(),
      isOnline: true
    });

    usePlayerStore.setState({
      currentSong: null,
      isPlaying: false,
      currentTime: 0,
      duration: 200,
      queue: [],
      queueIndex: -1,
      userQueue: [],
      isShuffle: false,
      shuffleMode: 'off',
      isFairShuffle: false,
      shuffledQueueOrder: [],
      repeatMode: 'off',
      isAuraFlow: false,
      playbackHistory: []
    });
  });

  afterEach(() => {
    appendNativeSpy.mockRestore();
    setNativeSpy.mockRestore();
    getNextTrackSpy.mockRestore();
  });

  describe('1. Challenge ensureAuraFlowBuffer: Replenishment & Concurrency', () => {
    it('replenishes buffer up to 15 tracks when upcomingCount < 5 in sequential mode', async () => {
      let candidateCounter = 0;
      getNextTrackSpy.mockImplementation((context: FlowContext) => {
        candidateCounter++;
        return createSong(`gen_${candidateCounter}`, `Flow Track ${candidateCounter}`);
      });

      const initialSongs = Array.from({ length: 6 }, (_, i) => createSong(`init_${i}`, `Initial ${i}`));
      usePlayerStore.setState({
        currentSong: initialSongs[2],
        queue: initialSongs,
        queueIndex: 2, // upcomingCount = 6 - 1 - 2 = 3 (< 5 threshold)
        isPlaying: true,
        isAuraFlow: true
      });

      // Trigger buffer replenishment
      await usePlayerStore.getState().ensureAuraFlowBuffer();

      const state = usePlayerStore.getState();
      const upcomingCount = state.queue.length - 1 - state.queueIndex;

      // Target buffer is 15. Since upcoming was 3, countNeeded = 15 - 3 = 12.
      expect(upcomingCount).toBe(15);
      expect(state.queue.length).toBe(6 + 12);
      expect(candidateCounter).toBe(12);

      // Verify all 12 generated tracks have isAuraFlow flag
      const newlyAdded = state.queue.slice(6);
      expect(newlyAdded.length).toBe(12);
      newlyAdded.forEach((song) => {
        expect(song.isAuraFlow).toBe(true);
      });

      // Verify appendNativeQueue was called with the generated tracks
      expect(appendNativeSpy).toHaveBeenCalledTimes(1);
      expect(appendNativeSpy).toHaveBeenCalledWith(newlyAdded);

      // Audio playback must NOT be interrupted or restarted
      expect(audioService.playSong).not.toHaveBeenCalled();
      expect(audioService.pause).not.toHaveBeenCalled();
    });

    it('does not replenish when upcomingCount >= 5', async () => {
      getNextTrackSpy.mockImplementation(() =>
        createSong('extra', 'Extra')
      );

      const initialSongs = Array.from({ length: 10 }, (_, i) => createSong(`s_${i}`, `Song ${i}`));
      usePlayerStore.setState({
        currentSong: initialSongs[1],
        queue: initialSongs,
        queueIndex: 1, // upcomingCount = 10 - 1 - 1 = 8 (>= 5)
        isPlaying: true,
        isAuraFlow: true
      });

      await usePlayerStore.getState().ensureAuraFlowBuffer();

      const state = usePlayerStore.getState();
      expect(state.queue.length).toBe(10);
      expect(getNextTrackSpy).not.toHaveBeenCalled();
      expect(appendNativeSpy).not.toHaveBeenCalled();
    });

    it('does not replenish when isAuraFlow is false', async () => {
      getNextTrackSpy.mockImplementation(() =>
        createSong('extra', 'Extra')
      );

      const initialSongs = Array.from({ length: 3 }, (_, i) => createSong(`s_${i}`, `Song ${i}`));
      usePlayerStore.setState({
        currentSong: initialSongs[2],
        queue: initialSongs,
        queueIndex: 2, // upcomingCount = 0
        isPlaying: true,
        isAuraFlow: false // AuraFlow is OFF
      });

      await usePlayerStore.getState().ensureAuraFlowBuffer();

      const state = usePlayerStore.getState();
      expect(state.queue.length).toBe(3);
      expect(getNextTrackSpy).not.toHaveBeenCalled();
    });

    it('does not replenish when playing local offline storage track', async () => {
      getNextTrackSpy.mockImplementation(() =>
        createSong('extra', 'Extra')
      );

      const localSong = createSong('local_1', 'Local Song', false); // isOnline = false, file://
      usePlayerStore.setState({
        currentSong: localSong,
        queue: [localSong],
        queueIndex: 0,
        isPlaying: true,
        isAuraFlow: true
      });

      await usePlayerStore.getState().ensureAuraFlowBuffer();

      const state = usePlayerStore.getState();
      expect(state.queue.length).toBe(1);
      expect(getNextTrackSpy).not.toHaveBeenCalled();
    });

    it('replenishes buffer in shuffle mode and synchronizes shuffledQueueOrder', async () => {
      let counter = 0;
      getNextTrackSpy.mockImplementation(() => {
        counter++;
        return createSong(`shuffle_gen_${counter}`, `Shuffle Gen ${counter}`);
      });

      const initialSongs = Array.from({ length: 6 }, (_, i) => createSong(`init_${i}`, `Init ${i}`));
      // Shuffled order: index 0, 1, 2, 3, 4, 5
      const shuffleOrder = [3, 0, 4, 1, 5, 2];
      usePlayerStore.setState({
        currentSong: initialSongs[1],
        queue: initialSongs,
        queueIndex: 1, // in shuffleOrder: index of 1 is pos 3. Upcoming in shuffle = 6 - 1 - 3 = 2 (< 5)
        isShuffle: true,
        shuffledQueueOrder: shuffleOrder,
        isPlaying: true,
        isAuraFlow: true
      });

      await usePlayerStore.getState().ensureAuraFlowBuffer();

      const state = usePlayerStore.getState();
      // countNeeded = 15 - 2 = 13
      expect(counter).toBe(13);
      expect(state.queue.length).toBe(6 + 13);
      expect(state.shuffledQueueOrder?.length).toBe(6 + 13);

      // Verify the new indices appended to shuffledQueueOrder match the new queue indices [6, 7, ..., 18]
      const appendedIndices = state.shuffledQueueOrder!.slice(6);
      expect(appendedIndices).toEqual(Array.from({ length: 13 }, (_, i) => 6 + i));
    });

    it('locks against 10 concurrent needMoreTracks events preventing duplicate generation and race conditions', async () => {
      let candidateCount = 0;
      const seenIds = new Set<string>();

      getNextTrackSpy.mockImplementation(() => {
        candidateCount++;
        const id = `race_gen_${candidateCount}`;
        seenIds.add(id);
        return createSong(id, `Track ${candidateCount}`);
      });

      const initialSongs = Array.from({ length: 4 }, (_, i) => createSong(`init_${i}`, `Initial ${i}`));
      usePlayerStore.setState({
        currentSong: initialSongs[2],
        queue: initialSongs,
        queueIndex: 2, // upcomingCount = 4 - 1 - 2 = 1 (< 5)
        isPlaying: true,
        isAuraFlow: true
      });

      // Fire 10 concurrent ensureAuraFlowBuffer calls simultaneously
      const promises = Array.from({ length: 10 }, () =>
        usePlayerStore.getState().ensureAuraFlowBuffer()
      );
      await Promise.all(promises);

      const state = usePlayerStore.getState();
      const upcomingCount = state.queue.length - 1 - state.queueIndex;

      // Target buffer is 15. Initial upcoming was 1, so exactly 14 tracks should have been generated.
      expect(upcomingCount).toBe(15);
      expect(state.queue.length).toBe(4 + 14);
      expect(candidateCount).toBe(14); // Exactly 14 generated, NOT 10 * 14 = 140!

      // Verify no duplicate track IDs exist in the queue
      const queueIds = state.queue.map((s) => s.id);
      const uniqueIds = new Set(queueIds);
      expect(uniqueIds.size).toBe(queueIds.length);

      // Verify appendNativeQueue was called exactly once for the batch
      expect(appendNativeSpy).toHaveBeenCalledTimes(1);
    });

    it('passes cumulative in-flight context so recommendations never pick duplicate tracks in a single batch', async () => {
      const recordedContexts: FlowContext[] = [];

      getNextTrackSpy.mockImplementation((ctx: FlowContext) => {
        recordedContexts.push({ ...ctx, playbackHistory: [...ctx.playbackHistory] });
        const nextIdx = recordedContexts.length;
        return createSong(`cumulative_${nextIdx}`, `Cumulative ${nextIdx}`);
      });

      const initialSong = createSong('initial_1', 'Initial Track');
      usePlayerStore.setState({
        currentSong: initialSong,
        queue: [initialSong],
        queueIndex: 0, // upcomingCount = 0
        isPlaying: true,
        isAuraFlow: true,
        playbackHistory: ['past_song_1', 'past_song_2']
      });

      await usePlayerStore.getState().ensureAuraFlowBuffer();

      expect(recordedContexts.length).toBe(15);

      // First call receives original playbackHistory
      expect(recordedContexts[0].playbackHistory).toEqual(['past_song_1', 'past_song_2']);
      expect(recordedContexts[0].currentSong?.id).toBe('initial_1');

      // Second call receives cumulative playbackHistory including cumulative_1
      expect(recordedContexts[1].playbackHistory).toEqual(['past_song_1', 'past_song_2', 'cumulative_1']);
      expect(recordedContexts[1].currentSong?.id).toBe('cumulative_1');

      // Fifth call receives cumulative_1..cumulative_4
      expect(recordedContexts[4].playbackHistory).toEqual([
        'past_song_1',
        'past_song_2',
        'cumulative_1',
        'cumulative_2',
        'cumulative_3',
        'cumulative_4'
      ]);
      expect(recordedContexts[4].currentSong?.id).toBe('cumulative_4');
    });

    it('gracefully handles auraFlowService returning null (catalog exhausted)', async () => {
      let callCount = 0;
      getNextTrackSpy.mockImplementation(() => {
        callCount++;
        if (callCount <= 3) {
          return createSong(`part_${callCount}`, `Partial ${callCount}`);
        }
        return null; // Catalog exhausted
      });

      const initialSong = createSong('seed', 'Seed Song');
      usePlayerStore.setState({
        currentSong: initialSong,
        queue: [initialSong],
        queueIndex: 0,
        isPlaying: true,
        isAuraFlow: true
      });

      await usePlayerStore.getState().ensureAuraFlowBuffer();

      const state = usePlayerStore.getState();
      expect(state.queue.length).toBe(4); // seed + 3 partial tracks
      expect(appendNativeSpy).toHaveBeenCalledTimes(1);
    });

    it('rapidly advances tracks via nextSong() until buffer drops < 5, automatically triggering replenishment back to 15', async () => {
      let flowTrackCounter = 0;
      getNextTrackSpy.mockImplementation(() => {
        flowTrackCounter++;
        return createSong(`flow_${flowTrackCounter}`, `Flow ${flowTrackCounter}`);
      });

      // Start with exactly 10 tracks, currently at index 0 (upcomingCount = 9)
      const songs = Array.from({ length: 10 }, (_, i) => createSong(`init_${i}`, `Initial ${i}`));
      usePlayerStore.setState({
        currentSong: songs[0],
        queue: songs,
        queueIndex: 0,
        isPlaying: true,
        isAuraFlow: true
      });

      // Advance 4 tracks: index becomes 4. Upcoming = 10 - 1 - 4 = 5. (threshold not reached yet)
      for (let i = 0; i < 4; i++) {
        usePlayerStore.getState().nextSong();
      }
      expect(usePlayerStore.getState().queueIndex).toBe(4);
      expect(usePlayerStore.getState().queue.length - 1 - 4).toBe(5);
      expect(flowTrackCounter).toBe(0); // Not triggered yet

      // Advance 1 more track: index becomes 5. Upcoming = 10 - 1 - 5 = 4 (< 5 threshold!)
      usePlayerStore.getState().nextSong();

      // In usePlayerStore.ts line 1138, setTimeout(() => ensureAuraFlowBuffer(), 100) is used on nextSong()
      // Or we can invoke ensureAuraFlowBuffer directly if needed or advance timers
      await usePlayerStore.getState().ensureAuraFlowBuffer();

      const state = usePlayerStore.getState();
      const upcomingCount = state.queue.length - 1 - state.queueIndex;

      // Restored back to target 15 upcoming tracks
      expect(upcomingCount).toBe(15);
      expect(flowTrackCounter).toBe(11); // 15 - 4 = 11 tracks generated
    });

    it('handles 10 concurrent needMoreTracks actions fired through dispatchMediaAction', async () => {
      let flowCounter = 0;
      getNextTrackSpy.mockImplementation(() => {
        flowCounter++;
        return createSong(`action_flow_${flowCounter}`, `Action Flow ${flowCounter}`);
      });

      const initialSongs = Array.from({ length: 5 }, (_, i) => createSong(`init_${i}`, `Initial ${i}`));
      usePlayerStore.setState({
        currentSong: initialSongs[3],
        queue: initialSongs,
        queueIndex: 3, // upcomingCount = 5 - 1 - 3 = 1 (< 5)
        isPlaying: true,
        isAuraFlow: true
      });

      // Dispatch 10 needMoreTracks actions rapidly
      for (let i = 0; i < 10; i++) {
        dispatchMediaAction('needMoreTracks');
      }

      // Allow any microtasks to resolve
      await new Promise((resolve) => setTimeout(resolve, 50));

      const state = usePlayerStore.getState();
      const upcomingCount = state.queue.length - 1 - state.queueIndex;

      expect(upcomingCount).toBe(15);
      expect(flowCounter).toBe(14); // 15 - 1 = 14 tracks generated once, no duplicates
      expect(appendNativeSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('2. Challenge Queue Mutations During Active Native Playback', () => {
    it('adding to user queue updates effective queue immediately without interrupting audio', () => {
      const current = createSong('current_playing', 'Currently Playing');
      const upcoming1 = createSong('ctx_1', 'Context Upcoming 1');
      const upcoming2 = createSong('ctx_2', 'Context Upcoming 2');

      usePlayerStore.setState({
        currentSong: current,
        queue: [current, upcoming1, upcoming2],
        queueIndex: 0,
        userQueue: [],
        isPlaying: true,
        currentTime: 75.5
      });

      setNativeSpy.mockClear();
      vi.mocked(audioService.playSong).mockClear();
      vi.mocked(audioService.pause).mockClear();

      const userSongA = createSong('user_a', 'User Song A');
      const userSongB = createSong('user_b', 'User Song B');

      // Action 1: Add to end of user queue
      usePlayerStore.getState().addToUserQueue(userSongA);

      expect(usePlayerStore.getState().userQueue.length).toBe(1);
      expect(usePlayerStore.getState().userQueue[0].id).toBe('user_a');
      expect(usePlayerStore.getState().userQueue[0].isUserQueued).toBe(true);

      // Verify setNativeQueue was called with compiled order: [current, userSongA, ctx_1, ctx_2]
      expect(setNativeSpy).toHaveBeenCalledTimes(1);
      const passedSongs1 = setNativeSpy.mock.calls[0][0] as Song[];
      expect(passedSongs1.map((s) => s.id)).toEqual(['current_playing', 'user_a', 'ctx_1', 'ctx_2']);

      // Action 2: Add next in user queue (higher priority than userSongA)
      usePlayerStore.getState().addToQueueNext(userSongB);

      expect(usePlayerStore.getState().userQueue.map((s) => s.id)).toEqual(['user_b', 'user_a']);
      expect(setNativeSpy).toHaveBeenCalledTimes(2);
      const passedSongs2 = setNativeSpy.mock.calls[1][0] as Song[];
      expect(passedSongs2.map((s) => s.id)).toEqual(['current_playing', 'user_b', 'user_a', 'ctx_1', 'ctx_2']);

      // Audio state invariants:
      expect(audioService.playSong).not.toHaveBeenCalled();
      expect(audioService.pause).not.toHaveBeenCalled();
      expect(usePlayerStore.getState().isPlaying).toBe(true);
      expect(usePlayerStore.getState().currentTime).toBe(75.5);
    });

    it('drag-and-drop reordering userQueue updates native playlist without interrupting audio', () => {
      const current = createSong('playing_track', 'Playing');
      const uq1 = createSong('uq_1', 'User Queue 1');
      const uq2 = createSong('uq_2', 'User Queue 2');
      const uq3 = createSong('uq_3', 'User Queue 3');

      usePlayerStore.setState({
        currentSong: current,
        queue: [current],
        queueIndex: 0,
        userQueue: [uq1, uq2, uq3] as QueuedSong[],
        isPlaying: true,
        currentTime: 42
      });

      setNativeSpy.mockClear();
      vi.mocked(audioService.playSong).mockClear();
      vi.mocked(audioService.pause).mockClear();

      // Drag uq_1 (index 0) to index 2: new order [uq_2, uq_3, uq_1]
      usePlayerStore.getState().reorderUserQueue(0, 2);

      const state = usePlayerStore.getState();
      expect(state.userQueue.map((s) => s.id)).toEqual(['uq_2', 'uq_3', 'uq_1']);

      // Verify setNativeQueue pushed updated order
      expect(setNativeSpy).toHaveBeenCalledTimes(1);
      const passedSongs = setNativeSpy.mock.calls[0][0] as Song[];
      expect(passedSongs.map((s) => s.id)).toEqual(['playing_track', 'uq_2', 'uq_3', 'uq_1']);

      // Audio must remain playing at position 42
      expect(audioService.playSong).not.toHaveBeenCalled();
      expect(audioService.pause).not.toHaveBeenCalled();
      expect(state.isPlaying).toBe(true);
      expect(state.currentTime).toBe(42);
    });

    it('drag-and-drop reordering context queue updates native playlist without interrupting audio', () => {
      const s0 = createSong('s0', 'Song 0');
      const s1 = createSong('s1', 'Song 1');
      const s2 = createSong('s2', 'Song 2');
      const s3 = createSong('s3', 'Song 3');

      usePlayerStore.setState({
        currentSong: s0,
        queue: [s0, s1, s2, s3],
        queueIndex: 0,
        userQueue: [],
        isPlaying: true,
        currentTime: 100
      });

      setNativeSpy.mockClear();
      vi.mocked(audioService.playSong).mockClear();
      vi.mocked(audioService.pause).mockClear();

      // Upcoming in context: s1 (offset 0), s2 (offset 1), s3 (offset 2)
      // Reorder context offset 0 (s1) to offset 2: new order [s0, s2, s3, s1]
      usePlayerStore.getState().reorderContextQueue(0, 2);

      const state = usePlayerStore.getState();
      expect(state.queue.map((s) => s.id)).toEqual(['s0', 's2', 's3', 's1']);

      // Verify native queue update
      expect(setNativeSpy).toHaveBeenCalledTimes(1);
      const passedSongs = setNativeSpy.mock.calls[0][0] as Song[];
      expect(passedSongs.map((s) => s.id)).toEqual(['s0', 's2', 's3', 's1']);

      // Audio must NOT be interrupted
      expect(audioService.playSong).not.toHaveBeenCalled();
      expect(audioService.pause).not.toHaveBeenCalled();
      expect(state.isPlaying).toBe(true);
      expect(state.currentTime).toBe(100);
    });

    it('cross-section drag-and-drop moveQueueItem propagates to native queue without audio interruption', () => {
      const current = createSong('curr', 'Current');
      const uq1 = createSong('uq1', 'User 1');
      const ctx1 = createSong('ctx1', 'Context 1');
      const ctx2 = createSong('ctx2', 'Context 2');

      usePlayerStore.setState({
        currentSong: current,
        queue: [current, ctx1, ctx2],
        queueIndex: 0,
        userQueue: [uq1] as QueuedSong[],
        isPlaying: true,
        currentTime: 12
      });

      setNativeSpy.mockClear();
      vi.mocked(audioService.playSong).mockClear();
      vi.mocked(audioService.pause).mockClear();

      // Move context item (offset 0 = ctx1) into user queue at index 0
      usePlayerStore.getState().moveQueueItem(
        { droppableId: 'context-queue', index: 0 },
        { droppableId: 'user-queue', index: 0 }
      );

      const state = usePlayerStore.getState();
      expect(state.userQueue.map((s) => s.id)).toEqual(['ctx1', 'uq1']);
      expect(state.queue.map((s) => s.id)).toEqual(['curr', 'ctx2']);

      // Native queue order: [curr, ctx1, uq1, ctx2]
      expect(setNativeSpy).toHaveBeenCalled();
      const passedSongs = setNativeSpy.mock.calls[setNativeSpy.mock.calls.length - 1][0] as Song[];
      expect(passedSongs.map((s) => s.id)).toEqual(['curr', 'ctx1', 'uq1', 'ctx2']);

      expect(audioService.playSong).not.toHaveBeenCalled();
      expect(audioService.pause).not.toHaveBeenCalled();
    });

    it('clearing user queue updates native playlist without interrupting audio', () => {
      const current = createSong('active_song', 'Active Song');
      const uq1 = createSong('u1', 'User 1');
      const uq2 = createSong('u2', 'User 2');
      const ctx1 = createSong('c1', 'Context 1');

      usePlayerStore.setState({
        currentSong: current,
        queue: [current, ctx1],
        queueIndex: 0,
        userQueue: [uq1, uq2] as QueuedSong[],
        isPlaying: true,
        currentTime: 50
      });

      setNativeSpy.mockClear();
      vi.mocked(audioService.playSong).mockClear();
      vi.mocked(audioService.pause).mockClear();

      // Clear user queue
      usePlayerStore.getState().clearUserQueue();

      const state = usePlayerStore.getState();
      expect(state.userQueue).toEqual([]);

      // Verify setNativeQueue now only has current and context tracks: [active_song, c1]
      expect(setNativeSpy).toHaveBeenCalledTimes(1);
      const passedSongs = setNativeSpy.mock.calls[0][0] as Song[];
      expect(passedSongs.map((s) => s.id)).toEqual(['active_song', 'c1']);

      // Audio must NOT pause or restart
      expect(audioService.playSong).not.toHaveBeenCalled();
      expect(audioService.pause).not.toHaveBeenCalled();
      expect(state.isPlaying).toBe(true);
      expect(state.currentSong?.id).toBe('active_song');
      expect(state.currentTime).toBe(50);
    });

    it('clearQueue action clears userQueue and syncs native queue while audio continues playing', () => {
      const current = createSong('song_now', 'Song Now');
      const uq = createSong('user_x', 'User X');
      const ctx = createSong('ctx_x', 'Context X');

      usePlayerStore.setState({
        currentSong: current,
        queue: [current, ctx],
        queueIndex: 0,
        userQueue: [uq] as QueuedSong[],
        isPlaying: true,
        currentTime: 88
      });

      setNativeSpy.mockClear();
      vi.mocked(audioService.playSong).mockClear();
      vi.mocked(audioService.pause).mockClear();

      // Clear queue
      usePlayerStore.getState().clearQueue();

      const state = usePlayerStore.getState();
      expect(state.userQueue).toEqual([]);
      expect(setNativeSpy).toHaveBeenCalledTimes(1);
      const passedSongs = setNativeSpy.mock.calls[0][0] as Song[];
      expect(passedSongs.map((s) => s.id)).toEqual(['song_now', 'ctx_x']);

      expect(audioService.playSong).not.toHaveBeenCalled();
      expect(audioService.pause).not.toHaveBeenCalled();
      expect(state.isPlaying).toBe(true);
      expect(state.currentTime).toBe(88);
    });

    it('addToQueueEnd, removeFromUserQueue, and removeFromQueue for upcoming track propagate without audio disruption', () => {
      const current = createSong('c_play', 'Current Playing');
      const uqItem: QueuedSong = {
        ...createSong('uq_item', 'User Queue Item'),
        queueItemId: 'item_123',
        addedAt: Date.now(),
        isUserQueued: true
      };
      const upcomingA = createSong('ctx_a', 'Upcoming A');
      const upcomingB = createSong('ctx_b', 'Upcoming B');

      usePlayerStore.setState({
        currentSong: current,
        queue: [current, upcomingA, upcomingB],
        queueIndex: 0,
        userQueue: [uqItem],
        isPlaying: true,
        currentTime: 105
      });

      setNativeSpy.mockClear();
      vi.mocked(audioService.playSong).mockClear();
      vi.mocked(audioService.pause).mockClear();

      // 1. removeFromUserQueue
      usePlayerStore.getState().removeFromUserQueue('item_123');
      expect(usePlayerStore.getState().userQueue).toHaveLength(0);
      expect(setNativeSpy).toHaveBeenCalledTimes(1);
      expect((setNativeSpy.mock.calls[0][0] as Song[]).map((s) => s.id)).toEqual(['c_play', 'ctx_a', 'ctx_b']);
      expect(audioService.playSong).not.toHaveBeenCalled();
      expect(audioService.pause).not.toHaveBeenCalled();

      // 2. addToQueueEnd
      const endSong = createSong('end_song', 'End Song');
      usePlayerStore.getState().addToQueueEnd(endSong);
      expect(usePlayerStore.getState().queue.map((s) => s.id)).toEqual(['c_play', 'ctx_a', 'ctx_b', 'end_song']);
      expect(setNativeSpy).toHaveBeenCalledTimes(2);
      expect(audioService.playSong).not.toHaveBeenCalled();
      expect(audioService.pause).not.toHaveBeenCalled();

      // 3. removeFromQueue for an upcoming track (index 1 = ctx_a)
      usePlayerStore.getState().removeFromQueue(1);
      expect(usePlayerStore.getState().queue.map((s) => s.id)).toEqual(['c_play', 'ctx_b', 'end_song']);
      expect(usePlayerStore.getState().currentSong?.id).toBe('c_play');
      expect(setNativeSpy).toHaveBeenCalledTimes(3);
      expect(audioService.playSong).not.toHaveBeenCalled();
      expect(audioService.pause).not.toHaveBeenCalled();
      expect(usePlayerStore.getState().isPlaying).toBe(true);
      expect(usePlayerStore.getState().currentTime).toBe(105);
    });

    it('invalid reorderUserQueue parameters are safe no-ops and do not crash or corrupt queue', () => {
      const uq1 = createSong('u1', 'User 1');
      const uq2 = createSong('u2', 'User 2');

      usePlayerStore.setState({
        userQueue: [uq1, uq2] as QueuedSong[]
      });

      setNativeSpy.mockClear();

      // Out of bounds sourceIndex
      usePlayerStore.getState().reorderUserQueue(-1, 1);
      usePlayerStore.getState().reorderUserQueue(10, 1);

      // Out of bounds destinationIndex
      usePlayerStore.getState().reorderUserQueue(0, -5);
      usePlayerStore.getState().reorderUserQueue(0, 99);

      // Same source and destination
      usePlayerStore.getState().reorderUserQueue(0, 0);

      const state = usePlayerStore.getState();
      expect(state.userQueue.map((s) => s.id)).toEqual(['u1', 'u2']);
      expect(setNativeSpy).not.toHaveBeenCalled();
    });
  });
});

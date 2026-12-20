import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  androidMediaBridge,
  compileEffectiveUpcomingQueue,
  NativeQueueTrack,
  NativePlaybackState
} from '../androidMediaBridge';
import { Song } from '../../types/music';
import { Capacitor, registerPlugin } from '@capacitor/core';

// Shared mock implementation for AuraMedia plugin via vi.hoisted
const { mockAuraMedia } = vi.hoisted(() => {
  const mockAuraMedia = {
    playNativeTrack: vi.fn().mockResolvedValue(undefined),
    pauseNative: vi.fn().mockResolvedValue(undefined),
    resumeNative: vi.fn().mockResolvedValue(undefined),
    seekNative: vi.fn().mockResolvedValue(undefined),
    stopNative: vi.fn().mockResolvedValue(undefined),
    isOfflineTrackSaved: vi.fn().mockResolvedValue({ saved: false, filePath: '', uri: '' }),
    getOfflineServerPort: vi.fn().mockResolvedValue({ port: 28753 }),
    updateTrack: vi.fn().mockResolvedValue(undefined),
    updatePlaybackState: vi.fn().mockResolvedValue(undefined),
    stopService: vi.fn().mockResolvedValue(undefined),
    minimizeApp: vi.fn().mockResolvedValue(undefined),
    scanDeviceAudio: vi.fn().mockResolvedValue({ total: 0, tracks: [] }),
    setNativeQueue: vi.fn().mockResolvedValue({ success: true, count: 0 }),
    appendNativeQueue: vi.fn().mockResolvedValue({ appendedCount: 0 }),
    getNativePlaybackState: vi.fn().mockResolvedValue({
      isPlaying: true,
      currentIndex: 0,
      currentTrackId: 'test_song_1',
      position: 10.5,
      duration: 200,
      totalCount: 3
    }),
    requestBatteryOptimizationExemption: vi.fn().mockResolvedValue({ isIgnored: true, isIgnoring: true }),
    requestIgnoreBatteryOptimizations: vi.fn().mockResolvedValue({ isIgnored: true, isIgnoring: true }),
    isBatteryOptimizationIgnored: vi.fn().mockResolvedValue({ isIgnored: true, isIgnoring: true }),
    addListener: vi.fn(),
    removeListener: vi.fn(),
  };
  return { mockAuraMedia };
});

vi.mock('@capacitor/core', () => {
  return {
    Capacitor: {
      isNativePlatform: vi.fn().mockReturnValue(false),
      convertFileSrc: vi.fn((path: string) => `https://localhost/_capacitor_file_${path}`),
    },
    registerPlugin: vi.fn().mockReturnValue(mockAuraMedia),
  };
});

// Helper generator for mock songs
function createTestSong(id: string, overrides: Partial<Song> = {}): Song {
  return {
    id,
    title: `Title ${id}`,
    artist: `Artist ${id}`,
    album: `Album ${id}`,
    duration: 180,
    filePath: `https://example.com/audio/${id}.mp3`,
    path: `https://example.com/audio/${id}.mp3`,
    artwork: `https://example.com/art/${id}.jpg`,
    coverArt: `https://example.com/art/${id}.jpg`,
    isDownloaded: false,
    ...overrides
  } as unknown as Song;
}

describe('Challenger Suite: Milestone 2 TypeScript Bridge Verification', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (Capacitor.isNativePlatform as any).mockReturnValue(false);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // =========================================================================
  // REQUIREMENT 1: compileEffectiveUpcomingQueue Edge Cases
  // =========================================================================
  describe('1. compileEffectiveUpcomingQueue Edge Cases & Robustness', () => {
    it('1.1 handles completely empty state and undefined parameters gracefully', () => {
      // All null/empty
      const emptyResult = compileEffectiveUpcomingQueue(null, [], [], 0, false, []);
      expect(emptyResult).toEqual([]);

      // Default arguments omitted
      const defaultResult = compileEffectiveUpcomingQueue(null);
      expect(defaultResult).toEqual([]);

      // Undefined inputs handled safely
      const undefResult = compileEffectiveUpcomingQueue(
        null,
        undefined as any,
        undefined as any,
        0,
        false,
        undefined as any
      );
      expect(undefResult).toEqual([]);
    });

    it('1.2 handles single song queues correctly across varying currentSong states', () => {
      const s1 = createTestSong('song_1');

      // Single song playing, empty context queue
      const resOnlyCurrent = compileEffectiveUpcomingQueue(s1, [], [], 0, false, []);
      expect(resOnlyCurrent).toEqual([s1]);

      // Single song playing, context queue contains only that same song at index 0
      // Upcoming context queue starts at index + 1 (1 >= 1), so context adds nothing
      const resSameInQueue = compileEffectiveUpcomingQueue(s1, [], [s1], 0, false, []);
      expect(resSameInQueue).toEqual([s1]);

      // Single song in context queue, currentSong is null, queueIndex = 0
      // Next upcoming starts at queueIndex + 1 = 1, so empty result
      const resNullCurrentIdx0 = compileEffectiveUpcomingQueue(null, [], [s1], 0, false, []);
      expect(resNullCurrentIdx0).toEqual([]);

      // Single song in context queue, currentSong is null, queueIndex = -1 (not yet started)
      // Next upcoming starts at Math.max(0, -1 + 1) = 0, so song_1 is included
      const resNullCurrentIdxNeg1 = compileEffectiveUpcomingQueue(null, [], [s1], -1, false, []);
      expect(resNullCurrentIdxNeg1).toEqual([s1]);
    });

    it('1.3 enforces strict queue prioritization: currentSong -> userQueue (FIFO) -> context upcoming', () => {
      const current = createTestSong('current');
      const u1 = createTestSong('user_1');
      const u2 = createTestSong('user_2');
      const c1 = createTestSong('context_1');
      const c2 = createTestSong('context_2');
      const c3 = createTestSong('context_3');

      const queue = [c1, c2, c3];
      // currently playing context_1 (queueIndex = 0)
      const result = compileEffectiveUpcomingQueue(current, [u1, u2], queue, 0, false, []);

      expect(result.map(s => s.id)).toEqual([
        'current',
        'user_1',
        'user_2',
        'context_2',
        'context_3'
      ]);
    });

    it('1.4 falls back safely to sequential order when shuffle order length mismatches queue length', () => {
      const s0 = createTestSong('s0');
      const s1 = createTestSong('s1');
      const s2 = createTestSong('s2');
      const queue = [s0, s1, s2];

      // Mismatch: shuffledQueueOrder has only 2 items instead of 3
      const corruptedShuffleOrder = [2, 0];
      const result = compileEffectiveUpcomingQueue(s0, [], queue, 0, true, corruptedShuffleOrder);

      // Must cleanly fallback to sequential context queue: starting at queueIndex + 1 = 1 -> [s1, s2]
      expect(result.map(s => s.id)).toEqual(['s0', 's1', 's2']);

      // Mismatch: shuffledQueueOrder is empty array while isShuffle is true
      const emptyShuffleResult = compileEffectiveUpcomingQueue(s0, [], queue, 0, true, []);
      expect(emptyShuffleResult.map(s => s.id)).toEqual(['s0', 's1', 's2']);
    });

    it('1.5 respects valid shuffledQueueOrder and extracts upcoming tracks according to shuffle permutation', () => {
      const s0 = createTestSong('s0');
      const s1 = createTestSong('s1');
      const s2 = createTestSong('s2');
      const s3 = createTestSong('s3');
      const queue = [s0, s1, s2, s3];

      // Shuffled order: [3, 1, 0, 2]
      const shuffledQueueOrder = [3, 1, 0, 2];

      // Playing s1 (which has queueIndex 1, located at position 1 in shuffled order)
      // Upcoming in shuffle sequence should be indices 0 (s0) and 2 (s2)
      const result = compileEffectiveUpcomingQueue(s1, [], queue, 1, true, shuffledQueueOrder);

      expect(result.map(s => s.id)).toEqual(['s1', 's0', 's2']);
    });

    it('1.6 handles out-of-range and negative queueIndex values gracefully', () => {
      const s0 = createTestSong('s0');
      const s1 = createTestSong('s1');
      const queue = [s0, s1];

      // queueIndex far beyond queue length (index 99) in sequential mode
      const resultOutOfRangeSeq = compileEffectiveUpcomingQueue(s0, [], queue, 99, false, []);
      expect(resultOutOfRangeSeq.map(s => s.id)).toEqual(['s0']);

      // queueIndex far beyond queue length in shuffle mode
      const resultOutOfRangeShuffle = compileEffectiveUpcomingQueue(s0, [], queue, 99, true, [1, 0]);
      // indexOf(99) is -1, start becomes 0, adds [s1, s0]
      expect(resultOutOfRangeShuffle.map(s => s.id)).toEqual(['s0', 's1', 's0']);

      // queueIndex negative (-5)
      const resultNegativeIdx = compileEffectiveUpcomingQueue(s0, [], queue, -5, false, []);
      // start = Math.max(0, -5 + 1) = 0 -> adds all tracks [s0, s1]
      expect(resultNegativeIdx.map(s => s.id)).toEqual(['s0', 's0', 's1']);
    });

    it('1.7 survives sparse or null elements in queue array without throwing or injecting undefined', () => {
      const s0 = createTestSong('s0');
      const s2 = createTestSong('s2');
      const sparseQueue = [s0, null as any, s2, undefined as any];

      const result = compileEffectiveUpcomingQueue(s0, [], sparseQueue, 0, false, []);

      // Index 1 (null) and index 3 (undefined) must be filtered out
      expect(result.map(s => s.id)).toEqual(['s0', 's2']);
    });

    it('1.8 documents asymmetry: userQueue pushes falsy/null elements directly while context queue filters them', () => {
      const current = createTestSong('current');
      const validContext = createTestSong('context_valid');

      // userQueue containing null
      const corruptedUserQueue = [null as any];
      const corruptedContextQueue = [null as any, validContext];

      const result = compileEffectiveUpcomingQueue(current, corruptedUserQueue, corruptedContextQueue, -1);

      // Context queue correctly filters out null, but userQueue pushed null directly!
      expect(result).toContain(null);
      expect(result.length).toBe(3); // [current, null, context_valid]
    });

    it('1.9 documents composite failure: compileEffectiveUpcomingQueue with corrupted userQueue causes setNativeQueue to throw', async () => {
      const current = createTestSong('current');
      const corruptedUserQueue = [null as any];
      const queue = [createTestSong('c1')];

      const compiled = compileEffectiveUpcomingQueue(current, corruptedUserQueue, queue, 0);

      // Passing compiled queue with null into setNativeQueue crashes
      await expect(androidMediaBridge.setNativeQueue(compiled)).rejects.toThrow(TypeError);
    });
  });

  // =========================================================================
  // REQUIREMENT 2: setNativeQueue & appendNativeQueue Edge Cases
  // =========================================================================
  describe('2. setNativeQueue & appendNativeQueue Robustness & Edge Cases', () => {
    it('2.1 handles empty array of songs safely without invoking native plugin or throwing', async () => {
      (Capacitor.isNativePlatform as any).mockReturnValue(true);

      await androidMediaBridge.setNativeQueue([]);
      expect(mockAuraMedia.setNativeQueue).not.toHaveBeenCalled();

      await androidMediaBridge.appendNativeQueue([]);
      expect(mockAuraMedia.appendNativeQueue).not.toHaveBeenCalled();
    });

    it('2.2 filters out songs missing all URI variants (filePath, contentUri, path)', async () => {
      (Capacitor.isNativePlatform as any).mockReturnValue(true);

      const songValid = createTestSong('valid_1', { filePath: 'https://cdn.aura/valid.mp3' });
      const songNoUri = createTestSong('no_uri', { filePath: '', path: '', artwork: 'art.jpg' });
      (songNoUri as any).contentUri = '';

      await androidMediaBridge.setNativeQueue([songValid, songNoUri]);

      expect(mockAuraMedia.setNativeQueue).toHaveBeenCalledTimes(1);
      const callArg = mockAuraMedia.setNativeQueue.mock.calls[0][0];
      expect(callArg.items).toHaveLength(1);
      expect(callArg.items[0].id).toBe('valid_1');
      expect(callArg.items[0].uri).toBe('https://cdn.aura/valid.mp3');
    });

    it('2.2b documents vulnerability: null/undefined elements inside songs array cause TypeError due to unguarded map', async () => {
      (Capacitor.isNativePlatform as any).mockReturnValue(true);

      const songValid = createTestSong('valid_null_test', { filePath: 'https://cdn.aura/valid.mp3' });

      // When null is present in songs array, unguarded songs.map((s) => s.id) throws TypeError
      await expect(
        androidMediaBridge.setNativeQueue([null as any, songValid])
      ).rejects.toThrow(TypeError);

      await expect(
        androidMediaBridge.appendNativeQueue([undefined as any, songValid])
      ).rejects.toThrow(TypeError);
    });

    it('2.3 returns cleanly when ALL songs lack valid URIs', async () => {
      (Capacitor.isNativePlatform as any).mockReturnValue(true);

      const invalid1 = createTestSong('inv1', { filePath: '', path: '' });
      const invalid2 = createTestSong('inv2', { filePath: undefined as any, path: undefined as any });

      await androidMediaBridge.setNativeQueue([invalid1, invalid2]);
      expect(mockAuraMedia.setNativeQueue).not.toHaveBeenCalled();

      await androidMediaBridge.appendNativeQueue([invalid1, invalid2]);
      expect(mockAuraMedia.appendNativeQueue).not.toHaveBeenCalled();
    });

    it('2.4 safely defaults missing metadata (title, artist, album, artwork, duration)', async () => {
      (Capacitor.isNativePlatform as any).mockReturnValue(true);

      const bareSong = {
        id: 'bare_track',
        filePath: 'https://cdn.aura/bare.mp3',
        // missing title, artist, album, artwork, duration
      } as unknown as Song;

      await androidMediaBridge.setNativeQueue([bareSong]);

      expect(mockAuraMedia.setNativeQueue).toHaveBeenCalledTimes(1);
      const item: NativeQueueTrack = mockAuraMedia.setNativeQueue.mock.calls[0][0].items[0];

      expect(item.id).toBe('bare_track');
      expect(item.title).toBe('Unknown Title');
      expect(item.artist).toBe('Aura Music');
      expect(item.album).toBe('Aura Collection');
      expect(item.artwork).toBe('');
      expect(item.duration).toBe(0);
      expect(item.uri).toBe('https://cdn.aura/bare.mp3');
    });

    it('2.5 handles "Not set" artist and album strings by substituting clean defaults', async () => {
      (Capacitor.isNativePlatform as any).mockReturnValue(true);

      const notSetSong = createTestSong('not_set_track', {
        artist: 'Not set',
        album: 'Not set',
        filePath: 'https://cdn.aura/test.mp3'
      });

      await androidMediaBridge.setNativeQueue([notSetSong]);

      const item: NativeQueueTrack = mockAuraMedia.setNativeQueue.mock.calls[0][0].items[0];
      expect(item.artist).toBe('Aura Music');
      expect(item.album).toBe('Aura Collection');
    });

    it('2.6 supports alternative URI sources: contentUri and path', async () => {
      (Capacitor.isNativePlatform as any).mockReturnValue(true);

      const contentUriSong = {
        id: 'content_uri_track',
        title: 'Android Content URI',
        contentUri: 'content://media/external/audio/media/1234',
        filePath: '',
      } as unknown as Song;

      const pathSong = {
        id: 'path_track',
        title: 'Filesystem Path Song',
        path: '/storage/emulated/0/Music/song.flac',
        filePath: '',
      } as unknown as Song;

      await androidMediaBridge.setNativeQueue([contentUriSong, pathSong]);

      const items = mockAuraMedia.setNativeQueue.mock.calls[0][0].items;
      expect(items).toHaveLength(2);
      expect(items[0].uri).toBe('content://media/external/audio/media/1234');
      expect(items[1].uri).toBe('/storage/emulated/0/Music/song.flac');
    });

    it('2.7 clamps startIndex within safe boundaries [0, items.length - 1]', async () => {
      (Capacitor.isNativePlatform as any).mockReturnValue(true);

      const songs = [createTestSong('s1'), createTestSong('s2'), createTestSong('s3')];

      // Out of bounds: startIndex = 99 -> clamped to 2 (items.length - 1)
      await androidMediaBridge.setNativeQueue(songs, 99);
      expect(mockAuraMedia.setNativeQueue).toHaveBeenLastCalledWith(
        expect.objectContaining({ startIndex: 2 })
      );

      // Negative index: startIndex = -10 -> clamped to 0
      await androidMediaBridge.setNativeQueue(songs, -10);
      expect(mockAuraMedia.setNativeQueue).toHaveBeenLastCalledWith(
        expect.objectContaining({ startIndex: 0 })
      );
    });

    it('2.8 non-native fallback: holds queue in memory, appends, and updates state cleanly', async () => {
      (Capacitor.isNativePlatform as any).mockReturnValue(false);

      const song1 = createTestSong('fallback_1', { duration: 150 });
      const song2 = createTestSong('fallback_2', { duration: 220 });
      const song3 = createTestSong('fallback_3', { duration: 300 });

      // 1. Initial queue set on non-native platform
      await androidMediaBridge.setNativeQueue([song1, song2], 0, 15, true);

      // Native plugin must NOT be called
      expect(mockAuraMedia.setNativeQueue).not.toHaveBeenCalled();

      // Read state from non-native fallback
      let state = await androidMediaBridge.getNativePlaybackState();
      expect(state).toEqual({
        isPlaying: true,
        currentIndex: 0,
        currentTrackId: 'fallback_1',
        position: 15,
        duration: 150,
        totalCount: 2
      });

      // 2. Append additional songs
      await androidMediaBridge.appendNativeQueue([song3]);
      expect(mockAuraMedia.appendNativeQueue).not.toHaveBeenCalled();

      state = await androidMediaBridge.getNativePlaybackState();
      expect(state?.totalCount).toBe(3);
      expect(state?.currentIndex).toBe(0); // remains on track 0

      // 3. Dispatch track transition in fallback mode
      androidMediaBridge.dispatchTrackTransition({
        trackId: 'fallback_2',
        index: 1,
        totalCount: 3
      });

      state = await androidMediaBridge.getNativePlaybackState();
      expect(state?.currentIndex).toBe(1);
      expect(state?.currentTrackId).toBe('fallback_2');
      expect(state?.duration).toBe(220);

      // 4. Test transport controls in non-native fallback mode
      await androidMediaBridge.pauseNative();
      state = await androidMediaBridge.getNativePlaybackState();
      expect(state?.isPlaying).toBe(false);

      await androidMediaBridge.resumeNative();
      state = await androidMediaBridge.getNativePlaybackState();
      expect(state?.isPlaying).toBe(true);

      await androidMediaBridge.seekNative(75);
      state = await androidMediaBridge.getNativePlaybackState();
      expect(state?.position).toBe(75);

      await androidMediaBridge.stopNative();
      state = await androidMediaBridge.getNativePlaybackState();
      expect(state?.isPlaying).toBe(false);
      expect(state?.position).toBe(0);
    });

    it('2.9 documents startIndex NaN propagation: Math.min/max with NaN evaluates to NaN in safeIndex', async () => {
      (Capacitor.isNativePlatform as any).mockReturnValue(false);
      const song1 = createTestSong('s1');

      await androidMediaBridge.setNativeQueue([song1], NaN);

      const state = await androidMediaBridge.getNativePlaybackState();
      expect(Number.isNaN(state?.currentIndex)).toBe(true);
    });
  });

  // =========================================================================
  // REQUIREMENT 3: getNativePlaybackState Safe Return & Defensiveness
  // =========================================================================
  describe('3. getNativePlaybackState Non-Native & Native Safe Defaults', () => {
    it('3.1 returns safe default state when no queue has been set on non-native platform', async () => {
      (Capacitor.isNativePlatform as any).mockReturnValue(false);

      // Reset fallback by setting single track then stopping
      const defaultState = await androidMediaBridge.getNativePlaybackState();
      expect(defaultState).toBeDefined();
      expect(typeof defaultState?.isPlaying).toBe('boolean');
      expect(typeof defaultState?.currentIndex).toBe('number');
      expect(typeof defaultState?.currentTrackId).toBe('string');
      expect(typeof defaultState?.position).toBe('number');
      expect(typeof defaultState?.duration).toBe('number');
      expect(typeof defaultState?.totalCount).toBe('number');
    });

    it('3.2 handles out-of-range fallbackCurrentIndex gracefully without throwing', async () => {
      (Capacitor.isNativePlatform as any).mockReturnValue(false);

      // Transition to out-of-range index
      androidMediaBridge.dispatchTrackTransition({
        trackId: 'non_existent',
        index: 9999
      });

      const state = await androidMediaBridge.getNativePlaybackState();
      expect(state?.currentIndex).toBe(9999);
      expect(state?.currentTrackId).toBe('');
      expect(state?.duration).toBe(0);
    });

    it('3.3 queries native plugin and maps all typed properties when on native platform', async () => {
      (Capacitor.isNativePlatform as any).mockReturnValue(true);

      mockAuraMedia.getNativePlaybackState.mockResolvedValueOnce({
        isPlaying: true,
        currentIndex: 4,
        currentTrackId: 'native_active_track',
        position: 42.8,
        duration: 310.0,
        totalCount: 15
      });

      const state = await androidMediaBridge.getNativePlaybackState();
      expect(state).toEqual({
        isPlaying: true,
        currentIndex: 4,
        currentTrackId: 'native_active_track',
        position: 42.8,
        duration: 310.0,
        totalCount: 15
      });
    });

    it('3.4 defaults missing or partial fields from native plugin response safely', async () => {
      (Capacitor.isNativePlatform as any).mockReturnValue(true);

      // Native returns partial object with missing properties
      mockAuraMedia.getNativePlaybackState.mockResolvedValueOnce({
        isPlaying: 1, // truthy number instead of boolean
        currentTrackId: 'partial_track',
        // currentIndex, position, duration, totalCount omitted
      });

      const state = await androidMediaBridge.getNativePlaybackState();
      expect(state).toEqual({
        isPlaying: true,
        currentIndex: 0,
        currentTrackId: 'partial_track',
        position: 0,
        duration: 0,
        totalCount: 0
      });
    });

    it('3.5 catches native plugin rejection and returns safe default state without crashing', async () => {
      (Capacitor.isNativePlatform as any).mockReturnValue(true);

      mockAuraMedia.getNativePlaybackState.mockRejectedValueOnce(
        new Error('Synthetic native Binder transaction failure')
      );

      const state = await androidMediaBridge.getNativePlaybackState();
      expect(state).toEqual({
        isPlaying: false,
        currentIndex: 0,
        currentTrackId: '',
        position: 0,
        duration: 0,
        totalCount: 0
      });
    });
  });

  // =========================================================================
  // REQUIREMENT 4: Event Subscriptions & Battery Optimization APIs
  // =========================================================================
  describe('4. Bridge Event Hooks & Battery Optimization Exemption', () => {
    it('4.1 manages onTrackTransition listener lifecycle correctly', () => {
      const callback = vi.fn();
      const unsubscribe = androidMediaBridge.onTrackTransition(callback);

      androidMediaBridge.dispatchTrackTransition({
        trackId: 'trans_1',
        index: 2,
        totalCount: 5,
        reason: 1,
        position: 0
      });

      expect(callback).toHaveBeenCalledWith(
        expect.objectContaining({
          trackId: 'trans_1',
          index: 2,
          totalCount: 5,
          reason: 1,
          position: 0
        })
      );

      unsubscribe();
      androidMediaBridge.dispatchTrackTransition({
        trackId: 'trans_2',
        index: 3
      });

      expect(callback).toHaveBeenCalledTimes(1);
    });

    it('4.2 manages onNeedMoreTracks listener lifecycle and provides defaults for missing fields', () => {
      const callback = vi.fn();
      const unsubscribe = androidMediaBridge.onNeedMoreTracks(callback);

      androidMediaBridge.dispatchNeedMoreTracks({
        remaining: 3,
        totalCount: 10,
        currentIndex: 7
      });

      expect(callback).toHaveBeenCalledWith({
        remaining: 3,
        totalCount: 10,
        currentIndex: 7,
        queueLength: 10
      });

      // Dispatch with minimal payload
      androidMediaBridge.dispatchNeedMoreTracks({
        remaining: 2
      });

      expect(callback).toHaveBeenLastCalledWith({
        remaining: 2,
        totalCount: 2,
        currentIndex: 0,
        queueLength: 2
      });

      unsubscribe();
    });

    it('4.3 manages onScreenWakeSync listener lifecycle correctly', () => {
      const callback = vi.fn();
      const unsubscribe = androidMediaBridge.onScreenWakeSync(callback);

      const testState: NativePlaybackState = {
        isPlaying: true,
        currentIndex: 3,
        currentTrackId: 'wake_sync_track',
        position: 120,
        duration: 240,
        totalCount: 8
      };

      androidMediaBridge.dispatchScreenWakeSync(testState);
      expect(callback).toHaveBeenCalledWith(testState);

      unsubscribe();
      androidMediaBridge.dispatchScreenWakeSync(testState);
      expect(callback).toHaveBeenCalledTimes(1);
    });

    it('4.4 handles battery optimization exemption requests on both native and non-native platforms', async () => {
      // Non-native platform: returns false for request, true for isIgnored
      (Capacitor.isNativePlatform as any).mockReturnValue(false);
      const reqNonNative = await androidMediaBridge.requestBatteryOptimizationExemption();
      expect(reqNonNative).toBe(false);

      const isIgnoredNonNative = await androidMediaBridge.isBatteryOptimizationIgnored();
      expect(isIgnoredNonNative).toBe(true);

      // Native platform: invokes AuraMedia plugin
      (Capacitor.isNativePlatform as any).mockReturnValue(true);
      const reqNative = await androidMediaBridge.requestBatteryOptimizationExemption();
      expect(reqNative).toBe(true);
      expect(mockAuraMedia.requestBatteryOptimizationExemption).toHaveBeenCalled();

      const isIgnoredNative = await androidMediaBridge.isBatteryOptimizationIgnored();
      expect(isIgnoredNative).toBe(true);
      expect(mockAuraMedia.isBatteryOptimizationIgnored).toHaveBeenCalled();
    });

    it('4.5 catches battery optimization rejection gracefully without unhandled promise error', async () => {
      (Capacitor.isNativePlatform as any).mockReturnValue(true);

      mockAuraMedia.requestBatteryOptimizationExemption.mockRejectedValueOnce(
        new Error('ActivityNotFoundException')
      );

      const result = await androidMediaBridge.requestBatteryOptimizationExemption();
      expect(result).toBe(false);
    });
  });
});

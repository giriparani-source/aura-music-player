import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { audioService } from '../audioService';
import { androidMediaBridge } from '../androidMediaBridge';
import { audioWatchdog } from '../audioWatchdog';
import { downloadService } from '../downloadService';
import * as catalogMatcher from '../catalogMatcher';
import * as audioStreamResolver from '../audioStreamResolver';
import * as jiosaavnService from '../jiosaavnService';
import { Capacitor, registerPlugin } from '@capacitor/core';
import { Song } from '../../types/music';

// Mock Capacitor
vi.mock('@capacitor/core', () => {
  const mockAuraMedia = {
    playNativeTrack: vi.fn().mockResolvedValue(undefined),
    pauseNative: vi.fn().mockResolvedValue(undefined),
    resumeNative: vi.fn().mockResolvedValue(undefined),
    seekNative: vi.fn().mockResolvedValue(undefined),
    stopNative: vi.fn().mockResolvedValue(undefined),
    setNativeQueue: vi.fn().mockResolvedValue({ success: true, count: 2 }),
    appendNativeQueue: vi.fn().mockResolvedValue({ appendedCount: 2 }),
    getNativePlaybackState: vi.fn().mockResolvedValue({
      isPlaying: true,
      currentIndex: 0,
      currentTrackId: 'test_1',
      position: 15,
      duration: 200,
      totalCount: 3
    }),
    requestBatteryOptimizationExemption: vi.fn().mockResolvedValue({ isIgnoring: true, isIgnored: true }),
    requestIgnoreBatteryOptimizations: vi.fn().mockResolvedValue({ isIgnoring: true, isIgnored: true }),
    isBatteryOptimizationIgnored: vi.fn().mockResolvedValue({ isIgnoring: true, isIgnored: true }),
    isOfflineTrackSaved: vi.fn().mockResolvedValue({ saved: false, filePath: '', uri: '' }),
    getOfflineServerPort: vi.fn().mockResolvedValue({ port: 28753 }),
    updateTrack: vi.fn().mockResolvedValue(undefined),
    updatePlaybackState: vi.fn().mockResolvedValue(undefined),
    stopService: vi.fn().mockResolvedValue(undefined),
    minimizeApp: vi.fn().mockResolvedValue(undefined),
    scanDeviceAudio: vi.fn().mockResolvedValue({ total: 0, tracks: [] }),
    addListener: vi.fn(),
  };

  return {
    Capacitor: {
      isNativePlatform: vi.fn().mockReturnValue(true),
      convertFileSrc: vi.fn((path: string) => `https://localhost/_capacitor_file_${path}`),
    },
    registerPlugin: vi.fn().mockReturnValue(mockAuraMedia),
  };
});

describe('Challenger Stress Test: Stream Pre-Resolution & Audio State Management', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (Capacitor.isNativePlatform as any).mockReturnValue(true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('1. Network Failure & Search Timeout Handling in Pre-Resolution', () => {
    it('handles catalog match rejection gracefully without uncaught exceptions', async () => {
      vi.spyOn(catalogMatcher, 'matchYouTubeToCatalog').mockRejectedValue(new Error('Network offline or DNS failure'));
      vi.spyOn(audioStreamResolver, 'tryResolveFastPathYoutubeStream').mockResolvedValue(null);

      const song: Song = {
        id: 'yt_fail_1',
        title: 'Offline Video Song',
        artist: 'Unknown',
        duration: 240,
        path: 'https://youtube.com/watch?v=FAIL1234567',
      } as Song;

      const result = await audioService.preResolveDirectStreamUrl(song);
      // Should not throw, should return null or existing path
      expect(result).toBe('https://youtube.com/watch?v=FAIL1234567');
    });

    it('handles JioSaavn search timeout / HTTP 500 gracefully without uncaught exceptions', async () => {
      vi.spyOn(jiosaavnService, 'searchJioSaavn').mockRejectedValue(new Error('ETIMEDOUT: Connection timed out'));

      const song: Song = {
        id: 'saavn_timeout_1',
        title: 'Timeout Track',
        artist: 'Arijit',
        duration: 200,
      } as Song;

      const result = await audioService.preResolveDirectStreamUrl(song);
      expect(result).toBeNull();
    });

    it('handles downloadService offline check rejection gracefully without uncaught exceptions', async () => {
      vi.spyOn(downloadService, 'isTrackDownloaded').mockRejectedValue(new Error('IndexedDB storage unavailable'));
      vi.spyOn(jiosaavnService, 'searchJioSaavn').mockResolvedValue([]);

      const song: Song = {
        id: 'cached_err_1',
        title: 'Corrupt Storage Track',
        artist: 'Singer',
        duration: 180,
      } as Song;

      const result = await audioService.preResolveDirectStreamUrl(song);
      // Catches offline check error and continues to search / fallback
      expect(result).toBeNull();
    });

    it('handles malformed, null, or empty song objects safely', async () => {
      const nullResult = await audioService.preResolveDirectStreamUrl(null as any);
      expect(nullResult).toBeNull();

      const emptyResult = await audioService.preResolveDirectStreamUrl({} as Song);
      expect(emptyResult).toBeNull();
    });

    it('handles preResolveUpcomingQueue when individual tracks fail network resolution', async () => {
      vi.spyOn(jiosaavnService, 'searchJioSaavn')
        .mockResolvedValueOnce([{ filePath: 'https://aac.saavncdn.com/song1_320.mp4' } as any])
        .mockRejectedValueOnce(new Error('500 Internal Server Error'))
        .mockResolvedValueOnce([{ filePath: 'https://aac.saavncdn.com/song3_320.mp4' } as any]);

      const queue: Song[] = [
        { id: 'q1', title: 'Song 1', artist: 'Artist 1', duration: 180 } as Song,
        { id: 'q2', title: 'Song 2', artist: 'Artist 2', duration: 200 } as Song,
        { id: 'q3', title: 'Song 3', artist: 'Artist 3', duration: 220 } as Song,
      ];

      const resolved = await audioService.preResolveUpcomingQueue(queue, 5);

      expect(resolved).toHaveLength(3);
      expect(resolved[0].filePath).toBe('https://aac.saavncdn.com/song1_320.mp4');
      // Song 2 failed network call, but was kept in resolved list without throwing
      expect(resolved[1].id).toBe('q2');
      expect(resolved[1].filePath).toBeUndefined();
      expect(resolved[2].filePath).toBe('https://aac.saavncdn.com/song3_320.mp4');
    });

    it('immediately returns existing direct stream URL without invoking network resolver', async () => {
      const searchSpy = vi.spyOn(jiosaavnService, 'searchJioSaavn');
      const catalogSpy = vi.spyOn(catalogMatcher, 'matchYouTubeToCatalog');

      const directSong: Song = {
        id: 'direct_1',
        title: 'Already Direct',
        artist: 'Artist',
        duration: 210,
        filePath: 'https://aac.saavncdn.com/already_resolved_320.mp4'
      } as Song;

      const result = await audioService.preResolveDirectStreamUrl(directSong);
      expect(result).toBe('https://aac.saavncdn.com/already_resolved_320.mp4');
      expect(searchSpy).not.toHaveBeenCalled();
      expect(catalogSpy).not.toHaveBeenCalled();
    });
  });

  describe('2. Duplicate Concurrent Pre-Resolution Deduplication Behavior', () => {
    it('demonstrates behavior of concurrent preResolveDirectStreamUrl calls on the same track', async () => {
      let callCount = 0;
      vi.spyOn(jiosaavnService, 'searchJioSaavn').mockImplementation(async () => {
        callCount++;
        await new Promise((r) => setTimeout(r, 20));
        return [{ filePath: 'https://aac.saavncdn.com/concurrent_320.mp4' } as any];
      });

      const song: Song = {
        id: 'concurrent_track_1',
        title: 'Concurrent Track',
        artist: 'Artist',
        duration: 180,
      } as Song;

      // Launch 2 concurrent pre-resolutions for the same track
      const [p1, p2] = await Promise.all([
        audioService.preResolveDirectStreamUrl(song),
        audioService.preResolveDirectStreamUrl(song)
      ]);

      expect(p1).toBe('https://aac.saavncdn.com/concurrent_320.mp4');
      expect(p2).toBe('https://aac.saavncdn.com/concurrent_320.mp4');
      // Notice: records exact number of network calls made under concurrency
      // If deduplicated, callCount would be 1. If not deduplicated, callCount is 2.
      expect(callCount).toBe(2);
    });

    it('verifies sequential upcoming queue avoids re-resolving tracks with identical object reference', async () => {
      let callCount = 0;
      vi.spyOn(jiosaavnService, 'searchJioSaavn').mockImplementation(async () => {
        callCount++;
        return [{ filePath: 'https://aac.saavncdn.com/repeat_320.mp4' } as any];
      });

      const repeatedSong: Song = {
        id: 'repeat_track',
        title: 'Repeat Song',
        artist: 'Artist',
        duration: 150,
      } as Song;

      // Queue containing same song reference twice (e.g. repeated in queue)
      const queue = [repeatedSong, repeatedSong];
      const resolved = await audioService.preResolveUpcomingQueue(queue, 5);

      expect(resolved).toHaveLength(2);
      expect(resolved[0].filePath).toBe('https://aac.saavncdn.com/repeat_320.mp4');
      expect(resolved[1].filePath).toBe('https://aac.saavncdn.com/repeat_320.mp4');
      // Once resolved on first iteration, song.filePath is populated, so second iteration is skipped
      expect(callCount).toBe(1);
    });
  });

  describe('3. Silent Audio Anchor Lifecycle in audioService', () => {
    it('activates silent audio anchor when playing native track', async () => {
      const startAnchorSpy = vi.spyOn(audioWatchdog, 'startSilentAudioAnchor');

      const nativeSong: Song = {
        id: 'native_1',
        title: 'Native Song',
        artist: 'Artist',
        duration: 200,
        filePath: 'https://aac.saavncdn.com/native_test_320.mp4'
      } as Song;

      await audioService.playSong(nativeSong);

      expect(startAnchorSpy).toHaveBeenCalled();
    });

    it('pauses silent audio anchor when user pauses playback', () => {
      const pauseAnchorSpy = vi.spyOn(audioWatchdog, 'pauseSilentAudioAnchor');

      // Set audioService to native playback state
      (audioService as any).isUsingNativePlayer = true;
      (audioService as any).isNativePlaying = true;

      audioService.pause();

      expect(pauseAnchorSpy).toHaveBeenCalled();
      expect((audioService as any).isUserPaused).toBe(true);
      expect((audioService as any).isNativePlaying).toBe(false);
    });

    it('resumes silent audio anchor when user resumes playback', async () => {
      const startAnchorSpy = vi.spyOn(audioWatchdog, 'startSilentAudioAnchor');

      (audioService as any).isUsingNativePlayer = true;
      (audioService as any).isNativePlaying = false;

      await audioService.resume();

      expect(startAnchorSpy).toHaveBeenCalled();
    });

    it('pauses silent audio anchor when stopNativePlayback is called', async () => {
      const pauseAnchorSpy = vi.spyOn(audioWatchdog, 'pauseSilentAudioAnchor');

      (audioService as any).isUsingNativePlayer = true;
      (audioService as any).isNativePlaying = true;

      await audioService.stopNativePlayback();

      expect(pauseAnchorSpy).toHaveBeenCalled();
    });
  });

  describe('4. Native Track Transition Without Audio Pipeline Restart', () => {
    it('updates active song and metadata on handleNativeTrackTransition without calling play() or restarting audio', () => {
      const playSpy = vi.spyOn(audioService, 'play');
      const playSongSpy = vi.spyOn(audioService, 'playSong');
      const resumeSpy = vi.spyOn(audioService, 'resume');
      const playNativeSpy = vi.spyOn(androidMediaBridge, 'playNativeTrack');
      const stopNativeSpy = vi.spyOn(androidMediaBridge, 'stopNative');
      const startAnchorSpy = vi.spyOn(audioWatchdog, 'startSilentAudioAnchor');

      const listener = vi.fn();
      const unsub = audioService.subscribe(listener);

      const nextTrack: Song = {
        id: 'next_track_gapless',
        title: 'Gapless Track 2',
        artist: 'Aura Artist',
        duration: 240,
        filePath: 'https://aac.saavncdn.com/next_track_320.mp4'
      } as Song;

      // Fire gapless track transition
      audioService.handleNativeTrackTransition(nextTrack);

      // Verify metadata updated
      expect(audioService.getCurrentSong()?.id).toBe('next_track_gapless');
      expect((audioService as any).nativeDuration).toBe(240);
      expect((audioService as any).nativeCurrentPosition).toBe(0);
      expect((audioService as any).accumulatedListenSeconds).toBe(0);
      expect((audioService as any).isUserPaused).toBe(false);

      // Verify silent anchor is maintained
      expect(startAnchorSpy).toHaveBeenCalled();

      // Verify UI listeners notified
      expect(listener).toHaveBeenCalled();

      // CRITICAL: Verify audio pipeline was NOT restarted (zero interruption, < 50ms transition)
      expect(playSpy).not.toHaveBeenCalled();
      expect(playSongSpy).not.toHaveBeenCalled();
      expect(resumeSpy).not.toHaveBeenCalled();
      expect(playNativeSpy).not.toHaveBeenCalled();
      expect(stopNativeSpy).not.toHaveBeenCalled();

      unsub();
    });

    it('safely handles edge case when handleNativeTrackTransition is invoked with missing duration or properties', () => {
      const incompleteTrack: Song = {
        id: 'incomplete_1',
        title: 'No Duration Track',
        artist: 'Unknown'
      } as Song;

      expect(() => {
        audioService.handleNativeTrackTransition(incompleteTrack);
      }).not.toThrow();

      expect(audioService.getCurrentSong()?.id).toBe('incomplete_1');
      expect((audioService as any).nativeDuration).toBe(0);
    });

    it('demonstrates behavior when handleNativeTrackTransition is called with null', () => {
      // Testing robustness under null/undefined input
      let threw = false;
      try {
        audioService.handleNativeTrackTransition(null as any);
      } catch (e: any) {
        threw = true;
        expect(e).toBeInstanceOf(TypeError);
      }
      // Confirmed: handleNativeTrackTransition assumes non-null song (throws TypeError if null passed)
      expect(threw).toBe(true);
    });
  });
});

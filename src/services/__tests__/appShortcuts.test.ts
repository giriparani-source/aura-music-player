import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  androidMediaBridge,
  parseAppShortcutTarget,
  AppShortcutTarget
} from '../androidMediaBridge';
import { usePlayerStore } from '../../store/usePlayerStore';
import { audioService } from '../audioService';
import { Song } from '../../types/music';

const mockSong: Song = {
  id: 'gesture_test_song_1',
  title: 'Test Melody',
  artist: 'Aura Artist',
  album: 'Test Album',
  duration: 210,
  path: 'https://example.com/song.mp3',
  filePath: 'https://example.com/song.mp3',
  fileName: 'song.mp3',
  format: 'mp3',
  fileSize: 0,
  dateAdded: Date.now(),
  playCount: 0,
  isFavorite: false
};

describe('Android App Shortcuts & Mini-Player Dismiss', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  describe('parseAppShortcutTarget', () => {
    it('accepts all four valid shortcut targets', () => {
      expect(parseAppShortcutTarget('liked_songs')).toBe('liked_songs');
      expect(parseAppShortcutTarget('search')).toBe('search');
      expect(parseAppShortcutTarget('auraflow')).toBe('auraflow');
      expect(parseAppShortcutTarget('live_radio')).toBe('live_radio');
    });

    it('normalizes casing and surrounding whitespace', () => {
      expect(parseAppShortcutTarget('  LIKED_SONGS ')).toBe('liked_songs');
      expect(parseAppShortcutTarget('AuraFlow')).toBe('auraflow');
    });

    it('rejects unknown, empty, or null targets', () => {
      expect(parseAppShortcutTarget('unknown')).toBeNull();
      expect(parseAppShortcutTarget('')).toBeNull();
      expect(parseAppShortcutTarget(null)).toBeNull();
      expect(parseAppShortcutTarget(undefined)).toBeNull();
    });
  });

  describe('androidMediaBridge shortcut listener dispatch', () => {
    it('notifies subscribed listeners and stops after unsubscribe', () => {
      const received: AppShortcutTarget[] = [];
      const unsubscribe = androidMediaBridge.onAppShortcut((target) => {
        received.push(target);
      });

      androidMediaBridge.dispatchAppShortcut('liked_songs');
      androidMediaBridge.dispatchAppShortcut('live_radio');
      unsubscribe();
      androidMediaBridge.dispatchAppShortcut('search');

      expect(received).toEqual(['liked_songs', 'live_radio']);
    });
  });

  describe('usePlayerStore.dismissPlayer', () => {
    it('pauses audio, clears currentSong, resets time/duration, and closes modals', () => {
      const pauseSpy = vi.spyOn(audioService, 'pause').mockImplementation(() => {});

      usePlayerStore.setState({
        currentSong: mockSong,
        isPlaying: true,
        currentTime: 42,
        duration: 210,
        isNowPlayingOpen: true,
        isQueueOpen: true
      });

      usePlayerStore.getState().dismissPlayer();

      const state = usePlayerStore.getState();
      expect(pauseSpy).toHaveBeenCalledTimes(1);
      expect(state.currentSong).toBeNull();
      expect(state.isPlaying).toBe(false);
      expect(state.currentTime).toBe(0);
      expect(state.duration).toBe(0);
      expect(state.isNowPlayingOpen).toBe(false);
      expect(state.isQueueOpen).toBe(false);
    });
  });
});

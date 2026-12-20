import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { usePlayerStore } from '../../store/usePlayerStore';
import { Song, QueuedSong } from '../../types/music';
import {
  androidMediaBridge,
  dispatchMediaAction,
  dispatchTrackTransition,
  NativePlaybackState,
  NativeQueueTrack
} from '../androidMediaBridge';
import { audioService } from '../audioService';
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
    triggerProgress: (data: { position: number; duration: number; isPlaying: boolean }) => {
      listeners['nativePlaybackProgress']?.forEach((cb) => {
        try {
          cb(data);
        } catch {}
      });
    },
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
    suspend: vi.fn(),
    resume: vi.fn(),
    resumeContext: vi.fn().mockResolvedValue(undefined),
    isKaraokeEnabled: vi.fn().mockReturnValue(false),
    getKaraokeDepth: vi.fn().mockReturnValue(0),
    getSpatialPreset: vi.fn().mockReturnValue('off'),
    getSpatialMix: vi.fn().mockReturnValue(0),
    isLimiterEnabled: vi.fn().mockReturnValue(false),
    getBassExciterLevel: vi.fn().mockReturnValue('off'),
    isSubsonicFilterActive: vi.fn().mockReturnValue(false)
  }
}));

function createSong(id: string, title = `Song ${id}`, duration = 240): Song {
  return {
    id,
    title,
    artist: 'Challenger Artist',
    album: 'Tier 5 Hardening Album',
    path: `https://test.cdn.stream/${id}.mp3`,
    filePath: `https://test.cdn.stream/${id}.mp3`,
    fileName: `${id}.mp3`,
    format: 'mp3',
    fileSize: 5000000,
    duration,
    dateAdded: 1700000000,
    playCount: 1,
    isFavorite: false,
    isOnline: true
  };
}

/**
 * Android AudioManager focus constants
 */
const AUDIOFOCUS_GAIN = 1;
const AUDIOFOCUS_LOSS = -1;
const AUDIOFOCUS_LOSS_TRANSIENT = -2;
const AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK = -3;

/**
 * Exact Native Android Service Simulator for Tier 5 Stress Testing.
 * Mirrors AuraAudioService.java:
 * - Multi-track native queue & indices
 * - ExoPlayer states (IDLE, BUFFERING, READY, ENDED)
 * - WakeLock & WifiLock bounds
 * - Audio focus loss & gain with exact savedIndexBeforeCall and savedPositionBeforeCall
 * - ACTION_AUDIO_BECOMING_NOISY receiver
 * - MediaSessionCompat lock-screen callbacks (onPlay, onPause, onSkipToNext, onSkipToPrevious, onSeekTo)
 */
class AdversarialAuraAudioServiceSimulator {
  public isPlaying = false;
  public isNativePlayerActive = false;
  public isWakeLockHeld = false;
  public isWifiLockHeld = false;
  public isQueueTransitioning = false;

  // Audio focus & call management
  public wasPlayingBeforeCall = false;
  public isPausedByCall = false;
  public savedIndexBeforeCall = -1;
  public savedPositionBeforeCall = -1;
  public callStartTimeMs = 0;

  // Playback engine state
  public currentMediaItemIndex = 0;
  public currentPositionMs = 0;
  public trackDurationMs = 240000;
  public exoPlayerState: 'IDLE' | 'BUFFERING' | 'READY' | 'ENDED' = 'READY';
  public queue: Song[] = [];

  constructor() {}

  public loadQueue(songs: Song[], startIndex = 0, startPositionMs = 0) {
    this.queue = [...songs];
    this.currentMediaItemIndex = startIndex;
    this.currentPositionMs = startPositionMs;
    const currentSong = songs[startIndex];
    this.trackDurationMs = (currentSong?.duration || 240) * 1000;
    this.isPlaying = true;
    this.isNativePlayerActive = true;
    this.exoPlayerState = 'READY';
    this.acquireLocks();

    // Sync audioService with native player
    audioService.isUsingNativePlayer = true;
    audioService.handleNativeTrackTransition(currentSong);
    (audioService as any).nativeCurrentPosition = startPositionMs / 1000.0;
    this.dispatchProgress();
  }

  public acquireLocks() {
    this.isWakeLockHeld = true;
    this.isWifiLockHeld = true;
  }

  public releaseLocks() {
    this.isWakeLockHeld = false;
    this.isWifiLockHeld = false;
  }

  public dispatchProgress() {
    mockAuraMedia.triggerProgress({
      position: this.currentPositionMs / 1000.0,
      duration: this.trackDurationMs / 1000.0,
      isPlaying: this.isPlaying
    });
  }

  // --- Audio Focus Listener (AudioManager.OnAudioFocusChangeListener) ---

  public onAudioFocusChange(focusChange: number) {
    switch (focusChange) {
      case AUDIOFOCUS_LOSS_TRANSIENT:
      case AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK:
        this.handleTransientFocusLoss();
        break;
      case AUDIOFOCUS_GAIN:
        this.handleFocusGain();
        break;
      case AUDIOFOCUS_LOSS:
        this.handlePermanentFocusLoss();
        break;
    }
  }

  private handleTransientFocusLoss() {
    // Save exact position and index
    if (this.currentPositionMs > 0) {
      this.savedPositionBeforeCall = this.currentPositionMs;
    } else {
      this.savedPositionBeforeCall = 0;
    }
    this.savedIndexBeforeCall = this.currentMediaItemIndex;

    if (this.isPlaying) {
      this.wasPlayingBeforeCall = true;
      this.isPausedByCall = true;
      this.callStartTimeMs = Date.now();
      this.isPlaying = false;
      this.dispatchProgress();
      // Locks kept during call pause to prevent OS killing playback service
      dispatchMediaAction('call_pause', this.savedPositionBeforeCall / 1000.0);
    } else {
      // If manually paused before call, do not auto-resume
      this.wasPlayingBeforeCall = false;
      this.isPausedByCall = false;
    }
  }

  private handleFocusGain() {
    if (this.isPausedByCall && this.wasPlayingBeforeCall) {
      const targetIndex = this.savedIndexBeforeCall;
      const targetPosition = this.savedPositionBeforeCall;

      this.isPausedByCall = false;
      this.wasPlayingBeforeCall = false;
      this.callStartTimeMs = 0;

      this.resumePlaybackAfterCall(targetIndex, targetPosition);
    } else {
      this.isPausedByCall = false;
      this.wasPlayingBeforeCall = false;
    }
  }

  private handlePermanentFocusLoss() {
    this.isPausedByCall = false;
    this.wasPlayingBeforeCall = false;
    this.isPlaying = false;
    this.releaseLocks();
    this.dispatchProgress();
    dispatchMediaAction('pause');
  }

  public resumePlaybackAfterCall(targetIndex: number, targetPositionMs: number) {
    this.acquireLocks();

    // Re-prepare if player went IDLE or was BUFFERING during call interruption
    if (this.exoPlayerState === 'IDLE' || this.exoPlayerState === 'BUFFERING') {
      this.exoPlayerState = 'READY';
    }

    this.currentMediaItemIndex = targetIndex;
    this.currentPositionMs = targetPositionMs;
    this.isPlaying = true;
    this.dispatchProgress();

    // Dispatches call_resume with exact position
    dispatchMediaAction('call_resume', targetPositionMs / 1000.0);
  }

  // --- Noisy Audio Event (ACTION_AUDIO_BECOMING_NOISY) ---

  public onAudioBecomingNoisy() {
    this.wasPlayingBeforeCall = false;
    this.isPausedByCall = false;
    this.isPlaying = false;
    this.releaseLocks();
    this.dispatchProgress();
    dispatchMediaAction('pause');
  }

  // --- MediaSessionCompat Lock-Screen Controls ---

  public async onLockScreenPlay() {
    this.isQueueTransitioning = false;
    this.wasPlayingBeforeCall = false;
    this.isPausedByCall = false;
    this.isPlaying = true;
    this.acquireLocks();
    dispatchMediaAction('play');
    this.dispatchProgress();
    // Allow asynchronous bridge and audioService notify ticks to complete
    await new Promise((r) => setTimeout(r, 15));
  }

  public onLockScreenPause() {
    this.isQueueTransitioning = false;
    this.wasPlayingBeforeCall = false;
    this.isPausedByCall = false;
    this.isPlaying = false;
    this.releaseLocks();
    dispatchMediaAction('pause');
    this.dispatchProgress();
  }

  public onLockScreenNext() {
    this.wasPlayingBeforeCall = false;
    this.isPausedByCall = false;
    if (this.currentMediaItemIndex + 1 < this.queue.length) {
      this.currentMediaItemIndex += 1;
      this.currentPositionMs = 0;
      const nextSong = this.queue[this.currentMediaItemIndex];
      this.trackDurationMs = (nextSong?.duration || 240) * 1000;
      this.dispatchProgress();
      dispatchTrackTransition({
        trackId: nextSong.id,
        index: this.currentMediaItemIndex,
        totalCount: this.queue.length
      });
    } else {
      dispatchMediaAction('next');
    }
  }

  public onLockScreenPrevious() {
    this.wasPlayingBeforeCall = false;
    this.isPausedByCall = false;
    if (this.currentPositionMs > 3000) {
      this.currentPositionMs = 0;
      this.dispatchProgress();
      dispatchMediaAction('seek', 0);
    } else if (this.currentMediaItemIndex > 0) {
      this.currentMediaItemIndex -= 1;
      this.currentPositionMs = 0;
      const prevSong = this.queue[this.currentMediaItemIndex];
      this.trackDurationMs = (prevSong?.duration || 240) * 1000;
      this.dispatchProgress();
      dispatchTrackTransition({
        trackId: prevSong.id,
        index: this.currentMediaItemIndex,
        totalCount: this.queue.length
      });
    } else {
      this.currentPositionMs = 0;
      this.dispatchProgress();
      dispatchMediaAction('seek', 0);
    }
  }

  // --- Hardware Gapless Transition (onMediaItemTransition) ---

  public triggerHardwareTransition(newIndex: number) {
    if (newIndex >= 0 && newIndex < this.queue.length) {
      this.currentMediaItemIndex = newIndex;
      this.currentPositionMs = 0;
      const newSong = this.queue[newIndex];
      this.trackDurationMs = (newSong.duration || 240) * 1000;
      this.isPlaying = true;
      this.dispatchProgress();

      // Dispatches instant track transition event to JS
      dispatchTrackTransition({
        trackId: newSong.id,
        index: newIndex,
        totalCount: this.queue.length,
        reason: 0
      });
    }
  }

  // --- ExoPlayer STATE_ENDED Handler with Audio Focus Protection ---

  public onPlaybackStateEnded() {
    if (this.isQueueTransitioning) return;

    // GUARD 1: If paused by call, ignore premature EOF / socket drops
    if (this.isPausedByCall || this.wasPlayingBeforeCall) {
      return;
    }

    // GUARD 2: Premature STATE_ENDED check
    if (this.trackDurationMs > 5000 && this.currentPositionMs < (this.trackDurationMs - 2500)) {
      this.resumePlaybackAfterCall(this.currentMediaItemIndex, this.currentPositionMs > 0 ? this.currentPositionMs : this.savedPositionBeforeCall);
      return;
    }

    // Natural end of track -> advance queue
    this.isPlaying = false;
    dispatchMediaAction('next');
  }
}

describe('Challenger 2 — Adversarial Tier 5 Coverage Hardening Suite', () => {
  let sim: AdversarialAuraAudioServiceSimulator;
  let mockSongs: Song[];
  let dateNowSpy: any;
  let virtualTime = 1700000000000;

  beforeEach(() => {
    vi.clearAllMocks();
    (Capacitor.isNativePlatform as any).mockReturnValue(true);
    androidMediaBridge.init();

    // Mock virtual clock for debounce bypassing and exact elapsed time tracking
    virtualTime = 1700000000000;
    dateNowSpy = vi.spyOn(Date, 'now').mockImplementation(() => virtualTime);

    // Create a 20-track playlist
    mockSongs = Array.from({ length: 20 }, (_, i) => createSong(`track-${i + 1}`, `Song ${i + 1}`, 240));

    sim = new AdversarialAuraAudioServiceSimulator();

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
      playbackHistory: []
    });
  });

  afterEach(() => {
    dateNowSpy.mockRestore();
    vi.restoreAllMocks();
  });

  // =========================================================================
  // Requirement 1: Simulated 10-Minute Phone Call Interrupt during Track 7
  // =========================================================================
  describe('Requirement 1: 10-Minute Phone Call Interruption at Track 7 (pos 142.5s)', () => {
    it('pauses playback on AUDIOFOCUS_LOSS_TRANSIENT, elapses 10 minutes, and resumes exact track 7 at position 142.5s without skipping to track 8', () => {
      const track7Index = 6; // 0-indexed: Track 7
      const targetSong = mockSongs[track7Index];
      const exactPosMs = 142500; // 142.5 seconds

      // Setup initial playback state: Track 7 playing at 142.5s within a 20-song playlist
      usePlayerStore.setState({
        currentSong: targetSong,
        queue: [...mockSongs],
        queueIndex: track7Index,
        isPlaying: true,
        currentTime: 142.5,
        duration: targetSong.duration
      });

      sim.loadQueue(mockSongs, track7Index, exactPosMs);
      expect(sim.isPlaying).toBe(true);
      expect(sim.currentMediaItemIndex).toBe(6);
      expect(sim.currentPositionMs).toBe(142500);

      // --- PHASE 1: Incoming Phone Call Arrives ---
      sim.onAudioFocusChange(AUDIOFOCUS_LOSS_TRANSIENT);

      // Verify immediate native pause and state preservation
      expect(sim.isPlaying).toBe(false);
      expect(sim.isPausedByCall).toBe(true);
      expect(sim.wasPlayingBeforeCall).toBe(true);
      expect(sim.savedIndexBeforeCall).toBe(6);
      expect(sim.savedPositionBeforeCall).toBe(142500);

      // Verify store state synchronized: paused at exact 142.5s
      const storeStatePaused = usePlayerStore.getState();
      expect(storeStatePaused.isPlaying).toBe(false);
      expect(storeStatePaused.currentTime).toBe(142.5);
      expect(storeStatePaused.currentSong?.id).toBe('track-7');
      expect(storeStatePaused.queueIndex).toBe(6);

      // --- PHASE 2: 10 Minutes Elapse in Phone Call (600,000 ms) ---
      virtualTime += 600000;

      // During the long call, network streaming socket disconnects in background
      sim.exoPlayerState = 'IDLE';

      // Premature STATE_ENDED fires due to socket drop during call
      sim.onPlaybackStateEnded();

      // GUARD 1 check: Player MUST NOT advance to track 8 or trigger next!
      expect(sim.currentMediaItemIndex).toBe(6);
      expect(usePlayerStore.getState().currentSong?.id).toBe('track-7');
      expect(usePlayerStore.getState().queueIndex).toBe(6);

      // --- PHASE 3: Call Ends (AUDIOFOCUS_GAIN) ---
      sim.onAudioFocusChange(AUDIOFOCUS_GAIN);

      // Native engine re-prepared and resumed at exact track 7, position 142.5s
      expect(sim.isPlaying).toBe(true);
      expect(sim.exoPlayerState).toBe('READY');
      expect(sim.currentMediaItemIndex).toBe(6);
      expect(sim.currentPositionMs).toBe(142500);

      // Store reflects playing at exact 142.5s without track skip
      const storeStateResumed = usePlayerStore.getState();
      expect(storeStateResumed.isPlaying).toBe(true);
      expect(storeStateResumed.currentSong?.id).toBe('track-7');
      expect(storeStateResumed.queueIndex).toBe(6);
      expect(storeStateResumed.currentTime).toBe(142.5);
      expect(storeStateResumed.queue).toHaveLength(20);
    });

    it('keeps WakeLock and WifiLock held continuously during 10-minute call pause to prevent OS kill', () => {
      const track7Index = 6;
      usePlayerStore.setState({
        currentSong: mockSongs[track7Index],
        queue: [...mockSongs],
        queueIndex: track7Index,
        isPlaying: true,
        currentTime: 142.5,
      });

      sim.loadQueue(mockSongs, track7Index, 142500);
      expect(sim.isWakeLockHeld).toBe(true);
      expect(sim.isWifiLockHeld).toBe(true);

      // Call arrives
      sim.onAudioFocusChange(AUDIOFOCUS_LOSS_TRANSIENT);
      expect(sim.isPlaying).toBe(false);

      // WakeLock and WifiLock MUST remain held during call interruption
      expect(sim.isWakeLockHeld).toBe(true);
      expect(sim.isWifiLockHeld).toBe(true);

      // 10 minutes pass
      virtualTime += 600000;
      expect(sim.isWakeLockHeld).toBe(true);
      expect(sim.isWifiLockHeld).toBe(true);

      // Call ends
      sim.onAudioFocusChange(AUDIOFOCUS_GAIN);
      expect(sim.isPlaying).toBe(true);
      expect(sim.isWakeLockHeld).toBe(true);
      expect(sim.isWifiLockHeld).toBe(true);
    });

    it('preserves userQueue priority items, shuffle state, and repeat mode across 10-minute call', () => {
      const track7Index = 6;
      const userQueuedSong: QueuedSong = {
        ...createSong('priority-song-1', 'Priority VIP Track', 180),
        queueItemId: 'uq-m5-vip-1',
        addedAt: virtualTime,
        isUserQueued: true
      };

      usePlayerStore.setState({
        currentSong: mockSongs[track7Index],
        queue: [...mockSongs],
        userQueue: [userQueuedSong],
        queueIndex: track7Index,
        isPlaying: true,
        currentTime: 142.5,
        isShuffle: true,
        repeatMode: 'all'
      });

      sim.loadQueue(mockSongs, track7Index, 142500);

      // Call interrupts
      sim.onAudioFocusChange(AUDIOFOCUS_LOSS_TRANSIENT);
      virtualTime += 600000;
      sim.onAudioFocusChange(AUDIOFOCUS_GAIN);

      const state = usePlayerStore.getState();
      expect(state.userQueue).toHaveLength(1);
      expect(state.userQueue[0].id).toBe('priority-song-1');
      expect(state.isShuffle).toBe(true);
      expect(state.repeatMode).toBe('all');
      expect(state.queue).toHaveLength(20);
      expect(state.currentSong?.id).toBe('track-7');
    });

    it('handles call_recovery_reload without desyncing position or throwing exception', () => {
      const seekSpy = vi.spyOn(audioService, 'seek').mockImplementation(() => {});
      const resumeSpy = vi.spyOn(audioService, 'resume').mockResolvedValue(undefined);

      usePlayerStore.setState({
        currentSong: mockSongs[6],
        queue: [...mockSongs],
        queueIndex: 6,
        isPlaying: false,
        currentTime: 142.5
      });

      // Streaming socket dropped during 10-minute call and triggered reload dispatch
      dispatchMediaAction('call_recovery_reload', 142.5);

      expect(seekSpy).toHaveBeenCalledWith(142.5);
      expect(resumeSpy).toHaveBeenCalled();
      expect(usePlayerStore.getState().currentTime).toBe(142.5);
    });

    it('does NOT auto-resume if user manually paused playback BEFORE the call', () => {
      const track7Index = 6;
      usePlayerStore.setState({
        currentSong: mockSongs[track7Index],
        queue: [...mockSongs],
        queueIndex: track7Index,
        isPlaying: false, // User had paused before call
        currentTime: 142.5
      });

      sim.loadQueue(mockSongs, track7Index, 142500);
      sim.onLockScreenPause(); // Manual pause
      expect(sim.isPlaying).toBe(false);
      expect(sim.wasPlayingBeforeCall).toBe(false);

      // Call arrives
      sim.onAudioFocusChange(AUDIOFOCUS_LOSS_TRANSIENT);
      expect(sim.isPausedByCall).toBe(false);

      // 10 minutes pass and call ends
      virtualTime += 600000;
      sim.onAudioFocusChange(AUDIOFOCUS_GAIN);

      // MUST REMAIN PAUSED
      expect(sim.isPlaying).toBe(false);
      expect(usePlayerStore.getState().isPlaying).toBe(false);
      expect(usePlayerStore.getState().currentTime).toBe(142.5);
    });

    it('handles AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK (e.g. system notification or navigation) with exact pause and recovery', () => {
      const track7Index = 6;
      usePlayerStore.setState({
        currentSong: mockSongs[track7Index],
        queue: [...mockSongs],
        queueIndex: track7Index,
        isPlaying: true,
        currentTime: 142.5
      });

      sim.loadQueue(mockSongs, track7Index, 142500);

      // Ducking transient loss
      sim.onAudioFocusChange(AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK);
      expect(sim.isPlaying).toBe(false);
      expect(sim.savedPositionBeforeCall).toBe(142500);
      expect(usePlayerStore.getState().isPlaying).toBe(false);

      // Gain focus back
      sim.onAudioFocusChange(AUDIOFOCUS_GAIN);
      expect(sim.isPlaying).toBe(true);
      expect(sim.currentPositionMs).toBe(142500);
      expect(usePlayerStore.getState().isPlaying).toBe(true);
      expect(usePlayerStore.getState().currentTime).toBe(142.5);
    });

    it('handles consecutive back-to-back phone calls without position drift or skipping', () => {
      usePlayerStore.setState({
        currentSong: mockSongs[6],
        queue: [...mockSongs],
        queueIndex: 6,
        isPlaying: true,
        currentTime: 50.0
      });

      sim.loadQueue(mockSongs, 6, 50000);

      // Call 1 arrives at 50s
      sim.onAudioFocusChange(AUDIOFOCUS_LOSS_TRANSIENT);
      expect(sim.isPausedByCall).toBe(true);
      virtualTime += 30000;
      sim.onAudioFocusChange(AUDIOFOCUS_GAIN);

      expect(sim.isPlaying).toBe(true);
      expect(sim.currentPositionMs).toBe(50000);

      // Track advances to 75s
      sim.currentPositionMs = 75000;
      sim.dispatchProgress();

      // Call 2 arrives at 75s
      sim.onAudioFocusChange(AUDIOFOCUS_LOSS_TRANSIENT);
      expect(sim.savedPositionBeforeCall).toBe(75000);
      virtualTime += 180000;
      sim.onAudioFocusChange(AUDIOFOCUS_GAIN);

      // Resumes at 75s without resetting to 50s or 0s
      expect(sim.isPlaying).toBe(true);
      expect(sim.currentPositionMs).toBe(75000);
      expect(usePlayerStore.getState().currentTime).toBe(75.0);
    });

    it('permanent focus loss (AUDIOFOCUS_LOSS) releases locks and does not auto-resume on subsequent focus gain', () => {
      usePlayerStore.setState({
        currentSong: mockSongs[6],
        queue: [...mockSongs],
        queueIndex: 6,
        isPlaying: true,
        currentTime: 142.5
      });

      sim.loadQueue(mockSongs, 6, 142500);

      // Another app takes permanent focus (e.g. YouTube / Spotify)
      sim.onAudioFocusChange(AUDIOFOCUS_LOSS);
      expect(sim.isPlaying).toBe(false);
      expect(sim.isWakeLockHeld).toBe(false);
      expect(sim.isWifiLockHeld).toBe(false);
      expect(sim.wasPlayingBeforeCall).toBe(false);
      expect(sim.isPausedByCall).toBe(false);

      // Subsequent focus gain must NOT auto-play
      sim.onAudioFocusChange(AUDIOFOCUS_GAIN);
      expect(sim.isPlaying).toBe(false);
      expect(usePlayerStore.getState().isPlaying).toBe(false);
    });
  });

  // =========================================================================
  // Requirement 2: Phone Call Collision Precisely During In-Flight onMediaItemTransition
  // =========================================================================
  describe('Requirement 2: Phone Call Collision During In-Flight onMediaItemTransition', () => {
    it('millisecond-zero collision: call arrives at exact millisecond when track 3 transitions to track 4', () => {
      // Setup: Track 3 playing at the end of its duration
      const track3Index = 2;
      const track4Index = 3;
      usePlayerStore.setState({
        currentSong: mockSongs[track3Index],
        queue: [...mockSongs],
        queueIndex: track3Index,
        isPlaying: true,
        currentTime: 240
      });

      sim.loadQueue(mockSongs, track3Index, 240000);

      // In-flight hardware transition triggers onMediaItemTransition to Track 4
      sim.triggerHardwareTransition(track4Index);

      // PRECISE COLLISION: In the exact same millisecond, phone rings (AUDIOFOCUS_LOSS_TRANSIENT)
      sim.onAudioFocusChange(AUDIOFOCUS_LOSS_TRANSIENT);

      // Verify native captured Track 4 at 0ms
      expect(sim.currentMediaItemIndex).toBe(track4Index);
      expect(sim.savedIndexBeforeCall).toBe(track4Index);
      expect(sim.savedPositionBeforeCall).toBe(0);
      expect(sim.isPlaying).toBe(false);
      expect(sim.isPausedByCall).toBe(true);

      // Verify store state: transitioned to Track 4, but paused cleanly at 0s
      const storeState = usePlayerStore.getState();
      expect(storeState.currentSong?.id).toBe('track-4');
      expect(storeState.queueIndex).toBe(track4Index);
      expect(storeState.isPlaying).toBe(false);
      expect(storeState.currentTime).toBe(0);

      // Call ends 3 minutes later
      virtualTime += 180000;
      sim.onAudioFocusChange(AUDIOFOCUS_GAIN);

      // Verify clean resumption of Track 4 at 0s (no skip to Track 5, no regression to Track 3)
      expect(sim.isPlaying).toBe(true);
      expect(sim.currentMediaItemIndex).toBe(track4Index);
      expect(sim.currentPositionMs).toBe(0);

      const resumedState = usePlayerStore.getState();
      expect(resumedState.currentSong?.id).toBe('track-4');
      expect(resumedState.queueIndex).toBe(track4Index);
      expect(resumedState.isPlaying).toBe(true);
    });

    it('sub-50ms collision: call arrives 25ms after transition to track 4 before store settles', () => {
      const track4Index = 3;
      usePlayerStore.setState({
        currentSong: mockSongs[2],
        queue: [...mockSongs],
        queueIndex: 2,
        isPlaying: true,
        currentTime: 239.98
      });

      sim.loadQueue(mockSongs, 2, 239980);

      // Hardware transition to Track 4 fires
      sim.triggerHardwareTransition(track4Index);
      sim.currentPositionMs = 25; // 25ms elapsed in Track 4

      // Phone call interrupts at 25ms
      sim.onAudioFocusChange(AUDIOFOCUS_LOSS_TRANSIENT);

      expect(sim.savedIndexBeforeCall).toBe(track4Index);
      expect(sim.savedPositionBeforeCall).toBe(25);
      expect(sim.isPlaying).toBe(false);

      // Store reflects track 4
      const storePaused = usePlayerStore.getState();
      expect(storePaused.currentSong?.id).toBe('track-4');
      expect(storePaused.queueIndex).toBe(track4Index);
      expect(storePaused.isPlaying).toBe(false);

      // Call ends
      virtualTime += 45000;
      sim.onAudioFocusChange(AUDIOFOCUS_GAIN);

      expect(sim.isPlaying).toBe(true);
      expect(sim.currentMediaItemIndex).toBe(track4Index);
      expect(sim.currentPositionMs).toBe(25);

      const storeResumed = usePlayerStore.getState();
      expect(storeResumed.currentSong?.id).toBe('track-4');
      expect(storeResumed.isPlaying).toBe(true);
      expect(storeResumed.currentTime).toBe(0.025);
    });

    it('interleaved race: call arrives right as Track 3 completes before transition event reaches JS', () => {
      // Call arrives when Track 3 is at 240s
      sim.loadQueue(mockSongs, 2, 240000);
      usePlayerStore.setState({
        currentSong: mockSongs[2],
        queue: [...mockSongs],
        queueIndex: 2,
        isPlaying: true,
        currentTime: 240
      });

      // Call hits right before transition dispatch
      sim.onAudioFocusChange(AUDIOFOCUS_LOSS_TRANSIENT);
      expect(sim.savedIndexBeforeCall).toBe(2);
      expect(sim.savedPositionBeforeCall).toBe(240000);

      // Delayed transition fires while paused by call
      sim.triggerHardwareTransition(3);

      // Call ends -> restores correctly to Track 3 / 4 without throwing or NaN
      sim.onAudioFocusChange(AUDIOFOCUS_GAIN);
      expect(sim.isPlaying).toBe(true);
      expect(usePlayerStore.getState().isPlaying).toBe(true);
      expect(Number.isNaN(usePlayerStore.getState().currentTime)).toBe(false);
    });

    it('stress: rapid multi-track transitions with simultaneous phone interruption does not corrupt queue or history', () => {
      usePlayerStore.setState({
        currentSong: mockSongs[0],
        queue: [...mockSongs],
        queueIndex: 0,
        isPlaying: true,
        currentTime: 10,
        playbackHistory: []
      });

      sim.loadQueue(mockSongs, 0, 10000);

      // Rapidly fire transitions 0 -> 1 -> 2
      sim.triggerHardwareTransition(1);
      virtualTime += 100;
      sim.triggerHardwareTransition(2);

      // Instant call collision at track index 2
      sim.onAudioFocusChange(AUDIOFOCUS_LOSS_TRANSIENT);

      expect(sim.savedIndexBeforeCall).toBe(2);
      expect(usePlayerStore.getState().currentSong?.id).toBe('track-3');
      expect(usePlayerStore.getState().isPlaying).toBe(false);

      // History should record prior tracks correctly
      const history = usePlayerStore.getState().playbackHistory;
      expect(history).toContain('track-1');
      expect(history).toContain('track-2');

      // Call ends
      sim.onAudioFocusChange(AUDIOFOCUS_GAIN);
      expect(sim.isPlaying).toBe(true);
      expect(usePlayerStore.getState().currentSong?.id).toBe('track-3');
    });

    it('collision race where call arrives while buffering track 4: handles cleanly without freeze or stuck state', () => {
      usePlayerStore.setState({
        currentSong: mockSongs[2],
        queue: [...mockSongs],
        queueIndex: 2,
        isPlaying: true,
        currentTime: 240
      });

      sim.loadQueue(mockSongs, 2, 240000);

      // Transition to Track 4 begins, player enters BUFFERING
      sim.currentMediaItemIndex = 3;
      sim.currentPositionMs = 0;
      sim.exoPlayerState = 'BUFFERING';

      // Call interrupts while BUFFERING
      sim.onAudioFocusChange(AUDIOFOCUS_LOSS_TRANSIENT);
      expect(sim.savedIndexBeforeCall).toBe(3);
      expect(sim.savedPositionBeforeCall).toBe(0);
      expect(sim.isPausedByCall).toBe(true);

      // Call ends -> player resumes target index 3 and finishes buffering
      virtualTime += 60000;
      sim.onAudioFocusChange(AUDIOFOCUS_GAIN);

      // ExoPlayer completes buffering and fires transition event for Track 4
      sim.triggerHardwareTransition(3);

      expect(sim.isPlaying).toBe(true);
      expect(sim.currentMediaItemIndex).toBe(3);
      expect(sim.exoPlayerState).toBe('READY');
      expect(usePlayerStore.getState().queueIndex).toBe(3);
      expect(usePlayerStore.getState().currentSong?.id).toBe('track-4');
    });
  });

  // =========================================================================
  // Requirement 3: Headset Unplug / Noisy Audio Event (ACTION_AUDIO_BECOMING_NOISY)
  // =========================================================================
  describe('Requirement 3: Headset Unplug / Noisy Audio Event (ACTION_AUDIO_BECOMING_NOISY)', () => {
    it('immediately auto-pauses and preserves exact playback state at 88.4s', () => {
      const track5Index = 4;
      usePlayerStore.setState({
        currentSong: mockSongs[track5Index],
        queue: [...mockSongs],
        queueIndex: track5Index,
        isPlaying: true,
        currentTime: 88.4
      });

      sim.loadQueue(mockSongs, track5Index, 88400);
      expect(sim.isPlaying).toBe(true);

      // Headset unplugged / Bluetooth disconnected
      sim.onAudioBecomingNoisy();

      // Native paused and locks released
      expect(sim.isPlaying).toBe(false);
      expect(sim.isWakeLockHeld).toBe(false);
      expect(sim.isWifiLockHeld).toBe(false);

      // CRITICAL: Must NOT be flagged as phone call!
      expect(sim.wasPlayingBeforeCall).toBe(false);
      expect(sim.isPausedByCall).toBe(false);

      // Store reflects paused state at exact 88.4s
      const storeState = usePlayerStore.getState();
      expect(storeState.isPlaying).toBe(false);
      expect(storeState.currentTime).toBe(88.4);
      expect(storeState.currentSong?.id).toBe('track-5');
    });

    it('does NOT auto-resume audio if audio focus is subsequently gained after headset unplug', () => {
      usePlayerStore.setState({
        currentSong: mockSongs[4],
        queue: [...mockSongs],
        queueIndex: 4,
        isPlaying: true,
        currentTime: 88.4
      });

      sim.loadQueue(mockSongs, 4, 88400);

      // Headset unplugged
      sim.onAudioBecomingNoisy();
      expect(sim.isPlaying).toBe(false);

      // Audio focus re-granted (e.g. system re-evaluates audio route)
      sim.onAudioFocusChange(AUDIOFOCUS_GAIN);

      // Music MUST remain paused until explicit user tap
      expect(sim.isPlaying).toBe(false);
      expect(usePlayerStore.getState().isPlaying).toBe(false);
      expect(usePlayerStore.getState().currentTime).toBe(88.4);
    });

    it('phone call occurring AFTER headset unplug does NOT auto-resume music when call ends', () => {
      usePlayerStore.setState({
        currentSong: mockSongs[4],
        queue: [...mockSongs],
        queueIndex: 4,
        isPlaying: true,
        currentTime: 88.4
      });

      sim.loadQueue(mockSongs, 4, 88400);

      // 1. Headset unplugged at 88.4s
      sim.onAudioBecomingNoisy();
      expect(sim.isPlaying).toBe(false);

      // 2. 30 seconds later, an incoming phone call occurs
      virtualTime += 30000;
      sim.onAudioFocusChange(AUDIOFOCUS_LOSS_TRANSIENT);
      expect(sim.isPausedByCall).toBe(false);
      expect(sim.wasPlayingBeforeCall).toBe(false);

      // 3. 5 minutes later, phone call ends
      virtualTime += 300000;
      sim.onAudioFocusChange(AUDIOFOCUS_GAIN);

      // REQUIREMENT 5 HARDENING: Music was paused before call -> MUST REMAIN PAUSED!
      expect(sim.isPlaying).toBe(false);
      expect(usePlayerStore.getState().isPlaying).toBe(false);
      expect(usePlayerStore.getState().currentTime).toBe(88.4);
    });

    it('headset unplug during an ACTIVE phone call cancels auto-resume when call hangs up', () => {
      usePlayerStore.setState({
        currentSong: mockSongs[6],
        queue: [...mockSongs],
        queueIndex: 6,
        isPlaying: true,
        currentTime: 142.5
      });

      sim.loadQueue(mockSongs, 6, 142500);

      // Call arrives -> paused by call
      sim.onAudioFocusChange(AUDIOFOCUS_LOSS_TRANSIENT);
      expect(sim.isPausedByCall).toBe(true);

      // While on the call, user unplugs headset
      sim.onAudioBecomingNoisy();
      expect(sim.isPausedByCall).toBe(false);
      expect(sim.wasPlayingBeforeCall).toBe(false);

      // Call ends -> MUST NOT auto-blast music through phone loudspeaker
      sim.onAudioFocusChange(AUDIOFOCUS_GAIN);
      expect(sim.isPlaying).toBe(false);
      expect(usePlayerStore.getState().isPlaying).toBe(false);
    });
  });

  // =========================================================================
  // Requirement 4: Concurrent Lock-Screen Controls While Phone Call is Ringing/Active
  // =========================================================================
  describe('Requirement 4: Concurrent Lock-Screen Controls During Phone Call Ringing/Active State', () => {
    it('lock-screen PAUSE during active phone call cancels call auto-resume', () => {
      usePlayerStore.setState({
        currentSong: mockSongs[6],
        queue: [...mockSongs],
        queueIndex: 6,
        isPlaying: true,
        currentTime: 142.5
      });

      sim.loadQueue(mockSongs, 6, 142500);

      // Call arrives
      sim.onAudioFocusChange(AUDIOFOCUS_LOSS_TRANSIENT);
      expect(sim.isPausedByCall).toBe(true);

      // While call is active, user presses Pause on lock-screen media notification
      sim.onLockScreenPause();

      // User explicit pause clears call auto-resume flag
      expect(sim.isPausedByCall).toBe(false);
      expect(sim.wasPlayingBeforeCall).toBe(false);

      // Call ends
      sim.onAudioFocusChange(AUDIOFOCUS_GAIN);

      // Playback remains strictly paused
      expect(sim.isPlaying).toBe(false);
      expect(usePlayerStore.getState().isPlaying).toBe(false);
      expect(usePlayerStore.getState().currentTime).toBe(142.5);
    });

    it('lock-screen PLAY during active phone call overrides call pause', async () => {
      usePlayerStore.setState({
        currentSong: mockSongs[6],
        queue: [...mockSongs],
        queueIndex: 6,
        isPlaying: true,
        currentTime: 142.5
      });

      sim.loadQueue(mockSongs, 6, 142500);

      // Call arrives
      sim.onAudioFocusChange(AUDIOFOCUS_LOSS_TRANSIENT);
      expect(sim.isPausedByCall).toBe(true);

      // User intentionally presses Play on lock screen while on call
      await sim.onLockScreenPlay();
      expect(sim.isPlaying).toBe(true);
      expect(sim.isPausedByCall).toBe(false);

      // Call ends later
      sim.onAudioFocusChange(AUDIOFOCUS_GAIN);

      // Remains playing without resetting to 142.5s
      expect(sim.isPlaying).toBe(true);
      expect(usePlayerStore.getState().isPlaying).toBe(true);
    });

    it('lock-screen NEXT during active phone call advances queue and prevents reverting to old call position', () => {
      usePlayerStore.setState({
        currentSong: mockSongs[6],
        queue: [...mockSongs],
        queueIndex: 6,
        isPlaying: true,
        currentTime: 142.5
      });

      sim.loadQueue(mockSongs, 6, 142500);

      // Call arrives
      sim.onAudioFocusChange(AUDIOFOCUS_LOSS_TRANSIENT);
      expect(sim.isPausedByCall).toBe(true);
      expect(sim.savedIndexBeforeCall).toBe(6);

      // User presses Next on lock screen during call
      virtualTime += 500;
      sim.onLockScreenNext();

      // Native moved to track 8 (index 7) and reset call pause flags
      expect(sim.currentMediaItemIndex).toBe(7);
      expect(sim.isPausedByCall).toBe(false);
      expect(sim.wasPlayingBeforeCall).toBe(false);

      // Store reflects track 8
      expect(usePlayerStore.getState().currentSong?.id).toBe('track-8');
      expect(usePlayerStore.getState().queueIndex).toBe(7);

      // Call ends -> must NOT jump back to Track 7 or seek to 142.5s!
      sim.onAudioFocusChange(AUDIOFOCUS_GAIN);
      expect(sim.currentMediaItemIndex).toBe(7);
      expect(usePlayerStore.getState().currentSong?.id).toBe('track-8');
    });

    it('lock-screen PREVIOUS during active phone call updates position and cancels old call auto-resume', () => {
      usePlayerStore.setState({
        currentSong: mockSongs[6],
        queue: [...mockSongs],
        queueIndex: 6,
        isPlaying: true,
        currentTime: 142.5
      });

      sim.loadQueue(mockSongs, 6, 142500);

      // Call arrives at 142.5s
      sim.onAudioFocusChange(AUDIOFOCUS_LOSS_TRANSIENT);
      expect(sim.isPausedByCall).toBe(true);

      // User presses Previous on lock screen: seeks to beginning of track 7
      virtualTime += 500;
      sim.onLockScreenPrevious();

      expect(sim.currentPositionMs).toBe(0);
      expect(sim.isPausedByCall).toBe(false);
      expect(sim.wasPlayingBeforeCall).toBe(false);

      // Call ends -> must NOT restore 142.5s
      sim.onAudioFocusChange(AUDIOFOCUS_GAIN);
      expect(sim.currentPositionMs).toBe(0);
    });

    it('high-frequency lock-screen control spam (next -> play -> prev -> pause) during ringing state remains coherent', () => {
      usePlayerStore.setState({
        currentSong: mockSongs[0],
        queue: [...mockSongs],
        queueIndex: 0,
        isPlaying: true,
        currentTime: 30
      });

      sim.loadQueue(mockSongs, 0, 30000);

      // Call rings (transient focus loss)
      sim.onAudioFocusChange(AUDIOFOCUS_LOSS_TRANSIENT);
      expect(sim.isPausedByCall).toBe(true);

      // Rapid lock screen button clicks
      virtualTime += 350;
      sim.onLockScreenNext(); // to track-2

      virtualTime += 350;
      sim.onLockScreenPlay(); // user plays

      virtualTime += 350;
      sim.onLockScreenPrevious(); // user presses previous to track-1

      virtualTime += 350;
      sim.onLockScreenPause(); // user pauses

      // State must be completely coherent: not NaN, valid song, valid index
      const state = usePlayerStore.getState();
      expect(state.currentSong).not.toBeNull();
      expect(state.queueIndex).toBeGreaterThanOrEqual(0);
      expect(Number.isFinite(state.currentTime)).toBe(true);
      expect(state.isPlaying).toBe(false);

      // Call finally ends
      sim.onAudioFocusChange(AUDIOFOCUS_GAIN);
      expect(usePlayerStore.getState().isPlaying).toBe(false); // was manually paused at end of spam
    });
  });
});

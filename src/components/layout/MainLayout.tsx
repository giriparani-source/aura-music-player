import React, { useEffect, useRef, Suspense, lazy } from 'react';
import { Routes, Route, Navigate, useLocation, useNavigate } from 'react-router-dom';
import { NavigationTab } from '../../types/music';
import { Sidebar } from './Sidebar';
import { Header } from './Header';
import { MobileBottomNav } from './MobileBottomNav';
import { BottomPlayer } from '../player/BottomPlayer';
import { QueueToast } from '../common/QueueToast';
import { PwaInstallBanner } from '../common/PwaInstallBanner';
import { useLibraryStore } from '../../store/useLibraryStore';
import { usePlayerStore } from '../../store/usePlayerStore';
import { useJamStore } from '../../store/useJamStore';
import { useProfileStore } from '../../store/useProfileStore';
import {
  androidMediaBridge,
  AppShortcutTarget,
  registerBackButtonHandler
} from '../../services/androidMediaBridge';
import { audioService } from '../../services/audioService';
import { TOP_50_TRACKS } from '../../services/inbuiltPlaylistsService';

// Code-split heavy views and modals with React.lazy() for fast initial load
const HomeView = lazy(() => import('../views/HomeView').then((m) => ({ default: m.HomeView })));
const LibraryView = lazy(() => import('../views/LibraryView').then((m) => ({ default: m.LibraryView })));
const SearchView = lazy(() => import('../views/SearchView').then((m) => ({ default: m.SearchView })));
const SettingsView = lazy(() => import('../views/SettingsView').then((m) => ({ default: m.SettingsView })));
const RadioView = lazy(() => import('../views/RadioView').then((m) => ({ default: m.RadioView })));

const NowPlayingModal = lazy(() => import('../player/NowPlayingModal').then((m) => ({ default: m.NowPlayingModal })));
const QueueSheet = lazy(() => import('../player/QueueSheet').then((m) => ({ default: m.QueueSheet })));
const JamModal = lazy(() => import('../jam/JamModal').then((m) => ({ default: m.JamModal })));
const ProfileModal = lazy(() => import('../profile/ProfileModal').then((m) => ({ default: m.ProfileModal })));

const ViewSkeleton: React.FC = () => (
  <div className="p-6 sm:p-8 space-y-6 max-w-7xl mx-auto animate-pulse select-none">
    <div className="flex items-center justify-between">
      <div className="h-8 w-48 bg-white/10 rounded-2xl" />
      <div className="h-8 w-24 bg-white/10 rounded-full" />
    </div>
    <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3.5">
      {[...Array(6)].map((_, i) => (
        <div key={i} className="aspect-square rounded-2xl bg-white/5 border border-white/5" />
      ))}
    </div>
    <div className="h-28 w-full bg-white/5 rounded-3xl border border-white/5" />
  </div>
);

/**
 * Bidirectional route map: tab ID ↔ URL path.
 * Used by useRouteSync() to keep Zustand activeTab and URL in lockstep.
 */
const TAB_ROUTES: Record<NavigationTab, string> = {
  home: '/',
  library: '/library',
  search: '/search',
  radio: '/radio',
  playlists: '/library',
  settings: '/settings'
};

const PATH_TO_TAB: Record<string, NavigationTab> = {
  '/': 'home',
  '/library': 'library',
  '/search': 'search',
  '/radio': 'radio',
  '/settings': 'settings'
};

/**
 * Bidirectional sync hook: keeps URL ↔ Zustand activeTab in lockstep.
 * - When the URL changes (browser back/forward, Link click): updates activeTab in Zustand.
 * - When activeTab changes programmatically (setActiveTab from any component): navigates to the correct URL.
 * This ensures ALL existing setActiveTab() callers continue working without modification.
 */
function useRouteSync() {
  const location = useLocation();
  const navigate = useNavigate();
  const activeTab = useLibraryStore((s) => s.activeTab);
  const setActiveTab = useLibraryStore((s) => s.setActiveTab);
  // Guard against infinite sync loops
  const syncSource = useRef<'url' | 'store' | null>(null);

  // URL → Store: When location changes, update Zustand activeTab
  useEffect(() => {
    if (syncSource.current === 'store') {
      syncSource.current = null;
      return;
    }
    const tab = PATH_TO_TAB[location.pathname];
    if (tab && tab !== activeTab) {
      syncSource.current = 'url';
      setActiveTab(tab);
    }
  }, [location.pathname]);

  // Store → URL: When activeTab changes, navigate to the correct URL
  useEffect(() => {
    if (syncSource.current === 'url') {
      syncSource.current = null;
      return;
    }
    const targetPath = TAB_ROUTES[activeTab] || '/';
    if (location.pathname !== targetPath) {
      syncSource.current = 'store';
      navigate(targetPath, { replace: false });
    }
  }, [activeTab]);
}

export const MainLayout: React.FC = () => {
  const { loadLibrary, isLoading, toggleFavorite } = useLibraryStore();
  const currentSong = usePlayerStore((s) => s.currentSong);
  const togglePlay = usePlayerStore((s) => s.togglePlay);
  const nextSong = usePlayerStore((s) => s.nextSong);
  const previousSong = usePlayerStore((s) => s.previousSong);
  const seek = usePlayerStore((s) => s.seek);
  const isNowPlayingOpen = usePlayerStore((s) => s.isNowPlayingOpen);
  const setNowPlayingOpen = usePlayerStore((s) => s.setNowPlayingOpen);
  const isQueueOpen = usePlayerStore((s) => s.isQueueOpen);
  const setQueueOpen = usePlayerStore((s) => s.setQueueOpen);

  // Load library and initialize native media bridge on startup
  useEffect(() => {
    registerBackButtonHandler(() => {
      // 1. If any browser history modal entry is present (e.g. InbuiltPlaylistModal pushState)
      if (window.history.state && window.history.state.modal) {
        window.history.back();
        return true;
      }

      // 2. Check if Jam room modal is open
      const jam = useJamStore.getState();
      if (jam.isJamModalOpen) {
        jam.setJamModalOpen(false);
        return true;
      }

      // 3. Check if Profile modal is open
      const profile = useProfileStore.getState();
      if (profile.isProfileModalOpen) {
        profile.setProfileModalOpen(false);
        return true;
      }

      // 4. Check if Queue Drawer is open (must be closed before NowPlayingModal)
      const player = usePlayerStore.getState();
      if (player.isQueueOpen) {
        player.setQueueOpen(false);
        return true;
      }

      // 5. Check if Now Playing Modal is open
      if (player.isNowPlayingOpen) {
        // If user is on lyrics, equalizer, visualizer, or insights: return to artwork tab first
        if (player.activeModalTab !== 'artwork') {
          player.setActiveModalTab('artwork');
          return true;
        }
        // If already on artwork tab, collapse the full player to the bottom player bar
        player.setNowPlayingOpen(false);
        return true;
      }

      // 7. Check if Library has an active playlist view open
      const library = useLibraryStore.getState();
      if (library.activePlaylistId !== null) {
        library.setActivePlaylistId(null);
        return true;
      }

      // 8. If on a non-home tab (search, library, settings, radio, etc.), go back to 'home'
      if (library.activeTab !== 'home') {
        library.setActiveTab('home');
        return true;
      }

      // 9. If on home with an active search query, clear it
      if (library.searchQuery) {
        library.setSearchQuery('');
        return true;
      }

      // 10. Reached root Home screen with no modals -> minimize app to keep music playing in background
      return false;
    });

    const applyAppShortcut = (target: AppShortcutTarget) => {
      const library = useLibraryStore.getState();
      const player = usePlayerStore.getState();

      // Close open overlays so the shortcut destination is immediately visible
      if (player.isQueueOpen) player.setQueueOpen(false);
      if (player.isNowPlayingOpen) player.setNowPlayingOpen(false);
      useJamStore.getState().setJamModalOpen(false);
      useProfileStore.getState().setProfileModalOpen(false);

      switch (target) {
        case 'liked_songs':
          library.setActiveTab('library');
          library.setLibrarySubTab('playlists');
          library.setActivePlaylistId('smart-favorites');
          break;
        case 'search':
          library.setActiveTab('search');
          break;
        case 'live_radio':
          library.setActiveTab('radio');
          break;
        case 'auraflow': {
          library.setActiveTab('home');
          player.setAuraFlow(true);
          if (!player.currentSong) {
            const seedPool = library.songs.length > 0 ? library.songs : TOP_50_TRACKS;
            if (seedPool.length > 0) {
              const queueSlice = seedPool.slice(0, 20);
              const seedIdx = Math.floor(Math.random() * queueSlice.length);
              const seed = queueSlice[seedIdx];
              player.playSong({ ...seed, isAuraFlow: true }, queueSlice, seedIdx).catch(() => {});
            }
          } else if (!player.isPlaying) {
            player.togglePlay();
          }
          break;
        }
      }
    };

    let shortcutReceivedLive = false;
    const unsubscribeShortcut = androidMediaBridge.onAppShortcut((target) => {
      shortcutReceivedLive = true;
      applyAppShortcut(target);
    });

    const initApp = async () => {
      await loadLibrary();
      // Restore previous Spotify-style playback session (last song, exact position, queue)
      await usePlayerStore.getState().restorePlaybackSession();
      const pendingShortcut = await androidMediaBridge.consumePendingShortcut();
      if (pendingShortcut && !shortcutReceivedLive) {
        applyAppShortcut(pendingShortcut);
      }
    };
    initApp();
    androidMediaBridge.init();

    const handleSaveSession = () => {
      usePlayerStore.getState().persistSessionImmediate();
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        handleSaveSession();
        const currentSong = usePlayerStore.getState().currentSong;
        const isDownloaded = Boolean(
          currentSong?.isDownloaded ||
          (currentSong && useLibraryStore.getState().downloadedSongIds.has(currentSong.id))
        );
        if (
          currentSong?.isForegroundOnly &&
          !isDownloaded &&
          audioService.isUsingCloudPlayer &&
          usePlayerStore.getState().isPlaying
        ) {
          usePlayerStore.getState().togglePlay();
        }
      }
    };

    window.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pagehide', handleSaveSession);
    window.addEventListener('beforeunload', handleSaveSession);

    // This app-boundary subscription avoids circular dependencies while syncing native media.
    // Only sync track metadata on actual track change or play/pause state change.
    // High-frequency currentTime updates (4x/sec) are excluded to prevent flooding
    // Android IPC and foreground service intents during screen-off deep sleep.
    const unsubscribe = usePlayerStore.subscribe((state, previousState) => {
      if (
        state.currentSong !== previousState.currentSong ||
        state.isPlaying !== previousState.isPlaying
      ) {
        androidMediaBridge.syncTrackMetadata(
          state.currentSong,
          state.isPlaying,
          state.currentTime,
          state.duration
        );
      }
    });

    return () => {
      window.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pagehide', handleSaveSession);
      window.removeEventListener('beforeunload', handleSaveSession);
      unsubscribeShortcut();
      unsubscribe();
    };
  }, [loadLibrary]);

  // Global Keyboard Navigation
  // Notice: Reads currentTime directly from usePlayerStore.getState() on keydown
  // to avoid re-rendering MainLayout 4 times per second on every audio timeupdate!
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (
        document.activeElement?.tagName === 'INPUT' ||
        document.activeElement?.tagName === 'TEXTAREA' ||
        document.activeElement?.tagName === 'SELECT'
      ) {
        return;
      }

      const curTime = usePlayerStore.getState().currentTime || 0;

      switch (e.code) {
        case 'Space':
          e.preventDefault();
          togglePlay();
          break;
        case 'ArrowRight':
          e.preventDefault();
          seek(curTime + 5);
          break;
        case 'ArrowLeft':
          e.preventDefault();
          seek(Math.max(0, curTime - 5));
          break;
        case 'KeyN':
          e.preventDefault();
          nextSong();
          break;
        case 'KeyP':
          e.preventDefault();
          previousSong();
          break;
        case 'KeyF':
          if (currentSong) {
            e.preventDefault();
            toggleFavorite(currentSong.id, currentSong);
          }
          break;
        case 'Escape':
          if (isQueueOpen) {
            setQueueOpen(false);
          } else if (isNowPlayingOpen) {
            setNowPlayingOpen(false);
          }
          break;
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [togglePlay, nextSong, previousSong, seek, currentSong, isNowPlayingOpen, isQueueOpen, toggleFavorite, setNowPlayingOpen, setQueueOpen]);

  // Bidirectional URL ↔ Zustand sync
  useRouteSync();

  return (
    <div className="flex h-screen w-screen bg-[#0A0910] text-[#e5e0eb] overflow-hidden">
      {/* Desktop Sidebar */}
      <Sidebar />

      {/* Main Content Area */}
      <div className="flex-1 flex flex-col min-w-0 h-full overflow-hidden relative">
        <Header />

        {/* Scrollable View Content with URL-based Routes */}
        <main className="flex-1 overflow-y-auto pb-[calc(9.5rem+env(safe-area-inset-bottom,0px))] md:pb-24">
          {isLoading ? (
            <div className="flex flex-col items-center justify-center h-64 text-neutral-500">
              <div className="w-8 h-8 rounded-full border-2 border-[#9d4edd] border-t-transparent animate-spin mb-3" />
              <p className="text-xs font-medium">Loading library...</p>
            </div>
          ) : (
            <Suspense fallback={<ViewSkeleton />}>
              <Routes>
                <Route path="/" element={<HomeView />} />
                <Route path="/local" element={<Navigate to="/library" replace />} />
                <Route path="/library" element={<LibraryView />} />
                <Route path="/search" element={<SearchView />} />
                <Route path="/radio" element={<RadioView />} />
                <Route path="/settings" element={<SettingsView />} />
                <Route path="*" element={<Navigate to="/" replace />} />
              </Routes>
            </Suspense>
          )}
        </main>

        {/* Persistent Bottom Player Bar */}
        <BottomPlayer />

        {/* Mobile Bottom Navigation */}
        <MobileBottomNav />

        {/* Floating Queue Toast */}
        <QueueToast />

        {/* Code-split Modals in Suspense */}
        <Suspense fallback={null}>
          {isNowPlayingOpen && <NowPlayingModal />}
          {isQueueOpen && <QueueSheet />}
          <JamModal />
          <ProfileModal />
        </Suspense>

        {/* PWA Install Notification Prompt */}
        <PwaInstallBanner />
      </div>
    </div>
  );
};

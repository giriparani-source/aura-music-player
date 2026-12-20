import { describe, it, expect } from 'vitest';
import {
  MINI_PLAYER_GESTURE_THRESHOLDS,
  resolveMiniPlayerDragAxis,
  resolveMiniPlayerSwipeAction,
  computeMiniPlayerDragStyle,
  isMiniPlayerDoubleTap
} from '../miniPlayerGestures';

describe('miniPlayerGestures', () => {
  describe('resolveMiniPlayerDragAxis', () => {
    it('returns null below axisLockPx threshold', () => {
      expect(resolveMiniPlayerDragAxis(3, 4, null)).toBeNull();
      expect(resolveMiniPlayerDragAxis(-7, 7, null)).toBeNull();
    });

    it('locks to x axis when horizontal movement dominates', () => {
      expect(resolveMiniPlayerDragAxis(12, 3, null)).toBe('x');
      expect(resolveMiniPlayerDragAxis(-15, 5, null)).toBe('x');
      expect(resolveMiniPlayerDragAxis(8, 8, null)).toBe('x');
    });

    it('locks to y axis only for downward drags', () => {
      expect(resolveMiniPlayerDragAxis(2, 12, null)).toBe('y');
      expect(resolveMiniPlayerDragAxis(2, -12, null)).toBeNull();
    });

    it('preserves already locked axis', () => {
      expect(resolveMiniPlayerDragAxis(0, 50, 'x')).toBe('x');
      expect(resolveMiniPlayerDragAxis(50, 0, 'y')).toBe('y');
    });
  });

  describe('resolveMiniPlayerSwipeAction', () => {
    it('maps horizontal swipe left to next and swipe right to prev', () => {
      expect(resolveMiniPlayerSwipeAction(-MINI_PLAYER_GESTURE_THRESHOLDS.horizontalPx, 0, 'x')).toBe('next');
      expect(resolveMiniPlayerSwipeAction(-90, 10, 'x')).toBe('next');
      expect(resolveMiniPlayerSwipeAction(MINI_PLAYER_GESTURE_THRESHOLDS.horizontalPx, 0, 'x')).toBe('prev');
      expect(resolveMiniPlayerSwipeAction(90, -10, 'x')).toBe('prev');
    });

    it('ignores horizontal swipes below threshold', () => {
      expect(resolveMiniPlayerSwipeAction(-40, 0, 'x')).toBeNull();
      expect(resolveMiniPlayerSwipeAction(54, 0, 'x')).toBeNull();
    });

    it('maps downward vertical swipe past threshold to dismiss', () => {
      expect(resolveMiniPlayerSwipeAction(0, MINI_PLAYER_GESTURE_THRESHOLDS.verticalDismissPx, 'y')).toBe('dismiss');
      expect(resolveMiniPlayerSwipeAction(10, 80, 'y')).toBe('dismiss');
      expect(resolveMiniPlayerSwipeAction(0, 30, 'y')).toBeNull();
      expect(resolveMiniPlayerSwipeAction(0, -80, 'y')).toBeNull();
    });

    it('returns null when axis is unlocked', () => {
      expect(resolveMiniPlayerSwipeAction(-100, 100, null)).toBeNull();
    });
  });

  describe('computeMiniPlayerDragStyle', () => {
    it('clamps horizontal drag and fades slightly', () => {
      const style = computeMiniPlayerDragStyle(-200, 40, 'x');
      expect(style.x).toBe(-130);
      expect(style.y).toBe(0);
      expect(style.opacity).toBeGreaterThanOrEqual(0.65);
      expect(style.opacity).toBeLessThan(1);
    });

    it('clamps downward drag and fades toward dismiss', () => {
      const style = computeMiniPlayerDragStyle(30, 150, 'y');
      expect(style.x).toBe(0);
      expect(style.y).toBe(120);
      expect(style.opacity).toBeCloseTo(0.25);
    });

    it('returns neutral style for upward or unlocked drag', () => {
      expect(computeMiniPlayerDragStyle(0, -40, 'y')).toEqual({ x: 0, y: 0, opacity: 1 });
      expect(computeMiniPlayerDragStyle(20, 20, null)).toEqual({ x: 0, y: 0, opacity: 1 });
    });
  });

  describe('isMiniPlayerDoubleTap', () => {
    it('detects double taps within the window', () => {
      expect(isMiniPlayerDoubleTap(1000, 1180)).toBe(true);
      expect(isMiniPlayerDoubleTap(1000, 1000 + MINI_PLAYER_GESTURE_THRESHOLDS.doubleTapMs)).toBe(true);
    });

    it('rejects first tap, slow taps, and out-of-order timestamps', () => {
      expect(isMiniPlayerDoubleTap(0, 1000)).toBe(false);
      expect(isMiniPlayerDoubleTap(1000, 1000 + MINI_PLAYER_GESTURE_THRESHOLDS.doubleTapMs + 1)).toBe(false);
      expect(isMiniPlayerDoubleTap(1200, 1000)).toBe(false);
    });
  });
});

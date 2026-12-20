export type MiniPlayerSwipeAction = 'next' | 'prev' | 'dismiss' | null;

export type MiniPlayerDragAxis = 'x' | 'y' | null;

export interface MiniPlayerGestureThresholds {
  axisLockPx: number;
  horizontalPx: number;
  verticalDismissPx: number;
  doubleTapMs: number;
}

export const MINI_PLAYER_GESTURE_THRESHOLDS: MiniPlayerGestureThresholds = {
  axisLockPx: 8,
  horizontalPx: 55,
  verticalDismissPx: 48,
  doubleTapMs: 280
};

/**
 * Locks swipe axis once pointer movement exceeds axisLockPx.
 * Upward vertical swipes are ignored for dismiss (only downward drags lock Y).
 */
export function resolveMiniPlayerDragAxis(
  dx: number,
  dy: number,
  currentAxis: MiniPlayerDragAxis,
  axisLockPx: number = MINI_PLAYER_GESTURE_THRESHOLDS.axisLockPx
): MiniPlayerDragAxis {
  if (currentAxis) return currentAxis;
  const absX = Math.abs(dx);
  const absY = Math.abs(dy);
  if (absX < axisLockPx && absY < axisLockPx) return null;
  if (absX >= absY) return 'x';
  return dy > 0 ? 'y' : null;
}

/**
 * Evaluates a completed swipe gesture into a playback action.
 */
export function resolveMiniPlayerSwipeAction(
  dx: number,
  dy: number,
  axis: MiniPlayerDragAxis,
  thresholds: MiniPlayerGestureThresholds = MINI_PLAYER_GESTURE_THRESHOLDS
): MiniPlayerSwipeAction {
  if (axis === 'x') {
    if (dx <= -thresholds.horizontalPx) return 'next';
    if (dx >= thresholds.horizontalPx) return 'prev';
    return null;
  }
  if (axis === 'y' && dy >= thresholds.verticalDismissPx) {
    return 'dismiss';
  }
  return null;
}

/**
 * Computes damped visual drag offset and opacity for smooth 60fps feedback.
 */
export function computeMiniPlayerDragStyle(
  dx: number,
  dy: number,
  axis: MiniPlayerDragAxis
): { x: number; y: number; opacity: number } {
  if (axis === 'x') {
    const clampedX = Math.max(-130, Math.min(130, dx));
    const opacity = Math.max(0.65, 1 - Math.abs(clampedX) / 280);
    return { x: clampedX, y: 0, opacity };
  }
  if (axis === 'y' && dy > 0) {
    const clampedY = Math.min(120, dy);
    const opacity = Math.max(0.25, 1 - clampedY / 110);
    return { x: 0, y: clampedY, opacity };
  }
  return { x: 0, y: 0, opacity: 1 };
}

/**
 * Returns true if two tap timestamps fall within the double-tap window.
 */
export function isMiniPlayerDoubleTap(
  previousTapMs: number,
  currentTapMs: number,
  windowMs: number = MINI_PLAYER_GESTURE_THRESHOLDS.doubleTapMs
): boolean {
  if (previousTapMs <= 0) return false;
  const delta = currentTapMs - previousTapMs;
  return delta >= 0 && delta <= windowMs;
}

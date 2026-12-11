// Mobile touch gestures for the reader: pure, DOM-free, test-pinned.
//
// The reader's action handlers already exist for mouse/keyboard (click to
// advance, wheel-up for the backlog, hold-Esc to skip). A touch port has to
// map the same actions onto finger gestures without ever double-firing: the
// browser emits a synthetic `click` after a touch tap, and the OS back
// gesture owns the screen edges.
//
//  - TAP     stationary lift (< slop, < hold): no action, click passes
//            through so the existing advance handler runs exactly once
//  - HOLD    stationary for `holdSkipMs`: start skip on the timer, end on
//            lift/cancel, and swallow the trailing click
//  - SWIPE   axis-locked travel past `swipeThresholdPx`:
//            down = backlog, up = hide text, left = advance, right = backlog.
//            Vertical swipes are dead inside a scrollable overflow, and both
//            axes are dead on the top HUD / side back-gesture edges.
//  - 2-FINGER quick tap = hide/show text, cancelled by any movement
//
// Every decision is made from explicit `timeMs` values and `tick(nowMs)`, so
// the state machine never reads a clock or touches an Event object: the UI
// layer feeds pointer samples and schedules exactly one timer from
// `nextHoldDeadline()`.

export type TouchAction = "backlog" | "hide-text" | "advance" | "hold-skip-start" | "hold-skip-end";

export type TouchAxis = "horizontal" | "vertical" | "diagonal" | null;

export interface TouchConfig {
  /** Movement below this (px) is still a tap. */
  tapSlopPx: number;
  /** Travel past this (px) turns a drag into a swipe. */
  swipeThresholdPx: number;
  /** Dominant axis must lead the other by this factor (axis lock). */
  axisRatio: number;
  /** Stationary single-finger hold that starts skip. */
  holdSkipMs: number;
  /** Max press-to-lift span for a two-finger tap. */
  twoFingerTapMs: number;
  /** Swipe-down starting above this y is ignored (status bar / top HUD). */
  topEdgeExcludePx: number;
  /** Horizontal swipes starting within this x of either border are ignored. */
  sideEdgeExcludePx: number;
}

export const DEFAULT_TOUCH_CONFIG: TouchConfig = {
  tapSlopPx: 10,
  swipeThresholdPx: 56,
  axisRatio: 1.5,
  holdSkipMs: 600,
  twoFingerTapMs: 300,
  topEdgeExcludePx: 48,
  sideEdgeExcludePx: 28,
};

/** How long a gesture may swallow the synthetic `click` after release. */
export const TOUCH_CLICK_SUPPRESS_MS = 400;

export interface TouchPointerInput {
  pointerId: number;
  x: number;
  y: number;
  timeMs: number;
  viewportWidth: number;
  viewportHeight: number;
  /** Touch began inside a scrollable overflow (`overflow: auto/scroll`). */
  inScrollableOverflow?: boolean;
  /** Touch began on a HUD button, choice, link or input. */
  inInteractive?: boolean;
}

export interface TouchMoveInput {
  pointerId: number;
  x: number;
  y: number;
  timeMs: number;
}

interface PointerRecord {
  startX: number;
  startY: number;
  x: number;
  y: number;
}

export interface TouchTracker {
  onDown(input: TouchPointerInput): TouchAction[];
  onMove(input: TouchMoveInput): TouchAction[];
  tick(nowMs: number): TouchAction[];
  onUp(input: TouchMoveInput): TouchAction[];
  onCancel(): TouchAction[];
  consumeClickSuppression(nowMs?: number): boolean;
  isHoldSkipActive(): boolean;
  nextHoldDeadline(): number | null;
}

const finite = (n: number | undefined): n is number => typeof n === "number" && Number.isFinite(n);

/** Keep a caller-supplied override only when it is a usable number. */
function tune(value: number | undefined, fallback: number, min = Number.NEGATIVE_INFINITY): number {
  return finite(value) && value >= min ? value : fallback;
}

function mergeConfig(partial?: Partial<TouchConfig>): TouchConfig {
  return {
    tapSlopPx: tune(partial?.tapSlopPx, DEFAULT_TOUCH_CONFIG.tapSlopPx, 0),
    swipeThresholdPx: tune(partial?.swipeThresholdPx, DEFAULT_TOUCH_CONFIG.swipeThresholdPx, 0),
    axisRatio: tune(partial?.axisRatio, DEFAULT_TOUCH_CONFIG.axisRatio, 1),
    holdSkipMs: tune(partial?.holdSkipMs, DEFAULT_TOUCH_CONFIG.holdSkipMs, 1),
    twoFingerTapMs: tune(partial?.twoFingerTapMs, DEFAULT_TOUCH_CONFIG.twoFingerTapMs, 0),
    topEdgeExcludePx: tune(partial?.topEdgeExcludePx, DEFAULT_TOUCH_CONFIG.topEdgeExcludePx, 0),
    sideEdgeExcludePx: tune(partial?.sideEdgeExcludePx, DEFAULT_TOUCH_CONFIG.sideEdgeExcludePx, 0),
  };
}

/**
 * Deterministic touch gesture classifier. Feed pointer samples in, collect
 * reader actions out. One instance serves one surface; `pointerId` values are
 * taken verbatim from the caller.
 */
export class TouchGestureTracker implements TouchTracker {
  private readonly cfg: TouchConfig;
  private pointers = new Map<number, PointerRecord>();
  private startX = 0;
  private startY = 0;
  private startMs = 0;
  private viewportWidth = 0;
  private inOverflow = false;
  private ignored = false;
  private moved = false;
  private axis: TouchAxis = null;
  /** Gesture already produced an action (hold-skip / two-finger tap). */
  private consumed = false;
  private holdSkip = false;
  private twoFingerTap = false;
  private maxPointers = 0;
  private suppressClick = false;
  private suppressAt = 0;

  constructor(config?: Partial<TouchConfig>) {
    this.cfg = mergeConfig(config);
  }

  /** Finger down. Returns actions completed by this event (rare: none). */
  onDown(input: TouchPointerInput): TouchAction[] {
    if (!finite(input.x) || !finite(input.y) || !finite(input.timeMs)) return [];
    if (!finite(input.pointerId)) return [];

    if (this.pointers.size === 0) {
      this.endGesture();
      this.startX = input.x;
      this.startY = input.y;
      this.startMs = input.timeMs;
      this.viewportWidth = finite(input.viewportWidth) ? input.viewportWidth : 0;
      this.inOverflow = input.inScrollableOverflow === true;
      this.ignored = input.inInteractive === true;
      this.pointers.set(input.pointerId, { startX: input.x, startY: input.y, x: input.x, y: input.y });
      this.maxPointers = 1;
      return [];
    }

    this.pointers.set(input.pointerId, { startX: input.x, startY: input.y, x: input.x, y: input.y });
    this.maxPointers = Math.max(this.maxPointers, this.pointers.size);
    if (this.ignored) return [];

    const actions: TouchAction[] = [];
    if (this.pointers.size === 2) {
      // A quick second finger cancels hold-skip and arms the two-finger tap.
      const quick = !this.moved && input.timeMs - this.startMs <= this.cfg.twoFingerTapMs;
      if (quick) {
        if (this.holdSkip) {
          this.holdSkip = false;
          actions.push("hold-skip-end");
        }
        this.twoFingerTap = true;
      } else {
        // A late second finger is neither a tap nor a swipe.
        this.consumed = true;
      }
    } else {
      // Third finger or more: the OS is doing something else, give up.
      this.twoFingerTap = false;
      this.consumed = true;
      if (this.holdSkip) {
        this.holdSkip = false;
        actions.push("hold-skip-end");
      }
    }
    return actions;
  }

  /** Pointer travel. Emits `hold-skip-end` when movement kills an active hold. */
  onMove(input: TouchMoveInput): TouchAction[] {
    if (!finite(input.x) || !finite(input.y) || !finite(input.timeMs)) return [];
    const pointer = this.pointers.get(input.pointerId);
    if (!pointer) return [];
    pointer.x = input.x;
    pointer.y = input.y;
    if (this.ignored) return [];

    let travel = 0;
    for (const p of this.pointers.values()) {
      travel = Math.max(travel, Math.hypot(p.x - p.startX, p.y - p.startY));
    }
    if (travel <= this.cfg.tapSlopPx) return [];

    const actions: TouchAction[] = [];
    this.twoFingerTap = false;
    if (!this.moved) this.moved = true;
    if (this.holdSkip) {
      this.holdSkip = false;
      this.consumed = true;
      this.markClickSuppressed(input.timeMs);
      actions.push("hold-skip-end");
    }
    if (this.pointers.size > 1) {
      // Multi-finger drags are scrolls/pinches, never reader swipes.
      this.consumed = true;
      return actions;
    }
    // Commit the axis on the first decisive sample. The ambiguous band stays
    // unlocked so a fingerprint wobble cannot kill an intended swipe early;
    // `swipeAt` still rejects a genuinely diagonal release on its own.
    if (this.axis === null) {
      const axis = this.axisOf(pointer.x - pointer.startX, pointer.y - pointer.startY);
      if (axis !== "diagonal") this.axis = axis;
    }
    return actions;
  }

  /**
   * Hold-skip timer callback. The UI schedules it from `nextHoldDeadline()`;
   * calling it early is a no-op, so a tick may be repeated safely.
   */
  tick(nowMs: number): TouchAction[] {
    if (!finite(nowMs)) return [];
    if (this.ignored || this.moved || this.consumed || this.holdSkip) return [];
    if (this.pointers.size !== 1 || this.twoFingerTap) return [];
    if (nowMs - this.startMs < this.cfg.holdSkipMs) return [];
    this.holdSkip = true;
    this.consumed = true;
    return ["hold-skip-start"];
  }

  /** Finger up: resolves tap / hold / swipe into at most one action. */
  onUp(input: TouchMoveInput): TouchAction[] {
    if (!finite(input.x) || !finite(input.y) || !finite(input.timeMs)) return [];
    const pointer = this.pointers.get(input.pointerId);
    if (!pointer) return [];
    pointer.x = input.x;
    pointer.y = input.y;
    const travel = Math.hypot(input.x - pointer.startX, input.y - pointer.startY);
    if (travel > this.cfg.tapSlopPx) {
      this.moved = true;
      this.twoFingerTap = false;
    }
    this.pointers.delete(input.pointerId);

    if (this.ignored) {
      if (this.pointers.size === 0) this.endGesture();
      return [];
    }

    if (this.holdSkip) {
      this.holdSkip = false;
      this.consumed = true;
      this.markClickSuppressed(input.timeMs);
      if (this.pointers.size === 0) this.endGesture();
      return ["hold-skip-end"];
    }

    // Wait for the remaining fingers before deciding anything.
    if (this.pointers.size > 0) return [];

    const actions: TouchAction[] = [];
    const quick = input.timeMs - this.startMs <= this.cfg.twoFingerTapMs;
    if (this.twoFingerTap && !this.moved && quick) {
      this.markClickSuppressed(input.timeMs);
      actions.push("hide-text");
    } else if (this.maxPointers === 1 && !this.consumed) {
      const action = this.swipeAt(input.x, input.y);
      if (action) {
        this.markClickSuppressed(input.timeMs);
        actions.push(action);
      }
    }
    this.endGesture();
    return actions;
  }

  /** `pointercancel` / viewport teardown: close the gesture without actions. */
  onCancel(): TouchAction[] {
    const actions: TouchAction[] = this.holdSkip ? ["hold-skip-end"] : [];
    this.endGesture();
    return actions;
  }

  /**
   * True exactly once when the gesture that just ended must swallow the
   * synthetic `click` (hold-skip, hide-text, swipes). A plain tap returns
   * false so the existing click-to-advance handler keeps working.
   */
  consumeClickSuppression(nowMs?: number): boolean {
    if (!this.suppressClick) return false;
    this.suppressClick = false;
    if (finite(nowMs) && nowMs - this.suppressAt > TOUCH_CLICK_SUPPRESS_MS) return false;
    return true;
  }

  isHoldSkipActive(): boolean {
    return this.holdSkip;
  }

  /** Absolute time a hold-skip timer is still needed, else null. */
  nextHoldDeadline(): number | null {
    if (this.ignored || this.moved || this.consumed || this.holdSkip || this.twoFingerTap) return null;
    if (this.pointers.size !== 1) return null;
    return this.startMs + this.cfg.holdSkipMs;
  }

  private axisOf(dx: number, dy: number): TouchAxis {
    const adx = Math.abs(dx);
    const ady = Math.abs(dy);
    if (adx >= ady * this.cfg.axisRatio) return "horizontal";
    if (ady >= adx * this.cfg.axisRatio) return "vertical";
    return "diagonal";
  }

  /** Single-finger release: classify the whole displacement as a swipe,
   * respecting the axis locked on the first decisive move so a curved scroll
   * never flips into a horizontal swipe (or vice versa). */
  private swipeAt(x: number, y: number): TouchAction | null {
    const dx = x - this.startX;
    const dy = y - this.startY;
    const { swipeThresholdPx: threshold, axisRatio: ratio } = this.cfg;
    const adx = Math.abs(dx);
    const ady = Math.abs(dy);

    if (this.axis !== "horizontal") {
      if (dy >= threshold && ady >= adx * ratio) {
        // Scrollable dialogue owns vertical drags; the top strip is OS/HUD.
        if (this.inOverflow) return null;
        if (this.startY < this.cfg.topEdgeExcludePx) return null;
        return "backlog";
      }
      if (dy <= -threshold && ady >= adx * ratio) {
        if (this.inOverflow) return null;
        return "hide-text";
      }
    }
    if (this.axis !== "vertical") {
      if (dx <= -threshold && adx >= ady * ratio) {
        if (!this.insideHorizontalBand()) return null;
        return "advance";
      }
      if (dx >= threshold && adx >= ady * ratio) {
        if (!this.insideHorizontalBand()) return null;
        return "backlog";
      }
    }
    return null;
  }

  /** Side strips belong to the OS back gesture. Unknown width = no right edge. */
  private insideHorizontalBand(): boolean {
    if (this.startX < this.cfg.sideEdgeExcludePx) return false;
    const limit =
      this.viewportWidth > 0 ? this.viewportWidth - this.cfg.sideEdgeExcludePx : Number.POSITIVE_INFINITY;
    return this.startX <= limit;
  }

  private markClickSuppressed(atMs: number): void {
    this.suppressClick = true;
    this.suppressAt = atMs;
  }

  /** Clear per-gesture state. Click suppression survives until consumed. */
  private endGesture(): void {
    this.pointers.clear();
    this.startX = 0;
    this.startY = 0;
    this.startMs = 0;
    this.viewportWidth = 0;
    this.inOverflow = false;
    this.ignored = false;
    this.moved = false;
    this.axis = null;
    this.consumed = false;
    this.holdSkip = false;
    this.twoFingerTap = false;
    this.maxPointers = 0;
  }
}

export function createTouchTracker(config?: Partial<TouchConfig>): TouchGestureTracker {
  return new TouchGestureTracker(config);
}

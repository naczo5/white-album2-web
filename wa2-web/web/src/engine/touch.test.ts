import { describe, expect, it } from "vitest";
import {
  createTouchTracker,
  DEFAULT_TOUCH_CONFIG,
  TOUCH_CLICK_SUPPRESS_MS,
  TouchGestureTracker,
  type TouchPointerInput,
} from "./touch";

// Phone portrait viewport; the game frame is letterboxed, so the edges of
// the reported viewport are the OS back-gesture strips.
const VIEW_W = 390;
const VIEW_H = 844;

function tracker(config?: Parameters<typeof createTouchTracker>[0]): TouchGestureTracker {
  return createTouchTracker(config);
}

function down(
  t: TouchGestureTracker,
  x: number,
  y: number,
  timeMs: number,
  extra: Partial<TouchPointerInput> = {},
  pointerId = 1,
) {
  return t.onDown({ pointerId, x, y, timeMs, viewportWidth: VIEW_W, viewportHeight: VIEW_H, ...extra });
}

const move = (t: TouchGestureTracker, x: number, y: number, timeMs: number, pointerId = 1) =>
  t.onMove({ pointerId, x, y, timeMs });

const up = (t: TouchGestureTracker, x: number, y: number, timeMs: number, pointerId = 1) =>
  t.onUp({ pointerId, x, y, timeMs });

/** One-finger drag from (x0,y0) to (x1,y1) with a mid-move sample. */
function drag(
  t: TouchGestureTracker,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  startMs = 1000,
  extra: Partial<TouchPointerInput> = {},
) {
  down(t, x0, y0, startMs, extra);
  move(t, (x0 + x1) / 2, (y0 + y1) / 2, startMs + 60);
  return up(t, x1, y1, startMs + 120);
}

describe("touch config defaults", () => {
  it("ships the documented thresholds", () => {
    expect(DEFAULT_TOUCH_CONFIG).toEqual({
      tapSlopPx: 10,
      swipeThresholdPx: 56,
      axisRatio: 1.5,
      holdSkipMs: 600,
      twoFingerTapMs: 300,
      topEdgeExcludePx: 48,
      sideEdgeExcludePx: 28,
    });
    expect(TOUCH_CLICK_SUPPRESS_MS).toBe(400);
  });

  it("accepts partial overrides and ignores junk values", () => {
    const t = tracker({ holdSkipMs: 200, swipeThresholdPx: Number.NaN, axisRatio: 0 });
    down(t, 195, 500, 1000);
    expect(t.nextHoldDeadline()).toBe(1200);
    expect(t.tick(1199)).toEqual([]);
    expect(t.tick(1200)).toEqual(["hold-skip-start"]);
    // Junk overrides fall back to the defaults: -100 px is still a swipe.
    const s = tracker({ swipeThresholdPx: Number.NaN });
    expect(drag(s, 195, 600, 196, 500)).toEqual(["hide-text"]);
  });
});

describe("plain tap", () => {
  it("emits nothing and lets the click through so the reader advances", () => {
    const t = tracker();
    expect(down(t, 195, 500, 1000)).toEqual([]);
    expect(up(t, 197, 502, 1080)).toEqual([]);
    expect(t.consumeClickSuppression(1090)).toBe(false);
    expect(t.isHoldSkipActive()).toBe(false);
  });

  it("a wobble inside the tap slop is still a tap", () => {
    const t = tracker();
    down(t, 100, 400, 1000);
    expect(move(t, 108, 406, 1040)).toEqual([]);
    expect(up(t, 109, 407, 1080)).toEqual([]);
    expect(t.consumeClickSuppression(1090)).toBe(false);
  });

  it("a short non-swipe drag neither acts nor swallows the click", () => {
    const t = tracker();
    down(t, 195, 300, 1000);
    expect(move(t, 195, 330, 1050)).toEqual([]);
    expect(up(t, 195, 340, 1100)).toEqual([]);
    expect(t.consumeClickSuppression(1110)).toBe(false);
  });
});

describe("hold to skip", () => {
  it("starts skip at holdSkipMs and ends it on lift", () => {
    const t = tracker();
    down(t, 195, 500, 1000);
    expect(t.nextHoldDeadline()).toBe(1600);
    expect(t.isHoldSkipActive()).toBe(false);
    expect(t.tick(1599)).toEqual([]);
    expect(t.tick(1600)).toEqual(["hold-skip-start"]);
    expect(t.isHoldSkipActive()).toBe(true);
    expect(t.nextHoldDeadline()).toBeNull();
    // A repeated timer callback must not restart skip.
    expect(t.tick(1900)).toEqual([]);
    expect(up(t, 195, 500, 1950)).toEqual(["hold-skip-end"]);
    expect(t.isHoldSkipActive()).toBe(false);
  });

  it("swallows the synthetic click after the release, once", () => {
    const t = tracker();
    down(t, 195, 500, 1000);
    t.tick(1600);
    expect(up(t, 195, 500, 1700)).toEqual(["hold-skip-end"]);
    expect(t.consumeClickSuppression(1710)).toBe(true);
    expect(t.consumeClickSuppression(1720)).toBe(false);
  });

  it("a stale suppression window does not swallow a later click", () => {
    const t = tracker();
    down(t, 195, 500, 1000);
    t.tick(1600);
    up(t, 195, 500, 1700);
    expect(t.consumeClickSuppression(1700 + TOUCH_CLICK_SUPPRESS_MS + 1)).toBe(false);
    expect(t.consumeClickSuppression(1710)).toBe(false);
  });

  it("a lift before the deadline is a tap, not a skip", () => {
    const t = tracker();
    down(t, 195, 500, 1000);
    expect(up(t, 195, 500, 1500)).toEqual([]);
    expect(t.isHoldSkipActive()).toBe(false);
    expect(t.consumeClickSuppression(1510)).toBe(false);
  });

  it("a drag cancels the pending hold", () => {
    const t = tracker();
    down(t, 195, 500, 1000);
    expect(move(t, 195, 540, 1300)).toEqual([]);
    expect(t.nextHoldDeadline()).toBeNull();
    expect(t.tick(1700)).toEqual([]);
    expect(t.isHoldSkipActive()).toBe(false);
    expect(up(t, 195, 540, 1750)).toEqual([]);
    expect(t.consumeClickSuppression(1760)).toBe(false);
  });

  it("a drag that interrupts active skip ends it and swallows the click", () => {
    const t = tracker();
    down(t, 195, 500, 1000);
    expect(t.tick(1600)).toEqual(["hold-skip-start"]);
    expect(move(t, 195, 540, 1610)).toEqual(["hold-skip-end"]);
    expect(t.isHoldSkipActive()).toBe(false);
    // Release must not tap-advance: the gesture is consumed.
    expect(up(t, 195, 540, 1650)).toEqual([]);
    expect(t.consumeClickSuppression(1660)).toBe(true);
  });

  it("never arms on an interactive target", () => {
    const t = tracker();
    down(t, 20, 20, 1000, { inInteractive: true });
    expect(t.nextHoldDeadline()).toBeNull();
    expect(t.tick(5000)).toEqual([]);
    expect(up(t, 20, 20, 5100)).toEqual([]);
    expect(t.consumeClickSuppression(5110)).toBe(false);
  });

  it("is cancelled cleanly by onCancel", () => {
    const t = tracker();
    down(t, 195, 500, 1000);
    expect(t.tick(1600)).toEqual(["hold-skip-start"]);
    expect(t.onCancel()).toEqual(["hold-skip-end"]);
    expect(t.isHoldSkipActive()).toBe(false);
    expect(t.onCancel()).toEqual([]);
    expect(up(t, 195, 500, 1700)).toEqual([]);
  });
});

describe("two-finger tap", () => {
  it("hides the text box when both fingers lift quickly", () => {
    const t = tracker();
    expect(down(t, 120, 400, 1000)).toEqual([]);
    expect(down(t, 200, 420, 1060, {}, 2)).toEqual([]);
    // Two fingers down: no hold-skip timer may fire.
    expect(t.nextHoldDeadline()).toBeNull();
    expect(t.tick(2000)).toEqual([]);
    expect(up(t, 120, 400, 1120)).toEqual([]);
    expect(up(t, 200, 420, 1180, 2)).toEqual(["hide-text"]);
    expect(t.consumeClickSuppression(1190)).toBe(true);
  });

  it("is cancelled when a finger moves", () => {
    const t = tracker();
    down(t, 120, 400, 1000);
    down(t, 200, 420, 1060, {}, 2);
    expect(move(t, 120, 450, 1100)).toEqual([]);
    expect(up(t, 120, 450, 1120)).toEqual([]);
    expect(up(t, 200, 420, 1180, 2)).toEqual([]);
    expect(t.consumeClickSuppression(1190)).toBe(false);
  });

  it("is cancelled when the second finger lands too late", () => {
    const t = tracker();
    down(t, 120, 400, 1000);
    down(t, 200, 420, 1000 + DEFAULT_TOUCH_CONFIG.twoFingerTapMs + 1, {}, 2);
    expect(up(t, 120, 400, 1400)).toEqual([]);
    expect(up(t, 200, 420, 1410, 2)).toEqual([]);
    expect(t.consumeClickSuppression(1420)).toBe(false);
  });

  it("is cancelled when the lift is too slow", () => {
    const t = tracker();
    down(t, 120, 400, 1000);
    down(t, 200, 420, 1100, {}, 2);
    expect(up(t, 120, 400, 1300)).toEqual([]);
    expect(up(t, 200, 420, 1320, 2)).toEqual([]);
    expect(t.consumeClickSuppression(1330)).toBe(false);
  });

  it("is not armed after the first finger has already dragged", () => {
    const t = tracker();
    down(t, 120, 400, 1000);
    move(t, 120, 440, 1050);
    down(t, 200, 420, 1080, {}, 2);
    expect(up(t, 120, 440, 1120)).toEqual([]);
    expect(up(t, 200, 420, 1140, 2)).toEqual([]);
  });

  it("a third finger cancels the gesture", () => {
    const t = tracker();
    down(t, 120, 400, 1000);
    down(t, 200, 420, 1050, {}, 2);
    expect(down(t, 300, 460, 1100, {}, 3)).toEqual([]);
    expect(up(t, 120, 400, 1120)).toEqual([]);
    expect(up(t, 200, 420, 1140, 2)).toEqual([]);
    expect(up(t, 300, 460, 1160, 3)).toEqual([]);
    expect(t.consumeClickSuppression(1170)).toBe(false);
  });
});

describe("vertical swipes", () => {
  it("swipe down opens the backlog", () => {
    const t = tracker();
    down(t, 195, 300, 1000);
    expect(move(t, 195, 340, 1050)).toEqual([]);
    expect(up(t, 196, 380, 1100)).toEqual(["backlog"]);
    expect(t.consumeClickSuppression(1110)).toBe(true);
  });

  it("swipe up hides the text", () => {
    const t = tracker();
    down(t, 195, 600, 1000);
    move(t, 195, 560, 1050);
    expect(up(t, 196, 500, 1100)).toEqual(["hide-text"]);
    expect(t.consumeClickSuppression(1110)).toBe(true);
  });

  it("swipe down starting in the top HUD strip is ignored", () => {
    const t = tracker();
    expect(drag(t, 195, DEFAULT_TOUCH_CONFIG.topEdgeExcludePx - 1, 196, 140)).toEqual([]);
    expect(t.consumeClickSuppression(1130)).toBe(false);
  });

  it("swipe down starting just below the top strip still works", () => {
    const t = tracker();
    expect(drag(t, 195, DEFAULT_TOUCH_CONFIG.topEdgeExcludePx, 196, 140)).toEqual(["backlog"]);
  });

  it("never fires inside a scrollable overflow, either direction", () => {
    const scrolling = { inScrollableOverflow: true };
    const t = tracker();
    expect(drag(t, 195, 300, 196, 420, 1000, scrolling)).toEqual([]);
    expect(t.consumeClickSuppression(1130)).toBe(false);

    const s = tracker();
    expect(drag(s, 195, 600, 196, 480, 1000, scrolling)).toEqual([]);
    expect(s.consumeClickSuppression(1130)).toBe(false);
  });

  it("a drag under the threshold is not a swipe", () => {
    const t = tracker();
    const justUnder = DEFAULT_TOUCH_CONFIG.swipeThresholdPx - 1;
    expect(drag(t, 195, 300, 195, 300 + justUnder)).toEqual([]);
    expect(t.consumeClickSuppression(1130)).toBe(false);
  });

  it("a slanted vertical drag still counts as vertical", () => {
    const t = tracker();
    expect(drag(t, 195, 300, 195 + 20, 300 + 90)).toEqual(["backlog"]);
  });
});

describe("horizontal swipes", () => {
  it("swipe left advances", () => {
    const t = tracker();
    down(t, 300, 500, 1000);
    move(t, 250, 502, 1050);
    expect(up(t, 200, 505, 1100)).toEqual(["advance"]);
    expect(t.consumeClickSuppression(1110)).toBe(true);
  });

  it("swipe right opens the backlog", () => {
    const t = tracker();
    down(t, 150, 500, 1000);
    move(t, 200, 498, 1050);
    expect(up(t, 260, 495, 1100)).toEqual(["backlog"]);
    expect(t.consumeClickSuppression(1110)).toBe(true);
  });

  it("is ignored on the OS back-gesture edge (left)", () => {
    const t = tracker();
    expect(drag(t, DEFAULT_TOUCH_CONFIG.sideEdgeExcludePx - 1, 500, 150, 500)).toEqual([]);
    expect(t.consumeClickSuppression(1130)).toBe(false);
  });

  it("is ignored on the OS back-gesture edge (right)", () => {
    const t = tracker();
    const startX = VIEW_W - DEFAULT_TOUCH_CONFIG.sideEdgeExcludePx + 1;
    expect(drag(t, startX, 500, startX - 150, 500)).toEqual([]);
    expect(t.consumeClickSuppression(1130)).toBe(false);
  });

  it("works just inside the side strips", () => {
    const t = tracker();
    const startX = DEFAULT_TOUCH_CONFIG.sideEdgeExcludePx + 1;
    expect(drag(t, startX, 500, startX + 150, 500)).toEqual(["backlog"]);
  });

  it("works for both directions inside the band", () => {
    const mid = VIEW_W / 2;
    expect(drag(tracker(), mid + 100, 500, mid - 40, 502)).toEqual(["advance"]);
    expect(drag(tracker(), mid - 100, 500, mid + 40, 498)).toEqual(["backlog"]);
  });

  it("a slanted horizontal drag still advances rather than opening the backlog", () => {
    const t = tracker();
    expect(drag(t, 300, 500, 190, 530)).toEqual(["advance"]);
  });
});

describe("diagonal drags", () => {
  it("are ignored: no accidental swipe action", () => {
    const t = tracker();
    expect(drag(t, 195, 500, 275, 580)).toEqual([]);
    expect(t.consumeClickSuppression(1130)).toBe(false);
  });

  it("are ignored with long multi-sample travel", () => {
    const t = tracker();
    down(t, 100, 400, 1000);
    move(t, 130, 430, 1030);
    move(t, 160, 460, 1060);
    move(t, 190, 490, 1090);
    expect(up(t, 200, 500, 1120)).toEqual([]);
    expect(t.consumeClickSuppression(1130)).toBe(false);
  });
});

describe("interactive targets", () => {
  it("ignore every gesture: no swipe, no skip, no click suppression", () => {
    const t = tracker();
    down(t, 195, 300, 1000, { inInteractive: true });
    expect(move(t, 195, 500, 1100)).toEqual([]);
    expect(t.tick(2000)).toEqual([]);
    expect(up(t, 195, 700, 2100)).toEqual([]);
    expect(t.consumeClickSuppression(2110)).toBe(false);
    expect(t.isHoldSkipActive()).toBe(false);
  });

  it("ignore a second finger as well", () => {
    const t = tracker();
    down(t, 120, 400, 1000, { inInteractive: true });
    expect(down(t, 200, 420, 1050, {}, 2)).toEqual([]);
    expect(up(t, 120, 400, 1100)).toEqual([]);
    expect(up(t, 200, 420, 1150, 2)).toEqual([]);
    expect(t.consumeClickSuppression(1160)).toBe(false);
  });
});

describe("gesture bookkeeping", () => {
  it("ignores samples for pointer ids it never saw", () => {
    const t = tracker();
    expect(move(t, 100, 100, 1000, 99)).toEqual([]);
    expect(up(t, 100, 100, 1000, 99)).toEqual([]);
    expect(t.tick(5000)).toEqual([]);
  });

  it("ignores junk coordinates instead of poisoning the state", () => {
    const t = tracker();
    expect(t.onDown({ pointerId: 1, x: Number.NaN, y: 0, timeMs: 1000, viewportWidth: VIEW_W, viewportHeight: VIEW_H })).toEqual([]);
    expect(down(t, 195, 500, 1000)).toEqual([]);
    expect(move(t, Number.POSITIVE_INFINITY, 500, 1050)).toEqual([]);
    expect(t.tick(1000 + DEFAULT_TOUCH_CONFIG.holdSkipMs)).toEqual(["hold-skip-start"]);
  });

  it("starts a clean gesture after the previous one ended", () => {
    const t = tracker();
    expect(drag(t, 195, 600, 196, 500)).toEqual(["hide-text"]);
    expect(t.consumeClickSuppression(1130)).toBe(true);
    // The next tap is a plain tap again.
    expect(down(t, 195, 500, 2000)).toEqual([]);
    expect(t.nextHoldDeadline()).toBe(2600);
    expect(up(t, 195, 502, 2080)).toEqual([]);
    expect(t.consumeClickSuppression(2090)).toBe(false);
  });

  it("does not leak the previous swipe into the next tap", () => {
    const t = tracker();
    drag(t, 300, 500, 190, 500);
    // A click from the first gesture is consumed here; a second tap must not
    // inherit any suppressed-click state.
    t.consumeClickSuppression(1130);
    expect(down(t, 195, 500, 1200)).toEqual([]);
    expect(up(t, 195, 500, 1300)).toEqual([]);
    expect(t.consumeClickSuppression(1310)).toBe(false);
  });

  it("enforces axis lock: a vertical drag curving sideways does not become a horizontal swipe", () => {
    const t = tracker();
    down(t, 200, 400, 1000);
    // First decisive move locks the axis to vertical.
    move(t, 200, 425, 1040);
    // Later curving far left must not trigger horizontal advance.
    expect(up(t, 80, 425, 1120)).toEqual([]);
  });
});

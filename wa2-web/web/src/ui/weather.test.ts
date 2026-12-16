import { describe, expect, it } from "vitest";
import {
  CALENDAR_HIDE_MS,
  SCRIPT_FRAME_MS,
  computeShakePose,
  formatCalendar,
  hasShakeStop,
  hasWeatherStop,
  normalizeShakeFrames,
  resolveActiveShake,
  resolveCalendar,
  calendarPopupAction,
  resolveShakeCue,
  resolveWeather,
  shakeDurationMs,
  shakeDirection,
  type CalendarRec,
  type ShakeRec,
  type WeatherRec,
} from "./weather";

describe("weather timeline (bnr SetWeather/ChangeWeather/ResetWeather)", () => {
  const recs: WeatherRec[] = [
    { ev: 2, weather: { mode: 3, sx: 20, sy: 40, count: 300 }, conf: "high" },
    // ChangeWeather shape: absent/-1000 fields keep the previous value.
    { ev: 4, weather: { sx: -1000, sy: -1000, count: 500 }, conf: "high" },
    { ev: 6, weather: { mode: 6, sx: -1000, sy: 60, count: -1000 }, conf: "high" },
    { ev: 8, weatherStop: true, conf: "high" },
    { ev: 9, weather: { mode: 1, sx: 1, sy: 2, count: 3 }, conf: "hypothesis" },
    { ev: 10, weather: { mode: 4, sx: 100, sy: 200, count: 1200 }, conf: "high" },
  ];

  it("starts nothing before the first SetWeather", () => {
    expect(resolveWeather(recs, 0)).toBeNull();
    expect(resolveWeather(recs, 1)).toBeNull();
    expect(resolveWeather([], 10)).toBeNull();
    expect(resolveWeather(null, 10)).toBeNull();
  });

  it("uses the latest record at/before the event and merges ChangeWeather", () => {
    expect(resolveWeather(recs, 2)).toEqual({ mode: 3, sx: 20, sy: 40, count: 300 });
    // count changed, mode/speeds survive the -1000 sentinels
    expect(resolveWeather(recs, 4)).toEqual({ mode: 3, sx: 20, sy: 40, count: 500 });
    expect(resolveWeather(recs, 5)).toEqual({ mode: 3, sx: 20, sy: 40, count: 500 });
    // mode switches; sy changes, count keeps the previous 500
    expect(resolveWeather(recs, 6)).toEqual({ mode: 6, sx: 20, sy: 60, count: 500 });
  });

  it("weatherStop clears; a later SetWeather can start again", () => {
    expect(resolveWeather(recs, 8)).toBeNull();
    // hypothesis-confidence mode change never drives playback
    expect(resolveWeather(recs, 9)).toBeNull();
    expect(resolveWeather(recs, 10)).toEqual({ mode: 4, sx: 100, sy: 200, count: 1200 });
  });

  it("treats a ChangeWeather with no active system as a no-op", () => {
    const recs2: WeatherRec[] = [
      { ev: 1, weather: { sx: 10, count: 50 }, conf: "high" },
    ];
    expect(resolveWeather(recs2, 5)).toBeNull();
  });

  it("ignores unknown modes and clamps absurd counts", () => {
    const recs2: WeatherRec[] = [
      { ev: 1, weather: { mode: 3, sx: 0, sy: 0, count: 99_999 }, conf: "high" },
      { ev: 2, weather: { mode: 7, sx: 1, sy: 1, count: 1 }, conf: "high" },
    ];
    expect(resolveWeather(recs2, 2)).toEqual({ mode: 3, sx: 0, sy: 0, count: 1200 });
  });

  it("honours cfg replay ranges, with the current event always live", () => {
    const recs2: WeatherRec[] = [
      { ev: 5, weather: { mode: 3, sx: 0, sy: 1, count: 10 }, conf: "high" },
    ];
    expect(resolveWeather(recs2, 10, [[0, 4]])).toBeNull();
    expect(resolveWeather(recs2, 10, [[0, 6]])).not.toBeNull();
    expect(resolveWeather(recs2, 5, [])).not.toBeNull();
  });

  it("normalizes SetWeather flag bits to the low-byte mode", () => {
    const recs2: WeatherRec[] = [
      { ev: 1, weather: { mode: 257, sx: 10, sy: 10, count: 32 }, conf: "high" },
      { ev: 2, weather: { mode: 259, sx: 10, sy: 10, count: 64 }, conf: "high" },
      { ev: 3, weather: { mode: 260, sx: 10, sy: 10, count: 128 }, conf: "high" },
      { ev: 4, weather: { mode: 0, sx: 10, sy: 10, count: 128 }, conf: "high" },
      { ev: 5, weather: { mode: 258, sx: 99, sy: 99, count: 99 }, conf: "high" },
    ];
    expect(resolveWeather(recs2, 1)?.mode).toBe(1); // sakura
    expect(resolveWeather(recs2, 2)?.mode).toBe(3); // snow
    expect(resolveWeather(recs2, 3)?.mode).toBe(4); // rain
    expect(resolveWeather(recs2, 4)?.mode).toBe(0); // legacy rain
    // unknown low byte 2 is ignored; the previous state survives untouched
    expect(resolveWeather(recs2, 5)).toEqual({ mode: 0, sx: 10, sy: 10, count: 128 });
  });

  it("applies out-of-order records in event order, not list order", () => {
    const recs2: WeatherRec[] = [
      { ev: 5, weather: { mode: 6, sx: 0, sy: 1, count: 10 }, conf: "high" },
      { ev: 2, weather: { mode: 3, sx: 0, sy: 1, count: 10 }, conf: "high" },
    ];
    expect(resolveWeather(recs2, 6)?.mode).toBe(6);
  });

  it("clears scope=0 weather on ordinary bak transitions, preserves scope=1 and grp CGs", () => {
    // Mirrors 1010_030 ev 548 -> 602 -> 603 (outside snow -> indoor ryokan).
    const recs2: WeatherRec[] = [
      { ev: 548, layer: "bak", conf: "high" },
      { ev: 548, weather: { mode: 259, sx: 10, sy: 10, count: 64, index: 0 }, conf: "high" },
      { ev: 548, weather: { index: 1 }, conf: "high" },
      // Survives a bak transition while scope (index) is 1
      { ev: 560, layer: "bak", conf: "high" },
      { ev: 586, weather: { sx: 30, sy: 30, count: 128, index: 1 }, conf: "high" },
      // Attach to background (index=0), then cut indoors via bak fade-to-black
      { ev: 602, weather: { index: 0 }, conf: "high" },
      { ev: 602, layer: "bak", conf: "high" },
      { ev: 603, layer: "bak", conf: "high" },
      // New scope=0 snow: survives grp CG, cleared by subsequent bak
      { ev: 700, weather: { mode: 3, sx: 5, sy: 10, count: 64, index: 0 }, conf: "high" },
      { ev: 710, layer: "grp", conf: "high" },
      { ev: 720, layer: "bak", conf: "high" },
    ];
    expect(resolveWeather(recs2, 548)).toEqual({ mode: 3, sx: 10, sy: 10, count: 64, index: 1 });
    expect(resolveWeather(recs2, 560)).toEqual({ mode: 3, sx: 10, sy: 10, count: 64, index: 1 });
    expect(resolveWeather(recs2, 586)).toEqual({ mode: 3, sx: 30, sy: 30, count: 128, index: 1 });
    expect(resolveWeather(recs2, 602)).toBeNull();
    expect(resolveWeather(recs2, 603)).toBeNull();
    expect(resolveWeather(recs2, 710)).toEqual({ mode: 3, sx: 5, sy: 10, count: 64, index: 0 });
    expect(resolveWeather(recs2, 720)).toBeNull();
  });
});

describe("calendar stamp", () => {
  it("keeps legacy dates while declining ambiguous popup actions", () => {
    const stamp = resolveCalendar([{ ev: 1, cal: { year: 2012, month: 11, day: 14, dow: 3 }, conf: "high" }], 1)!;
    expect(stamp.day).toBe(14);
    expect(calendarPopupAction(stamp)).toBeNull();
    expect(calendarPopupAction({ ...stamp, display: true })).toBe("show");
    expect(calendarPopupAction({ ...stamp, display: false })).toBe("hide");
  });

  const recs: CalendarRec[] = [
    { ev: 3, cal: { year: 2012, month: 11, day: 14, dow: 3 }, conf: "high" },
    { ev: 7, cal: { year: 2013, month: 2, day: 9, dow: 6 }, conf: "high" },
    { ev: 9, cal: { year: 2014, month: 1, day: 1, dow: 0 }, conf: "hypothesis" },
  ];

  it("takes the latest high-confidence stamp at/before the event", () => {
    expect(resolveCalendar(recs, 2)).toBeNull();
    expect(resolveCalendar(recs, 3)).toEqual({
      year: 2012, month: 11, day: 14, dow: 3, ev: 3, seq: 0,
    });
    expect(resolveCalendar(recs, 8)).toEqual({
      year: 2013, month: 2, day: 9, dow: 6, ev: 7, seq: 1,
    });
    // hypothesis record is ignored, so the older stamp stays current
    expect(resolveCalendar(recs, 9)?.year).toBe(2013);
  });

  it("retains a cancellation as the latest record, including at the same event", () => {
    const rows: CalendarRec[] = [
      { ev: 3, cal: { year: 2012, month: 11, day: 14, dow: 3, display: true }, conf: "high" },
      { ev: 3, cal: { year: 2012, month: 11, day: 14, dow: 3, display: false }, conf: "high" },
    ];
    expect(resolveCalendar(rows, 3)?.display).toBe(false);
    expect(resolveCalendar(rows, 3)?.seq).toBe(1);
  });

  it("formats year/month/day + weekday (0 = Sunday)", () => {
    expect(formatCalendar({ year: 2012, month: 11, day: 14, dow: 3 }))
      .toBe("2012.11.14 · Wednesday");
    expect(formatCalendar({ year: 2013, month: 2, day: 9, dow: 6 }))
      .toBe("2013.02.09 · Saturday");
    expect(formatCalendar({ year: 2014, month: 1, day: 1, dow: 0 }))
      .toBe("2014.01.01 · Sunday");
    // out-of-band weekday degrades to the date only
    expect(formatCalendar({ year: 2014, month: 1, day: 1, dow: 9 }))
      .toBe("2014.01.01");
  });

  it("keeps the auto-hide delay at ~2.5 s", () => {
    expect(CALENDAR_HIDE_MS).toBe(2500);
  });
});

describe("screen shake", () => {
  const recs: ShakeRec[] = [
    { ev: 3, shake: { type: 1, strength: 4, frames: 10 }, conf: "high" },
    { ev: 5, shake: { type: 3, strength: 8, frames: 20 }, conf: "high" },
    { ev: 7, shake: { type: 9, strength: 6, frames: 12 }, conf: "high" },
    { ev: 9, shake: { type: 9, strength: 9, frames: 30 }, conf: "hypothesis" },
  ];

  it("converts frames at 60 Hz and caps absurd durations (including -1/-2 sentinels)", () => {
    expect(SCRIPT_FRAME_MS).toBeCloseTo(1000 / 60, 5);
    expect(shakeDurationMs(0)).toBe(0);
    expect(shakeDurationMs(-1)).toBe(250);
    expect(shakeDurationMs(-2)).toBe(500);
    expect(shakeDurationMs(-4)).toBe(0);
    expect(shakeDurationMs(Number.NaN)).toBe(0);
    expect(normalizeShakeFrames(-1)).toBe(15);
    expect(normalizeShakeFrames(-2)).toBe(30);
    expect(shakeDurationMs(12)).toBe(200);
    expect(shakeDurationMs(30)).toBe(500);
    expect(shakeDurationMs(10_000)).toBe(10_000);
  });

  it("fires only crossed records in (from, to], never on a same-step re-render", () => {
    expect(resolveShakeCue(recs, 2, 3)).toEqual({ type: 1, strength: 4, frames: 10, ev: 3 });
    expect(resolveShakeCue(recs, 3, 3)).toBeNull();
    expect(resolveShakeCue(recs, 3, 4)).toBeNull();
    // type 3 is unsupported; the last valid crossing (type 9 at 7) wins
    expect(resolveShakeCue(recs, 3, 7)).toEqual({ type: 9, strength: 6, frames: 12, ev: 7 });
    // hypothesis record is ignored
    expect(resolveShakeCue(recs, 7, 10)).toBeNull();
  });

  it("honours cfg replay ranges", () => {
    expect(resolveShakeCue(recs, 2, 6, [[0, 4]])?.ev).toBe(3);
    expect(resolveShakeCue(recs, 2, 6, [[0, 6]])?.ev).toBe(3);
    // only the unsupported type 3 at 5 lies in this range
    expect(resolveShakeCue(recs, 2, 6, [[4, 8]])).toBeNull();
    // current event is live even outside the ranges
    expect(resolveShakeCue(recs, 6, 7, [])?.ev).toBe(7);
  });

  it("supports all 7 proven shake types, SetShake2 scopes, StopShake (4,151) & continuous frames==0", () => {
    const full: ShakeRec[] = [
      { ev: 1, shake: { type: 0, strength: 8, frames: 20, direction: 2, speed: 256, scope: 0x100 }, conf: "high" },
      { ev: 2, shake: { type: 2, strength: 16, frames: 30, speed: 128 }, conf: "high" },
      { ev: 3, shake: { type: 12, strength: 4, frames: 0, direction: 1, speed: 4096, scope: 0x200 }, conf: "high" },
      { ev: 5, shakeStop: true, conf: "high" },
      { ev: 6, shake: { type: 13, strength: 12, frames: 24, speed: 128 }, conf: "high" },
      { ev: 7, shake: { type: 15, strength: 10, frames: 20, speed: 150, wait: true }, conf: "high" },
    ];
    expect(resolveShakeCue(full, 0, 1)?.type).toBe(0);
    expect(resolveShakeCue(full, 1, 2)?.type).toBe(2);
    expect(resolveActiveShake(full, 4)?.type).toBe(12);
    expect(resolveActiveShake(full, 5)).toBeNull();
    expect(hasShakeStop(full, 4, 5)).toBe(true);
    expect(resolveShakeCue(full, 2, 5)).toBeNull(); // stopped at ev 5
    expect(resolveShakeCue(full, 5, 7)?.type).toBe(15);

    const state = { dir: 1, randomHalf: false };
    const zoom = computeShakePose({ type: 2, strength: 10, frames: 30 }, 3, 30, state);
    expect(zoom.scale).toBeCloseTo(1.36, 4);
    const spin = computeShakePose({ type: 12, strength: 100, frames: 0, direction: 1, speed: 4096 }, 10, 0, state);
    expect(spin.angle).toBeCloseTo(10, 4);
    expect(spin.scale).toBeCloseTo(1, 4);
    const rot = computeShakePose({ type: 13, strength: 20, frames: 16, speed: 128 }, 4, 16, state);
    expect(rot.angle).not.toBe(0);
  });
});


it("maps native compass directions and supports older records", () => {
  expect(shakeDirection(0)).toEqual([0, 1]);
  expect(shakeDirection(1)).toEqual([-1, 1]);
  expect(shakeDirection(6)).toEqual([1, 0]);
  expect(shakeDirection()).toEqual([1, 0]);
});


it("a new weather system resets prior turbulence, including older records", () => {
  expect(resolveWeather([
    { ev: 1, conf: "high", weather: { mode: 3, turb: 5 } },
    { ev: 2, conf: "high", weather: { mode: 3 } },
  ], 2)?.turb).toBe(0);
});

it("carries snow 0xe00 flags, layer flag2 priority, and detects ResetWeather stops", () => {
  const recs: WeatherRec[] = [
    { ev: 1, conf: "high", weather: { mode: 0x903, sx: 10, sy: 20, count: 80, flag2: 2, index: 1 } },
    { ev: 2, conf: "high", weather: { flag2: 0 } },
    { ev: 4, conf: "high", weatherStop: true },
  ];
  expect(resolveWeather(recs, 1)).toEqual({ mode: 3, sx: 10, sy: 20, count: 80, flag2: 2, flags: 0x800, index: 1 });
  expect(resolveWeather(recs, 2)?.flag2).toBe(0);
  expect(hasWeatherStop(recs, 2, 4)).toBe(true);
  expect(hasWeatherStop(recs, 2, 3)).toBe(false);
});

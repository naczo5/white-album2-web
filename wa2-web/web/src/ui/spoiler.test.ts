import { describe, expect, it } from "vitest";
import { isSpoilerBlurred, revealSpoiler, spoilerVisible } from "./spoiler";

// Minimal DOM fake with just the surface spoiler.ts uses (the test suite
// runs in node without jsdom; see transition.test.ts for the same pattern).
class FakeClassList {
  private set = new Set<string>();
  add(c: string) { this.set.add(c); }
  contains(c: string) { return this.set.has(c); }
}
class FakeEl {
  tagName: string;
  classList = new FakeClassList();
  private attrs = new Map<string, string>();
  body: FakeEl | null = null;
  constructor(tagName = "BUTTON") { this.tagName = tagName; }
  hasAttribute(n: string) { return this.attrs.has(n); }
  getAttribute(n: string) { return this.attrs.get(n) ?? null; }
  setAttribute(n: string, v: string) { this.attrs.set(n, v); }
  removeAttribute(n: string) { this.attrs.delete(n); }
  querySelector(sel: string) { return sel === ".spoiler-body" ? this.body : null; }
}
function blurredEntry(): FakeEl {
  const el = new FakeEl();
  el.setAttribute("data-spoiler", "");
  el.setAttribute("aria-expanded", "false");
  el.setAttribute("aria-label", "Hidden special story. Activate to reveal.");
  const body = new FakeEl("SPAN");
  body.setAttribute("aria-hidden", "true");
  body.setAttribute("inert", "");
  el.body = body;
  return el;
}

describe("spoiler visibility rule", () => {
  it("shows everything with spoilers on, and seen entries with spoilers off", () => {
    expect(spoilerVisible(true, false)).toBe(true);
    expect(spoilerVisible(true, true)).toBe(true);
    expect(spoilerVisible(false, true)).toBe(true);
    expect(spoilerVisible(false, false)).toBe(false);
  });
});

describe("revealSpoiler", () => {
  it("unblurs once, restores the body to AT, and drops the spoiler semantics", () => {
    const el = blurredEntry();
    expect(isSpoilerBlurred(el as unknown as Element)).toBe(true);
    expect(revealSpoiler(el as unknown as Element)).toBe(true);
    expect(el.classList.contains("is-revealed")).toBe(true);
    expect(el.body!.hasAttribute("aria-hidden")).toBe(false);
    expect(el.body!.hasAttribute("inert")).toBe(false);
    for (const a of ["tabindex", "role", "aria-expanded", "aria-label"])
      expect(el.hasAttribute(a), a).toBe(false);
    // Second reveal is a no-op.
    expect(revealSpoiler(el as unknown as Element)).toBe(false);
  });
  it("leaves plain (never-blurred) elements alone", () => {
    const el = new FakeEl();
    expect(revealSpoiler(el as unknown as Element)).toBe(false);
    expect(el.classList.contains("is-revealed")).toBe(false);
  });
});

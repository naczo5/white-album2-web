// Spoiler blur for the Special contents screen.
//
// When the player's "Show spoilers" setting is off, a special story (or
// PDF novel) they have not reached yet renders blurred instead of being
// omitted. The first click reveals just that entry for the rest of this
// screen visit; a second click plays/opens it. Leaving and re-entering
// the screen re-blurs it, and turning spoilers on in Settings shows
// everything with no blur at all. Revealing persists nothing — but
// *opening* a blurred entry records it as visited (the caller does that),
// so it stays clear on later visits.
//
// While blurred, the real content is also removed from the accessibility
// tree (`aria-hidden` + `inert` on the body), so assistive tech announces
// the entry's neutral "hidden — activate to reveal" label, not the spoiler.
// There is deliberately no visible hint chip: the blurred entry itself
// (pointer cursor, focus ring) is the affordance.
// The content still exists in the DOM (blur is a visual treatment, like the
// flowchart's blurred stills), so this is protection against casually
// seeing a title on screen, not against deliberate inspection.

/** An entry is shown unblurred when spoilers are on or it was already seen. */
export function spoilerVisible(spoiler: boolean, seen: boolean): boolean {
  return spoiler || seen;
}

/** True while `el` is a spoiler entry that has not been revealed yet. */
export function isSpoilerBlurred(el: Element): boolean {
  return el.hasAttribute("data-spoiler") && !el.classList.contains("is-revealed");
}

/**
 * Reveal a blurred entry in place: unblur it, hand its body back to
 * assistive tech, and drop the button semantics it no longer needs.
 * Returns false when the entry was not blurred (already revealed/plain).
 */
export function revealSpoiler(el: Element): boolean {
  if (!isSpoilerBlurred(el)) return false;
  el.classList.add("is-revealed");
  const body = el.querySelector(".spoiler-body");
  body?.removeAttribute("aria-hidden");
  body?.removeAttribute("inert");
  el.removeAttribute("tabindex");
  el.removeAttribute("role");
  el.removeAttribute("aria-expanded");
  el.removeAttribute("aria-label");
  return true;
}

// Text projection: engine tokens -> safe HTML spans.
//
// Rules (mirror MAO build-script-data.py web projection):
//  - `\n` (literal backslash-n) -> line break
//  - `[F16...]` / `<F16 ...>` (any case) -> whisper span (italic)
//  - other F/S wrappers (`<F14...>`, `[S..]`) are stripped, text kept
//  - ruby `[Rbase^reading]` and engine form `[Rbase|reading]` -> <ruby>
//  - everything else is HTML-escaped

const F16_A = /<(?:F16)\s*([\s\S]*?)>/gi;
const F16_B = /\[(?:F16)([\s\S]*?)\]/gi;
const RUBY = /\[R([^\]|^]+)(?:\^|\|)([^\]]*)\]|<R([^>|^]+)(?:\^|\|)([^>]*)>/g;
// Whole-token engine style form: <F14"content"> / [S...] (tag and content
// combined, no separate closing tag). Inner content starts with a quote.
const STYLE_WHOLE = /^(?:<|\[)([FfSs])(\d*)\s*([\s\S]*)(?:>|\])$/i;
// Bare tags with no content (only these are stripped blindly).
const WRAP_STRIP = /<\/?[FS]\d*\s*>/gi;
// Per-character timing tags (<W10>… / [W10]…): engine-only, never shown.
const TIMING_STRIP = /[<[]W\d+[\]>]/gi;

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export interface TextSpan {
  text: string;
  whisper?: boolean;
  ruby?: string; // reading; text is the base
}

/**
 * Split raw engine text into styled spans.
 * A span is cut at every whisper or ruby boundary so each span carries
 * at most one style + optional ruby reading.
 */
export function spanize(raw: string): TextSpan[] {
  // Insert sentinels: \u0003..\u0004 = whisper, \u0001base\u0002reading\u0005 = ruby.
  let s = raw.replace(RUBY, (_m, base: string, reading: string, angleBase: string, angleReading: string) =>
    `\u0001${base ?? angleBase}\u0002${reading ?? angleReading}\u0005`);
  s = s.replace(F16_A, (_m, inner: string) => `\u0003${inner}\u0004`);
  s = s.replace(F16_B, (_m, inner: string) => `\u0003${inner}\u0004`);
  s = s.replace(TIMING_STRIP, "");
  // Mid-string engine wrappers: drop the tag, keep the content.
  s = s.replace(/<[FS]\d+([^<>]*)>/gi, (_m, inner: string) => inner);
  // Whole-token style form: unwrap to inner content (F16 already handled).
  const whole = STYLE_WHOLE.exec(s);
  if (whole) {
    let inner = whole[3].trim();
    if (inner.length >= 2 && "\"'「".includes(inner[0])) inner = inner.slice(1);
    if (inner.length >= 1 && "\"'」".includes(inner[inner.length - 1])) {
      inner = inner.slice(0, -1);
    }
    s = inner;
  }
  s = s.replace(WRAP_STRIP, "");
  const out: TextSpan[] = [];
  const re = /\u0003([\s\S]*?)\u0004|\u0001([\s\S]*?)\u0002([\s\S]*?)\u0005/g;
  let last = 0;
  let m: RegExpExecArray | null;
  const push = (text: string, whisper: boolean) => {
    if (text) out.push(whisper ? { text, whisper: true } : { text });
  };
  while ((m = re.exec(s)) !== null) {
    push(s.slice(last, m.index), false);
    if (m[1] !== undefined) {
      // Whisper region may itself contain ruby markers; recurse plain.
      const inner = m[1].replace(/\u0001([\s\S]*?)\u0002([\s\S]*?)\u0005/g,
        (_mm, b: string, r: string) => `\u0006${b}\u0007${r}\u0006`);
      const parts = inner.split(/(\u0006[\s\S]*?\u0007[\s\S]*?\u0006)/g);
      for (const part of parts) {
        const rm = /^\u0006([\s\S]*?)\u0007([\s\S]*?)\u0006$/.exec(part);
        if (rm) out.push({ text: rm[1], whisper: true, ruby: rm[2] });
        else push(part, true);
      }
    } else {
      out.push({ text: m[2], ruby: m[3] });
    }
    last = m.index + m[0].length;
  }
  push(s.slice(last), false);
  return out;
}

/** Render engine text to HTML. `\\n` -> <br>. Quotes kept as-is. */
export function renderText(raw: string): string {
  return spanize(raw)
    .map((sp) => {
      let t = escapeHtml(sp.text).replace(/\\k/g, "<br><br>").replace(/\\n/g, "<br>");
      if (sp.ruby !== undefined) {
        t = `<ruby>${t}<rt>${escapeHtml(sp.ruby)}</rt></ruby>`;
      }
      return `<span${sp.whisper ? ' class="whisper"' : ""}>${t}</span>`;
    })
    .join("");
}

/** Mechanical keywords the annotator appends to a real date, or offers on
 * their own instead of one. They describe the flow graph (a routing node, a
 * decider, a continuation), never the story: `1/29 FINAL ROUTER`,
 * `1/27 DECIDER`, `1/13 cont.`, `12/24 prologue`. Pure data, no DOM. */
const DATE_KEYWORDS = "final|router|decider|cont|continued|prologue|epilogue";
/** A trailing keyword run on an otherwise real label ("12/24 ROUTER"). */
const TRAILING_KEYWORD = new RegExp(`\\s+(?:${DATE_KEYWORDS})\\.?$`, "i");
/** A whole label that is nothing but annotation ("ROUTER", "FINAL ROUTER"). */
const MECHANICAL_ONLY = new RegExp(`^(?:(?:${DATE_KEYWORDS})\\s*\\.?\\s*)+$`, "i");
/** A clean story date: `12/24`, `1/29`, `12/18~19`, `12/28~31`. */
const DATE_TOKEN = /^\d{1,2}\/\d{1,2}(?:\s*[~〜–-]\s*\d{1,2})?$/;

/** Engine flow dates are authored labels, but the annotator's notes are
 * build artifacts: parentheticals (`(1st)`, `(cheating only)`,
 * `(drifts by edition)`), uncertainty marks (`12/18~19?`) and trailing
 * keywords (`12/24 ROUTER`, `1/29 FINAL ROUTER`, `12/24 cont.?`,
 * `12/24 prologue`). Players see only the clean date token; dev mode sees
 * the raw label verbatim so the flow annotation stays debuggable.
 *
 * Returns `null` when nothing story-facing is left (standalone mechanical
 * tokens, bare script ids). Pure (DOM-free). */
export function displayDate(date: string | null | undefined, dev: boolean): string | null {
  if (!date) return null;
  if (dev) return date;
  let s = date
    // Annotator parentheticals and the "this is uncertain" question mark.
    .replace(/\([^)]*\)/g, " ")
    .replace(/\?/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  // Peel keyword runs right-to-left: "1/29 FINAL ROUTER" -> "1/29".
  while (TRAILING_KEYWORD.test(s)) s = s.replace(TRAILING_KEYWORD, "").trim();
  if (!s || MECHANICAL_ONLY.test(s)) return null;
  // A bare script id (2012, 2012_020) offered as a date is not a date.
  if (/^[0-9_]+$/.test(s)) return null;
  const token = DATE_TOKEN.exec(s);
  // Collapse an authored range ("12/18 ~ 19") into one token.
  if (token) return token[0].replace(/\s*([~〜–-])\s*/, "$1");
  return s;
}

/** Plain-text projection (backlog/search/exports): strip markup. */
export function plainText(raw: string): string {
  let s = raw
    .replace(RUBY, (_m, base: string, _reading: string, angleBase: string) => base ?? angleBase)
    .replace(F16_A, (_m, inner: string) => inner)
    .replace(F16_B, (_m, inner: string) => inner);
  s = s.replace(TIMING_STRIP, "");
  const whole = STYLE_WHOLE.exec(s);
  if (whole) {
    let inner = whole[3].trim();
    if (inner.length >= 2 && "\"'「".includes(inner[0])) inner = inner.slice(1);
    if (inner.length >= 1 && "\"'」".includes(inner[inner.length - 1])) {
      inner = inner.slice(0, -1);
    }
    s = inner;
  }
  // Mid-string engine wrappers: drop the tag, keep the content.
  s = s.replace(/<([FS])(\d+)([^<>]*)>/gi, (_m, _k: string, _s: string, inner: string) => inner);
  return s.replace(WRAP_STRIP, "").replace(/\\k/g, "\n\n").replace(/\\n/g, "\n");
}

// Text projection: engine tokens -> safe HTML spans.
//
// Rules (mirror MAO build-script-data.py web projection):
//  - `\n` (literal backslash-n) -> line break
//  - `[F16...]` / `<F16 ...>` (any case) -> whisper span (italic)
//  - other F/S wrappers (`<F14...>`, `[S..]`) are stripped, text kept
//  - ruby `[Rbase^reading]` and engine form `[Rbase|reading]` -> <ruby>
//  - everything else is HTML-escaped

// Hide escaped glyphs from all subsequent scope and line-break parsing.
const ESCAPED_GLYPHS = "<>\\^|~";
function prepareText(s: string): string {
  let text = s.replace(/\\([<>\\^|~])|[\u0001-\u0007\ue000-\ue006]/g, (literal, ch?: string) =>
    ch === undefined
      ? `\ue006${literal.charCodeAt(0).toString(16).padStart(4, "0")}`
      : String.fromCharCode(0xe000 + ESCAPED_GLYPHS.indexOf(ch)));
  if (!text.includes("<")) return text;

  // Older packs trimmed *all* trailing closers. Count nested controls
  // before projection, including waits inside a speed or whisper scope.
  let depth = 0, orphan = -1;
  for (const match of text.matchAll(/<[FS]\d+|<W\d+(?=>|$)|<R(?=[^<>|]+\|)|>/gi)) {
    if (match[0] !== ">") depth++;
    else if (depth) depth--;
    else if (text[match.index + 1] === "<") orphan = match.index;
  }
  if (depth) {
    // The old whole-token parser also clipped adjacent scopes at both ends.
    if (orphan >= 0) text = text.slice(0, orphan) + text.slice(orphan + 1);
    text += ">".repeat(depth);
  }

  // Legacy dialogue can retain its closing quote just before a wait or
  // inside a final style span. Keep balanced internal quotations intact.
  const tail = /(["」』])(?=>*(?:\s*<W\d+>)*$)/i.exec(text);
  if (tail && text.endsWith(">")) {
    const close = tail[1];
    const count = (ch: string) => text.split(ch).length - 1;
    const unmatched = close === '"' ? count(close) % 2 : count(close) > count(close === "」" ? "「" : "『");
    if (unmatched) text = text.slice(0, tail.index) + text.slice(tail.index + 1);
  }
  return text;
}
function restoreEscapes(s: string, html = false): string {
  return s.replace(/\ue006([0-9a-f]{4})|[\ue000-\ue005]/g, (marker, literal?: string) => {
    const glyph = literal === undefined
      ? ESCAPED_GLYPHS[marker.charCodeAt(0) - 0xe000]
      : String.fromCharCode(parseInt(literal, 16));
    return html ? escapeHtml(glyph) : glyph;
  });
}

// Scan scopes so escaped delimiters and nested angle controls do not end ruby.
function projectRuby(raw: string, rubySpans: TextSpan[]): string {
  let out = "";
  for (let i = 0; i < raw.length;) {
    if (raw[i] === "\\" && i + 1 < raw.length) { out += raw.slice(i, i + 2); i += 2; continue; }
    if ((raw[i] !== "<" && raw[i] !== "[") || !/[Rr]/.test(raw[i + 1] ?? "")) { out += raw[i++]; continue; }
    const angle = raw[i] === "<", open = raw[i], close = angle ? ">" : "]";
    let depth = 0, sep = -1, end = -1;
    for (let j = i + 2; j < raw.length; j++) {
      if (raw[j] === "\\" && j + 1 < raw.length) { j++; continue; }
      if (raw[j] === open) depth++;
      else if (raw[j] === close) { if (!depth) { end = j; break; } depth--; }
      else if (!depth && sep < 0 && (raw[j] === "|" || (!angle && raw[j] === "^"))) sep = j;
    }
    if (end < 0 || sep <= i + 2) { out += raw[i++]; continue; }
    const base = raw.slice(i + 2, sep);
    const reading = plainTextInternal(raw.slice(sep + 1, end), false);
    if (!reading) {
      out += base;
    } else {
      const parts = spanizeInternal(base, false);
      const text = parts.map(part => part.text).join("");
      const whisper = parts.length > 0 && parts.every(part => part.whisper);
      const rubyIndex = rubySpans.push({
        text, ruby: reading, ...(whisper ? { whisper } : {}),
        ...(parts.some(part => part.whisper) && !whisper ? { rubyBase: parts } : {}),
      }) - 1;
      out += `\u0001${rubyIndex}\u0005`;
    }
    i = end + 1;
  }
  return out;
}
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
  rubyBase?: TextSpan[]; // the base when it contains mixed styles
}

/**
 * Split raw engine text into styled spans.
 * A span is cut at every whisper or ruby boundary so each span carries
 * at most one style + optional ruby reading.
 */
export function spanize(raw: string): TextSpan[] {
  return spanizeInternal(prepareText(raw), true);
}

// Consume numeric arguments before removing quotes or inline controls.
// Otherwise the digits in e.g. <s0"23><s0 more"> become part of the speed.
function projectStyles(raw: string): string {
  const stack: { end: string; whisper: boolean }[] = [];
  let whispers = 0;
  const control = /<W\d+>|\[W\d+\]|<\/?[FS]\s*>|<F16(?!\d)\s*|[<\[][FS]\d+|[>\]]/gi;
  let text = raw.replace(control, token => {
    if (token.length === 1) {
      const current = stack.at(-1);
      if (!current || current.end !== token) return token;
      stack.pop();
      return current.whisper && --whispers === 0 ? "\u0004" : "";
    }
    if (token.endsWith(">") || token.endsWith("]")) return "";
    const whisper = token.slice(1).trimEnd().toUpperCase() === "F16";
    stack.push({ end: token[0] === "<" ? ">" : "]", whisper });
    return whisper && whispers++ === 0 ? "\u0003" : "";
  });
  if (/^[<\[][FS]\d/i.test(raw) && /[>\]]$/.test(raw)) {
    // Whitespace around a single quoted payload is framing. Spaces
    // inside subsequent scopes can separate words and must survive.
    if (/^(?:<[^<>]*>|\[[^\[\]]*\])$/.test(raw)) text = text.trim();
    text = text.replace(/^(\u0003*)(?:"([\s\S]*)"|'([\s\S]*)'|「([\s\S]*)」)(\u0004*)$/, "$1$2$3$4$5");
  }
  return text;
}

function spanizeInternal(raw: string, restore: boolean): TextSpan[] {
  const rubies: TextSpan[] = [];
  const s = projectStyles(projectRuby(raw, rubies));
  const out: TextSpan[] = [];
  let whisper = false;
  for (const token of s.split(/(\u0003|\u0004|\u0001\d+\u0005)/)) {
    if (!token) continue;
    if (token === "\u0003") whisper = true;
    else if (token === "\u0004") whisper = false;
    else if (token.startsWith("\u0001")) {
      const ruby = rubies[Number(token.slice(1, -1))]!;
      out.push(whisper ? { ...ruby, whisper: true } : ruby);
    } else out.push(whisper ? { text: token, whisper: true } : { text: token });
  }
  if (restore) for (const span of out) {
    span.text = restoreEscapes(span.text);
    if (span.ruby !== undefined) span.ruby = restoreEscapes(span.ruby);
    span.rubyBase?.forEach(part => { part.text = restoreEscapes(part.text); });
  }
  return out;
}

/** Render engine text to HTML. `\\n` -> <br>. Quotes kept as-is. */
export function renderText(raw: string): string {
  return spanizeInternal(prepareText(raw), false)
    .map((sp) => {
      const htmlText = (text: string) =>
        restoreEscapes(escapeHtml(text).replace(/\\k/g, "<br><br>").replace(/\\n/g, "<br>"), true);
      let t = sp.rubyBase?.map(part => part.whisper
        ? `<span class="whisper">${htmlText(part.text)}</span>`
        : htmlText(part.text)).join("") ?? htmlText(sp.text);
      if (sp.ruby !== undefined) {
        t = `<ruby>${t}<rt>${restoreEscapes(escapeHtml(sp.ruby), true)}</rt></ruby>`;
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
  return plainTextInternal(prepareText(raw), true);
}

function plainTextInternal(raw: string, restore: boolean): string {
  const s = spanizeInternal(raw, false).map(span => span.text).join("")
    .replace(/\\k/g, "\n\n").replace(/\\n/g, "\n");
  return restore ? restoreEscapes(s) : s;
}

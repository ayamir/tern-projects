// Terminal columns use narrow East Asian ambiguous characters and whole grapheme clusters.
const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
export const graphemes = (value: string) => segmenter.segment(value);

// Unicode 17 East_Asian_Width W and F ranges.
const wideRanges: readonly [number, number][] = [
  [0x1100, 0x115f], [0x231a, 0x231b], [0x2329, 0x232a], [0x23e9, 0x23ec], [0x23f0, 0x23f0],
  [0x23f3, 0x23f3], [0x25fd, 0x25fe], [0x2614, 0x2615], [0x2630, 0x2637], [0x2648, 0x2653],
  [0x267f, 0x267f], [0x268a, 0x268f], [0x2693, 0x2693], [0x26a1, 0x26a1], [0x26aa, 0x26ab],
  [0x26bd, 0x26be], [0x26c4, 0x26c5], [0x26ce, 0x26ce], [0x26d4, 0x26d4], [0x26ea, 0x26ea],
  [0x26f2, 0x26f3], [0x26f5, 0x26f5], [0x26fa, 0x26fa], [0x26fd, 0x26fd], [0x2705, 0x2705],
  [0x270a, 0x270b], [0x2728, 0x2728], [0x274c, 0x274c], [0x274e, 0x274e], [0x2753, 0x2755],
  [0x2757, 0x2757], [0x2795, 0x2797], [0x27b0, 0x27b0], [0x27bf, 0x27bf], [0x2b1b, 0x2b1c],
  [0x2b50, 0x2b50], [0x2b55, 0x2b55], [0x2e80, 0x2e99], [0x2e9b, 0x2ef3], [0x2f00, 0x2fd5],
  [0x2ff0, 0x303e], [0x3041, 0x3096], [0x3099, 0x30ff], [0x3105, 0x312f], [0x3131, 0x318e],
  [0x3190, 0x31e5], [0x31ef, 0x321e], [0x3220, 0x3247], [0x3250, 0xa48c], [0xa490, 0xa4c6],
  [0xa960, 0xa97c], [0xac00, 0xd7a3], [0xf900, 0xfaff], [0xfe10, 0xfe19], [0xfe30, 0xfe52],
  [0xfe54, 0xfe66], [0xfe68, 0xfe6b], [0xff01, 0xff60], [0xffe0, 0xffe6], [0x16fe0, 0x16fe4],
  [0x16ff0, 0x16ff6], [0x17000, 0x18cd5], [0x18cff, 0x18d1e], [0x18d80, 0x18df2], [0x1aff0, 0x1aff3],
  [0x1aff5, 0x1affb], [0x1affd, 0x1affe], [0x1b000, 0x1b122], [0x1b132, 0x1b132], [0x1b150, 0x1b152],
  [0x1b155, 0x1b155], [0x1b164, 0x1b167], [0x1b170, 0x1b2fb], [0x1d300, 0x1d356], [0x1d360, 0x1d376],
  [0x1f004, 0x1f004], [0x1f0cf, 0x1f0cf], [0x1f18e, 0x1f18e], [0x1f191, 0x1f19a], [0x1f200, 0x1f202],
  [0x1f210, 0x1f23b], [0x1f240, 0x1f248], [0x1f250, 0x1f251], [0x1f260, 0x1f265], [0x1f300, 0x1f320],
  [0x1f32d, 0x1f335], [0x1f337, 0x1f37c], [0x1f37e, 0x1f393], [0x1f3a0, 0x1f3ca], [0x1f3cf, 0x1f3d3],
  [0x1f3e0, 0x1f3f0], [0x1f3f4, 0x1f3f4], [0x1f3f8, 0x1f43e], [0x1f440, 0x1f440], [0x1f442, 0x1f4fc],
  [0x1f4ff, 0x1f53d], [0x1f54b, 0x1f54e], [0x1f550, 0x1f567], [0x1f57a, 0x1f57a], [0x1f595, 0x1f596],
  [0x1f5a4, 0x1f5a4], [0x1f5fb, 0x1f64f], [0x1f680, 0x1f6c5], [0x1f6cc, 0x1f6cc], [0x1f6d0, 0x1f6d2],
  [0x1f6d5, 0x1f6d8], [0x1f6dc, 0x1f6df], [0x1f6eb, 0x1f6ec], [0x1f6f4, 0x1f6fc], [0x1f7e0, 0x1f7eb],
  [0x1f7f0, 0x1f7f0], [0x1f90c, 0x1f93a], [0x1f93c, 0x1f945], [0x1f947, 0x1f9ff], [0x1fa70, 0x1fa7c],
  [0x1fa80, 0x1fa8a], [0x1fa8e, 0x1fac6], [0x1fac8, 0x1fac8], [0x1facd, 0x1fadc], [0x1fadf, 0x1faea],
  [0x1faef, 0x1faf8], [0x20000, 0x2fffd], [0x30000, 0x3fffd],
];

function wide(point: number): boolean {
  let low = 0, high = wideRanges.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    const [start, end] = wideRanges[mid];
    if (point < start) high = mid;
    else if (point > end) low = mid + 1;
    else return true;
  }
  return false;
}

const zeroWidth = /[\p{Mark}\p{Default_Ignorable_Code_Point}\p{Cc}\p{Cf}\u1160-\u11ff\ud7b0-\ud7ff]/u;
export function graphemeWidth(value: string): number {
  if (/^[ -~]$/.test(value)) return 1;
  if (!value.includes("\ufe0e") && (/\p{Emoji_Presentation}/u.test(value)
    || (/[\ufe0f\u20e3]/u.test(value) && /\p{Emoji}/u.test(value))
    || (value.includes("\u200d") && /\p{Extended_Pictographic}/u.test(value)))) return 2;
  let width = 0;
  for (const char of value) if (!zeroWidth.test(char)) width += wide(char.codePointAt(0)!) ? 2 : 1;
  return width;
}

export function displayWidth(value: string): number {
  let width = 0;
  for (const { segment } of graphemes(value)) width += graphemeWidth(segment);
  return width;
}

type Escape = "text" | "escape" | "intermediate" | "csi" | "osc" | "string";

// Keep parser state across chunks so a split OSC/CSI cannot leave its payload in the next line.
export class TerminalSanitizer {
  #state: Escape = "text";
  #stringEscape = false;

  write(value: string): string {
    if (this.#state === "text" && !/[\x00-\x08\x0b-\x1f\x7f-\x9f\p{Bidi_Control}]/u.test(value)) return value;
    let text = "";
    for (const char of value) {
      if (this.#state === "osc" || this.#state === "string") {
        if (char === "\x9c" || (this.#state === "osc" && char === "\x07") || (this.#stringEscape && char === "\\")) {
          this.#state = "text";
        }
        this.#stringEscape = this.#state !== "text" && char === "\x1b";
        continue;
      }
      if (char === "\x1b") {
        this.#state = "escape";
        continue;
      }
      if (this.#state === "csi" && /^[\x20-\x3f]$/.test(char)) continue;
      if (this.#state === "intermediate" && /^[\x20-\x2f]$/.test(char)) continue;
      const before = this.#state;
      this.#state = "text";
      if (char === "\x9b" || (before === "escape" && char === "[")) this.#state = "csi";
      else if (char === "\x9d" || (before === "escape" && char === "]")) this.#state = "osc";
      else if (/^[\x90\x98\x9e\x9f]$/.test(char) || (before === "escape" && /^[PX^_]$/.test(char))) this.#state = "string";
      else if (before === "escape" && /^[\x21-\x2f]$/.test(char)) this.#state = "intermediate";
      else if ((before === "escape" || before === "intermediate") && /^[\x30-\x7e]$/.test(char)) continue;
      else if (before === "csi" && /^[@-~]$/.test(char)) continue;
      else if (!/[\x00-\x08\x0b-\x1f\x7f-\x9f\p{Bidi_Control}]/u.test(char)) text += char;
    }
    return text;
  }
}

export const clean = (value: string): string => new TerminalSanitizer().write(value);
export const inlineText = (value: string): string => clean(value).replace(/\s+/gu, " ").trim();

const styles = {
  bold: "1", muted: "38;5;245", border: "38;5;240", accent: "1;38;5;117",
  you: "1;38;5;150", agent: "1;38;5;117", code: "38;5;180",
  good: "1;38;5;114", warning: "1;38;5;221", bad: "1;38;5;203", violet: "38;5;183",
  tab: "1;38;5;16;48;5;117", caret: "7",
} as const;
export type Style = keyof typeof styles;
export interface Span { text: string; style?: Style }
export type StyledLine = readonly Span[];
export const span = (text: string, style?: Style): Span => ({ text, style });
export const lineText = (line: StyledLine) => line.map(({ text }) => text).join("");
export const lineWidth = (line: StyledLine) => displayWidth(lineText(line));

export function paint(line: StyledLine, selected = false): string {
  const base = selected ? "\x1b[7m" : "";
  return base + line.map(({ text, style }) => style
    ? "\x1b[" + styles[style] + "m" + text.toWellFormed() + "\x1b[0m" + base
    : text.toWellFormed()).join("") + (selected ? "\x1b[0m" : "");
}

function* styledGraphemes(line: StyledLine): Generator<Span> {
  let index = 0, end = line[0]?.text.length ?? 0;
  for (const { segment, index: start } of graphemes(lineText(line))) {
    while (start >= end) end += line[++index].text.length;
    yield span(segment, line[index].style);
  }
}

function append(line: Span[], { text, style }: Span): void {
  const previous = line.at(-1);
  if (previous && previous.style === style) previous.text += text;
  else line.push(span(text, style));
}

export function clipLine(line: StyledLine, columns: number, overflow = "…"): StyledLine {
  if (columns <= 0) return [];
  if (lineWidth(line) <= columns) return line;
  const result: Span[] = [];
  const markWidth = displayWidth(overflow);
  let remaining = columns - markWidth;
  for (const part of styledGraphemes(line)) {
    remaining -= graphemeWidth(part.text);
    if (remaining < 0) break;
    append(result, part);
  }
  if (markWidth <= columns) append(result, span(overflow, line.at(-1)?.style));
  return result;
}

export function truncate(value: string, columns: number, overflow = "…"): string {
  return lineText(clipLine([span(value)], columns, overflow));
}

// Hard wrap while retaining spaces. Tabs use four-column stops.
export function wrapLine(line: StyledLine, columns: number): StyledLine[] {
  columns = Math.max(1, columns);
  const rows: Span[][] = [[]];
  let row = rows[0], column = 0;
  const push = (part: Span, width: number) => {
    if (column && column + width > columns) {
      rows.push(row = []);
      column = 0;
    }
    append(row, part);
    column += width;
  };
  for (const part of styledGraphemes(line)) {
    if (part.text === "\t") {
      const spaces = 4 - column % 4;
      for (let index = 0; index < spaces; index++) push(span(" ", part.style), 1);
    } else push(part, graphemeWidth(part.text));
  }
  return rows;
}

export function wrapText(value: string, columns: number): string[] {
  return value.split("\n").flatMap((line) => wrapLine([span(line)], columns).map((row) => lineText(clipLine(row, columns))));
}

export function stateStyle(state: string): Style {
  switch (state.toLowerCase()) {
    case "working": case "active": return "accent";
    case "blocked": case "paused": case "waiting-on-you": case "uncertain": return "warning";
    case "idle": case "merged": case "available": return "good";
    case "failed": case "closed": case "stopped": return "bad";
    default: return "muted";
  }
}

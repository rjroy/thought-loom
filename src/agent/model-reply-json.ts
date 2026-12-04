/** Select a single structured model reply without interpreting its schema or repairing JSON. */
export type ModelReplyCandidate =
  | { readonly candidate: string; readonly source: "bare" | "fenced" | "prose" }
  | { readonly reason: "wrapper-rejected" };

interface Line { readonly start: number; readonly end: number; readonly next: number; readonly text: string }
const jsonWhitespace = (text: string): boolean => /^[ \t\r\n]*$/.test(text);
const horizontal = (text: string): boolean => /^[ \t]*$/.test(text);

function linesOf(input: string): Line[] {
  const lines: Line[] = [];
  let start = 0;
  while (start <= input.length) {
    const newline = input.indexOf("\n", start);
    const next = newline < 0 ? input.length : newline + 1;
    const end = newline < 0 ? input.length : newline > start && input[newline - 1] === "\r" ? newline - 1 : newline;
    lines.push({ start, end, next, text: input.slice(start, end) });
    if (newline < 0) break;
    start = next;
  }
  return lines;
}

function plainProse(line: string): boolean {
  if (horizontal(line)) return true;
  const text = line.replace(/^ {0,3}/, "");
  return text.length > 0 && !text.startsWith(" ") &&
    !/^(?:[-+*]|[0-9]{1,9}[.)])(?: |$)/.test(text) &&
    !/[{}[\]<>`~|\uFEFF]/u.test(text) &&
    !/[^\P{White_Space} ]/u.test(text) && /[\p{L}\p{N}]/u.test(text);
}

/** Returns the first depth-zero close; a missing close is left to the strict validator. */
function objectEnd(input: string, start: number): number | null {
  let depth = 0, quoted = false, escaped = false;
  for (let i = start; i < input.length; i++) {
    const char = input[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === "{") depth++;
    else if (char === "}" && --depth === 0) return i + 1;
  }
  return null;
}

export function extractModelReplyJson(input: string): ModelReplyCandidate {
  const first = input.search(/[^ \t\r\n]/);
  if (first >= 0 && input[first] === "[") return { candidate: input, source: "bare" };
  if (first >= 0 && input[first] === "{") {
    const end = objectEnd(input, first);
    if (end === null || jsonWhitespace(input.slice(end))) return { candidate: input, source: "bare" };
  }

  const lines = linesOf(input);
  let candidateLine = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    if (/^ {0,3}(?:\{|`)/.test(line.text)) { candidateLine = i; break; }
    if (!plainProse(line.text)) return { reason: "wrapper-rejected" };
  }
  if (candidateLine < 0) return { reason: "wrapper-rejected" };
  const opening = lines[candidateLine];
  if (!opening) return { reason: "wrapper-rejected" };
  const fence = /^ {0,3}(`{3,})(?:[ \t]*json)?[ \t]*$/i.exec(opening.text);
  if (/^ {0,3}`/.test(opening.text)) {
    if (!fence || opening.next === input.length) return { reason: "wrapper-rejected" };
    const length = fence[1]?.length ?? 0;
    let close = -1;
    for (let i = candidateLine + 1; i < lines.length; i++) {
      const line = lines[i];
      if (!line) continue;
      const match = /^ {0,3}(`+)[ \t]*$/.exec(line.text);
      if (match && (match[1]?.length ?? 0) >= length) { close = i; break; }
    }
    if (close < 0) return { reason: "wrapper-rejected" };
    for (let i = close + 1; i < lines.length; i++) if (!plainProse(lines[i]?.text ?? "")) return { reason: "wrapper-rejected" };
    const closing = lines[close];
    if (!closing) return { reason: "wrapper-rejected" };
    return { candidate: input.slice(opening.next, closing.start), source: "fenced" };
  }

  const start = opening.start + opening.text.indexOf("{");
  const end = objectEnd(input, start);
  if (end === null) return { reason: "wrapper-rejected" };
  let closingLine = candidateLine;
  while (closingLine < lines.length && (lines[closingLine]?.end ?? 0) < end) closingLine++;
  const closing = lines[closingLine];
  if (!closing || !horizontal(input.slice(end, closing.end))) return { reason: "wrapper-rejected" };
  for (let i = closingLine + 1; i < lines.length; i++) if (!plainProse(lines[i]?.text ?? "")) return { reason: "wrapper-rejected" };
  return { candidate: input.slice(start, end), source: "prose" };
}

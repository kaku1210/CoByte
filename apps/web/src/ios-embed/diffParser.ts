export type DiffLineKind = "add" | "del" | "context" | "meta";

export interface ParsedDiffLine {
  readonly key: string;
  readonly kind: DiffLineKind;
  readonly oldLine: number | null;
  readonly newLine: number | null;
  readonly content: string;
}

export interface ParsedDiffHunk {
  readonly key: string;
  readonly header: string;
  readonly oldStart: number;
  readonly newStart: number;
  readonly lines: ReadonlyArray<ParsedDiffLine>;
}

export interface ParsedDiffFile {
  readonly path: string;
  readonly oldPath?: string | undefined;
  readonly additions: number;
  readonly deletions: number;
  readonly isBinary: boolean;
  readonly hunks: ReadonlyArray<ParsedDiffHunk>;
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

function stripDiffPrefix(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === "/dev/null") return trimmed;
  if (trimmed.startsWith("a/") || trimmed.startsWith("b/")) {
    return trimmed.slice(2);
  }
  return trimmed;
}

/** Parses unified git diff text into structured files, hunks, and numbered lines for mobile rendering. */
export function parseUnifiedDiff(diffText: string, fallbackPath?: string): ParsedDiffFile[] {
  if (!diffText.trim()) return [];

  const rawLines = diffText.split(/\r?\n/u);
  const files: Array<{
    path: string;
    oldPath?: string | undefined;
    additions: number;
    deletions: number;
    isBinary: boolean;
    hunks: Array<{
      key: string;
      header: string;
      oldStart: number;
      newStart: number;
      lines: ParsedDiffLine[];
    }>;
  }> = [];

  let currentFile: (typeof files)[number] | null = null;
  let currentHunk: (typeof files)[number]["hunks"][number] | null = null;
  let oldLine = 0;
  let newLine = 0;
  let lineCounter = 0;

  const ensureFile = (pathHint?: string) => {
    if (!currentFile) {
      currentFile = {
        path: pathHint || fallbackPath || "diff",
        additions: 0,
        deletions: 0,
        isBinary: false,
        hunks: [],
      };
      files.push(currentFile);
    }
    return currentFile;
  };

  for (const raw of rawLines) {
    lineCounter += 1;
    if (raw.startsWith("diff --git ")) {
      const match = /^diff --git a\/(.+?) b\/(.+)$/u.exec(raw);
      currentFile = {
        path: match?.[2] ?? fallbackPath ?? "diff",
        oldPath: match?.[1],
        additions: 0,
        deletions: 0,
        isBinary: false,
        hunks: [],
      };
      files.push(currentFile);
      currentHunk = null;
      continue;
    }

    if (raw.startsWith("--- ")) {
      const target = ensureFile();
      const oldPath = stripDiffPrefix(raw.slice(4));
      if (oldPath !== "/dev/null") {
        target.oldPath = oldPath;
      }
      continue;
    }

    if (raw.startsWith("+++ ")) {
      const target = ensureFile();
      const newPath = stripDiffPrefix(raw.slice(4));
      if (newPath !== "/dev/null") {
        target.path = newPath;
      }
      continue;
    }

    if (raw.startsWith("Binary files ") || raw.startsWith("GIT binary patch")) {
      const target = ensureFile();
      target.isBinary = true;
      continue;
    }

    if (
      raw.startsWith("index ") ||
      raw.startsWith("new file mode ") ||
      raw.startsWith("deleted file mode ") ||
      raw.startsWith("old mode ") ||
      raw.startsWith("new mode ") ||
      raw.startsWith("similarity index ") ||
      raw.startsWith("rename from ") ||
      raw.startsWith("rename to ")
    ) {
      continue;
    }

    const hunkMatch = HUNK_HEADER_RE.exec(raw);
    if (hunkMatch) {
      const target = ensureFile();
      oldLine = Number.parseInt(hunkMatch[1]!, 10) || 1;
      newLine = Number.parseInt(hunkMatch[2]!, 10) || 1;
      currentHunk = {
        key: `${target.path}:hunk:${target.hunks.length}:${oldLine}:${newLine}`,
        header: raw,
        oldStart: oldLine,
        newStart: newLine,
        lines: [],
      };
      target.hunks.push(currentHunk);
      continue;
    }

    if (!currentHunk) {
      continue;
    }

    const target = ensureFile();
    if (raw.startsWith("+")) {
      target.additions += 1;
      currentHunk.lines.push({
        key: `${currentHunk.key}:L${lineCounter}`,
        kind: "add",
        oldLine: null,
        newLine,
        content: raw.slice(1),
      });
      newLine += 1;
    } else if (raw.startsWith("-")) {
      target.deletions += 1;
      currentHunk.lines.push({
        key: `${currentHunk.key}:L${lineCounter}`,
        kind: "del",
        oldLine,
        newLine: null,
        content: raw.slice(1),
      });
      oldLine += 1;
    } else if (raw.startsWith("\\")) {
      currentHunk.lines.push({
        key: `${currentHunk.key}:M${lineCounter}`,
        kind: "meta",
        oldLine: null,
        newLine: null,
        content: raw,
      });
    } else {
      const content = raw.startsWith(" ") ? raw.slice(1) : raw;
      currentHunk.lines.push({
        key: `${currentHunk.key}:C${lineCounter}`,
        kind: "context",
        oldLine,
        newLine,
        content,
      });
      oldLine += 1;
      newLine += 1;
    }
  }

  return files;
}

export interface LineRangeSelection {
  readonly startLine: number;
  readonly endLine: number;
}

export function toggleLineSelection(
  current: LineRangeSelection | null,
  tappedLine: number,
): LineRangeSelection | null {
  if (!Number.isInteger(tappedLine) || tappedLine <= 0) return current;
  if (!current) {
    return { startLine: tappedLine, endLine: tappedLine };
  }
  if (current.startLine === tappedLine && current.endLine === tappedLine) {
    return null;
  }
  if (current.startLine === current.endLine) {
    return {
      startLine: Math.min(current.startLine, tappedLine),
      endLine: Math.max(current.startLine, tappedLine),
    };
  }
  return { startLine: tappedLine, endLine: tappedLine };
}

export function extractSnippetFromLines(
  lines: ReadonlyArray<{ readonly lineNumber: number | null; readonly content: string }>,
  selection: LineRangeSelection,
  maxChars = 600,
): string {
  const picked = lines
    .filter(
      (entry) =>
        entry.lineNumber !== null &&
        entry.lineNumber >= selection.startLine &&
        entry.lineNumber <= selection.endLine,
    )
    .map((entry) => entry.content);
  return picked.join("\n").slice(0, maxChars);
}

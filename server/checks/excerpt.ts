// Strips ANSI escape codes and distills noisy test/build logs down to a concise,
// high-signal error excerpt so check failures are instantly readable in the UI and prompts.

const ANSI_RE = /\x1B\[[0-?]*[ -/]*[@-~]/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, "");
}

const NOISE_RE =
  /^\s*(?:bun test v|Running |PASS |✓ |✔ |ok\s+\S+|\d+ pass|Ran \d+ tests|>\s+\S+@|npm warn|info |warning:|\[\d+\.\d+ms\]|\s*$)/i;

const SIGNAL_PATTERNS: RegExp[] = [
  // TypeScript errors: path(line,col): error TSxxxx or path:line:col - error TSxxxx
  /error TS\d+:/,
  /\.(?:ts|tsx|js|jsx|mjs|cjs)(?:\(\d+,\d+\)|:\d+:\d+)\s*[-:]\s*error/i,
  // Bun / Vitest / Jest / Mocha failures
  /^\s*\(fail\)/i,
  /^\s*FAIL\b/,
  /^\s*[✕×✗]\s+/,
  /AssertionError|expect\(.+\)|Expected:|Received:/,
  // Pytest / Python tracebacks
  /^FAILED\s+/,
  /^E\s{2,}/,
  /^\w*Error:|^\w*Exception:/,
  // Go / Rust
  /^---\s*FAIL:/,
  /^error\[E\d+\]:/,
  // ESLint / Biome / Generic errors
  /\berror\b.*(?:\(\S+\)|:\d+:\d+)/i,
  /^Error:\s/,
  /^SyntaxError:|TypeError:|ReferenceError:/,
];

function isSignalLine(line: string): boolean {
  return SIGNAL_PATTERNS.some((re) => re.test(line));
}

export function extractFailureExcerpt(stdout: string, stderr: string, maxLines = 18): string {
  const combined = stripAnsi([stdout, stderr].filter((s) => s.trim()).join("\n"));
  const rawLines = combined.split(/\r?\n/).map((l) => l.trimEnd());
  if (rawLines.every((l) => !l.trim())) return "(no output captured)";

  // Collect signal line indices plus 1-2 lines of immediate context (e.g. Expected/Received)
  const picked = new Set<number>();
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    if (!line.trim()) continue;
    if (isSignalLine(line)) {
      picked.add(i);
      // Include up to 2 following non-empty detail lines (like Expected/Received or code caret)
      for (let k = 1; k <= 2 && i + k < rawLines.length; k++) {
        const next = rawLines[i + k];
        if (!next.trim() || NOISE_RE.test(next)) break;
        picked.add(i + k);
      }
    }
  }

  let selected: string[];
  if (picked.size > 0) {
    selected = [...picked]
      .sort((a, b) => a - b)
      .map((idx) => rawLines[idx])
      .filter((l) => l.trim().length > 0);
  } else {
    // Fallback: last meaningful non-noise lines
    selected = rawLines.filter((l) => l.trim().length > 0 && !NOISE_RE.test(l));
    if (selected.length === 0) selected = rawLines.filter((l) => l.trim().length > 0);
    selected = selected.slice(-maxLines);
  }

  // Deduplicate adjacent identical lines and cap length
  const deduped: string[] = [];
  for (const line of selected) {
    const clipped = line.length > 220 ? `${line.slice(0, 219)}…` : line;
    if (deduped[deduped.length - 1] !== clipped) deduped.push(clipped);
  }

  if (deduped.length <= maxLines) return deduped.join("\n");
  const omitted = deduped.length - maxLines;
  return [...deduped.slice(0, maxLines), `… (+${omitted} more lines — open full log)`].join("\n");
}

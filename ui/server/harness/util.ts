// Small helpers shared by the harness parsers.

export const clip = (s: string, n: number): string => (s.length > n ? s.slice(0, n) + `… (${s.length - n} more chars)` : s);

/** Input keys a human looks for first: claude/codex (snake_case) then agy (CapitalCase). */
const DESCRIBE_KEYS = ["command", "file_path", "path", "pattern", "url", "query", "description",
  "CommandLine", "AbsolutePath", "Path", "TargetFile", "SearchPath", "Pattern", "Query", "Url", "URL"];

/** One-line description of a tool call's input: the field a human would look for first. */
export function describeInput(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const o = input as Record<string, unknown>;
  for (const k of DESCRIBE_KEYS) {
    if (typeof o[k] === "string" && o[k]) return " " + clip(String(o[k]).replace(/\s+/g, " "), 300);
  }
  return "";
}

export function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((c) => (c && typeof c === "object" && typeof (c as { text?: unknown }).text === "string" ? (c as { text: string }).text : "")).join("\n");
  return "";
}

/** Epoch seconds (or ms) → ISO; null for anything else. */
export function epochToIso(v: unknown): string | null {
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return null;
  const ms = v > 1e12 ? v : v * 1000;
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

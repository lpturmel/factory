import type { HarnessId, HarnessInfo, RunnerSpec } from "../../shared/types.ts";

export interface TurnSpec {
  runner: RunnerSpec;
  cwd: string;
  prompt: string;
  readOnly?: boolean;
  resumeSession?: string;
  env?: Record<string, string | undefined>;
}

export interface HarnessEvent {
  costUsd?: number;
  kind: "session" | "text" | "tool" | "tool-result" | "error" | "done";
  text?: string;
  sessionId?: string;
  isError?: boolean;
}

export interface HarnessAdapter {
  readonly id: HarnessId;
  info(installed: boolean, version: string | null): HarnessInfo;
  versionCommand(): string[];
  env?(): Record<string, string>;
  command(spec: TurnSpec): string[];
  createParser(): (line: string) => HarnessEvent[];
}

export function clip(text: string, max = 600): string {
  const s = text.trim();
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

export function describeToolInput(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const o = input as Record<string, unknown>;
  for (const key of ["command", "file_path", "path", "pattern", "query", "url"]) {
    const v = o[key];
    if (typeof v === "string" && v.trim()) return ` ${clip(v.trim(), 120)}`;
  }
  return "";
}

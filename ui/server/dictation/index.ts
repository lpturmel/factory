// DictationService: speech to text on this machine with whisper.cpp (`whisper-cli`) and a local GGML model.
// The UI records the mic, sends 16 kHz mono WAV as base64 in JSON, and gets the text back. Nothing leaves the
// machine. Each dictation spawns whisper-cli (the model loads in ~0.3 s), so no memory is held between them.
// Setup: scripts/setup-dictation.sh (brew install whisper-cpp + the model into $FACTORY_HOME/models).
// Env: FACTORY_WHISPER_BIN   (default: whisper-cli on PATH, then /opt/homebrew/bin, /usr/local/bin)
//      FACTORY_WHISPER_MODEL (default: $FACTORY_HOME/models/ggml-large-v3-turbo-q5_0.bin)
import { existsSync, statSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { DictationRequest, DictationResult, DictationStatus } from "../../src/shared/model.ts";
import { DICTATION_MAX_BYTES } from "../../src/shared/model.ts";
import { badRequest, HttpError } from "../core/http.ts";
import type { DictationService, Register, Services } from "../core/services.ts";
import { defaultExec, type Exec } from "../usage/sources.ts";

export const DEFAULT_MODEL = "ggml-large-v3-turbo-q5_0.bin";
const SETUP = "Run scripts/setup-dictation.sh in the factory repo, then try again.";
const BIN_DIRS = ["/opt/homebrew/bin", "/usr/local/bin"];
const LANGUAGE = /^(auto|[a-z]{2,3})$/;
/** whisper.cpp's markers for non-speech (e.g. "[BLANK_AUDIO]", "(silence)", "[Music]"). */
const NON_SPEECH = /\[[A-Z_ ]+\]|\((?:silence|music|applause|laughter|inaudible)\)/gi;

export interface DictationOptions {
  exec?: Exec;
  /** Default: FACTORY_WHISPER_BIN, then whisper-cli on PATH or in the Homebrew bin dirs. */
  bin?: string | null;
  /** Default: FACTORY_WHISPER_MODEL, then $FACTORY_HOME/models/ggml-large-v3-turbo-q5_0.bin. */
  model?: string;
  timeoutMs?: number;
}

function findBin(): string | null {
  const env = process.env.FACTORY_WHISPER_BIN;
  if (env) return existsSync(env) ? env : null;
  return Bun.which("whisper-cli") ?? BIN_DIRS.map((d) => join(d, "whisper-cli")).find((p) => existsSync(p)) ?? null;
}

/** The transcript from whisper-cli's stdout: one line per segment, non-speech markers dropped, spacing collapsed. */
export function cleanTranscript(stdout: string): string {
  return stdout.replace(NON_SPEECH, " ").replace(/\s+/g, " ").trim();
}

/** Whether `bytes` starts like a RIFF/WAVE file. */
export function isWav(bytes: Uint8Array): boolean {
  const tag = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));
  return bytes.length > 44 && tag(0) === "RIFF" && tag(8) === "WAVE";
}

export function createDictation(s: Services, opts: DictationOptions = {}): DictationService {
  const exec = opts.exec ?? defaultExec;
  const model = () => opts.model ?? process.env.FACTORY_WHISPER_MODEL ?? join(s.paths.home, "models", DEFAULT_MODEL);
  const bin = () => (opts.bin !== undefined ? opts.bin : findBin());
  /** One transcription at a time: a second one waits instead of loading the model twice. */
  let queue: Promise<unknown> = Promise.resolve();

  async function status(): Promise<DictationStatus> {
    const m = model();
    let bytes: number | null = null;
    try { const st = statSync(m); if (st.isFile()) bytes = st.size; } catch { bytes = null; }
    const b = bin();
    const reason = !b ? "whisper-cli is not installed." : bytes === null ? `No model at ${m}.` : null;
    return { available: !reason, reason: reason && `${reason} ${SETUP}`, model: basename(m), modelBytes: bytes };
  }

  async function run(wav: Uint8Array, language: string): Promise<DictationResult> {
    const st = await status();
    if (!st.available) throw new HttpError(503, st.reason!);
    const dir = await mkdtemp(join(tmpdir(), "factory-dictation-"));
    const file = join(dir, "clip.wav");
    const started = Date.now();
    try {
      await writeFile(file, wav);
      // No -np: whisper-cli logs the detected language on stderr; the transcript alone goes to stdout.
      const r = await exec([bin()!, "-m", model(), "-f", file, "-l", language, "-nt"], { timeoutMs: opts.timeoutMs ?? 120_000 });
      if (r.code !== 0) {
        const tail = r.stderr.trim().split("\n").slice(-3).join(" ").slice(0, 300);
        throw new Error(`whisper-cli exited with ${r.code}${tail ? `: ${tail}` : ""}`);
      }
      const detected = /auto-detected language: ([a-z]{2,3})/.exec(r.stderr)?.[1] ?? (language === "auto" ? null : language);
      return { text: cleanTranscript(r.stdout), language: detected, ms: Date.now() - started };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  return {
    status,
    transcribe(wav, o = {}) {
      const language = o.language ?? "auto";
      if (!LANGUAGE.test(language)) return Promise.reject(badRequest(`Unknown language "${language}"`));
      if (!isWav(wav)) return Promise.reject(badRequest("Audio must be a WAV file (16 kHz mono)"));
      if (wav.length > DICTATION_MAX_BYTES) return Promise.reject(badRequest("Recording is too long"));
      const next = queue.then(() => run(wav, language));
      queue = next.catch(() => undefined);
      return next;
    },
  };
}

export const register: Register = (r, s) => {
  r.get("/api/dictation", () => s.dictation.status());
  r.post("/api/dictation", async (c) => {
    // base64 is 4/3 of the bytes; refuse an oversized body before reading it.
    const len = Number(c.req.headers.get("content-length") ?? 0);
    if (len > Math.ceil(DICTATION_MAX_BYTES * 4 / 3) + 1024) throw badRequest("Recording is too long");
    const b = await c.json<DictationRequest>();
    if (typeof b.audio !== "string" || !b.audio) throw badRequest("audio (base64 WAV) is required");
    if (b.language !== undefined && typeof b.language !== "string") throw badRequest("language must be a string");
    return s.dictation.transcribe(Buffer.from(b.audio, "base64"), { language: b.language });
  });
};

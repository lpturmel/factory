import { describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeBus } from "../../server/core/bus.ts";
import { Router, handleApi } from "../../server/core/http.ts";
import { makePaths } from "../../server/core/paths.ts";
import type { Services } from "../../server/core/services.ts";
import { DEFAULT_MODEL, cleanTranscript, createDictation, isWav, register } from "../../server/dictation/index.ts";
import type { Exec } from "../../server/usage/sources.ts";
import { encodeWav } from "../../src/data/dictation.ts";

const STDERR = "whisper_init_from_file_with_params_no_state: loading model\nwhisper_full_with_state: auto-detected language: fr (p = 0.999453)\n";

function world(opts: { model?: boolean; bin?: string | null; exec?: Exec } = {}) {
  const home = mkdtempSync(join(tmpdir(), "factory-dictation-test-"));
  if (opts.model !== false) {
    mkdirSync(join(home, "models"), { recursive: true });
    writeFileSync(join(home, "models", DEFAULT_MODEL), "ggml");
  }
  const calls: { argv: string[]; wav: Uint8Array | null }[] = [];
  const exec: Exec = opts.exec ?? (async (argv) => {
    const f = argv[argv.indexOf("-f") + 1];
    calls.push({ argv, wav: existsSync(f) ? readFileSync(f) : null });
    return { code: 0, stdout: "\n Ajoute un bouton de dictée.\n [BLANK_AUDIO]\n", stderr: STDERR };
  });
  const s = { paths: makePaths(home), bus: makeBus() } as Services;
  s.dictation = createDictation(s, { exec, bin: opts.bin === undefined ? "/opt/homebrew/bin/whisper-cli" : opts.bin });
  return { s, home, calls };
}

const clip = () => encodeWav(new Float32Array(16_000).map((_, i) => Math.sin(i / 8) * 0.5));

describe("dictation status", () => {
  it("is available with whisper-cli and the model", async () => {
    const { s } = world();
    expect(await s.dictation.status()).toEqual({ available: true, reason: null, model: DEFAULT_MODEL, modelBytes: 4 });
  });
  it("says what is missing and how to set it up", async () => {
    const noModel = await world({ model: false }).s.dictation.status();
    expect(noModel.available).toBe(false);
    expect(noModel.reason).toMatch(/No model at .*ggml-large-v3-turbo-q5_0\.bin\. Run scripts\/setup-dictation\.sh/);
    const noBin = await world({ bin: null }).s.dictation.status();
    expect(noBin.reason).toMatch(/^whisper-cli is not installed\./);
  });
});

describe("transcribe", () => {
  it("runs whisper-cli on the clip and returns the cleaned text and detected language", async () => {
    const { s, home, calls } = world();
    const wav = clip();
    const r = await s.dictation.transcribe(wav);
    expect(r.text).toBe("Ajoute un bouton de dictée.");
    expect(r.language).toBe("fr");
    expect(calls).toHaveLength(1);
    const { argv } = calls[0];
    expect(argv.slice(0, 3)).toEqual(["/opt/homebrew/bin/whisper-cli", "-m", join(home, "models", DEFAULT_MODEL)]);
    expect(argv.slice(argv.indexOf("-l"), argv.indexOf("-l") + 2)).toEqual(["-l", "auto"]);
    expect(argv).toContain("-nt");
    expect(calls[0].wav).toEqual(wav);
    // The temp clip is gone afterwards.
    expect(existsSync(argv[argv.indexOf("-f") + 1])).toBe(false);
  });

  it("passes a chosen language and refuses a bad one", async () => {
    const { s, calls } = world();
    await s.dictation.transcribe(clip(), { language: "en" });
    expect(calls[0].argv).toContain("en");
    await expect(s.dictation.transcribe(clip(), { language: "en; rm -rf" })).rejects.toThrow(/Unknown language/);
  });

  it("refuses audio that is not WAV", async () => {
    const { s } = world();
    await expect(s.dictation.transcribe(new TextEncoder().encode("not a wav file at all, just some text bytes here"))).rejects.toThrow(/WAV/);
  });

  it("answers 503 with the setup hint when the model is missing", async () => {
    const { s } = world({ model: false });
    await expect(s.dictation.transcribe(clip())).rejects.toMatchObject({ status: 503 });
  });

  it("reports whisper-cli's error tail", async () => {
    const { s } = world({ exec: async () => ({ code: 1, stdout: "", stderr: "a\nb\nerror: failed to load model\n" }) });
    await expect(s.dictation.transcribe(clip())).rejects.toThrow(/exited with 1: .*failed to load model/);
  });

  it("runs one clip at a time, and a failed clip doesn't hold up the next", async () => {
    let active = 0, most = 0, n = 0;
    const exec: Exec = async () => {
      active++; most = Math.max(most, active);
      await new Promise((r) => setTimeout(r, 15));
      active--;
      return ++n === 1 ? { code: 2, stdout: "", stderr: "" } : { code: 0, stdout: "ok", stderr: "" };
    };
    const { s } = world({ exec });
    const out = await Promise.allSettled([1, 2, 3].map(() => s.dictation.transcribe(clip())));
    expect(out.map((o) => o.status)).toEqual(["rejected", "fulfilled", "fulfilled"]);
    expect(most).toBe(1);
  });
});

describe("helpers", () => {
  it("cleans whisper output", () => {
    expect(cleanTranscript("\n Hello there.\n [BLANK_AUDIO]\n (silence) How are you?\n")).toBe("Hello there. How are you?");
    expect(cleanTranscript("[Music]\n")).toBe("");
  });
  it("recognises WAV", () => {
    expect(isWav(clip())).toBe(true);
    expect(isWav(new Uint8Array(10))).toBe(false);
  });
});

describe("routes", () => {
  const call = async (s: Services, method: string, body?: unknown, headers: Record<string, string> = {}) => {
    const r = new Router();
    register(r, s);
    const res = await handleApi(r, new Request("http://127.0.0.1/api/dictation", {
      method, headers: { host: "127.0.0.1", "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
    }));
    return { status: res!.status, body: await res!.json() };
  };

  it("GET answers the status", async () => {
    const { s } = world();
    expect((await call(s, "GET")).body.available).toBe(true);
  });

  it("POST takes base64 WAV in JSON", async () => {
    const { s, calls } = world();
    const wav = clip();
    const res = await call(s, "POST", { audio: Buffer.from(wav).toString("base64"), language: "fr" });
    expect(res).toMatchObject({ status: 200, body: { text: "Ajoute un bouton de dictée.", language: "fr" } });
    expect(Uint8Array.from(calls[0].wav!)).toEqual(wav);
  });

  it("POST refuses a missing clip and an oversized body", async () => {
    const { s } = world();
    expect((await call(s, "POST", {})).status).toBe(400);
    expect((await call(s, "POST", { audio: "x" }, { "content-length": String(40_000_000) })).status).toBe(400);
  });
});

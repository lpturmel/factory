// Dictation in the browser: record the mic, turn it into the 16 kHz mono WAV whisper.cpp reads, and put the
// transcript into a text field at the caret. The server side is ui/server/dictation (local whisper-cli).
import { DICTATION_MAX_SECONDS, DICTATION_RATE } from "../shared/model.ts";

/** 16-bit PCM WAV bytes from mono samples in [-1, 1]. */
export function encodeWav(samples: Float32Array, rate = DICTATION_RATE): Uint8Array<ArrayBuffer> {
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const v = new DataView(buf);
  const str = (at: number, s: string) => { for (let i = 0; i < s.length; i++) v.setUint8(at + i, s.charCodeAt(i)); };
  str(0, "RIFF"); v.setUint32(4, 36 + samples.length * 2, true); str(8, "WAVE");
  str(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, "data"); v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const x = Math.max(-1, Math.min(1, samples[i]));
    v.setInt16(44 + i * 2, x < 0 ? x * 0x8000 : x * 0x7fff, true);
  }
  return new Uint8Array(buf);
}

/** Base64 of `bytes`, in chunks (a spread of megabytes would overflow the call stack). */
export function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** A clip too short or too quiet to hold speech: Whisper invents text for silence ("Thank you."), so it isn't sent. */
export function isSilent(samples: Float32Array, rate = DICTATION_RATE): boolean {
  if (samples.length < rate * 0.3) return true;
  let peak = 0;
  for (let i = 0; i < samples.length; i++) { const a = Math.abs(samples[i]); if (a > peak) peak = a; }
  return peak < 0.02;
}

/**
 * `value` with `text` put in place of [start, end), spaced from the words around it, and capitalized when it
 * starts the field, a line or a sentence (Whisper sometimes opens in lower case).
 * Returns the new value and where the caret goes (after the inserted text).
 */
export function insertDictation(value: string, start: number, end: number, text: string): { value: string; caret: number } {
  let t = text.trim();
  if (!t) return { value, caret: end };
  const before = value.slice(0, start);
  if (/(^|[.!?\n])\s*$/.test(before)) t = t[0].toUpperCase() + t.slice(1);
  const after = value.slice(end);
  const lead = before && !/\s$/.test(before) ? " " : "";
  const trail = after && !/^[\s.,;:!?)]/.test(after) ? " " : "";
  const out = before + lead + t + trail + after;
  return { value: out, caret: (before + lead + t).length };
}

/** Recording time: "0:07". */
export const elapsed = (sec: number) => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, "0")}`;

/** Why this page can't use the mic, or null when it can (browsers only allow it on https or localhost). */
export function micUnavailable(): string | null {
  if (typeof window === "undefined") return "No browser";
  if (!window.isSecureContext) return "The browser only allows the microphone on https or localhost. Open the factory at http://127.0.0.1:4317, or serve it over https (tailscale serve).";
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") return "This browser can't record audio.";
  return null;
}

export interface Recording {
  /** Stops and returns the clip as 16 kHz mono samples. */
  stop(): Promise<Float32Array>;
  /** Stops and drops the clip. */
  cancel(): void;
  /** Input level now, 0..1 (for the meter). */
  level(): number;
}

/** Starts recording the default mic (asks for permission the first time). Stops by itself at DICTATION_MAX_SECONDS. */
export async function startRecording(onAutoStop?: () => void): Promise<Recording> {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
  const ctx = new AudioContext();
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 512;
  ctx.createMediaStreamSource(stream).connect(analyser);
  const wave = new Uint8Array(analyser.fftSize);
  const rec = new MediaRecorder(stream);
  const chunks: Blob[] = [];
  rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
  const stopped = new Promise<void>((res) => { rec.onstop = () => res(); });
  rec.start();
  const limit = setTimeout(() => onAutoStop?.(), DICTATION_MAX_SECONDS * 1000);
  let done = false;
  let closed = false;
  const closeCtx = () => { if (!closed) { closed = true; void ctx.close().catch(() => {}); } };
  const release = () => {
    if (done) return;
    done = true;
    clearTimeout(limit);
    if (rec.state !== "inactive") rec.stop();
    for (const t of stream.getTracks()) t.stop();
  };

  return {
    async stop() {
      release();
      await stopped;
      try {
        const blob = new Blob(chunks, { type: rec.mimeType || chunks[0]?.type });
        const audio = await ctx.decodeAudioData(await blob.arrayBuffer());
        // Resample and mix down to what whisper.cpp reads.
        const off = new OfflineAudioContext(1, Math.max(1, Math.ceil(audio.duration * DICTATION_RATE)), DICTATION_RATE);
        const src = off.createBufferSource();
        src.buffer = audio;
        src.connect(off.destination);
        src.start();
        return (await off.startRendering()).getChannelData(0);
      } finally {
        closeCtx();
      }
    },
    cancel() { release(); closeCtx(); },
    level() {
      if (done) return 0;
      analyser.getByteTimeDomainData(wave);
      let peak = 0;
      for (const b of wave) peak = Math.max(peak, Math.abs(b - 128));
      return Math.min(1, peak / 64);
    },
  };
}

// The mic button beside a text field: click to record, click again to transcribe with the local whisper model
// (ui/server/dictation); the words land at the caret. Escape drops a recording. Hidden until the server says
// dictation is set up (scripts/setup-dictation.sh).
import { Show, createSignal, onSettled } from "solid-js";
import type { DictationStatus } from "../shared/model.ts";
import { api, errorText } from "../data/api.ts";
import { type Recording, elapsed, encodeWav, insertDictation, isSilent, micUnavailable, startRecording, toBase64 } from "../data/dictation.ts";
import { useToasts } from "./toast.tsx";
import { Icon } from "./icons.tsx";

let statusOnce: Promise<DictationStatus | null> | null = null;
/** Asked once per page load; a failed check retries next time a field mounts. */
function dictationStatus(): Promise<DictationStatus | null> {
  statusOnce ??= api.dictationStatus().catch(() => { statusOnce = null; return null; });
  return statusOnce;
}

type Phase = "idle" | "starting" | "recording" | "transcribing";

export function DictateButton(props: { target: () => HTMLTextAreaElement | HTMLInputElement | undefined; what?: string }) {
  const toasts = useToasts();
  const [ready, setReady] = createSignal(false);
  const [phase, setPhase] = createSignal<Phase>("idle");
  const [secs, setSecs] = createSignal(0);
  let btn: HTMLButtonElement | undefined;
  let rec: Recording | null = null;
  let range: [number, number] | null = null;
  let tick: ReturnType<typeof setInterval> | undefined;
  let raf = 0;
  let alive = true;

  const stopMeter = () => {
    clearInterval(tick);
    cancelAnimationFrame(raf);
    btn?.style.removeProperty("--lvl");
  };
  const meter = () => {
    if (!rec) return;
    btn?.style.setProperty("--lvl", rec.level().toFixed(2));
    raf = requestAnimationFrame(meter);
  };
  const drop = () => {
    stopMeter();
    rec?.cancel();
    rec = null;
  };

  onSettled(() => {
    void dictationStatus().then((s) => { if (alive) setReady(!!s?.available); });
    // Escape drops a recording instead of closing the dialog or sheet around the field.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || phase() !== "recording") return;
      e.preventDefault();
      e.stopPropagation();
      drop();
      setPhase("idle");
      toasts.show("Recording dropped", "info");
    };
    document.addEventListener("keydown", onKey, true);
    return () => { alive = false; document.removeEventListener("keydown", onKey, true); drop(); };
  });

  async function start() {
    const why = micUnavailable();
    if (why) { toasts.error(why); return; }
    const el = props.target();
    range = el ? [el.selectionStart ?? el.value.length, el.selectionEnd ?? el.value.length] : null;
    setPhase("starting");
    let r: Recording;
    try {
      r = await startRecording(() => void finish());
    } catch (e) {
      setPhase("idle");
      const name = (e as Error).name;
      toasts.error(name === "NotAllowedError" ? "Microphone access is blocked for this page. Allow it in the browser's site settings, then try again."
        : name === "NotFoundError" ? "No microphone found." : `Couldn't start recording: ${errorText(e)}`);
      return;
    }
    if (!alive) { r.cancel(); return; }
    rec = r;
    const t0 = Date.now();
    setSecs(0);
    tick = setInterval(() => setSecs((Date.now() - t0) / 1000), 250);
    meter();
    setPhase("recording");
  }

  async function finish() {
    const r = rec;
    if (!r) return;
    rec = null;
    stopMeter();
    setPhase("transcribing");
    try {
      const samples = await r.stop();
      if (isSilent(samples)) { toasts.show("Didn't hear anything", "info"); return; }
      const res = await api.dictate({ audio: toBase64(encodeWav(samples)) });
      if (!res.text) { toasts.show("Didn't catch any words", "info"); return; }
      put(res.text);
    } catch (e) {
      toasts.error(`Dictation failed: ${errorText(e)}`);
    } finally {
      if (alive) setPhase("idle");
    }
  }

  /** Puts the words where the caret was when recording started, then fires `input` so the field's owner sees them. */
  function put(text: string) {
    const el = props.target();
    if (!el?.isConnected) return;
    const len = el.value.length;
    const start = Math.min(range?.[0] ?? len, len);
    const end = Math.min(Math.max(range?.[1] ?? len, start), len);
    const out = insertDictation(el.value, start, end, text);
    el.value = out.value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.focus();
    el.setSelectionRange(out.caret, out.caret);
  }

  const label = () => {
    const what = props.what ? ` ${props.what}` : "";
    switch (phase()) {
      case "recording": return `Stop and transcribe${what}`;
      case "transcribing": return "Transcribing";
      case "starting": return "Starting the microphone";
      default: return `Dictate${what}`;
    }
  };

  return (
    <Show when={ready()}>
      <button ref={btn} type="button" class={["dictate", phase()]} aria-label={label()} title={phase() === "idle" ? `${label()} (Esc drops a recording)` : label()}
        aria-pressed={phase() === "recording" ? "true" : "false"} disabled={phase() === "starting" || phase() === "transcribing"}
        onClick={() => void (phase() === "recording" ? finish() : start())}>
        <Show when={phase() === "recording"} fallback={<Icon name="mic" size={14} />}>
          <span class="dictate-dot" aria-hidden="true" />
        </Show>
        <Show when={phase() === "recording"}><span class="mono" aria-hidden="true">{elapsed(secs())}</span><span>Stop</span></Show>
        <Show when={phase() === "transcribing"}><span>Transcribing…</span></Show>
      </button>
    </Show>
  );
}

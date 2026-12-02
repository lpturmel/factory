// Toasts: short messages after an action, announced politely; errors stay until dismissed or 8 s.
import { For, createContext, createSignal, useContext } from "solid-js";
import type { JSX } from "@solidjs/web";
import { Icon } from "./icons.tsx";

export type ToastTone = "ok" | "error" | "info";
interface ToastItem { id: number; text: string; tone: ToastTone }

export interface Toasts {
  show: (text: string, tone?: ToastTone) => void;
  error: (text: string) => void;
}

const ToastContext = createContext<Toasts>();
export const useToasts = (): Toasts => useContext(ToastContext);

export function ToastProvider(props: { children: JSX.Element }) {
  const [items, setItems] = createSignal<ToastItem[]>([]);
  let n = 0;
  const dismiss = (id: number) => setItems((l) => l.filter((t) => t.id !== id));
  const show = (text: string, tone: ToastTone = "ok") => {
    const id = ++n;
    setItems((l) => [...l.slice(-3), { id, text, tone }]);
    setTimeout(() => dismiss(id), tone === "error" ? 8_000 : 3_500);
  };
  const api: Toasts = { show, error: (t) => show(t, "error") };
  return (
    <ToastContext value={api}>
      {props.children}
      <div class="toasts" role="status" aria-live="polite">
        <For each={items()}>
          {(t) => (
            <div class={["toast", `toast-${t.tone}`]}>
              <Icon name={t.tone === "error" ? "alert" : t.tone === "ok" ? "check" : "info"} size={15} />
              <span>{t.text}</span>
              <button type="button" class="icon-btn xs" aria-label="Dismiss" onClick={() => dismiss(t.id)}><Icon name="x" size={12} stroke={1.6} /></button>
            </div>
          )}
        </For>
      </div>
    </ToastContext>
  );
}

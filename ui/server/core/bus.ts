// In-process event bus, fanned out to browsers over SSE (GET /api/events).
import type { BusEvent } from "../../src/shared/model.ts";

export interface Bus {
  emit(ev: BusEvent): void;
  on(fn: (ev: BusEvent) => void): () => void;
}

export function makeBus(): Bus {
  const subs = new Set<(ev: BusEvent) => void>();
  return {
    emit(ev) { for (const fn of subs) { try { fn(ev); } catch { /* a bad listener never breaks emit */ } } },
    on(fn) { subs.add(fn); return () => subs.delete(fn); },
  };
}

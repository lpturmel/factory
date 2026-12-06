import type { BusEvent } from "../../shared/types.ts";

type Listener = (event: BusEvent) => void;

export class EventBus {
  private listeners = new Set<Listener>();

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  emit(event: BusEvent): void {
    for (const fn of this.listeners) {
      try {
        fn(event);
      } catch {
        // Ignore subscriber error
      }
    }
  }
}

export const bus = new EventBus();

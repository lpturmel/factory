// Mock mode: `?mock` in the URL (kept across navigation by `href`) or VITE_MOCK=1 at build time.
// In mock mode the API client talks to an in-memory backend (data/mock.ts) instead of the server.
const KEY = "factory-mock";

const envMock = (): boolean => {
  try { return (import.meta as { env?: Record<string, string | undefined> }).env?.VITE_MOCK === "1"; } catch { return false; }
};

function detect(): boolean {
  if (envMock()) return true;
  if (typeof location === "undefined") return false;
  const q = new URLSearchParams(location.search);
  if (q.has("mock")) {
    const on = q.get("mock") !== "0";
    try { if (on) sessionStorage.setItem(KEY, "1"); else sessionStorage.removeItem(KEY); } catch { /* storage blocked */ }
    return on;
  }
  try { return sessionStorage.getItem(KEY) === "1"; } catch { return false; }
}

export const MOCK: boolean = detect();

/** Adds `mock` to a URL's query string. */
export function withMock(path: string): string {
  const [base, hash = ""] = path.split("#");
  const q = base.includes("?") ? "&mock" : "?mock";
  return /[?&]mock(=|&|$)/.test(base) ? path : `${base}${q}${hash ? `#${hash}` : ""}`;
}

/** Internal link target. Keeps `?mock` in the URL when mock mode came from the URL. */
export const href = (path: string): string => (MOCK && !envMock() ? withMock(path) : path);

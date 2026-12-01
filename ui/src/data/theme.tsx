// Theme: dark by default, light on request; remembered per browser.
import { createContext, createSignal, useContext } from "solid-js";
import type { JSX } from "@solidjs/web";

export type ThemeName = "dark" | "light";

export interface Theme {
  name: () => ThemeName;
  toggle: () => void;
}

const ThemeContext = createContext<Theme>();
export const useTheme = (): Theme => useContext(ThemeContext);
const KEY = "factory-theme";

function read(): ThemeName {
  try { return localStorage.getItem(KEY) === "light" ? "light" : "dark"; } catch { return "dark"; }
}

function apply(t: ThemeName) {
  if (typeof document === "undefined") return;
  document.documentElement.dataset.theme = t;
  document.documentElement.style.colorScheme = t;
}

export function ThemeProvider(props: { children: JSX.Element }) {
  const [name, setName] = createSignal<ThemeName>(read());
  apply(read());
  const theme: Theme = {
    name,
    toggle: () => {
      const next: ThemeName = name() === "dark" ? "light" : "dark";
      setName(next);
      apply(next);
      try { localStorage.setItem(KEY, next); } catch { /* storage blocked */ }
    },
  };
  return <ThemeContext value={theme}>{props.children}</ThemeContext>;
}

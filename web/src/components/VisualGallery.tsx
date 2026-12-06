import { useEffect, useState } from "react";
import { Camera, ChevronLeft, ChevronRight, X } from "lucide-react";
import type { ScreenshotItem } from "../../../shared/types.ts";

export function VisualGallery({ screenshots }: { screenshots: ScreenshotItem[] }) {
  const [activeIdx, setActiveIdx] = useState<number | null>(null);

  useEffect(() => {
    if (activeIdx === null) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setActiveIdx(null);
      else if (e.key === "ArrowRight") setActiveIdx((i) => (i === null ? null : (i + 1) % screenshots.length));
      else if (e.key === "ArrowLeft")
        setActiveIdx((i) => (i === null ? null : (i - 1 + screenshots.length) % screenshots.length));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [activeIdx, screenshots.length]);

  if (!screenshots.length) return null;
  const active = activeIdx !== null ? screenshots[activeIdx] : null;

  return (
    <section className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-4 space-y-3">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Camera className="h-4 w-4 text-emerald-400" />
          <h3 className="text-sm font-semibold text-zinc-100">Visual Checks</h3>
          <span className="rounded-full bg-zinc-800 px-2 py-0.5 text-xs text-zinc-300">
            {screenshots.length} screenshot{screenshots.length === 1 ? "" : "s"}
          </span>
        </div>
        <span className="text-xs text-zinc-500">Included in PR description</span>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
        {screenshots.map((shot, idx) => (
          <button
            key={shot.id}
            type="button"
            onClick={() => setActiveIdx(idx)}
            className="group text-left rounded-lg border border-zinc-800 bg-zinc-950 overflow-hidden hover:border-emerald-500/40 transition-colors cursor-pointer"
          >
            <div className="aspect-video bg-zinc-900 overflow-hidden flex items-center justify-center">
              <img
                src={shot.url}
                alt={shot.label}
                loading="lazy"
                className="w-full h-full object-cover object-top group-hover:scale-[1.02] transition-transform duration-200"
              />
            </div>
            <div className="px-3 py-2 flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-zinc-200 truncate">{shot.label}</span>
              <span className="text-[11px] text-zinc-500 shrink-0">iter {shot.iteration}</span>
            </div>
          </button>
        ))}
      </div>

      {active && (
        <div
          className="fixed inset-0 z-50 bg-black/85 backdrop-blur-sm flex flex-col items-center justify-center p-6"
          onClick={() => setActiveIdx(null)}
        >
          <div
            className="relative max-w-6xl w-full flex flex-col items-center gap-3"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="w-full flex items-center justify-between text-sm text-zinc-200">
              <div className="flex items-center gap-2">
                <span className="font-semibold">{active.label}</span>
                <span className="text-xs text-zinc-400">
                  ({(activeIdx ?? 0) + 1} / {screenshots.length})
                </span>
              </div>
              <button
                type="button"
                onClick={() => setActiveIdx(null)}
                className="rounded-lg p-1.5 text-zinc-400 hover:text-white hover:bg-zinc-800 cursor-pointer"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="relative w-full flex items-center justify-center">
              {screenshots.length > 1 && (
                <button
                  type="button"
                  onClick={() => setActiveIdx((i) => (i === null ? 0 : (i - 1 + screenshots.length) % screenshots.length))}
                  className="absolute left-2 rounded-full bg-zinc-900/90 border border-zinc-700 p-2 text-zinc-200 hover:bg-zinc-800 cursor-pointer"
                >
                  <ChevronLeft className="h-5 w-5" />
                </button>
              )}
              <img
                src={active.url}
                alt={active.label}
                className="max-h-[82vh] max-w-full rounded-lg border border-zinc-800 shadow-2xl bg-zinc-950"
              />
              {screenshots.length > 1 && (
                <button
                  type="button"
                  onClick={() => setActiveIdx((i) => (i === null ? 0 : (i + 1) % screenshots.length))}
                  className="absolute right-2 rounded-full bg-zinc-900/90 border border-zinc-700 p-2 text-zinc-200 hover:bg-zinc-800 cursor-pointer"
                >
                  <ChevronRight className="h-5 w-5" />
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

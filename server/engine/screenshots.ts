import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";
import type { ScreenshotItem } from "../../shared/types.ts";
import { runScreenshotsDir } from "../core/paths.ts";

const VALID_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_PER_ITER = 30;

function isRealImageBytes(buf: Buffer): boolean {
  if (buf.length < 12) return false;
  // PNG
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true;
  // JPEG
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true;
  // GIF
  if (buf.subarray(0, 4).toString("ascii") === "GIF8") return true;
  // WEBP
  if (buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") return true;
  return false;
}

export function humanizeScreenshotLabel(filename: string): string {
  const stem = filename.replace(/\.[^.]+$/, "");
  return stem
    .replace(/[-_]+/g, " ")
    .replace(/\b(\d{3,4})\b/, "$1px")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

/**
 * Copies validated image files captured in the worktree's FACTORY_SCREENSHOT_DIR into
 * `~/.factory/runs/<project>/<run-id>/screenshots/iter-<n>/` so they persist after worktree cleanup.
 */
export function collectScreenshots(
  projectSlug: string,
  runId: string,
  iteration: number,
  sourceDir: string,
): ScreenshotItem[] {
  if (!existsSync(sourceDir)) return [];
  const destDir = join(runScreenshotsDir(projectSlug, runId), `iter-${iteration}`);
  mkdirSync(destDir, { recursive: true });

  const entries = readdirSync(sourceDir).sort();
  const kept: ScreenshotItem[] = [];

  for (const name of entries) {
    if (kept.length >= MAX_PER_ITER) break;
    const ext = extname(name).toLowerCase();
    if (!VALID_EXTS.has(ext)) continue;
    const srcPath = join(sourceDir, name);
    let stat;
    try {
      stat = lstatSync(srcPath);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size === 0 || stat.size > MAX_BYTES) continue;
    let buf: Buffer;
    try {
      buf = readFileSync(srcPath);
    } catch {
      continue;
    }
    if (!isRealImageBytes(buf)) continue;

    const destPath = join(destDir, name);
    copyFileSync(srcPath, destPath);
    const id = `iter-${iteration}/${name}`;
    kept.push({
      id,
      iteration,
      name,
      label: humanizeScreenshotLabel(name),
      url: `/api/runs/${encodeURIComponent(runId)}/screenshots/${id}`,
      sizeBytes: stat.size,
    });
  }

  return kept;
}

export function resolveScreenshotPath(projectSlug: string, runId: string, relId: string): string | null {
  if (!relId || relId.includes("..") || relId.startsWith("/")) return null;
  const full = join(runScreenshotsDir(projectSlug, runId), relId);
  if (!existsSync(full)) return null;
  return full;
}

export function mimeForScreenshot(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  if (ext === ".gif") return "image/gif";
  return "application/octet-stream";
}

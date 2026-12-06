import { useState } from "react";
import { FolderGit2, Github, FileText, Plus, Trash2, Eye, Check, ArrowRight } from "lucide-react";
import type { BacklogBackend, InspectRepoResult, NamedCheck } from "../../../shared/types.ts";
import { api } from "../api/client.ts";

export function OnboardPage({ onComplete }: { onComplete: (slug: string) => void }) {
  const [sourceKind, setSourceKind] = useState<"local" | "github">("local");
  const [localPath, setLocalPath] = useState("");
  const [githubRepo, setGithubRepo] = useState("");
  const [inspecting, setInspecting] = useState(false);
  const [inspected, setInspected] = useState<InspectRepoResult | null>(null);

  // Step 2 fields
  const [name, setName] = useState("");
  const [configuredRepo, setConfiguredRepo] = useState("");
  const [backlog, setBacklog] = useState<BacklogBackend>("local");
  const [backlogLabel, setBacklogLabel] = useState("factory");
  const [baseBranch, setBaseBranch] = useState("main");
  const [visual, setVisual] = useState(false);
  const [devUrl, setDevUrl] = useState("");
  const [checks, setChecks] = useState<NamedCheck[]>([]);

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleInspect = async (e: React.FormEvent) => {
    e.preventDefault();
    setInspecting(true);
    setError(null);
    try {
      const res = await api.inspectRepo(sourceKind === "local" ? { path: localPath } : { githubRepo });
      if (!res.isGitRepo) {
        setError("That folder is not a git repository. Initialize git first or pick a git repo.");
        setInspected(null);
        return;
      }
      setInspected(res);
      setName(res.name);
      setConfiguredRepo(res.repo ?? "");
      setBaseBranch(res.baseBranch);
      setBacklog(res.repo && res.githubIssuesEnabled ? "github" : "local");
      setVisual(res.visual);
      setDevUrl(res.devUrl ?? "");
      setChecks(res.suggestedChecks);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to inspect repo");
    } finally {
      setInspecting(false);
    }
  };

  const handleOnboard = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!inspected) return;
    setSubmitting(true);
    setError(null);
    try {
      const proj = await api.onboardProject({
        ...(sourceKind === "local" ? { path: inspected.path } : { githubRepo: inspected.repo ?? githubRepo }),
        repo: configuredRepo.trim() || undefined,
        name: name.trim() || inspected.name,
        backlog,
        backlogLabel: backlogLabel.trim() || "factory",
        baseBranch: baseBranch.trim() || inspected.baseBranch,
        visual,
        devUrl: devUrl.trim() || undefined,
        checks: checks.filter((c) => c.name.trim() && c.command.trim()),
      });
      onComplete(proj.slug);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to onboard project");
      setSubmitting(false);
    }
  };

  return (
    <div className="max-w-2xl mx-auto p-6 space-y-6">
      <div>
        <h1 className="text-xl font-semibold tracking-tight text-zinc-100">Onboard Project</h1>
        <p className="text-sm text-zinc-400 mt-1">
          Point Factory at a local git repo or a GitHub repo, pick your backlog backend, and confirm its checks.
        </p>
      </div>

      {/* Step 1: Source */}
      <form onSubmit={handleInspect} className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-5 space-y-4">
        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            onClick={() => {
              setSourceKind("local");
              setInspected(null);
            }}
            className={`flex items-center justify-center gap-2 rounded-lg border py-2.5 text-sm font-medium cursor-pointer transition-colors ${
              sourceKind === "local"
                ? "border-emerald-500/50 bg-emerald-500/10 text-zinc-100"
                : "border-zinc-800 bg-zinc-950 text-zinc-400 hover:border-zinc-700"
            }`}
          >
            <FolderGit2 className="h-4 w-4" /> Local Repository
          </button>
          <button
            type="button"
            onClick={() => {
              setSourceKind("github");
              setInspected(null);
            }}
            className={`flex items-center justify-center gap-2 rounded-lg border py-2.5 text-sm font-medium cursor-pointer transition-colors ${
              sourceKind === "github"
                ? "border-emerald-500/50 bg-emerald-500/10 text-zinc-100"
                : "border-zinc-800 bg-zinc-950 text-zinc-400 hover:border-zinc-700"
            }`}
          >
            <Github className="h-4 w-4" /> GitHub Repository
          </button>
        </div>

        <div className="flex gap-2">
          {sourceKind === "local" ? (
            <input
              value={localPath}
              onChange={(e) => setLocalPath(e.target.value)}
              placeholder="/Users/you/dev/my-app"
              className="flex-1 rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm font-mono text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus:border-emerald-500/50"
            />
          ) : (
            <input
              value={githubRepo}
              onChange={(e) => setGithubRepo(e.target.value)}
              placeholder="owner/repo or https://github.com/owner/repo"
              className="flex-1 rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm font-mono text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus:border-emerald-500/50"
            />
          )}
          <button
            type="submit"
            disabled={inspecting || (sourceKind === "local" ? !localPath.trim() : !githubRepo.trim())}
            className="inline-flex items-center gap-1.5 rounded-lg bg-zinc-100 px-4 py-2 text-sm font-semibold text-zinc-950 hover:bg-white disabled:opacity-50 cursor-pointer"
          >
            {inspecting ? "Inspecting…" : "Inspect"}
            <ArrowRight className="h-4 w-4" />
          </button>
        </div>
      </form>

      {error && (
        <div className="rounded-xl border border-rose-500/35 bg-rose-950/30 px-4 py-3 text-sm text-rose-200">{error}</div>
      )}

      {/* Step 2: Configure */}
      {inspected && (
        <form onSubmit={handleOnboard} className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-5 space-y-5">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-medium text-zinc-400 mb-1">Project Name</label>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm text-zinc-100"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-zinc-400 mb-1">Base Branch</label>
              <input
                value={baseBranch}
                onChange={(e) => setBaseBranch(e.target.value)}
                className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm font-mono text-zinc-100"
              />
            </div>
          </div>

          {/* Backlog Backend Choice */}
          <div className="space-y-2">
            <label className="block text-xs font-medium text-zinc-400">Backlog & Issues Backend</label>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <button
                type="button"
                onClick={() => setBacklog("local")}
                className={`text-left rounded-xl border p-3.5 cursor-pointer transition-colors ${
                  backlog === "local"
                    ? "border-emerald-500/50 bg-emerald-500/10"
                    : "border-zinc-800 bg-zinc-950 hover:border-zinc-700"
                }`}
              >
                <div className="flex items-center gap-2 text-sm font-semibold text-zinc-100">
                  <FileText className="h-4 w-4 text-emerald-400" /> Local Markdown Files
                </div>
                <p className="text-xs text-zinc-400 mt-1">
                  Tasks stored purely as markdown files in <code className="text-zinc-300">.factory/backlog/</code>.
                </p>
              </button>

              <button
                type="button"
                disabled={!configuredRepo.trim()}
                onClick={() => setBacklog("github")}
                className={`text-left rounded-xl border p-3.5 cursor-pointer transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${
                  backlog === "github"
                    ? "border-emerald-500/50 bg-emerald-500/10"
                    : "border-zinc-800 bg-zinc-950 hover:border-zinc-700"
                }`}
              >
                <div className="flex items-center gap-2 text-sm font-semibold text-zinc-100">
                  <Github className="h-4 w-4 text-emerald-400" /> GitHub Issues (Synced on Repo)
                </div>
                <p className="text-xs text-zinc-400 mt-1">
                  {configuredRepo.trim()
                    ? `Issues live directly on ${configuredRepo.trim()} (label "${backlogLabel}") — no local backlog markdown files.`
                    : "Requires a GitHub repo (owner/repo)."}
                </p>
              </button>
            </div>

            {backlog === "github" && (
              <div className="pt-1 flex flex-wrap items-center gap-3">
                <div className="flex items-center gap-2">
                  <label className="text-xs text-zinc-400">GitHub repo:</label>
                  <input
                    value={configuredRepo}
                    onChange={(e) => setConfiguredRepo(e.target.value)}
                    placeholder="owner/repo"
                    className="w-52 rounded-md border border-zinc-800 bg-zinc-950 px-2.5 py-1 text-xs font-mono text-zinc-100"
                  />
                </div>
                <div className="flex items-center gap-2">
                  <label className="text-xs text-zinc-400">Sync label:</label>
                  <input
                    value={backlogLabel}
                    onChange={(e) => setBacklogLabel(e.target.value)}
                    className="w-32 rounded-md border border-zinc-800 bg-zinc-950 px-2.5 py-1 text-xs font-mono text-zinc-100"
                  />
                </div>
              </div>
            )}
          </div>

          {/* Visual / UI App Screenshots */}
          <div className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-3.5 space-y-2.5">
            <label className="flex items-start gap-3 cursor-pointer">
              <input
                type="checkbox"
                checked={visual}
                onChange={(e) => setVisual(e.target.checked)}
                className="mt-1 accent-emerald-500"
              />
              <div>
                <div className="flex items-center gap-1.5 text-sm font-semibold text-zinc-100">
                  <Eye className="h-4 w-4 text-emerald-400" />
                  Visual / UI App — Capture Check Screenshots
                </div>
                <p className="text-xs text-zinc-400 mt-0.5">
                  {inspected.visualReason ?? "Enable to capture UI check screenshots, view them in Factory UI, and embed them in PRs."}
                </p>
              </div>
            </label>
            {visual && (
              <div className="pl-7">
                <label className="block text-[11px] text-zinc-500 mb-1">Local Dev Server URL (optional hint)</label>
                <input
                  value={devUrl}
                  onChange={(e) => setDevUrl(e.target.value)}
                  placeholder="http://127.0.0.1:5173"
                  className="w-full rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs font-mono text-zinc-100"
                />
              </div>
            )}
          </div>

          {/* Named Checks */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <label className="text-xs font-medium text-zinc-400">Named Checks (run deterministically after Build)</label>
              <button
                type="button"
                onClick={() => setChecks((prev) => [...prev, { name: "", command: "" }])}
                className="inline-flex items-center gap-1 text-xs text-emerald-400 hover:text-emerald-300 cursor-pointer"
              >
                <Plus className="h-3.5 w-3.5" /> Add check
              </button>
            </div>
            <div className="space-y-2">
              {checks.map((c, idx) => (
                <div key={idx} className="flex gap-2">
                  <input
                    value={c.name}
                    onChange={(e) =>
                      setChecks((prev) => prev.map((x, i) => (i === idx ? { ...x, name: e.target.value } : x)))
                    }
                    placeholder="tests"
                    className="w-32 rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-xs font-mono text-zinc-100"
                  />
                  <input
                    value={c.command}
                    onChange={(e) =>
                      setChecks((prev) => prev.map((x, i) => (i === idx ? { ...x, command: e.target.value } : x)))
                    }
                    placeholder="bun test"
                    className="flex-1 rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-xs font-mono text-zinc-100"
                  />
                  <button
                    type="button"
                    onClick={() => setChecks((prev) => prev.filter((_, i) => i !== idx))}
                    className="rounded-lg p-1.5 text-zinc-500 hover:text-rose-400 hover:bg-zinc-900 cursor-pointer"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
              ))}
              {checks.length === 0 && (
                <div className="text-xs text-zinc-500">
                  No checks detected yet — you can add them now or after onboarding in Project Settings.
                </div>
              )}
            </div>
          </div>

          <div className="rounded-lg border border-violet-500/20 bg-violet-950/15 px-3.5 py-2.5 text-xs text-violet-200/90">
            <strong>Goal Loops</strong> are boxed per goal using the <code className="font-mono text-violet-300">box-goal</code> skill — each goal inspects the repo at start to define its own strict Definition of Done (Playwright/screenshots if UI is touched, CI checks if workflows exist, etc.).
          </div>

          <div className="flex justify-end pt-2">
            <button
              type="submit"
              disabled={submitting}
              className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-5 py-2.5 text-sm font-semibold text-white hover:bg-emerald-500 disabled:opacity-50 cursor-pointer"
            >
              <Check className="h-4 w-4" />
              {submitting
                ? sourceKind === "github"
                  ? "Cloning & Onboarding…"
                  : "Onboarding…"
                : "Onboard Project"}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}

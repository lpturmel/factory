import { useEffect, useState } from "react";
import { CheckCircle2, XCircle, Save } from "lucide-react";
import { EFFORTS, ROLES, type AgentRole, type GlobalSettings, type HarnessId, type HarnessInfo } from "../../../shared/types.ts";
import { api } from "../api/client.ts";

const ROLE_LABELS: Record<AgentRole, { title: string; hint: string }> = {
  spec: { title: "Spec Writer", hint: "Runs first to produce the plan and classify auto-merge vs human review" },
  build: { title: "Builder", hint: "Writes code, runs checks, and commits changes in the worktree" },
  review: { title: "Reviewer (Higher Model)", hint: "Independent review & Goal Loop checklist verification" },
  chat: { title: "Ask Agent (Task Drafting)", hint: "Interactive read-only chat in the project backlog" },
};

export function SettingsPage() {
  const [settings, setSettings] = useState<GlobalSettings | null>(null);
  const [harnesses, setHarnesses] = useState<HarnessInfo[]>([]);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    Promise.all([api.settings(), api.harnesses()]).then(([s, h]) => {
      setSettings(s);
      setHarnesses(h);
    });
  }, []);

  if (!settings) return <div className="p-6 text-sm text-zinc-500">Loading settings…</div>;

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setSaved(false);
    try {
      const updated = await api.saveSettings(settings);
      setSettings(updated);
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={handleSave} className="max-w-3xl mx-auto p-6 space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-xl font-semibold text-zinc-100">Global Settings</h1>
          <p className="text-sm text-zinc-400 mt-0.5">Default models per pipeline role and installed agent CLIs.</p>
        </div>
        <button
          type="submit"
          disabled={saving}
          className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500 cursor-pointer disabled:opacity-50"
        >
          <Save className="h-3.5 w-3.5" />
          {saved ? "Saved!" : saving ? "Saving…" : "Save Settings"}
        </button>
      </div>

      {/* Installed Harnesses */}
      <section className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-4 space-y-3">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">Installed Harnesses</h2>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
          {harnesses.map((h) => (
            <div key={h.id} className="rounded-lg border border-zinc-800 bg-zinc-950 p-3 flex items-start gap-2.5">
              {h.installed ? (
                <CheckCircle2 className="h-4 w-4 text-emerald-400 shrink-0 mt-0.5" />
              ) : (
                <XCircle className="h-4 w-4 text-zinc-600 shrink-0 mt-0.5" />
              )}
              <div className="min-w-0">
                <div className="text-sm font-medium text-zinc-100">{h.label}</div>
                <div className="text-[11px] font-mono text-zinc-500 truncate">
                  {h.installed ? h.version || "ready" : "not found on PATH"}
                </div>
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* Role Models */}
      <section className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-4 space-y-3">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">Default Runners per Role</h2>
        <div className="space-y-3">
          {ROLES.map((role) => {
            const runner = settings.runners[role];
            const info = harnesses.find((h) => h.id === runner.harness);
            return (
              <div
                key={role}
                className="rounded-lg border border-zinc-800/80 bg-zinc-950/60 p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
              >
                <div>
                  <div className="text-sm font-medium text-zinc-100">{ROLE_LABELS[role].title}</div>
                  <div className="text-xs text-zinc-500">{ROLE_LABELS[role].hint}</div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <select
                    value={runner.harness}
                    onChange={(e) => {
                      const nextHarness = e.target.value as HarnessId;
                      const hInfo = harnesses.find((h) => h.id === nextHarness);
                      setSettings({
                        ...settings,
                        runners: {
                          ...settings.runners,
                          [role]: { ...runner, harness: nextHarness, model: hInfo?.models[0] ?? "default" },
                        },
                      });
                    }}
                    className="rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-100"
                  >
                    <option value="claude-code">Claude Code</option>
                    <option value="codex">Codex</option>
                    <option value="antigravity">Antigravity (agy)</option>
                  </select>

                  <input
                    list={`models-${role}`}
                    value={runner.model}
                    onChange={(e) =>
                      setSettings({
                        ...settings,
                        runners: { ...settings.runners, [role]: { ...runner, model: e.target.value } },
                      })
                    }
                    className="w-28 rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs font-mono text-zinc-100"
                  />
                  <datalist id={`models-${role}`}>
                    {(info?.models ?? ["default"]).map((m) => (
                      <option key={m} value={m} />
                    ))}
                  </datalist>

                  <select
                    value={runner.effort}
                    onChange={(e) =>
                      setSettings({
                        ...settings,
                        runners: { ...settings.runners, [role]: { ...runner, effort: e.target.value as any } },
                      })
                    }
                    className="rounded-md border border-zinc-800 bg-zinc-900 px-2 py-1.5 text-xs text-zinc-100"
                  >
                    {EFFORTS.map((ef) => (
                      <option key={ef} value={ef}>
                        {ef}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* General */}
      <section className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-4 grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label className="block text-xs font-medium text-zinc-400 mb-1">Default Clone Directory (GitHub repos)</label>
          <input
            value={settings.workspacesDir}
            onChange={(e) => setSettings({ ...settings, workspacesDir: e.target.value })}
            className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-xs font-mono text-zinc-100"
          />
        </div>
        <div>
          <label className="block text-xs font-medium text-zinc-400 mb-1">GitHub Issues Poll Interval (seconds)</label>
          <input
            type="number"
            min={0}
            value={settings.githubPollSeconds}
            onChange={(e) => setSettings({ ...settings, githubPollSeconds: Number(e.target.value) || 0 })}
            className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-xs font-mono text-zinc-100"
          />
        </div>
      </section>
    </form>
  );
}

import { useCallback, useEffect, useState } from "react";
import { KeyRound, Plus, Trash2, ShieldCheck, Check } from "lucide-react";
import type { ProjectSummary, SecretMeta } from "../../../shared/types.ts";
import { api, formatRelativeTime } from "../api/client.ts";

export function SecretsPage({ projects, refreshTick }: { projects: ProjectSummary[]; refreshTick: number }) {
  const [secrets, setSecrets] = useState<SecretMeta[]>([]);
  const [showAdd, setShowAdd] = useState(false);
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [note, setNote] = useState("");
  const [allProjects, setAllProjects] = useState(false);
  const [selectedGrants, setSelectedGrants] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setSecrets(await api.secrets());
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load secrets");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, refreshTick]);

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      await api.upsertSecret({
        name: name.trim().toUpperCase(),
        value,
        note: note.trim(),
        grants: allProjects ? ["*"] : selectedGrants,
      });
      setName("");
      setValue("");
      setNote("");
      setAllProjects(false);
      setSelectedGrants([]);
      setShowAdd(false);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save secret");
    } finally {
      setSaving(false);
    }
  };

  const toggleGrant = async (secret: SecretMeta, projectSlug: string) => {
    setError(null);
    const current = secret.grants.includes("*") ? projects.map((p) => p.slug) : [...secret.grants];
    const next = current.includes(projectSlug)
      ? current.filter((g) => g !== projectSlug)
      : [...current, projectSlug];
    try {
      await api.updateSecret(secret.name, { grants: next });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to update grant");
    }
  };

  const toggleAllGrant = async (secret: SecretMeta) => {
    setError(null);
    const next = secret.grants.includes("*") ? [] : ["*"];
    try {
      await api.updateSecret(secret.name, { grants: next });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to update grant");
    }
  };

  return (
    <div className="max-w-4xl mx-auto p-6 space-y-6">
      <header className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-zinc-100">Secrets</h1>
          <p className="text-sm text-zinc-400 mt-0.5">
            Values live in macOS Keychain (never written to disk). Granted secrets are injected into run environments and redacted from logs & PRs.
          </p>
        </div>
        <button
          type="button"
          onClick={() => setShowAdd((v) => !v)}
          className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-emerald-500 cursor-pointer shrink-0"
        >
          <Plus className="h-3.5 w-3.5" /> Add Secret
        </button>
      </header>

      {error && (
        <div className="rounded-xl border border-rose-500/35 bg-rose-950/30 px-4 py-3 text-sm text-rose-200">{error}</div>
      )}

      {showAdd && (
        <form onSubmit={handleAdd} className="rounded-xl border border-emerald-500/30 bg-zinc-900/60 p-5 space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-zinc-400 mb-1">Env Variable Name</label>
              <input
                value={name}
                onChange={(e) => setName(e.target.value.toUpperCase())}
                placeholder="STRIPE_TEST_KEY"
                className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm font-mono text-zinc-100"
                required
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-zinc-400 mb-1">Value (stored in Keychain)</label>
              <input
                type="password"
                value={value}
                onChange={(e) => setValue(e.target.value)}
                placeholder="sk_test_…"
                className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm font-mono text-zinc-100"
                required
              />
            </div>
          </div>

          <div>
            <label className="block text-xs font-medium text-zinc-400 mb-1">Note (optional)</label>
            <input
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="Staging / test mode key only"
              className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm text-zinc-100"
            />
          </div>

          <div className="space-y-2">
            <label className="block text-xs font-medium text-zinc-400">Project Access Grants</label>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => setAllProjects((v) => !v)}
                className={`rounded-lg border px-2.5 py-1.5 text-xs font-medium cursor-pointer ${
                  allProjects
                    ? "border-emerald-500/50 bg-emerald-500/15 text-emerald-200"
                    : "border-zinc-800 bg-zinc-950 text-zinc-400"
                }`}
              >
                All projects (*)
              </button>
              {!allProjects &&
                projects.map((p) => {
                  const on = selectedGrants.includes(p.slug);
                  return (
                    <button
                      key={p.slug}
                      type="button"
                      onClick={() =>
                        setSelectedGrants((prev) => (on ? prev.filter((x) => x !== p.slug) : [...prev, p.slug]))
                      }
                      className={`rounded-lg border px-2.5 py-1.5 text-xs cursor-pointer ${
                        on
                          ? "border-emerald-500/50 bg-emerald-500/15 text-emerald-200"
                          : "border-zinc-800 bg-zinc-950 text-zinc-400"
                      }`}
                    >
                      {p.name}
                    </button>
                  );
                })}
            </div>
          </div>

          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setShowAdd(false)}
              className="rounded-lg border border-zinc-800 px-3 py-1.5 text-xs text-zinc-400 hover:text-zinc-100 cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving || !name.trim() || !value}
              className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50 cursor-pointer"
            >
              <Check className="h-3.5 w-3.5" /> {saving ? "Saving…" : "Save to Keychain"}
            </button>
          </div>
        </form>
      )}

      {secrets.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-zinc-800 p-12 text-center space-y-2">
          <KeyRound className="h-6 w-6 text-zinc-500 mx-auto" />
          <div className="text-sm font-medium text-zinc-200">No secrets configured yet</div>
          <p className="text-xs text-zinc-500 max-w-md mx-auto">
            Add API keys or staging credentials here and grant them per project. Values stay in macOS Keychain.
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {secrets.map((s) => (
            <div key={s.name} className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-4 space-y-3">
              <div className="flex items-start justify-between gap-3">
                <div className="space-y-1">
                  <div className="flex items-center gap-2">
                    <ShieldCheck className={`h-4 w-4 ${s.hasValue ? "text-emerald-400" : "text-amber-400"}`} />
                    <span className="font-mono text-sm font-semibold text-zinc-100">{s.name}</span>
                    {!s.hasValue && (
                      <span className="rounded-full bg-amber-500/15 text-amber-300 px-2 py-0.5 text-[11px]">
                        Missing in Keychain
                      </span>
                    )}
                  </div>
                  {s.note && <p className="text-xs text-zinc-400">{s.note}</p>}
                  {s.lastReadAt && (
                    <div className="text-[11px] text-zinc-500">
                      Last injected {formatRelativeTime(s.lastReadAt)}
                      {s.lastReadBy ? ` (${s.lastReadBy})` : ""}
                    </div>
                  )}
                </div>

                <button
                  type="button"
                  title="Delete secret"
                  onClick={async () => {
                    if (!confirm(`Delete secret ${s.name} from Factory and Keychain?`)) return;
                    await api.deleteSecret(s.name);
                    await load();
                  }}
                  className="rounded-lg p-1.5 text-zinc-500 hover:text-rose-400 hover:bg-zinc-900 cursor-pointer"
                >
                  <Trash2 className="h-4 w-4" />
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-1.5 pt-1 border-t border-zinc-800/80">
                <span className="text-[11px] text-zinc-500 mr-1">Grants:</span>
                <button
                  type="button"
                  onClick={() => toggleAllGrant(s)}
                  className={`rounded-md border px-2 py-0.5 text-xs cursor-pointer transition-colors ${
                    s.grants.includes("*")
                      ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300 font-medium"
                      : "border-zinc-800 bg-zinc-950 text-zinc-500 hover:text-zinc-300"
                  }`}
                >
                  All (*)
                </button>
                {projects.map((p) => {
                  const granted = s.grants.includes("*") || s.grants.includes(p.slug);
                  return (
                    <button
                      key={p.slug}
                      type="button"
                      onClick={() => toggleGrant(s, p.slug)}
                      className={`rounded-md border px-2 py-0.5 text-xs cursor-pointer transition-colors ${
                        granted
                          ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                          : "border-zinc-800 bg-zinc-950 text-zinc-500 hover:text-zinc-300"
                      }`}
                    >
                      {p.name}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

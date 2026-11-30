import { useState } from "react";
import { api } from "../api";
import { Section } from "./ui";

type Link = {
  created_at: string; expires_at: string; opened_at: string | null; started_at: string | null;
  completed_at: string | null; revoked_at: string | null;
} | null;

const when = (s: string) => new Date(s).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

function linkStatus(link: NonNullable<Link>, status: string): { label: string; tone: string } {
  if (link.completed_at) return { label: `Completed ${when(link.completed_at)}`, tone: "bg-violet-50 text-violet-700 ring-violet-600/20" };
  if (link.revoked_at) return { label: "Revoked", tone: "bg-slate-50 text-slate-600 ring-slate-500/20" };
  if (link.started_at && status === "in_progress") return { label: "Candidate is answering now", tone: "bg-amber-50 text-amber-700 ring-amber-600/20" };
  if (link.started_at) return { label: "Ended", tone: "bg-slate-50 text-slate-600 ring-slate-500/20" };
  if (status !== "prepared") return { label: "No longer usable", tone: "bg-slate-50 text-slate-600 ring-slate-500/20" };
  if (new Date(link.expires_at) < new Date()) return { label: "Expired before it was used", tone: "bg-rose-50 text-rose-700 ring-rose-600/20" };
  if (link.opened_at) return { label: "Opened, not started", tone: "bg-sky-50 text-sky-700 ring-sky-600/20" };
  return { label: "Waiting for candidate", tone: "bg-sky-50 text-sky-700 ring-sky-600/20" };
}

export function CandidateLinkPanel({ interviewId, status, link, questions, defaultDuration, onChange, onError }: {
  interviewId: string; status: string; link: Link; questions: { transcript?: string | null }[];
  defaultDuration: number; onChange: () => void; onError: (e: string | null) => void;
}) {
  const [duration, setDuration] = useState(defaultDuration);
  const [validHours, setValidHours] = useState(72);
  const [created, setCreated] = useState<{ url: string; expires_at: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);

  const canCreate = status === "prepared" && !link?.started_at;
  const active = link && !link.revoked_at && !link.started_at && status === "prepared" && new Date(link.expires_at) > new Date();
  const answered = questions.filter((q) => q.transcript).length;

  async function create() {
    setBusy(true);
    onError(null);
    try {
      const r = await api(`/interviews/${interviewId}/link`, { body: { duration_min: duration, valid_hours: validHours } });
      setCreated({ url: `${window.location.origin}/c/${r.token}`, expires_at: r.expires_at });
      setCopied(false);
      onChange();
    } catch (e: any) { onError(e.message); } finally { setBusy(false); }
  }

  async function revoke() {
    if (!confirm("Revoke this link? The candidate will no longer be able to open it.")) return;
    try { await api(`/interviews/${interviewId}/link`, { method: "DELETE" }); setCreated(null); onChange(); }
    catch (e: any) { onError(e.message); }
  }

  async function copy() {
    if (!created) return;
    try { await navigator.clipboard.writeText(created.url); setCopied(true); }
    catch { (document.getElementById("candidate-link-url") as HTMLInputElement | null)?.select(); }
  }

  const st = link ? linkStatus(link, status) : null;

  return (
    <Section title="Candidate link · AI-led" actions={
      link?.started_at && status === "in_progress"
        ? <button className="btn-secondary" onClick={onChange}>Refresh</button>
        : null
    }>
      <p className="text-sm text-slate-600">
        Send the candidate a private link. They answer in a chat, one question at a time; the system reads each question
        aloud and records the typed answer. The link stops working when the interview ends.
      </p>

      {link && st && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
          <span className={`badge ${st.tone}`}>{st.label}</span>
          {link.started_at && <span className="text-slate-600">{answered} of {questions.length} questions answered</span>}
          {!link.started_at && !link.revoked_at && <span className="text-slate-500">Must be started by {when(link.expires_at)}</span>}
          {link.opened_at && !link.started_at && <span className="text-slate-500">Opened {when(link.opened_at)}</span>}
          {active && <button className="text-sm text-rose-600 hover:underline" onClick={revoke}>Revoke link</button>}
        </div>
      )}

      {created && active && (
        <div className="rounded-xl border border-indigo-200 bg-indigo-50/60 p-4 space-y-2">
          <label htmlFor="candidate-link-url" className="text-sm font-medium text-indigo-900">Link for the candidate</label>
          <div className="flex gap-2">
            <input id="candidate-link-url" className="input font-mono text-xs" readOnly value={created.url} onFocus={(e) => e.target.select()} />
            <button className="btn-primary shrink-0" onClick={copy}>{copied ? "Copied" : "Copy link"}</button>
          </div>
          <p className="text-xs text-indigo-900/80">
            Copy it now: for security the full link is shown only once. If you lose it, create a new one and the old link stops working.
          </p>
        </div>
      )}

      {canCreate && (
        <div className="flex flex-wrap items-end gap-3 border-t border-slate-100 pt-3">
          <div>
            <label htmlFor="link-duration" className="label">Interview length</label>
            <select id="link-duration" className="input w-auto" value={duration} onChange={(e) => setDuration(Number(e.target.value))}>
              <option value={30}>30 min</option><option value={45}>45 min</option><option value={60}>60 min</option>
            </select>
          </div>
          <div>
            <label htmlFor="link-valid" className="label">Must be started within</label>
            <select id="link-valid" className="input w-auto" value={validHours} onChange={(e) => setValidHours(Number(e.target.value))}>
              <option value={24}>24 hours</option><option value={72}>3 days</option><option value={168}>7 days</option>
            </select>
          </div>
          <button className="btn-primary" disabled={busy} onClick={create}>
            {busy ? "Creating…" : link && !link.revoked_at ? "Create new link" : "Create candidate link"}
          </button>
        </div>
      )}
    </Section>
  );
}

const FLAG_LABEL: Record<string, string> = {
  tab_hidden: "Left the interview tab",
  window_blur: "Switched to another window",
  paste: "Pasted text into an answer",
};

export function IntegrityFlags({ flags }: { flags: { type: string; detail: string | null; created_at: string }[] }) {
  const counts = flags.reduce<Record<string, number>>((m, f) => ({ ...m, [f.type]: (m[f.type] ?? 0) + 1 }), {});
  return (
    <Section title="Integrity signals">
      <p className="text-sm text-slate-600">
        Recorded during the candidate-link interview for your review. They are not proof of misconduct and never reject anyone automatically.
      </p>
      <div className="flex flex-wrap gap-2">
        {Object.entries(counts).map(([type, n]) => (
          <span key={type} className="badge bg-amber-50 text-amber-700 ring-amber-600/20 normal-case">{FLAG_LABEL[type] ?? type}: {n}</span>
        ))}
      </div>
      <details className="text-sm">
        <summary className="cursor-pointer text-slate-600">Show all {flags.length}</summary>
        <ul className="mt-2 space-y-1 text-slate-600">
          {flags.map((f, i) => (
            <li key={i} className="tabular-nums">{new Date(f.created_at).toLocaleTimeString()} · {FLAG_LABEL[f.type] ?? f.type}{f.detail ? ` (${f.detail})` : ""}</li>
          ))}
        </ul>
      </details>
    </Section>
  );
}

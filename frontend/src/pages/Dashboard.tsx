import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { api, type JD } from "../api";
import { ErrorBox, Spinner } from "../components/ui";

/* Chart tokens (validated: indigo + orange pass the CVD and normal-vision gates on white;
   orange is under 3:1 contrast, so every chart has a legend and a table view). */
const C = {
  series1: "#4f46e5", // brand indigo: single-series charts, assisted interviews
  series2: "#f47230", // candidate-link interviews
  grid: "#e7e7e7",
  axis: "#c2c2c2",
  ink2: "#64748b",
};

type Group = {
  total: number; completed: number; awaiting_decision: number; decided: number; selected: number;
  selection_rate: number | null; avg_score: number | null; override_rate: number | null; median_hours_to_decision: number | null;
};
type Stats = {
  scope: "all" | "own";
  kpis: {
    candidates: number; completed: number; awaiting_decision: number; decided: number; selected: number;
    selection_rate: number | null; avg_score: number | null; median_hours_to_decision: number | null;
    decided_within_24h: number | null; override_rate: number | null;
  };
  funnel: { stage: string; count: number }[];
  by_role: (Group & { jd_id: string; role: string })[];
  by_interviewer: (Group & { interviewer_id: string | null; interviewer: string })[];
  skills: { skill: string; avg: number; n: number }[];
  score_distribution: { label: string; count: number }[];
  ai_vs_human: { recommendation: "next_round" | "hold" | "reject"; selected: number; rejected: number }[];
  weekly: { week: string; assisted: number; ai_led: number }[];
  modes: { assisted: number; ai_led: number };
  integrity: { link_interviews: number; with_flags: number; by_type: { type: string; count: number }[] };
};

const RANGES = [
  { id: "30", label: "Last 30 days", days: 30 },
  { id: "90", label: "Last 90 days", days: 90 },
  { id: "365", label: "Last 12 months", days: 365 },
  { id: "all", label: "All time", days: 0 },
];
const pct = (v: number | null | undefined) => (v == null ? "—" : `${Math.round(v * 100)}%`);
const REC_LABEL = { next_round: "Next round", hold: "Hold", reject: "Reject" } as const;
const FLAG_LABEL: Record<string, string> = { tab_hidden: "Left the tab", paste: "Pasted text", window_blur: "Switched window" };

export default function Dashboard() {
  const [range, setRange] = useState("90");
  const [jdId, setJdId] = useState("");
  const [jds, setJds] = useState<JD[]>([]);
  const [data, setData] = useState<Stats | null>(null);
  const [error, setError] = useState<string | null>(null);

  const qs = useMemo(() => {
    const p = new URLSearchParams();
    const days = RANGES.find((r) => r.id === range)?.days ?? 0;
    if (days) p.set("date_from", new Date(Date.now() - days * 864e5).toISOString().slice(0, 10));
    if (jdId) p.set("jd_id", jdId);
    return p.toString();
  }, [range, jdId]);

  useEffect(() => { api<JD[]>("/jds").then(setJds).catch(() => {}); }, []);
  useEffect(() => {
    setError(null);
    api<Stats>(`/stats?${qs}`).then(setData).catch((e) => setError(e.message));
  }, [qs]);

  const k = data?.kpis;
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold text-slate-900">Dashboard</h1>
          <p className="text-sm text-slate-500">
            {data?.scope === "own" ? "Your interviews" : "All L1 interviews"} · by the date each candidate was added
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <select id="dash-range" aria-label="Date range" className="input w-auto" value={range} onChange={(e) => setRange(e.target.value)}>
            {RANGES.map((r) => <option key={r.id} value={r.id}>{r.label}</option>)}
          </select>
          <select id="dash-role" aria-label="Role" className="input w-auto" value={jdId} onChange={(e) => setJdId(e.target.value)}>
            <option value="">All roles</option>
            {jds.map((j) => <option key={j.id} value={j.id}>{j.title}</option>)}
          </select>
        </div>
      </div>

      <ErrorBox error={error} />
      {!data || !k ? (!error && <Spinner label="Loading…" />) : k.candidates === 0 ? (
        <div className="card py-12 text-center text-slate-500">
          No interviews in this period yet. <Link to="/candidates/new" className="text-accent hover:underline">Add a candidate</Link> to get started.
        </div>
      ) : (
        <>
          {/* ---------- headline numbers ---------- */}
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Tile label="Selection rate" value={pct(k.selection_rate)} sub={`${k.selected} of ${k.decided} decided candidates`} />
            <Tile label="Average interview score" value={k.avg_score != null ? `${k.avg_score.toFixed(2)} / 5` : "—"}
              sub={`${k.completed} completed interviews`} />
            <Tile label="Median time to decision" value={k.median_hours_to_decision != null ? fmtHours(k.median_hours_to_decision) : "—"}
              sub={`${pct(k.decided_within_24h)} decided within 24 hours (target)`} />
            <Tile label="Overrides of the AI" value={pct(k.override_rate)}
              sub="Decisions that differed from the AI recommendation" />
          </div>
          <div className="grid gap-3 sm:grid-cols-3">
            <Tile small label="Candidates" value={k.candidates.toLocaleString()} />
            <Tile small label="Interviews completed" value={k.completed.toLocaleString()} />
            <Tile small label="Awaiting a decision" value={k.awaiting_decision.toLocaleString()}
              attention={k.awaiting_decision > 0}
              sub={k.awaiting_decision > 0 ? "Completed interviews with no decision yet" : "Nothing waiting"} />
          </div>

          <div className="grid gap-4 lg:grid-cols-2">
            <Card title="Pipeline" sub="How far candidates have got. Each stage counts everyone who reached it.">
              <Funnel steps={data.funnel} />
            </Card>

            <Card title="Completed interviews per week" sub="Last 12 weeks, by how the interview was run">
              <div className="h-64">
                <ResponsiveContainer>
                  <BarChart data={data.weekly} margin={{ top: 8, right: 8, bottom: 0, left: -18 }} barCategoryGap="25%">
                    <CartesianGrid vertical={false} stroke={C.grid} />
                    <XAxis dataKey="week" tickFormatter={shortDate} tick={{ fill: C.ink2, fontSize: 11 }} axisLine={{ stroke: C.axis }} tickLine={false} interval={1} />
                    <YAxis allowDecimals={false} tick={{ fill: C.ink2, fontSize: 11 }} axisLine={false} tickLine={false} />
                    <Tooltip cursor={{ fill: "#f1f5f9" }} labelFormatter={(w) => `Week of ${shortDate(String(w))}`} />
                    <Legend iconType="square" iconSize={10} wrapperStyle={{ fontSize: 12, color: C.ink2 }} />
                    <Bar isAnimationActive={false} dataKey="assisted" name="Assisted" stackId="m" fill={C.series1} maxBarSize={24} stroke="#fff" strokeWidth={1} />
                    <Bar isAnimationActive={false} dataKey="ai_led" name="Candidate link" stackId="m" fill={C.series2} maxBarSize={24} radius={[4, 4, 0, 0]} stroke="#fff" strokeWidth={1} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
              <TableView head={["Week of", "Assisted", "Candidate link"]}
                rows={data.weekly.map((w) => [shortDate(w.week), w.assisted, w.ai_led])} />
            </Card>

            <Card title="Interview score distribution" sub="Overall weighted interview score, 1 to 5">
              <div className="h-56">
                <ResponsiveContainer>
                  <BarChart data={data.score_distribution} margin={{ top: 8, right: 8, bottom: 0, left: -18 }}>
                    <CartesianGrid vertical={false} stroke={C.grid} />
                    <XAxis dataKey="label" tick={{ fill: C.ink2, fontSize: 11 }} axisLine={{ stroke: C.axis }} tickLine={false} />
                    <YAxis allowDecimals={false} tick={{ fill: C.ink2, fontSize: 11 }} axisLine={false} tickLine={false} />
                    <Tooltip cursor={{ fill: "#f1f5f9" }} formatter={(v) => [v, "Candidates"]} labelFormatter={(l) => `Score ${l}`} />
                    <Bar isAnimationActive={false} dataKey="count" name="Candidates" fill={C.series1} maxBarSize={24} radius={[4, 4, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
              <TableView head={["Score", "Candidates"]} rows={data.score_distribution.map((b) => [b.label, b.count])} />
            </Card>

            <Card title="Average score by skill" sub="Across all evaluated interviews; skills not assessed are left out">
              {data.skills.length === 0 ? <Empty /> : (
                <>
                  <div style={{ height: Math.max(160, data.skills.length * 34) }}>
                    <ResponsiveContainer>
                      <BarChart data={data.skills} layout="vertical" margin={{ top: 0, right: 16, bottom: 0, left: 8 }}>
                        <CartesianGrid horizontal={false} stroke={C.grid} />
                        <XAxis type="number" domain={[0, 5]} ticks={[0, 1, 2, 3, 4, 5]} tick={{ fill: C.ink2, fontSize: 11 }} axisLine={false} tickLine={false} />
                        <YAxis type="category" dataKey="skill" width={130} tick={{ fill: C.ink2, fontSize: 12 }} axisLine={{ stroke: C.axis }} tickLine={false} />
                        <Tooltip cursor={{ fill: "#f1f5f9" }} formatter={(v, _n, p: any) => [`${Number(v).toFixed(2)} / 5 (${p.payload.n} scores)`, "Average"]} />
                        <Bar isAnimationActive={false} dataKey="avg" name="Average score" fill={C.series1} maxBarSize={18} radius={[0, 4, 4, 0]} />
                      </BarChart>
                    </ResponsiveContainer>
                  </div>
                  <TableView head={["Skill", "Average", "Scores"]} rows={data.skills.map((s) => [s.skill, s.avg.toFixed(2), s.n])} />
                </>
              )}
            </Card>
          </div>

          <div className="grid gap-4 lg:grid-cols-2">
            <Card title="AI recommendation vs final decision" sub="Decided candidates. Disagreements are worth a calibration review.">
              <AiVsHuman rows={data.ai_vs_human} />
            </Card>
            <Card title="Interview modes and integrity" sub="Interviews started in each mode, and signals from candidate links">
              <div className="space-y-4 text-sm">
                <Meter label="Assisted" value={data.modes.assisted} total={data.modes.assisted + data.modes.ai_led} color={C.series1} />
                <Meter label="Candidate link" value={data.modes.ai_led} total={data.modes.assisted + data.modes.ai_led} color={C.series2} />
                <div className="border-t border-slate-100 pt-3">
                  <p className="text-slate-700">
                    <b>{data.integrity.with_flags}</b> of {data.integrity.link_interviews} candidate-link interviews had integrity signals.
                  </p>
                  {data.integrity.by_type.length > 0 && (
                    <ul className="mt-2 flex flex-wrap gap-2">
                      {data.integrity.by_type.map((f) => (
                        <li key={f.type} className="badge bg-amber-50 text-amber-700 ring-amber-600/20 normal-case">{FLAG_LABEL[f.type] ?? f.type}: {f.count}</li>
                      ))}
                    </ul>
                  )}
                  <p className="mt-2 text-xs text-slate-500">Signals are for review only and never reject anyone automatically.</p>
                </div>
              </div>
            </Card>
          </div>

          <Card title="By role" sub="Selection rate is selected ÷ decided">
            <GroupTable rows={data.by_role.map((r) => ({ ...r, name: r.role, key: r.jd_id }))} nameHead="Role" />
          </Card>

          {data.scope === "all" && (
            <Card title="By interviewer" sub="Workload, speed and how often each interviewer overrides the AI">
              <GroupTable rows={data.by_interviewer.map((r) => ({ ...r, name: r.interviewer, key: r.interviewer_id ?? "none" }))}
                nameHead="Interviewer" showOverrides />
            </Card>
          )}
        </>
      )}
    </div>
  );
}

// ---------- pieces ----------
function fmtHours(h: number) {
  if (h < 1) return `${Math.round(h * 60)} min`;
  if (h < 48) return `${h.toFixed(h < 10 ? 1 : 0)} h`;
  return `${(h / 24).toFixed(1)} days`;
}
function shortDate(iso: string) {
  return new Date(`${iso}T00:00:00`).toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

function Tile({ label, value, sub, small, attention }: { label: string; value: string; sub?: string; small?: boolean; attention?: boolean }) {
  return (
    <div className={`card ${small ? "py-4" : ""} ${attention ? "border-amber-300 bg-amber-50/40" : ""}`}>
      <div className="flex items-center gap-2 text-sm text-slate-500">
        {attention && <span className="h-2 w-2 rounded-full bg-amber-500" aria-hidden />}
        {label}
      </div>
      <div className={`mt-1 font-semibold text-slate-900 ${small ? "text-2xl" : "text-3xl"}`}>{value}</div>
      {sub && <div className="mt-1 text-xs text-slate-500">{sub}</div>}
    </div>
  );
}

function Card({ title, sub, children }: { title: string; sub?: string; children: ReactNode }) {
  return (
    <section className="card min-w-0 space-y-3">
      <div>
        <h2 className="font-semibold text-slate-900">{title}</h2>
        {sub && <p className="text-xs text-slate-500">{sub}</p>}
      </div>
      {children}
    </section>
  );
}

const Empty = () => <p className="py-8 text-center text-sm text-slate-500">No evaluated interviews yet.</p>;

function TableView({ head, rows }: { head: string[]; rows: (string | number)[][] }) {
  return (
    <details className="text-sm">
      <summary className="cursor-pointer text-xs font-medium text-slate-500 hover:text-slate-800">View as table</summary>
      <div className="mt-2 max-h-64 overflow-auto">
        <table className="w-full">
          <thead><tr>{head.map((h) => <th key={h}>{h}</th>)}</tr></thead>
          <tbody>{rows.map((r, i) => <tr key={i}>{r.map((c, j) => <td key={j} className="tabular-nums">{c}</td>)}</tr>)}</tbody>
        </table>
      </div>
    </details>
  );
}

function Funnel({ steps }: { steps: { stage: string; count: number }[] }) {
  const max = Math.max(1, steps[0]?.count ?? 1);
  return (
    <ol className="space-y-2.5">
      {steps.map((s, i) => {
        const prev = i > 0 ? steps[i - 1].count : null;
        const conv = prev ? Math.round((s.count / prev) * 100) : null;
        return (
          <li key={s.stage} className="grid grid-cols-[minmax(7rem,9rem)_1fr_auto] items-center gap-3 text-sm"
            title={`${s.stage}: ${s.count}${conv != null ? ` (${conv}% of previous stage)` : ""}`}>
            <span className="text-slate-600">{s.stage}</span>
            <span className="h-5 rounded-r bg-slate-50">
              <span className="block h-full rounded-r-[4px]" style={{ width: `${(s.count / max) * 100}%`, background: C.series1, minWidth: s.count ? 3 : 0 }} />
            </span>
            <span className="w-20 text-right tabular-nums text-slate-800">
              <b>{s.count}</b>{conv != null && <span className="ml-1 text-xs text-slate-500">{conv}%</span>}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

function Meter({ label, value, total, color }: { label: string; value: number; total: number; color: string }) {
  const share = total ? value / total : 0;
  return (
    <div className="grid grid-cols-[7.5rem_1fr_auto] items-center gap-3" title={`${label}: ${value} (${Math.round(share * 100)}%)`}>
      <span className="flex items-center gap-2 text-slate-700"><span className="h-2.5 w-2.5 rounded-sm" style={{ background: color }} />{label}</span>
      <span className="h-2 rounded-full bg-slate-100"><span className="block h-full rounded-full" style={{ width: `${share * 100}%`, background: color }} /></span>
      <span className="w-16 text-right tabular-nums text-slate-800">{value} <span className="text-xs text-slate-500">{Math.round(share * 100)}%</span></span>
    </div>
  );
}

function AiVsHuman({ rows }: { rows: Stats["ai_vs_human"] }) {
  const max = Math.max(1, ...rows.flatMap((r) => [r.selected, r.rejected]));
  const agree = rows.reduce((n, r) => n + (r.recommendation === "next_round" ? r.selected : r.recommendation === "reject" ? r.rejected : 0), 0);
  const definite = rows.reduce((n, r) => n + (r.recommendation === "hold" ? 0 : r.selected + r.rejected), 0);
  const cell = (n: number, agreeCell: boolean) => (
    <td className="text-center">
      <span className="inline-flex h-10 w-full min-w-16 items-center justify-center rounded-md font-semibold tabular-nums"
        style={{ background: n ? `rgba(79,70,229,${0.08 + (n / max) * 0.5})` : "#f8fafc", color: n / max > 0.6 ? "#fff" : "#1e1b4b" }}
        title={`${n} candidate${n === 1 ? "" : "s"}${agreeCell ? " (agreement)" : ""}`}>
        {n}
      </span>
    </td>
  );
  return (
    <div className="space-y-3">
      <div className="overflow-x-auto">
        <table className="w-full">
          <thead><tr><th>AI recommended</th><th className="text-center">Selected</th><th className="text-center">Rejected</th></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.recommendation}>
                <td className="font-medium text-slate-700">{REC_LABEL[r.recommendation]}</td>
                {cell(r.selected, r.recommendation === "next_round")}
                {cell(r.rejected, r.recommendation === "reject")}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="text-sm text-slate-600">
        {definite ? <>Human decision matched a clear AI recommendation in <b>{Math.round((agree / definite) * 100)}%</b> of {definite} cases.</>
          : "No decided candidates with a next-round or reject recommendation yet."} “Hold” always needs a human call.
      </p>
    </div>
  );
}

type Row = Group & { name: string; key: string };
function GroupTable({ rows, nameHead, showOverrides }: { rows: Row[]; nameHead: string; showOverrides?: boolean }) {
  if (!rows.length) return <Empty />;
  return (
    <div className="overflow-x-auto">
      <table className="w-full">
        <thead>
          <tr>
            <th>{nameHead}</th><th className="text-right">Candidates</th><th className="text-right">Completed</th>
            <th className="text-right">Awaiting decision</th><th>Selection rate</th><th className="text-right">Avg score</th>
            <th className="text-right">Median to decision</th>{showOverrides && <th className="text-right">AI overrides</th>}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.key}>
              <td className="font-medium text-slate-800">{r.name}</td>
              <td className="text-right tabular-nums">{r.total}</td>
              <td className="text-right tabular-nums">{r.completed}</td>
              <td className={`text-right tabular-nums ${r.awaiting_decision ? "font-semibold text-amber-700" : ""}`}>{r.awaiting_decision}</td>
              <td>
                <div className="flex items-center gap-2" title={`${r.selected} selected of ${r.decided} decided`}>
                  <span className="h-2 w-20 rounded-full bg-indigo-100">
                    <span className="block h-full rounded-full bg-accent" style={{ width: `${(r.selection_rate ?? 0) * 100}%` }} />
                  </span>
                  <span className="tabular-nums">{pct(r.selection_rate)}</span>
                  <span className="text-xs text-slate-400 tabular-nums">{r.selected}/{r.decided}</span>
                </div>
              </td>
              <td className="text-right tabular-nums">{r.avg_score?.toFixed(2) ?? "—"}</td>
              <td className="text-right tabular-nums">{r.median_hours_to_decision != null ? fmtHours(r.median_hours_to_decision) : "—"}</td>
              {showOverrides && <td className="text-right tabular-nums">{pct(r.override_rate)}</td>}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

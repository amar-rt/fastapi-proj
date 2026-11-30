import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { useParams } from "react-router-dom";
import {
  LevelBars, MAX_RECORDING_SEC, MicHelp, MicTest, useMicPermission, useRecorder, type MicProblem,
} from "../components/VoiceInput";

/* Public page for the candidate. No account: the link token is the credential.
   One question at a time, read aloud by the browser; answers are typed. Scores are never shown. */

type Section = "intro" | "technical" | "wrapup";
type Current = { question_id: string; text: string; section: Section; number: number; is_follow_up: boolean };
type Msg = { role: "assistant" | "candidate"; text: string; section?: Section; follow_up?: boolean };
type State = {
  phase: "ready" | "in_progress" | "completed" | "expired";
  first_name: string; role: string; duration_min: number;
  total_questions?: number; answered?: number; remaining_seconds?: number;
  history?: Msg[]; current?: Current | null;
};

const CLOSING = "Thank you for your time. We will get back to you shortly.";
const SECTION_LABEL: Record<Section, string> = { intro: "Introduction", technical: "Technical questions", wrapup: "Wrap-up" };
const MAX_CHARS = 5000;
const PACES = { slow: 0.8, normal: 0.95, fast: 1.1 } as const;

class CallError extends Error { constructor(public status: number, msg: string) { super(msg); } }

async function call<T = State>(token: string, path = "", body?: unknown): Promise<T> {
  const res = await fetch(`/api/c/${encodeURIComponent(token)}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json: any = null;
  try { json = await res.json(); } catch { /* empty body */ }
  if (!res.ok) throw new CallError(res.status, json?.detail ?? "Something went wrong. Please try again.");
  return json as T;
}

type AnswerMode = "voice" | "text";
const MODE_KEY = "l1_answer_mode";

function useAnswerMode() {
  const [mode, setModeState] = useState<AnswerMode>(() => {
    try { return localStorage.getItem(MODE_KEY) === "text" ? "text" : "voice"; } catch { return "voice"; }
  });
  const setMode = useCallback((m: AnswerMode) => {
    setModeState(m);
    try { localStorage.setItem(MODE_KEY, m); } catch { /* per-device convenience only */ }
  }, []);
  return [mode, setMode] as const;
}

async function transcribe(token: string, blob: Blob, ext: string): Promise<string> {
  const fd = new FormData();
  fd.append("audio", blob, `answer.${ext}`);
  const res = await fetch(`/api/c/${encodeURIComponent(token)}/transcribe`, { method: "POST", body: fd });
  let json: any = null;
  try { json = await res.json(); } catch { /* empty body */ }
  if (!res.ok) throw new CallError(res.status, json?.detail ?? "We couldn't convert that recording to text. Please try again.");
  return (json?.text ?? "").trim();
}

const fmt = (sec: number) => {
  const s = Math.max(0, Math.round(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

// ---------- browser speech (free, built in) ----------
function useSpeech() {
  const supported = typeof window !== "undefined" && "speechSynthesis" in window;
  const [enabled, setEnabled] = useState(supported);
  const [pace, setPace] = useState<keyof typeof PACES>("normal");
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([]);

  useEffect(() => {
    if (!supported) return;
    const load = () => setVoices(window.speechSynthesis.getVoices());
    load();
    window.speechSynthesis.onvoiceschanged = load;
    return () => { window.speechSynthesis.onvoiceschanged = null; window.speechSynthesis.cancel(); };
  }, [supported]);

  const speak = useCallback((text: string, force = false) => {
    if (!supported || (!enabled && !force)) return;
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    const v = voices.find((x) => x.lang === "en-IN") ?? voices.find((x) => x.lang.startsWith("en-GB"))
      ?? voices.find((x) => x.lang.startsWith("en"));
    if (v) u.voice = v;
    u.rate = PACES[pace];
    window.speechSynthesis.speak(u);
  }, [supported, enabled, voices, pace]);

  const stop = useCallback(() => { if (supported) window.speechSynthesis.cancel(); }, [supported]);
  return { supported, enabled, setEnabled, pace, setPace, speak, stop };
}

export default function CandidateChat() {
  const { token = "" } = useParams();
  const [state, setState] = useState<State | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const speech = useSpeech();
  const [mode, setMode] = useAnswerMode();

  const apply = useCallback((s: State) => { setState(s); setError(null); }, []);
  const refresh = useCallback(() => call(token).then(apply).catch((e: CallError) => {
    if (e.status === 404) setNotFound(true); else setError(e.message);
  }), [token, apply]);
  useEffect(() => { refresh(); }, [refresh]);

  if (notFound) return <Notice title="This link isn't valid" body="Check that you copied the whole link, or contact the person who sent it to you." />;
  if (!state) return <Shell><div className="grid flex-1 place-items-center text-slate-500">{error ?? "Loading…"}</div></Shell>;
  if (state.phase === "expired") {
    return <Notice title="This interview link is no longer active"
      body="It may have expired or already been used. If you think this is a mistake, contact the person who sent you the link." />;
  }
  if (state.phase === "completed") return <Closing />;
  if (state.phase === "ready") {
    return <Welcome token={token} state={state} speech={speech} mode={mode} setMode={setMode} onStarted={apply} />;
  }
  return <Chat token={token} state={state} speech={speech} mode={mode} setMode={setMode} onState={apply} refresh={refresh} />;
}

// ---------- layout pieces ----------
function Shell({ children }: { children: React.ReactNode }) {
  return <div className="flex min-h-dvh flex-col bg-canvas">{children}</div>;
}

function Brand() {
  return (
    <div className="flex items-center gap-2.5">
      <img src="/logo.svg" alt="" className="h-8 w-8" />
      <span className="font-bold text-navy">L1 <span className="text-accent">Interview</span></span>
    </div>
  );
}

function Notice({ title, body }: { title: string; body: string }) {
  return (
    <Shell>
      <div className="grid flex-1 place-items-center px-4">
        <div className="card max-w-md space-y-3 text-center">
          <div className="flex justify-center"><Brand /></div>
          <h1 className="text-xl font-semibold text-slate-900">{title}</h1>
          <p className="text-sm text-slate-600">{body}</p>
        </div>
      </div>
    </Shell>
  );
}

function Closing() {
  useEffect(() => { if ("speechSynthesis" in window) { window.speechSynthesis.cancel(); } }, []);
  return (
    <div className="grid min-h-dvh place-items-center bg-gradient-to-br from-indigo-950 via-indigo-900 to-violet-900 px-4 text-center">
      <div className="max-w-xl space-y-5">
        <img src="/logo.svg" alt="" className="mx-auto h-14 w-14" />
        <p className="text-2xl font-semibold italic text-white md:text-3xl">“{CLOSING}”</p>
        <p className="text-sm text-indigo-200">Your answers have been submitted. You can close this page.</p>
      </div>
    </div>
  );
}

// ---------- before the interview ----------
function Welcome({ token, state, speech, mode, setMode, onStarted }: {
  token: string; state: State; speech: ReturnType<typeof useSpeech>;
  mode: AnswerMode; setMode: (m: AnswerMode) => void; onStarted: (s: State) => void;
}) {
  const [consent, setConsent] = useState(false);
  const [micOk, setMicOk] = useState(false);
  const [micProblem, setMicProblem] = useState<MicProblem | null>(null);
  const [testKey, setTestKey] = useState(0);
  const permission = useMicPermission();
  const onMic = useCallback((ok: boolean, problem?: MicProblem) => {
    setMicOk(ok);
    setMicProblem(ok ? null : problem ?? "unsupported");
  }, []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function start() {
    setBusy(true);
    setError(null);
    try { onStarted(await call(token, "/start", { consent: true })); }
    catch (e: any) { setError(e.message); setBusy(false); }
  }

  return (
    <Shell>
      <header className="border-b border-slate-200/80 bg-white px-4 py-3"><div className="mx-auto max-w-2xl"><Brand /></div></header>
      <main className="mx-auto w-full max-w-2xl flex-1 space-y-5 px-4 py-8">
        <div className="space-y-1">
          <p className="text-sm font-medium text-accent">L1 interview · {state.role}</p>
          <h1 className="text-2xl font-semibold text-slate-900">Hi {state.first_name}, welcome.</h1>
          <p className="text-slate-600">This is a short first-round interview in a chat. Here is how it works:</p>
        </div>
        <ul className="card space-y-3 text-sm text-slate-700">
          <li><b>About {state.duration_min} minutes</b>, {state.total_questions} questions. A timer shows the time left.</li>
          <li><b>One question at a time.</b> You can't go back to an earlier question, so take your time with each answer.</li>
          <li><b>Speak or type your answers.</b> Explain as you would to a colleague; short, specific examples help.
            Spoken answers are turned into text so you can check them before sending.</li>
          <li><b>Questions are read aloud</b> if your device supports it. You can turn this off, change the pace, or replay a question.</li>
          <li>The system may ask <b>one follow-up</b> when an answer needs more detail.</li>
          <li>Leaving this tab and pasting text are <b>noted for the interviewer</b>. They are reviewed by a person and never reject you automatically.</li>
        </ul>

        <div className="card space-y-3">
          <p className="font-medium text-slate-900">How would you like to answer?</p>
          <div className="grid gap-2 sm:grid-cols-2" role="radiogroup" aria-label="Answer mode">
            {([
              ["voice", "Speak my answers", "Recommended. Tap the microphone, talk, then check the text."],
              ["text", "Type my answers", "Use the keyboard for every answer."],
            ] as const).map(([value, title, sub]) => (
              <button key={value} type="button" role="radio" aria-checked={mode === value} onClick={() => setMode(value)}
                className={`rounded-xl border p-3 text-left transition ${mode === value
                  ? "border-accent bg-indigo-50/70 ring-2 ring-accent/20" : "border-slate-200 hover:border-slate-300"}`}>
                <span className="block font-medium text-slate-900">{title}</span>
                <span className="block text-sm text-slate-600">{sub}</span>
              </button>
            ))}
          </div>
          {mode === "voice" && (
            <div className="space-y-3 border-t border-slate-100 pt-3">
              {micProblem ? (
                <MicHelp problem={micProblem} onRetry={() => { setMicProblem(null); setTestKey((k) => k + 1); }}
                  onType={() => { setMicProblem(null); setMode("text"); }} />
              ) : (
                <>
                  <p className="text-sm text-slate-600">
                    {permission === "granted" ? "Microphone access is allowed. " : "Your browser will ask to use the microphone; choose Allow. "}
                    Check it works before you start:
                  </p>
                  <MicTest key={testKey} onResult={onMic} />
                </>
              )}
            </div>
          )}
          {mode === "voice" && !micOk && !micProblem && (
            <p className="text-xs text-slate-500">You can switch between speaking and typing at any time during the interview.</p>
          )}
        </div>

        {speech.supported && (
          <div className="card flex flex-wrap items-center gap-3 text-sm">
            <label className="flex items-center gap-2">
              <input id="voice-on" type="checkbox" className="h-4 w-4 accent-indigo-600" checked={speech.enabled}
                onChange={(e) => speech.setEnabled(e.target.checked)} />
              Read questions aloud
            </label>
            <PaceSelect speech={speech} />
            <button className="btn-secondary" onClick={() => speech.speak(`Hi ${state.first_name}. This is how questions will sound.`, true)}>
              Test sound
            </button>
          </div>
        )}

        <label className="flex items-start gap-3 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-950">
          <input id="consent" type="checkbox" className="mt-0.5 h-4 w-4 accent-indigo-600" checked={consent} onChange={(e) => setConsent(e.target.checked)} />
          <span>I agree that my answers are recorded and evaluated with AI assistance. A person reviews the results and makes the final decision.</span>
        </label>
        {error && <p className="text-sm text-rose-700">{error}</p>}
        <button className="btn-primary w-full justify-center py-3 text-base" disabled={!consent || busy} onClick={start}>
          {busy ? "Starting…" : "Start interview"}
        </button>
      </main>
    </Shell>
  );
}

function PaceSelect({ speech }: { speech: ReturnType<typeof useSpeech> }) {
  return (
    <label className="flex items-center gap-2 text-slate-600">
      Pace
      <select id="voice-pace" className="input w-auto py-1" value={speech.pace} onChange={(e) => speech.setPace(e.target.value as keyof typeof PACES)}>
        <option value="slow">Slow</option><option value="normal">Normal</option><option value="fast">Fast</option>
      </select>
    </label>
  );
}

// ---------- the interview ----------
function MicIcon() {
  return (
    <svg viewBox="0 0 20 20" fill="currentColor" className="h-5 w-5" aria-hidden>
      <path d="M10 2a3 3 0 0 0-3 3v5a3 3 0 1 0 6 0V5a3 3 0 0 0-3-3Z" />
      <path d="M5.5 9.5a.75.75 0 0 0-1.5 0 6 6 0 0 0 5.25 5.95V17.5H7.5a.75.75 0 0 0 0 1.5h5a.75.75 0 0 0 0-1.5h-1.75v-2.05A6 6 0 0 0 16 9.5a.75.75 0 0 0-1.5 0 4.5 4.5 0 0 1-9 0Z" />
    </svg>
  );
}

function Chat({ token, state, speech, mode, setMode, onState, refresh }: {
  token: string; state: State; speech: ReturnType<typeof useSpeech>;
  mode: AnswerMode; setMode: (m: AnswerMode) => void; onState: (s: State) => void; refresh: () => void;
}) {
  const recorder = useRecorder();
  const [transcribing, setTranscribing] = useState(false);
  const [micProblem, setMicProblem] = useState<MicProblem | null>(null);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());
  const deadline = useRef(Date.now() + (state.remaining_seconds ?? 0) * 1000);
  const timedOut = useRef(false);
  const endRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const cur = state.current ?? null;
  const curKey = cur ? `${cur.question_id}:${cur.is_follow_up}` : "";

  useEffect(() => {
    deadline.current = Date.now() + (state.remaining_seconds ?? 0) * 1000;
    timedOut.current = false;
  }, [state]);
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
  const remaining = Math.max(0, (deadline.current - now) / 1000);

  // Time is up: ask the server, which ends the interview and expires the link.
  useEffect(() => {
    if (remaining <= 0 && !timedOut.current) { timedOut.current = true; refresh(); }
  }, [remaining, refresh]);

  // Read each new question aloud, keep the newest message in view, focus the answer box.
  useEffect(() => {
    if (!cur) return;
    speech.speak(cur.text);
    inputRef.current?.focus();
  }, [curKey]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" }); }, [curKey, sending]);

  // Integrity signals: reported for human review only.
  const flag = useCallback((type: string, detail?: string) => {
    call(token, "/flag", { type, detail }).catch(() => {});
  }, [token]);
  useEffect(() => {
    const onVis = () => { if (document.visibilityState === "hidden") flag("tab_hidden"); };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, [flag]);

  // ---- spoken answers: record, then Whisper turns it into text the candidate can check and edit
  async function startVoice() {
    setNote(null);
    setMicProblem(null);
    speech.stop();
    try { await recorder.start(); } catch (problem) { setMicProblem(problem as MicProblem); }
  }

  async function finishVoice() {
    const audio = await recorder.stop();
    if (!audio) return;
    setTranscribing(true);
    try {
      const text = await transcribe(token, audio.blob, audio.ext);
      if (!text) {
        setNote("We couldn't hear anything in that recording. Check your microphone and try again.");
      } else {
        setDraft((d) => (d.trim() ? `${d.trim()} ${text}` : text));
        setNote("Check the text, fix anything that was misheard, then press Send.");
        inputRef.current?.focus();
      }
    } catch (err: any) {
      if (err.status === 409) refresh();
      setNote(err.message);
    } finally {
      setTranscribing(false);
    }
  }

  // Stop at the length limit through the normal path, so the recording is kept.
  useEffect(() => {
    if (recorder.recording && recorder.seconds >= MAX_RECORDING_SEC) finishVoice();
  }, [recorder.seconds]); // eslint-disable-line react-hooks/exhaustive-deps

  // A new question (or the interview ending) discards an unfinished recording.
  useEffect(() => { recorder.cancel(); setMicProblem(null); }, [curKey]); // eslint-disable-line react-hooks/exhaustive-deps

  async function send(e?: FormEvent) {
    e?.preventDefault();
    const text = draft.trim();
    if (!cur || !text || sending || recorder.recording || transcribing) return;
    speech.stop();
    setSending(text);
    setDraft("");
    setNote(null);
    try {
      onState(await call(token, "/answer", { question_id: cur.question_id, text }));
    } catch (err: any) {
      if (err.status === 409) { setNote("This page was out of date, so it has been refreshed."); refresh(); }
      else { setDraft(text); setNote(`${err.message} Your answer is still in the box; press Send to try again.`); }
    } finally {
      setSending(null);
    }
  }

  function onKey(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); }
  }

  async function endNow() {
    if (!confirm("End the interview now? You won't be able to answer the remaining questions.")) return;
    speech.stop();
    try { onState(await call(token, "/finish", {})); } catch (err: any) { setNote(err.message); }
  }

  // Build the chat with section dividers.
  const messages: (Msg & { current?: boolean })[] = [...(state.history ?? [])];
  if (cur) messages.push({ role: "assistant", text: cur.text, section: cur.section, follow_up: cur.is_follow_up, current: true });
  let lastSection: Section | undefined;
  const total = state.total_questions ?? 0;
  const progress = total ? Math.round(((state.answered ?? 0) / total) * 100) : 0;

  return (
    <div className="flex h-dvh flex-col bg-canvas">
      <header className="shrink-0 border-b border-slate-200/80 bg-white">
        <div className="mx-auto flex max-w-3xl flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3">
          <Brand />
          <span className="hidden text-sm text-slate-500 sm:inline">{state.role}</span>
          <div className="ml-auto flex items-center gap-3">
            {cur && <span className="text-sm text-slate-600 tabular-nums">Question {cur.number} of {total}</span>}
            <span className={`rounded-lg px-2.5 py-1 font-mono text-sm tabular-nums ${remaining < 120 ? "bg-rose-50 text-rose-700" : "bg-slate-100 text-slate-700"}`}
              aria-label="Time left">{fmt(remaining)}</span>
            <button className="btn-ghost px-2 py-1 text-sm" onClick={endNow}>End</button>
          </div>
        </div>
        <div className="h-1 bg-slate-100"><div className="h-full bg-accent transition-all" style={{ width: `${progress}%` }} /></div>
      </header>

      <main className="min-h-0 flex-1 overflow-y-auto" aria-live="polite">
        <div className="mx-auto max-w-3xl space-y-4 px-4 py-6">
          {remaining > 0 && remaining < 120 && (
            <div className="rounded-lg bg-rose-50 px-4 py-2 text-sm text-rose-800">Less than 2 minutes left. Finish your current answer.</div>
          )}
          {messages.map((m, i) => {
            const divider = m.role === "assistant" && !m.follow_up && m.section && m.section !== lastSection;
            if (m.role === "assistant" && m.section) lastSection = m.section;
            return (
              <div key={i} className="space-y-4">
                {divider && (
                  <div className="flex items-center gap-3 pt-2 text-xs font-semibold uppercase tracking-wider text-slate-400">
                    <span className="h-px flex-1 bg-slate-200" />{SECTION_LABEL[m.section!]}<span className="h-px flex-1 bg-slate-200" />
                  </div>
                )}
                {m.role === "assistant" ? (
                  <div className="flex items-start gap-3">
                    <img src="/logo.svg" alt="" className="mt-0.5 h-8 w-8 shrink-0" />
                    <div className={`max-w-[85%] rounded-2xl rounded-tl-sm px-4 py-3 shadow-sm ${m.current ? "bg-white ring-2 ring-indigo-200" : "bg-white"}`}>
                      {m.follow_up && <div className="mb-1 text-xs font-medium text-accent">Follow-up</div>}
                      <p className="whitespace-pre-line text-slate-800">{m.text}</p>
                      {m.current && speech.supported && (
                        <button className="mt-2 text-xs font-medium text-accent hover:underline" onClick={() => speech.speak(m.text, true)}>
                          Play question again
                        </button>
                      )}
                    </div>
                  </div>
                ) : (
                  <div className="flex justify-end">
                    <p className="max-w-[85%] whitespace-pre-line rounded-2xl rounded-tr-sm bg-accent px-4 py-3 text-white shadow-sm">{m.text}</p>
                  </div>
                )}
              </div>
            );
          })}
          {sending && (
            <>
              <div className="flex justify-end">
                <p className="max-w-[85%] whitespace-pre-line rounded-2xl rounded-tr-sm bg-accent/80 px-4 py-3 text-white">{sending}</p>
              </div>
              <div className="flex items-center gap-3 text-sm text-slate-500">
                <img src="/logo.svg" alt="" className="h-8 w-8" />
                <span className="inline-flex gap-1" aria-label="Preparing the next question">
                  <span className="h-2 w-2 animate-bounce rounded-full bg-slate-400" />
                  <span className="h-2 w-2 animate-bounce rounded-full bg-slate-400 [animation-delay:120ms]" />
                  <span className="h-2 w-2 animate-bounce rounded-full bg-slate-400 [animation-delay:240ms]" />
                </span>
              </div>
            </>
          )}
          <div ref={endRef} />
        </div>
      </main>

      <footer className="shrink-0 border-t border-slate-200/80 bg-white">
        <form onSubmit={send} className="mx-auto max-w-3xl space-y-2 px-4 py-3">
          {note && <p className="text-sm text-amber-700">{note}</p>}

          {mode === "voice" && cur && (
            micProblem ? (
              <MicHelp problem={micProblem} onRetry={startVoice} onType={() => { setMicProblem(null); setMode("text"); }} />
            ) : recorder.recording ? (
              <div className="flex flex-wrap items-center gap-3 rounded-xl border border-rose-200 bg-rose-50/70 px-4 py-3">
                <span className="h-3 w-3 animate-pulse rounded-full bg-rose-600" aria-hidden />
                <span className="font-mono text-sm tabular-nums text-rose-700" aria-label="Recording time">{fmt(recorder.seconds)}</span>
                <LevelBars level={recorder.level} active />
                <span className="min-w-0 flex-1 basis-40 text-sm text-slate-700 line-clamp-2">
                  {recorder.caption || "Listening… speak your answer."}
                </span>
                <div className="flex gap-2">
                  <button type="button" className="btn-secondary" onClick={recorder.cancel}>Cancel</button>
                  <button type="button" className="btn-primary" onClick={finishVoice}>Done</button>
                </div>
              </div>
            ) : transcribing ? (
              <div className="flex items-center gap-3 rounded-xl bg-indigo-50 px-4 py-3 text-sm text-indigo-900">
                <span className="h-4 w-4 animate-spin rounded-full border-2 border-indigo-200 border-t-accent" aria-hidden />
                Converting your answer to text…
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-3">
                <button type="button" className="btn-primary px-5 py-3 text-base" onClick={startVoice} disabled={!!sending}>
                  <MicIcon /> {draft.trim() ? "Add more by voice" : "Speak your answer"}
                </button>
                <span className="text-xs text-slate-500">Tap, speak, then tap Done. Up to 5 minutes.</span>
              </div>
            )
          )}

          <div className="flex items-end gap-2">
            <label htmlFor="answer" className="sr-only">Your answer</label>
            <textarea id="answer" ref={inputRef} rows={3} maxLength={MAX_CHARS} value={draft}
              disabled={!cur || !!sending}
              placeholder={!cur ? "" : mode === "voice" ? "Your spoken answer appears here. You can edit it before sending." : "Type your answer…"}
              onChange={(e) => setDraft(e.target.value)} onKeyDown={onKey}
              onPaste={(e) => flag("paste", `${e.clipboardData.getData("text").length} chars`)}
              className="input min-h-20 resize-y" />
            <button className="btn-primary h-11 shrink-0"
              disabled={!cur || !draft.trim() || !!sending || recorder.recording || transcribing}>Send</button>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500">
            <span className="flex flex-wrap items-center gap-x-3">
              <span>Enter to send · Shift+Enter for a new line · {draft.length}/{MAX_CHARS}</span>
              <button type="button" className="font-medium text-accent hover:underline" disabled={recorder.recording || transcribing}
                onClick={() => { setMicProblem(null); setMode(mode === "voice" ? "text" : "voice"); }}>
                {mode === "voice" ? "Type instead" : "Answer by voice instead"}
              </button>
            </span>
            {speech.supported && (
              <span className="flex items-center gap-3">
                <label className="flex items-center gap-1.5">
                  <input id="voice-toggle" type="checkbox" className="h-3.5 w-3.5 accent-indigo-600" checked={speech.enabled}
                    onChange={(e) => { speech.setEnabled(e.target.checked); if (!e.target.checked) speech.stop(); }} />
                  Read aloud
                </label>
                <PaceSelect speech={speech} />
              </span>
            )}
          </div>
        </form>
      </footer>
    </div>
  );
}

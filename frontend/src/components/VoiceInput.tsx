import { useCallback, useEffect, useRef, useState } from "react";

/* Voice answers for the candidate link: microphone access, help when it is blocked,
   a mic test, and a recorder that returns the recording for server-side transcription. */

export type MicProblem = "denied" | "no_device" | "in_use" | "unsupported" | "insecure";

export function micProblemFromError(e: unknown): MicProblem {
  const name = (e as DOMException)?.name;
  if (name === "NotAllowedError" || name === "SecurityError" || name === "PermissionDeniedError") return "denied";
  if (name === "NotFoundError" || name === "OverconstrainedError" || name === "DevicesNotFoundError") return "no_device";
  if (name === "NotReadableError" || name === "TrackStartError" || name === "AbortError") return "in_use";
  return "unsupported";
}

export function micSupport(): MicProblem | null {
  if (!window.isSecureContext) return "insecure";
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") return "unsupported";
  return null;
}

/** "granted" | "denied" | "prompt" | "unknown" (Firefox and older Safari can't be asked). */
export function useMicPermission() {
  const [state, setState] = useState<PermissionState | "unknown">("unknown");
  useEffect(() => {
    let status: PermissionStatus | null = null;
    navigator.permissions?.query({ name: "microphone" as PermissionName })
      .then((s) => { status = s; setState(s.state); s.onchange = () => setState(s.state); })
      .catch(() => setState("unknown"));
    return () => { if (status) status.onchange = null; };
  }, []);
  return state;
}

function browserName(): "edge" | "chrome" | "firefox" | "safari" | "other" {
  const ua = navigator.userAgent;
  if (/Edg\//.test(ua)) return "edge";
  if (/Firefox\//.test(ua)) return "firefox";
  if (/Chrome\//.test(ua)) return "chrome";
  if (/Safari\//.test(ua)) return "safari";
  return "other";
}

const STEPS: Record<ReturnType<typeof browserName>, string[]> = {
  chrome: [
    "Click the icon at the left end of the address bar (next to the web address).",
    "Find Microphone and switch it to Allow.",
    "Reload this page and press Try again.",
  ],
  edge: [
    "Click the lock icon at the left end of the address bar.",
    "Choose Permissions for this site, then set Microphone to Allow.",
    "Reload this page and press Try again.",
  ],
  firefox: [
    "Click the microphone or permissions icon at the left end of the address bar.",
    "Remove the Blocked setting for the microphone.",
    "Reload this page; when Firefox asks, choose Allow.",
  ],
  safari: [
    "In the Safari menu, open Settings for this website (on iPhone: tap aA in the address bar, then Website Settings).",
    "Set Microphone to Allow.",
    "Reload this page and press Try again.",
  ],
  other: [
    "Open your browser's site settings from the icon next to the web address.",
    "Allow the microphone for this site.",
    "Reload this page and press Try again.",
  ],
};

const PROBLEM_TEXT: Record<MicProblem, { title: string; body: string }> = {
  denied: { title: "Microphone access is blocked", body: "Your browser is blocking the microphone for this page. A web page can't change that setting, but you can:" },
  no_device: { title: "No microphone found", body: "Connect a microphone or headset, then press Try again. You can also type your answers." },
  in_use: { title: "The microphone is busy", body: "Another app (for example a video call) may be using it. Close that app, then press Try again." },
  unsupported: { title: "Voice answers aren't supported here", body: "This browser can't record audio. Use a current version of Chrome, Edge, Firefox or Safari, or type your answers." },
  insecure: { title: "Voice answers need a secure page", body: "Open the link starting with https://, or type your answers." },
};

export function MicHelp({ problem, onRetry, onType }: { problem: MicProblem; onRetry: () => void; onType?: () => void }) {
  const t = PROBLEM_TEXT[problem];
  return (
    <div className="space-y-2 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-950" role="alert">
      <p className="font-semibold">{t.title}</p>
      <p>{t.body}</p>
      {problem === "denied" && (
        <ol className="list-decimal space-y-1 pl-5">{STEPS[browserName()].map((s) => <li key={s}>{s}</li>)}</ol>
      )}
      <div className="flex flex-wrap gap-2 pt-1">
        <button type="button" className="btn-primary" onClick={onRetry}>Try again</button>
        {problem === "denied" && <button type="button" className="btn-secondary" onClick={() => window.location.reload()}>Reload page</button>}
        {onType && <button type="button" className="btn-ghost" onClick={onType}>Type my answers instead</button>}
      </div>
    </div>
  );
}

/** Opens the mic and reports a 0..1 input level; used for the test and while recording. */
function useLevel(stream: MediaStream | null) {
  const [level, setLevel] = useState(0);
  useEffect(() => {
    if (!stream) { setLevel(0); return; }
    const ctx = new AudioContext();
    const analyser = ctx.createAnalyser();
    ctx.createMediaStreamSource(stream).connect(analyser);
    const buf = new Uint8Array(analyser.fftSize);
    let raf = 0;
    const tick = () => {
      analyser.getByteTimeDomainData(buf);
      setLevel(buf.reduce((m, v) => Math.max(m, Math.abs(v - 128)), 0) / 128);
      raf = requestAnimationFrame(tick);
    };
    tick();
    return () => { cancelAnimationFrame(raf); ctx.close(); };
  }, [stream]);
  return level;
}

export function LevelBars({ level, active }: { level: number; active: boolean }) {
  return (
    <div className="flex h-6 items-end gap-0.5" aria-hidden>
      {Array.from({ length: 12 }, (_, i) => {
        const h = active ? Math.max(0.15, Math.min(1, level * 3 - i * 0.06 + ((i * 7) % 5) * 0.05)) : 0.15;
        return <span key={i} className="w-1 rounded-full bg-accent transition-all duration-75" style={{ height: `${h * 100}%`, opacity: active ? 1 : 0.35 }} />;
      })}
    </div>
  );
}

/** Welcome-screen microphone test. Calls onResult(true) once speech-level input is heard. */
export function MicTest({ onResult }: { onResult: (ok: boolean, problem?: MicProblem) => void }) {
  const [stream, setStream] = useState<MediaStream | null>(null);
  const [heard, setHeard] = useState(false);
  const level = useLevel(stream);

  useEffect(() => { if (stream && level > 0.08 && !heard) { setHeard(true); onResult(true); } }, [level, stream, heard, onResult]);
  useEffect(() => () => stream?.getTracks().forEach((t) => t.stop()), [stream]);

  async function start() {
    const unsupported = micSupport();
    if (unsupported) return onResult(false, unsupported);
    try { setStream(await navigator.mediaDevices.getUserMedia({ audio: true })); }
    catch (e) { onResult(false, micProblemFromError(e)); }
  }

  return (
    <div className="flex flex-wrap items-center gap-3">
      <button type="button" className="btn-secondary" onClick={start} disabled={!!stream}>
        {stream ? "Listening…" : "Test microphone"}
      </button>
      {stream && <LevelBars level={level} active />}
      {stream && <span className="text-sm text-slate-600">{heard ? "Your microphone works." : "Say a few words…"}</span>}
    </div>
  );
}

function pickMime(): { mime: string; ext: string } {
  const opts = [
    { mime: "audio/webm;codecs=opus", ext: "webm" },
    { mime: "audio/webm", ext: "webm" },
    { mime: "audio/mp4", ext: "m4a" },
    { mime: "audio/ogg;codecs=opus", ext: "ogg" },
  ];
  return opts.find((o) => MediaRecorder.isTypeSupported(o.mime)) ?? { mime: "", ext: "webm" };
}

export const MAX_RECORDING_SEC = 5 * 60; // ~1.2 MB at 32 kbps, well under the 4.5 MB request limit

/** Records one spoken answer. stop() resolves with the audio; live captions where the browser offers them. */
export function useRecorder() {
  const [stream, setStream] = useState<MediaStream | null>(null);
  const [seconds, setSeconds] = useState(0);
  const [caption, setCaption] = useState("");
  const rec = useRef<MediaRecorder | null>(null);
  const chunks = useRef<Blob[]>([]);
  const ext = useRef("webm");
  const recognition = useRef<any>(null);
  const done = useRef<((b: { blob: Blob; ext: string } | null) => void) | null>(null);
  const level = useLevel(stream);

  const cleanup = useCallback(() => {
    recognition.current?.stop();
    recognition.current = null;
    setStream((s) => { s?.getTracks().forEach((t) => t.stop()); return null; });
  }, []);

  useEffect(() => {
    if (!stream) return;
    // The caller stops at MAX_RECORDING_SEC through stop(), so the audio is always delivered.
    const t = setInterval(() => setSeconds((s) => s + 1), 1000);
    return () => clearInterval(t);
  }, [stream]);

  useEffect(() => () => { if (rec.current?.state === "recording") rec.current.stop(); cleanup(); }, [cleanup]);

  /** Throws a MicProblem if the microphone can't be used. */
  const start = useCallback(async () => {
    const unsupported = micSupport();
    if (unsupported) throw unsupported;
    let s: MediaStream;
    try {
      s = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    } catch (e) { throw micProblemFromError(e); }
    const { mime, ext: e } = pickMime();
    ext.current = e;
    chunks.current = [];
    const r = new MediaRecorder(s, mime ? { mimeType: mime, audioBitsPerSecond: 32000 } : undefined);
    r.ondataavailable = (ev) => { if (ev.data.size) chunks.current.push(ev.data); };
    r.onstop = () => {
      const blob = new Blob(chunks.current, { type: mime || "audio/webm" });
      cleanup();
      done.current?.(blob.size > 0 ? { blob, ext: ext.current } : null);
      done.current = null;
    };
    r.start(1000);
    rec.current = r;
    setSeconds(0);
    setCaption("");
    setStream(s);

    // Free live captions (Chrome / Edge). Display only; Whisper produces the text that is kept.
    const SR = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (SR) {
      const sr = new SR();
      sr.continuous = true;
      sr.interimResults = true;
      sr.lang = "en-IN";
      sr.onresult = (ev: any) => setCaption(Array.from(ev.results).map((x: any) => x[0].transcript).join(" "));
      sr.onerror = () => {};
      try { sr.start(); recognition.current = sr; } catch { /* captions are optional */ }
    }
  }, [cleanup]);

  const stop = useCallback(() => new Promise<{ blob: Blob; ext: string } | null>((resolve) => {
    if (rec.current?.state !== "recording") return resolve(null);
    done.current = resolve;
    rec.current.stop();
  }), []);

  const cancel = useCallback(() => {
    done.current = null;
    if (rec.current?.state === "recording") { rec.current.onstop = null; rec.current.stop(); }
    cleanup();
  }, [cleanup]);

  return { recording: !!stream, seconds, caption, level, start, stop, cancel };
}

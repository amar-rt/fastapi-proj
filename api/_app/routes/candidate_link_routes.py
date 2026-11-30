"""Candidate self-serve interview link (AI-led, chat style).

The interviewer creates a link; the candidate opens it without an account, answers one question
at a time in text, and the system may ask one follow-up per question. The link stops working
when the interview ends, when time runs out, when it is revoked, or if it is not started before
it expires. The candidate never sees scores.
"""
import hashlib
import logging
import secrets
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends, File, HTTPException, Request, UploadFile
from pydantic import BaseModel, Field

from .. import llm, prompts
from ..auth import client_ip, current_user, load_interview_for
from ..config import MAX_UPLOAD_BYTES
from ..db import audit, fetch_all, fetch_one, get_conn
from ..rubric import SECTION_SPLIT
from .interview_routes import _evaluate

log = logging.getLogger("l1")
router = APIRouter(tags=["candidate link"])

MAX_ANSWER_CHARS = 5000
FOLLOW_UP_BELOW = 3  # ask the AI's follow-up when an answer scores 1 or 2
FLAG_TYPES = {"tab_hidden", "paste", "window_blur"}
MAX_FLAGS = 300
SECTION_ORDER_SQL = "CASE q.section WHEN 'intro' THEN 0 WHEN 'technical' THEN 1 ELSE 2 END"


def _hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def _now() -> datetime:
    return datetime.now(timezone.utc)


# =====================================================================
# Interviewer side (signed in)
# =====================================================================

class LinkIn(BaseModel):
    duration_min: int = 45
    valid_hours: int = Field(default=72, ge=1, le=24 * 14)


@router.post("/api/interviews/{interview_id}/link")
def create_link(interview_id: str, body: LinkIn, request: Request, user=Depends(current_user), conn=Depends(get_conn)):
    if body.duration_min not in (30, 45, 60):
        raise HTTPException(400, "Duration must be 30, 45 or 60")
    iv = load_interview_for(conn, interview_id, user)
    if iv["status"] != "prepared":
        raise HTTPException(409, "Generate the questions first. A link can only be created before the interview starts.")
    existing = fetch_one(conn, "SELECT started_at FROM interview_links WHERE interview_id = %s", (interview_id,))
    if existing and existing["started_at"]:
        raise HTTPException(409, "The candidate has already started this interview")
    if not fetch_one(conn, "SELECT 1 FROM questions WHERE interview_id = %s LIMIT 1", (interview_id,)):
        raise HTTPException(409, "This interview has no questions yet")

    token = secrets.token_urlsafe(24)
    expires = _now() + timedelta(hours=body.valid_hours)
    with conn.transaction():
        conn.execute(
            """INSERT INTO interview_links (interview_id, token_hash, created_by, expires_at)
               VALUES (%s,%s,%s,%s)
               ON CONFLICT (interview_id) DO UPDATE SET token_hash = EXCLUDED.token_hash,
                 created_by = EXCLUDED.created_by, expires_at = EXCLUDED.expires_at, created_at = now(),
                 opened_at = NULL, revoked_at = NULL""",
            (interview_id, _hash(token), user["id"], expires),
        )
        conn.execute("UPDATE interviews SET duration_min = %s, mode = 'ai_led' WHERE id = %s",
                     (body.duration_min, interview_id))
    audit(conn, user["id"], "create_link", "interview", interview_id, client_ip(request))
    # The token is returned once; only its hash is stored.
    return {"token": token, "expires_at": expires}


@router.delete("/api/interviews/{interview_id}/link")
def revoke_link(interview_id: str, request: Request, user=Depends(current_user), conn=Depends(get_conn)):
    load_interview_for(conn, interview_id, user)
    conn.execute("UPDATE interview_links SET revoked_at = now() WHERE interview_id = %s AND completed_at IS NULL",
                 (interview_id,))
    audit(conn, user["id"], "revoke_link", "interview", interview_id, client_ip(request))
    return {"ok": True}


# =====================================================================
# Candidate side (public, the token is the credential)
# =====================================================================

def _load(conn, token: str) -> tuple[dict, dict]:
    link = fetch_one(conn, "SELECT * FROM interview_links WHERE token_hash = %s", (_hash(token),))
    if not link:
        raise HTTPException(404, "This interview link is not valid")
    iv = fetch_one(conn, "SELECT * FROM interviews WHERE id = %s", (link["interview_id"],))
    return link, iv


def _phase(link: dict, iv: dict) -> str:
    if iv["status"] in ("completed", "decided") and link["started_at"]:
        return "completed"
    if link["revoked_at"]:
        return "expired"
    if iv["status"] == "in_progress":
        # Started through this link, or by an interviewer in assisted mode (then the link is void).
        return "in_progress" if link["started_at"] else "expired"
    if iv["status"] == "prepared" and _now() < link["expires_at"]:
        return "ready"
    return "expired"


def _remaining(iv: dict) -> float:
    if not iv["started_at"]:
        return (iv["duration_min"] or 45) * 60
    return (iv["duration_min"] or 45) * 60 - (_now() - iv["started_at"]).total_seconds()


def _questions(conn, interview_id) -> list[dict]:
    return fetch_all(
        conn,
        f"""SELECT q.id, q.section, q.text, q.skill, q.difficulty, q.expected_answer,
                   a.id AS answer_id, a.transcript, a.follow_up, a.follow_up_pending, a.created_at AS answered_at
            FROM questions q LEFT JOIN answers a ON a.question_id = q.id
            WHERE q.interview_id = %s ORDER BY {SECTION_ORDER_SQL}, q.sort_order, q.created_at""",
        (interview_id,),
    )


def _current(qs: list[dict], iv: dict) -> dict | None:
    """The one question the candidate may answer now, or None when the interview is over."""
    pending = next((q for q in qs if q["follow_up_pending"]), None)
    if pending:
        return {**pending, "is_follow_up": True}
    unanswered = [q for q in qs if not q["answer_id"]]
    if not unanswered:
        return None
    elapsed = (iv["duration_min"] or 45) * 60 - _remaining(iv)
    technical_ends = (SECTION_SPLIT["intro"] + SECTION_SPLIT["technical"]) * (iv["duration_min"] or 45) * 60
    if elapsed > technical_ends:
        # Technical time is used up: move on to wrap-up, as in the assisted flow.
        return next(({**q, "is_follow_up": False} for q in unanswered if q["section"] == "wrapup"), None)
    return {**unanswered[0], "is_follow_up": False}


FOLLOW_UP_MARK = "\n[Follow-up question] "
FOLLOW_UP_ANSWER_MARK = "\n[Answer] "


def _history(qs: list[dict]) -> list[dict]:
    """Chat transcript for resuming the page: questions and the candidate's own text only."""
    items = []
    for q in sorted((q for q in qs if q["answer_id"]), key=lambda q: q["answered_at"]):
        items.append({"role": "assistant", "text": q["text"], "section": q["section"]})
        first, _, rest = q["transcript"].partition(FOLLOW_UP_MARK)
        items.append({"role": "candidate", "text": first})
        if rest:
            fq, _, fa = rest.partition(FOLLOW_UP_ANSWER_MARK)
            items.append({"role": "assistant", "text": fq, "section": q["section"], "follow_up": True})
            items.append({"role": "candidate", "text": fa})
        # A pending follow-up is not history: it is returned as the current question.
    return items


def _finish(conn, link: dict, iv: dict, why: str) -> None:
    """End the interview, expire the link, and write the report. Safe to call twice."""
    updated = fetch_one(
        conn,
        "UPDATE interviews SET status = 'completed', ended_at = now() WHERE id = %s AND status = 'in_progress' RETURNING id",
        (iv["id"],),
    )
    if not updated:
        return
    conn.execute("UPDATE interview_links SET completed_at = now() WHERE id = %s", (link["id"],))
    audit(conn, None, f"candidate_finish:{why}", "interview", iv["id"])
    try:
        _evaluate(conn, iv)
    except Exception as e:  # report can be re-run from the interview page
        log.warning("Evaluation after candidate finish failed for %s: %s", iv["id"], e)


def _state(conn, token: str) -> dict:
    link, iv = _load(conn, token)
    phase = _phase(link, iv)
    if phase == "in_progress":
        qs = _questions(conn, iv["id"])
        if _remaining(iv) <= 0 or _current(qs, iv) is None:
            _finish(conn, link, iv, "time_up" if _remaining(iv) <= 0 else "all_answered")
            link, iv = _load(conn, token)
            phase = _phase(link, iv)

    cand = fetch_one(conn, "SELECT name FROM candidates WHERE id = %s", (iv["candidate_id"],))
    jd = fetch_one(conn, "SELECT title FROM job_descriptions WHERE id = %s", (iv["jd_id"],))
    out = {
        "phase": phase,
        "first_name": (cand["name"].split() or [""])[0],
        "role": jd["title"],
        "duration_min": iv["duration_min"] or 45,
    }
    if phase not in ("ready", "in_progress"):
        return out  # completed or expired: nothing else is shown

    qs = _questions(conn, iv["id"])
    out["total_questions"] = len(qs)
    out["answered"] = sum(1 for q in qs if q["answer_id"])
    out["remaining_seconds"] = max(0, int(_remaining(iv)))
    if phase == "in_progress":
        cur = _current(qs, iv)
        out["history"] = _history(qs)
        out["current"] = cur and {
            "question_id": str(cur["id"]),
            "text": cur["follow_up"] if cur["is_follow_up"] else cur["text"],
            "section": cur["section"],
            "number": next(i for i, q in enumerate(qs, 1) if q["id"] == cur["id"]),
            "is_follow_up": cur["is_follow_up"],
        }
    return out


@router.get("/api/c/{token}")
def candidate_state(token: str, conn=Depends(get_conn)):
    link, _ = _load(conn, token)
    if not link["opened_at"]:
        conn.execute("UPDATE interview_links SET opened_at = now() WHERE id = %s", (link["id"],))
    return _state(conn, token)


class StartIn(BaseModel):
    consent: bool


@router.post("/api/c/{token}/start")
def candidate_start(token: str, body: StartIn, request: Request, conn=Depends(get_conn)):
    link, iv = _load(conn, token)
    if _phase(link, iv) != "ready":
        raise HTTPException(409, "This interview link is no longer active")
    if not body.consent:
        raise HTTPException(400, "Please accept the consent statement to start")
    with conn.transaction():
        started = fetch_one(
            conn,
            "UPDATE interviews SET status = 'in_progress', mode = 'ai_led', started_at = now(), consent_at = now() "
            "WHERE id = %s AND status = 'prepared' RETURNING id",
            (iv["id"],),
        )
        if not started:
            raise HTTPException(409, "This interview link is no longer active")
        conn.execute("UPDATE interview_links SET started_at = now() WHERE id = %s", (link["id"],))
    audit(conn, None, "candidate_start", "interview", iv["id"], client_ip(request))
    return _state(conn, token)


class AnswerIn(BaseModel):
    question_id: str
    text: str = Field(min_length=1, max_length=MAX_ANSWER_CHARS)


def _score(question: dict, transcript: str) -> dict:
    """Per-answer score with the fast model. Never blocks the candidate if the AI call fails."""
    try:
        out = llm.chat_json(prompts.ANSWER_SYSTEM, prompts.answer_user(question, transcript), fast=True, max_tokens=800)
        sc = out.get("score")
        out["score"] = int(sc) if isinstance(sc, (int, float)) and 1 <= sc <= 5 else None
        return out
    except Exception as e:
        log.warning("Answer scoring failed: %s", e)
        return {"score": None}


@router.post("/api/c/{token}/answer")
def candidate_answer(token: str, body: AnswerIn, conn=Depends(get_conn)):
    link, iv = _load(conn, token)
    if _phase(link, iv) != "in_progress":
        raise HTTPException(409, "This interview is no longer active")
    qs = _questions(conn, iv["id"])
    cur = _current(qs, iv) if _remaining(iv) > 0 else None
    if cur is None:
        return _state(conn, token)  # time is up or nothing left: finishes and returns the closing state
    if str(cur["id"]) != body.question_id:
        raise HTTPException(409, "This question was already answered. The page will show the current question.")

    text = body.text.strip()
    if not text:
        raise HTTPException(400, "Please type an answer before sending")

    if cur["is_follow_up"]:
        transcript = f"{cur['transcript']}{FOLLOW_UP_MARK}{cur['follow_up']}{FOLLOW_UP_ANSWER_MARK}{text}"
        scored = _score(cur, transcript)
        conn.execute(
            "UPDATE answers SET transcript = %s, score = COALESCE(%s, score), reasoning = COALESCE(%s, reasoning), "
            "evidence = COALESCE(%s, evidence), follow_up_pending = false WHERE question_id = %s",
            (transcript, scored["score"], scored.get("reasoning"), scored.get("evidence"), cur["id"]),
        )
    else:
        scored = _score(cur, text)
        follow_up = (scored.get("follow_up") or "").strip() or None
        ask_follow_up = bool(follow_up) and scored["score"] is not None and scored["score"] < FOLLOW_UP_BELOW
        conn.execute(
            """INSERT INTO answers (question_id, interview_id, transcript, score, reasoning, evidence,
                 follow_up, follow_up_pending)
               VALUES (%s,%s,%s,%s,%s,%s,%s,%s) ON CONFLICT (question_id) DO NOTHING""",
            (cur["id"], iv["id"], text, scored["score"], scored.get("reasoning"), scored.get("evidence"),
             follow_up, ask_follow_up),
        )
    return _state(conn, token)


def _transcription_limit(question_count: int) -> int:
    # Generous for re-recording, but caps what a leaked link can spend on the speech-to-text quota.
    return question_count * 4 + 10


@router.post("/api/c/{token}/transcribe")
async def candidate_transcribe(token: str, audio: UploadFile = File(...), conn=Depends(get_conn)):
    """Speech to text for a spoken answer. Returns text only; the candidate reviews it and sends it
    through /answer, so the stored answer is exactly what the candidate confirmed."""
    link, iv = _load(conn, token)
    if _phase(link, iv) != "in_progress":
        raise HTTPException(409, "This interview is no longer active")
    qs = _questions(conn, iv["id"])
    cur = _current(qs, iv)
    if cur is None:
        raise HTTPException(409, "There is no question waiting for an answer")
    used = fetch_one(
        conn,
        "SELECT count(*) AS n FROM audit_log WHERE action = 'candidate_transcribe' AND entity = 'interview' AND entity_id = %s",
        (str(iv["id"]),),
    )["n"]
    if used >= _transcription_limit(len(qs)):
        raise HTTPException(429, "The voice limit for this interview has been reached. Please type your answers.")

    data = await audio.read()
    if len(data) > MAX_UPLOAD_BYTES:
        raise HTTPException(413, "That recording is too long. Please keep each answer under about 5 minutes.")
    if len(data) < 1000:
        raise HTTPException(400, "The recording was empty. Check your microphone and try again.")

    question_text = cur["follow_up"] if cur["is_follow_up"] else cur["text"]
    hint = f"Job interview answer about {cur.get('skill') or 'software engineering'}. Question: {question_text[:200]}"
    try:
        stt = llm.transcribe(audio.filename or "answer.webm", data, hint)
    except Exception as e:
        log.warning("Candidate transcription failed: %s", e)
        raise HTTPException(502, "We couldn't convert that recording to text. Please try again, or type your answer.")
    audit(conn, None, "candidate_transcribe", "interview", iv["id"])
    return {"text": stt["text"], "duration": stt.get("duration")}


@router.post("/api/c/{token}/finish")
def candidate_finish(token: str, conn=Depends(get_conn)):
    link, iv = _load(conn, token)
    if _phase(link, iv) == "in_progress":
        _finish(conn, link, iv, "ended_by_candidate")
    return _state(conn, token)


class FlagIn(BaseModel):
    type: str
    detail: str | None = Field(default=None, max_length=200)


@router.post("/api/c/{token}/flag")
def candidate_flag(token: str, body: FlagIn, conn=Depends(get_conn)):
    """Integrity signals (tab switches, pasted text). For human review only; never auto-reject."""
    link, iv = _load(conn, token)
    if body.type not in FLAG_TYPES or _phase(link, iv) != "in_progress":
        return {"ok": False}
    n = fetch_one(conn, "SELECT count(*) AS n FROM integrity_flags WHERE interview_id = %s", (iv["id"],))["n"]
    if n < MAX_FLAGS:
        conn.execute("INSERT INTO integrity_flags (interview_id, type, detail) VALUES (%s,%s,%s)",
                     (iv["id"], body.type, body.detail))
    return {"ok": True}

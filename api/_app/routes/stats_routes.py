"""Hiring analytics for the dashboard. Super Users see all interviews; Interviewers see their own."""
from collections import defaultdict
from datetime import date, datetime, timedelta, timezone
from statistics import median

from fastapi import APIRouter, Depends

from ..auth import current_user
from ..db import fetch_all, get_conn

router = APIRouter(prefix="/api", tags=["stats"])

STAGE = {"new": 0, "prepared": 1, "in_progress": 2, "completed": 3, "decided": 4}
WEEKS = 12

BASE_SQL = """
SELECT i.id, i.status, i.mode, i.jd_id, i.interviewer_id, i.created_at, i.started_at, i.ended_at,
       e.overall_score, e.ai_recommendation, e.skill_scores,
       ld.decision, ld.overrides_ai, fd.first_decided_at,
       (SELECT count(*) FROM integrity_flags f WHERE f.interview_id = i.id) AS flag_count
FROM interviews i
LEFT JOIN evaluations e ON e.interview_id = i.id
LEFT JOIN LATERAL (SELECT decision, overrides_ai FROM decisions
                   WHERE interview_id = i.id ORDER BY decided_at DESC LIMIT 1) ld ON true
LEFT JOIN LATERAL (SELECT min(decided_at) AS first_decided_at FROM decisions
                   WHERE interview_id = i.id) fd ON true
"""


def _rate(part: int, whole: int) -> float | None:
    return round(part / whole, 4) if whole else None


def _hours(a: datetime | None, b: datetime | None) -> float | None:
    return (b - a).total_seconds() / 3600 if a and b and b >= a else None


def _med(xs: list[float]) -> float | None:
    return round(median(xs), 1) if xs else None


def _avg(xs: list[float]) -> float | None:
    return round(sum(xs) / len(xs), 2) if xs else None


def _week_start(d: datetime) -> date:
    d = d.astimezone(timezone.utc).date()
    return d - timedelta(days=d.weekday())


@router.get("/stats")
def stats(date_from: date | None = None, date_to: date | None = None, jd_id: str | None = None,
          user=Depends(current_user), conn=Depends(get_conn)):
    where, params = [], []
    if user["role"] != "super_user":
        where.append("i.interviewer_id = %s")
        params.append(user["id"])
    if jd_id:
        where.append("i.jd_id = %s")
        params.append(jd_id)
    if date_from:
        where.append("i.created_at::date >= %s")
        params.append(date_from)
    if date_to:
        where.append("i.created_at::date <= %s")
        params.append(date_to)
    rows = fetch_all(conn, BASE_SQL + (" WHERE " + " AND ".join(where) if where else ""), params)

    jd_titles = {str(r["id"]): r["title"] for r in fetch_all(conn, "SELECT id, title FROM job_descriptions")}
    names = {str(r["id"]): r["name"] for r in fetch_all(conn, "SELECT id, name FROM users")}

    stage = lambda r: STAGE.get(r["status"], 0)  # noqa: E731
    decided = [r for r in rows if r["decision"]]
    selected = [r for r in decided if r["decision"] == "selected"]
    scores = [float(r["overall_score"]) for r in rows if r["overall_score"] is not None]
    to_decision = [h for r in decided if (h := _hours(r["ended_at"], r["first_decided_at"])) is not None]

    # ---- headline numbers
    kpis = {
        "candidates": len(rows),
        "completed": sum(1 for r in rows if stage(r) >= 3),
        "awaiting_decision": sum(1 for r in rows if r["status"] == "completed"),
        "decided": len(decided),
        "selected": len(selected),
        "selection_rate": _rate(len(selected), len(decided)),
        "avg_score": _avg(scores),
        "median_hours_to_decision": _med(to_decision),
        "decided_within_24h": _rate(sum(1 for h in to_decision if h <= 24), len(to_decision)),
        "override_rate": _rate(sum(1 for r in decided if r["overrides_ai"]), len(decided)),
    }

    # ---- pipeline funnel (each stage counts everyone who reached it)
    funnel = [
        {"stage": "Added", "count": len(rows)},
        {"stage": "Questions ready", "count": sum(1 for r in rows if stage(r) >= 1)},
        {"stage": "Interview started", "count": sum(1 for r in rows if r["started_at"])},
        {"stage": "Interview completed", "count": kpis["completed"]},
        {"stage": "Decided", "count": len(decided)},
        {"stage": "Selected for L2", "count": len(selected)},
    ]

    # ---- by role and by interviewer
    def group(key):
        g = defaultdict(list)
        for r in rows:
            g[str(r[key]) if r[key] else None].append(r)
        return g

    def summarise(rs):
        dec = [r for r in rs if r["decision"]]
        sel = sum(1 for r in dec if r["decision"] == "selected")
        hrs = [h for r in dec if (h := _hours(r["ended_at"], r["first_decided_at"])) is not None]
        return {
            "total": len(rs),
            "completed": sum(1 for r in rs if stage(r) >= 3),
            "awaiting_decision": sum(1 for r in rs if r["status"] == "completed"),
            "decided": len(dec),
            "selected": sel,
            "selection_rate": _rate(sel, len(dec)),
            "avg_score": _avg([float(r["overall_score"]) for r in rs if r["overall_score"] is not None]),
            "override_rate": _rate(sum(1 for r in dec if r["overrides_ai"]), len(dec)),
            "median_hours_to_decision": _med(hrs),
        }

    by_role = sorted(
        ({"jd_id": k, "role": jd_titles.get(k, "Unknown role"), **summarise(v)} for k, v in group("jd_id").items()),
        key=lambda x: -x["total"])
    by_interviewer = sorted(
        ({"interviewer_id": k, "interviewer": names.get(k, "Unassigned") if k else "Unassigned", **summarise(v)}
         for k, v in group("interviewer_id").items()),
        key=lambda x: -x["total"])

    # ---- skills, score distribution, AI vs human
    skill_vals = defaultdict(list)
    for r in rows:
        for s in r["skill_scores"] or []:
            if isinstance(s.get("score"), (int, float)):
                skill_vals[s.get("skill") or "Other"].append(s["score"])
    skills = sorted(({"skill": k, "avg": _avg(v), "n": len(v)} for k, v in skill_vals.items()), key=lambda x: -x["avg"])

    buckets = [{"label": f"{lo:.1f}–{lo + 0.5:.1f}", "from": lo, "count": 0} for lo in (1, 1.5, 2, 2.5, 3, 3.5, 4, 4.5)]
    for sc in scores:
        buckets[min(7, max(0, int((sc - 1) / 0.5)))]["count"] += 1

    recs = ("next_round", "hold", "reject")
    matrix = {rec: {"selected": 0, "rejected": 0} for rec in recs}
    for r in decided:
        if r["ai_recommendation"] in matrix:
            matrix[r["ai_recommendation"]][r["decision"]] += 1

    # ---- completed interviews per week, by mode
    this_week = _week_start(datetime.now(timezone.utc))
    weeks = [this_week - timedelta(weeks=n) for n in range(WEEKS - 1, -1, -1)]
    per_week = {w: {"assisted": 0, "ai_led": 0} for w in weeks}
    for r in rows:
        if r["ended_at"] and (w := _week_start(r["ended_at"])) in per_week:
            per_week[w]["ai_led" if r["mode"] == "ai_led" else "assisted"] += 1
    weekly = [{"week": w.isoformat(), **v} for w, v in per_week.items()]

    # ---- integrity signals
    ids = [r["id"] for r in rows]
    flag_types = fetch_all(
        conn, "SELECT type, count(*) AS n FROM integrity_flags WHERE interview_id = ANY(%s) GROUP BY type ORDER BY n DESC",
        (ids,)) if ids else []
    link_rows = [r for r in rows if r["mode"] == "ai_led" and r["started_at"]]
    integrity = {
        "link_interviews": len(link_rows),
        "with_flags": sum(1 for r in link_rows if r["flag_count"]),
        "by_type": [{"type": f["type"], "count": f["n"]} for f in flag_types],
    }

    return {
        "scope": "all" if user["role"] == "super_user" else "own",
        "generated_at": datetime.now(timezone.utc),
        "kpis": kpis,
        "funnel": funnel,
        "by_role": by_role,
        "by_interviewer": by_interviewer if user["role"] == "super_user" else [],
        "skills": skills,
        "score_distribution": buckets,
        "ai_vs_human": [{"recommendation": k, **v} for k, v in matrix.items()],
        "weekly": weekly,
        "modes": {
            "assisted": sum(1 for r in rows if r["started_at"] and r["mode"] != "ai_led"),
            "ai_led": len(link_rows),
        },
        "integrity": integrity,
    }

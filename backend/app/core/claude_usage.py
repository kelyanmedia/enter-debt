"""Учёт запросов к Claude API: один журнал на все компании."""
from __future__ import annotations

import calendar
import logging
from datetime import date, datetime
from typing import Any, Dict, List, Optional
from zoneinfo import ZoneInfo

from app.core.companies import COMPANY_LABELS, COMPANY_SLUG_ORDER
from app.db.database import get_request_company, open_session_for_company
from app.models.claude_usage import ClaudeRequest

log = logging.getLogger(__name__)

TZ = ZoneInfo("Asia/Tashkent")
# Журнал лежит в БД основной компании — так он один и при раздельных базах.
STORE_SLUG = COMPANY_SLUG_ORDER[0]

FEATURE_LABELS: Dict[str, str] = {
    "events_extract": "Events: разбор файла",
    "events_review": "Events: сверка проекта",
    "whiteway_import": "WhiteWay: импорт P&L",
    "contract_extract": "Разбор договора",
    "other": "Другое",
}


def today() -> date:
    return datetime.now(TZ).date()


def record(
    feature: str, model: Optional[str], ok: bool, input_tokens: int = 0, output_tokens: int = 0,
    error: Optional[str] = None, duration_ms: int = 0, slug: Optional[str] = None,
) -> None:
    """Пишет одну строку журнала. Никогда не роняет основной запрос: сбой учёта только логируется."""
    try:
        db = open_session_for_company(STORE_SLUG)
    except Exception as e:  # noqa: BLE001
        log.warning("claude usage: нет БД для журнала: %s", e)
        return
    try:
        db.add(ClaudeRequest(
            day=today(), company_slug=slug or get_request_company(), feature=feature or "other", model=model,
            ok=bool(ok), error=(error or None) and str(error)[:500],
            input_tokens=int(input_tokens or 0), output_tokens=int(output_tokens or 0), duration_ms=int(duration_ms or 0),
        ))
        db.commit()
    except Exception as e:  # noqa: BLE001
        db.rollback()
        log.warning("claude usage: запись не сохранена: %s", e)
    finally:
        db.close()


def _blank() -> Dict[str, int]:
    return {"requests": 0, "errors": 0, "input_tokens": 0, "output_tokens": 0}


def _add(acc: Dict[str, int], r: ClaudeRequest) -> None:
    acc["requests"] += 1
    if not r.ok:
        acc["errors"] += 1
    acc["input_tokens"] += r.input_tokens or 0
    acc["output_tokens"] += r.output_tokens or 0


def month_report(month: Optional[str]) -> Dict[str, Any]:
    """Сводка за месяц (YYYY-MM): по дням, по компаниям, по функциям и последние запросы."""
    now = today()
    try:
        y, m = (int(x) for x in (month or "").split("-"))
        first = date(y, m, 1)
    except (ValueError, TypeError):
        first = now.replace(day=1)
    last = first.replace(day=calendar.monthrange(first.year, first.month)[1])
    db = open_session_for_company(STORE_SLUG)
    try:
        rows: List[ClaudeRequest] = (
            db.query(ClaudeRequest).filter(ClaudeRequest.day >= first, ClaudeRequest.day <= last)
            .order_by(ClaudeRequest.id.desc()).all()
        )
        oldest = db.query(ClaudeRequest.day).order_by(ClaudeRequest.day.asc()).first()
    finally:
        db.close()
    days = {first.replace(day=d): _blank() for d in range(1, last.day + 1)}
    total, by_company, by_feature = _blank(), {}, {}
    for r in rows:
        _add(total, r)
        _add(days.setdefault(r.day, _blank()), r)
        _add(by_company.setdefault(r.company_slug, _blank()), r)
        _add(by_feature.setdefault(r.feature, _blank()), r)
    return {
        "month": first.strftime("%Y-%m"),
        "today": now.isoformat(),
        "first_month": oldest[0].strftime("%Y-%m") if oldest else None,
        "total": total,
        "today_requests": days.get(now, _blank())["requests"] if first <= now <= last else None,
        "days": [{"date": d.isoformat(), **v} for d, v in sorted(days.items())],
        "by_company": sorted(
            ({"slug": s, "label": COMPANY_LABELS.get(s, s), **v} for s, v in by_company.items()),
            key=lambda x: -x["requests"],
        ),
        "by_feature": sorted(
            ({"id": f, "label": FEATURE_LABELS.get(f, f), **v} for f, v in by_feature.items()),
            key=lambda x: -x["requests"],
        ),
        "recent": [
            {
                "id": r.id, "at": r.created_at.isoformat() if r.created_at else None, "date": r.day.isoformat(),
                "company": COMPANY_LABELS.get(r.company_slug, r.company_slug),
                "feature": FEATURE_LABELS.get(r.feature, r.feature), "model": r.model, "ok": bool(r.ok), "error": r.error,
                "input_tokens": r.input_tokens or 0, "output_tokens": r.output_tokens or 0, "duration_ms": r.duration_ms or 0,
            }
            for r in rows[:15]
        ],
    }

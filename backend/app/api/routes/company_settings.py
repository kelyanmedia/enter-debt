"""Настройки → Общие: режим системы компании и ключ Claude API."""
from __future__ import annotations

from base64 import urlsafe_b64encode
from datetime import datetime, timezone
from hashlib import sha256
from typing import Any, Dict, List, Optional

from cryptography.fernet import Fernet, InvalidToken
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy.orm import Session

from app.core.companies import COMPANY_LABELS, COMPANY_MODES, COMPANY_SLUG_ORDER, company_default_mode, company_modes_for
from app.core import claude_usage
from app.core.config import settings
from app.core.event_ai import CLAUDE_MODEL_IDS, CLAUDE_MODELS, check_key
from app.core.security import get_current_user, require_admin
from app.db.database import get_db, get_request_company, open_session_for_company
from app.models.company_setting import CompanySetting
from app.models.user import User

router = APIRouter(prefix="/api/company-settings", tags=["company-settings"])

DEFAULT_CLAUDE_MODEL = "claude-opus-5-5"


def _cipher() -> Fernet:
    return Fernet(urlsafe_b64encode(sha256(settings.SECRET_KEY.encode("utf-8")).digest()))


def get_company_mode(db: Session, slug: Optional[str] = None) -> str:
    slug = slug or get_request_company()
    row = db.query(CompanySetting).filter(CompanySetting.company_slug == slug).first()
    mode = (row.mode if row else None) or company_default_mode(slug)
    return mode if mode in company_modes_for(slug or get_request_company()) else "standard"


def company_has_feature(db: Session, feature: str, slug: Optional[str] = None) -> bool:
    return feature in COMPANY_MODES[get_company_mode(db, slug)]["features"]


def _snap(row: CompanySetting) -> Dict[str, Any]:
    return {"slug": row.company_slug, "enc": row.claude_api_key_enc, "model": row.claude_model, "status": row.claude_key_status,
            "error": row.claude_key_error, "checked_at": row.claude_key_checked_at}


def _key_row(db: Session, slug: str) -> Optional[Dict[str, Any]]:
    """Ключ Claude один на всю систему: берём у своей компании, иначе — у любой, где он сохранён.

    Работает и при одной общей базе, и когда у каждой компании своя база.
    """
    own = db.query(CompanySetting).filter(CompanySetting.company_slug == slug).first()
    if own and own.claude_api_key_enc:
        return _snap(own)
    for other in COMPANY_SLUG_ORDER:
        if other == slug:
            continue
        try:
            s2 = open_session_for_company(other)
        except RuntimeError:
            continue
        try:
            row = s2.query(CompanySetting).filter(CompanySetting.company_slug == other, CompanySetting.claude_api_key_enc.isnot(None),
                                                  CompanySetting.claude_api_key_enc != "").first()
            if row:
                return _snap(row)
        except Exception:  # noqa: BLE001 — в базе другой компании таблицы может ещё не быть
            pass
        finally:
            s2.close()
    return None


def _update_other(slug: str, fn) -> None:
    """Изменить настройки другой компании в её базе."""
    try:
        s2 = open_session_for_company(slug)
    except RuntimeError:
        return
    try:
        row = s2.query(CompanySetting).filter(CompanySetting.company_slug == slug).first()
        if row:
            fn(row)
            s2.commit()
    except Exception:  # noqa: BLE001
        s2.rollback()
    finally:
        s2.close()


def get_claude_model(db: Session, slug: Optional[str] = None) -> str:
    """Модель: выбранная в своей компании, иначе — та, что выбрана там, где сохранён ключ."""
    slug = slug or get_request_company()
    own = db.query(CompanySetting).filter(CompanySetting.company_slug == slug).first()
    if own and own.claude_model in CLAUDE_MODEL_IDS:
        return own.claude_model
    krow = _key_row(db, slug)
    return krow["model"] if krow and krow["model"] in CLAUDE_MODEL_IDS else DEFAULT_CLAUDE_MODEL


def get_claude_api_key(db: Session, slug: Optional[str] = None) -> Optional[str]:
    """Расшифрованный ключ для серверных вызовов Claude; наружу через API не отдаётся."""
    row = _key_row(db, slug or get_request_company())
    if not row or not row["enc"]:
        return None
    try:
        return _cipher().decrypt(row["enc"].encode("ascii")).decode("utf-8")
    except (InvalidToken, UnicodeDecodeError):
        return None


def _model(raw: Optional[str]) -> str:
    return raw if raw in CLAUDE_MODEL_IDS else DEFAULT_CLAUDE_MODEL


class ModeOut(BaseModel):
    id: str
    label: str
    description: str
    features: List[str]


class SettingsOut(BaseModel):
    slug: str
    label: str
    mode: str
    features: List[str]
    modes: List[ModeOut]
    # Только для админа; остальным всегда False/None
    claude_key_set: bool = False
    claude_key_hint: Optional[str] = None
    claude_model: Optional[str] = None
    claude_models: List[dict] = []
    claude_key_status: Optional[str] = None
    claude_key_error: Optional[str] = None
    claude_key_checked_at: Optional[str] = None
    # Ключ общий на всю систему; если сохранён в другой компании — её название
    claude_key_shared_from: Optional[str] = None


class SettingsIn(BaseModel):
    mode: Optional[str] = None
    # Пустая строка — удалить ключ; None — не менять
    claude_api_key: Optional[str] = None
    claude_model: Optional[str] = None


def _out(db: Session, user: User) -> SettingsOut:
    slug = get_request_company()
    row = db.query(CompanySetting).filter(CompanySetting.company_slug == slug).first()
    mode = get_company_mode(db, slug)
    is_admin = user.role == "admin"
    key = get_claude_api_key(db, slug) if is_admin else None
    krow = _key_row(db, slug) if key else None
    return SettingsOut(
        slug=slug,
        label=COMPANY_LABELS.get(slug, slug),
        mode=mode,
        features=list(COMPANY_MODES[mode]["features"]),
        modes=[
            ModeOut(id=k, label=str(v["label"]), description=str(v["description"]), features=list(v["features"]))
            for k, v in company_modes_for(slug).items()
        ],
        claude_key_set=bool(key),
        claude_key_hint=(f"…{key[-4:]}" if key and len(key) > 8 else None),
        claude_model=get_claude_model(db, slug) if is_admin else None,
        claude_models=CLAUDE_MODELS if is_admin else [],
        claude_key_status=krow["status"] if krow else None,
        claude_key_error=krow["error"] if krow else None,
        claude_key_checked_at=krow["checked_at"].isoformat() if krow and krow["checked_at"] else None,
        claude_key_shared_from=COMPANY_LABELS.get(krow["slug"], krow["slug"]) if krow and krow["slug"] != slug else None,
    )


@router.get("", response_model=SettingsOut)
def get_settings(db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    return _out(db, user)


@router.put("", response_model=SettingsOut)
def update_settings(body: SettingsIn, db: Session = Depends(get_db), user: User = Depends(require_admin)):
    slug = get_request_company()
    row = db.query(CompanySetting).filter(CompanySetting.company_slug == slug).first()
    if not row:
        row = CompanySetting(company_slug=slug)
        db.add(row)
    if body.mode is not None:
        if body.mode not in company_modes_for(slug):
            raise HTTPException(status_code=400, detail="Неизвестный режим")
        row.mode = body.mode
    key_changed = key_touched = False
    if body.claude_api_key is not None:
        raw = "".join(body.claude_api_key.split())  # убираем пробелы и переносы, попавшие при копировании
        if raw and not raw.startswith("sk-ant-"):
            raise HTTPException(status_code=400, detail="Это не похоже на ключ Claude API: он начинается с «sk-ant-». Скопируйте его на console.anthropic.com → API Keys.")
        key_touched = True
        row.claude_api_key_enc = _cipher().encrypt(raw.encode("utf-8")).decode("ascii") if raw else None
        row.claude_key_status = row.claude_key_error = row.claude_key_checked_at = None
        key_changed = bool(raw)
    if body.claude_model is not None:
        if body.claude_model.strip() not in CLAUDE_MODEL_IDS:
            raise HTTPException(status_code=400, detail="Неизвестная модель Claude")
        row.claude_model = body.claude_model.strip()
        key_changed = key_changed or bool(get_claude_api_key(db, slug))
    db.commit()
    if key_touched:
        # Ключ один на всю систему: сохранён здесь — прежние копии в других компаниях убираем
        def _clear(other: CompanySetting) -> None:
            other.claude_api_key_enc = None
            other.claude_key_status = other.claude_key_error = other.claude_key_checked_at = None
        for other_slug in COMPANY_SLUG_ORDER:
            if other_slug != slug:
                _update_other(other_slug, _clear)
    if key_changed:
        _run_check(db, slug)
    return _out(db, user)


def _run_check(db: Session, slug: str) -> None:
    holder = _key_row(db, slug)
    key = get_claude_api_key(db, slug)
    if not holder or not key:
        return
    res = check_key(key, get_claude_model(db, slug))

    def _save(row: CompanySetting) -> None:
        row.claude_key_status, row.claude_key_error = res["status"], res["error"]
        row.claude_key_checked_at = datetime.now(timezone.utc)

    if holder["slug"] == slug:
        row = db.query(CompanySetting).filter(CompanySetting.company_slug == slug).first()
        if row:
            _save(row)
            db.commit()
    else:
        db.commit()
        _update_other(holder["slug"], _save)


@router.post("/check-key", response_model=SettingsOut)
def check_claude_key(db: Session = Depends(get_db), user: User = Depends(require_admin)):
    """Повторная проверка ключа и модели (бесплатно, без расхода токенов)."""
    if not get_claude_api_key(db):
        raise HTTPException(status_code=400, detail="Ключ не задан")
    _run_check(db, get_request_company())
    return _out(db, user)


@router.get("/claude-usage")
def claude_usage_report(month: Optional[str] = None, user: User = Depends(require_admin)) -> Dict[str, Any]:
    """Сколько запросов ушло в Claude по дням месяца. Журнал общий: админ любой компании видит всю систему."""
    return claude_usage.month_report(month)

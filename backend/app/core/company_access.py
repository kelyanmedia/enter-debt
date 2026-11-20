"""Доступ пользователя к нескольким компаниям.

Каждая компания хранит своих пользователей отдельно (своя БД или свой company_slug). Когда главный админ
открывает пользователю другую компанию, в ней создаётся «зеркальная» учётная запись с тем же email и паролем.
Группа компаний = домашняя + выданные; у каждой учётки группа записана в granted_company_slugs (без неё самой),
поэтому переключаться можно из любой компании группы.
"""
from __future__ import annotations

import json
import logging
from typing import Iterable, List, Optional

from sqlalchemy import func

from app.core.companies import normalize_company_slug
from app.core.security import normalize_email
from app.db.database import is_registered_company_slug, open_session_for_company
from app.models.user import User

log = logging.getLogger(__name__)

# Поля, которые зеркало копирует с «домашней» учётки (id и привязки к менеджерам/Telegram у каждой компании свои).
_MIRROR_FIELDS = (
    "name", "hashed_password", "admin_stored_password", "role", "is_active", "web_access",
    "can_view_subscriptions", "can_view_accesses", "can_enter_cash_flow", "can_view_sales", "can_view_crm",
    "is_sales_rop", "see_all_partners",
    "can_view_finance_ceo", "can_view_finance_pl", "can_view_finance_cashflow", "can_view_finance_projects_cost",
    "can_view_finance_received_payments", "can_view_finance_expenses", "can_view_finance_lending",
)


def parse_slugs(raw: Optional[str]) -> List[str]:
    if not raw:
        return []
    try:
        arr = json.loads(raw)
    except (TypeError, ValueError):
        return []
    return [str(x) for x in arr] if isinstance(arr, list) else []


def normalize_granted(slugs: Iterable[str], home: str) -> List[str]:
    """Только известные компании, без домашней и без повторов."""
    out: List[str] = []
    for raw in slugs:
        s = normalize_company_slug(str(raw).strip())
        if not s or s == home:
            continue
        if not is_registered_company_slug(s):
            raise ValueError(f"Неизвестная организация: {raw}")
        if s not in out:
            out.append(s)
    return out


def _find(session, email: str, slug: str) -> Optional[User]:
    return (
        session.query(User)
        .filter(func.lower(User.email) == normalize_email(email), User.company_slug == slug)
        .first()
    )


def _copy_fields(src: User, dst: User) -> None:
    for f in _MIRROR_FIELDS:
        setattr(dst, f, getattr(src, f))


def sync_company_group(src: User, previous: Iterable[str] = ()) -> dict:
    """Приводит зеркала в соответствие с src.granted_company_slugs.

    Возвращает {slug: 'created' | 'updated' | 'existing' | 'revoked'}.
    """
    home = src.company_slug
    granted = parse_slugs(src.granted_company_slugs)
    group = [home] + granted
    result: dict = {}

    for slug in granted:
        session = open_session_for_company(slug)
        try:
            mirror = _find(session, src.email, slug)
            if mirror is None:
                mirror = User(company_slug=slug, email=normalize_email(src.email), linked_from_company=home)
                _copy_fields(src, mirror)
                mirror.granted_company_slugs = json.dumps([s for s in group if s != slug])
                session.add(mirror)
                result[slug] = "created"
            elif mirror.linked_from_company:
                _copy_fields(src, mirror)
                mirror.granted_company_slugs = json.dumps([s for s in group if s != slug])
                result[slug] = "updated"
            else:
                # В компании уже есть собственная учётная запись с этим email — её настройки не трогаем.
                mirror.granted_company_slugs = json.dumps([s for s in group if s != slug])
                result[slug] = "existing"
            session.commit()
        finally:
            session.close()

    for slug in set(previous) - set(granted):
        if not is_registered_company_slug(slug):
            continue
        session = open_session_for_company(slug)
        try:
            mirror = _find(session, src.email, slug)
            if mirror is not None:
                mirror.granted_company_slugs = None
                if mirror.linked_from_company == home:
                    mirror.is_active = False
                session.commit()
                result[slug] = "revoked"
        finally:
            session.close()
    return result


def reachable_slugs(user: User) -> List[str]:
    return parse_slugs(user.granted_company_slugs)


def find_account_in_company(email: str, slug: str) -> Optional[User]:
    """Активная учётная запись с этим email в другой компании (возвращается отвязанной от сессии)."""
    session = open_session_for_company(slug)
    try:
        acc = _find(session, email, slug)
        if acc is None or not acc.is_active:
            return None
        session.expunge(acc)
        return acc
    finally:
        session.close()

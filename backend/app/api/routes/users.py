import json
from datetime import date, datetime, timezone
from decimal import Decimal

from fastapi import APIRouter, Depends, Header, HTTPException
from pydantic import BaseModel, Field, model_validator
from sqlalchemy.orm import Session
from sqlalchemy import func
from typing import List, Literal, Optional
from app.core.companies import normalize_company_slug
from app.core.config import settings
from app.finance.projects_cost_categories import PC_COST_CATEGORY_LABELS, pc_cost_categories_for_api, validate_pc_cost_allocation
from app.finance.cash_flow_catalog import EXPENSE_CATEGORY_LABELS, expense_categories_for_api
from app.db.database import get_db, get_request_company, is_registered_company_slug
from app.models.cash_flow import CashFlowEntry
from app.models.payment import Payment
from app.models.user import User
from app.models.partner import Partner
from app.schemas.schemas import UserOut, UserAdminOut, UserCreate, UserUpdate, AssignedPartnersBody
from app.core.security import get_password_hash, get_current_user, require_admin, normalize_email
from app.core.access import assert_payment_access, filter_payments_query
from app.core import company_access as ca

router = APIRouter(prefix="/api/users", tags=["users"])

_TEAM_EXPENSE_ROLES = ("manager", "employee")


def _verify_internal_secret(
    x_internal_secret: Optional[str] = Header(None, alias="X-Internal-Secret"),
):
    if not settings.INTERNAL_API_SECRET or x_internal_secret != settings.INTERNAL_API_SECRET:
        raise HTTPException(status_code=401, detail="Invalid internal secret")
    return True


class InternalTelegramDividendIn(BaseModel):
    chat_id: int
    amount_uzs: Decimal = Decimal("0")
    amount_usd: Decimal = Decimal("0")
    flow_category: Optional[str] = Field(default=None, max_length=64)
    note: Optional[str] = Field(default=None, max_length=500)
    payment_method: Literal["cash", "card", "transfer"] = "transfer"
    entry_date: Optional[date] = None

    @model_validator(mode="after")
    def _validate_amount(self):
        if self.amount_uzs <= 0 and self.amount_usd <= 0:
            raise ValueError("Укажите сумму в UZS или USD больше нуля")
        return self


class InternalTeamExpenseIn(BaseModel):
    chat_id: int
    amount_uzs: Decimal = Decimal("0")
    amount_usd: Decimal = Decimal("0")
    flow_category: str = Field(..., max_length=64)
    note: Optional[str] = Field(default=None, max_length=500)
    payment_method: Literal["cash", "card", "transfer"] = "transfer"
    entry_date: Optional[date] = None
    payment_id: Optional[int] = None
    cost_category: Optional[str] = Field(default=None, max_length=20)

    @model_validator(mode="after")
    def _validate_amount(self):
        if self.amount_uzs <= 0 and self.amount_usd <= 0:
            raise ValueError("Укажите сумму в UZS или USD больше нуля")
        return self


def _validate_visible_manager_ids(db: Session, ids: Optional[List[int]], *, require_any: bool = True) -> List[int]:
    if not ids:
        if require_any:
            raise HTTPException(status_code=400, detail="Укажите хотя бы одного менеджера для роли «Администрация»")
        return []
    uniq: List[int] = []
    seen = set()
    for x in ids:
        i = int(x)
        if i not in seen:
            seen.add(i)
            uniq.append(i)
    for mid in uniq:
        u = (
            db.query(User)
            .filter(
                User.id == mid,
                User.role == "manager",
                User.is_active == True,
                User.company_slug == get_request_company(),
            )
            .first()
        )
        if not u:
            raise HTTPException(status_code=400, detail=f"Пользователь {mid} не является активным менеджером")
    return uniq


def _validate_team_expense_visible_user_ids(db: Session, ids: Optional[List[int]]) -> List[int]:
    if not ids:
        return []
    uniq: List[int] = []
    seen = set()
    for x in ids:
        i = int(x)
        if i not in seen:
            seen.add(i)
            uniq.append(i)
    for uid in uniq:
        u = (
            db.query(User)
            .filter(
                User.id == uid,
                User.role.in_(_TEAM_EXPENSE_ROLES),
                User.is_active == True,
                User.company_slug == get_request_company(),
            )
            .first()
        )
        if not u:
            raise HTTPException(status_code=400, detail=f"Пользователь для доступа к личному ДДС не найден: {uid}")
    return uniq


def _encode_admin_accessible_company_slugs(slugs: List[str], home_slug: str) -> str:
    """Нормализует slug, гарантирует home_slug, возвращает JSON."""
    uniq: List[str] = []
    seen = set()
    for raw in slugs:
        s = normalize_company_slug(str(raw).strip())
        if not s or not is_registered_company_slug(s):
            raise HTTPException(status_code=400, detail=f"Неизвестная организация: {raw}")
        if s not in seen:
            seen.add(s)
            uniq.append(s)
    if home_slug not in seen:
        uniq.insert(0, home_slug)
    return json.dumps(uniq)


def _validate_notify_manager_ids(db: Session, ids: Optional[List[int]]) -> List[int]:
    """Список менеджеров для копий Telegram у администратора; пустой список допустим."""
    if not ids:
        return []
    uniq: List[int] = []
    seen = set()
    for x in ids:
        i = int(x)
        if i not in seen:
            seen.add(i)
            uniq.append(i)
    for mid in uniq:
        u = (
            db.query(User)
            .filter(
                User.id == mid,
                User.role == "manager",
                User.is_active == True,
                User.company_slug == get_request_company(),
            )
            .first()
        )
        if not u:
            raise HTTPException(status_code=400, detail=f"Пользователь {mid} не является активным менеджером")
    return uniq


def _normalize_telegram_username(value: Optional[str]) -> Optional[str]:
    if value is None:
        return None
    raw = str(value).strip()
    if not raw:
        return None
    return raw[1:] if raw.startswith("@") else raw


_ACCOUNTANT_FINANCE_FIELDS = (
    "can_view_finance_ceo",
    "can_view_finance_pl",
    "can_view_finance_cashflow",
    "can_view_finance_projects_cost",
    "can_view_finance_received_payments",
    "can_view_finance_expenses",
    "can_view_finance_lending",
)


def _visible_dividend_categories() -> List[dict]:
    return expense_categories_for_api()


def _visible_dividend_category_slugs() -> set[str]:
    return {str(x["slug"]) for x in _visible_dividend_categories()}


def _decode_dividend_allowed_categories(raw: Optional[str]) -> List[str]:
    if not raw or not str(raw).strip():
        return ["dividends", "other"]
    try:
        data = json.loads(raw)
    except (TypeError, ValueError, json.JSONDecodeError):
        return ["dividends", "other"]
    if not isinstance(data, list):
        return ["dividends", "other"]
    valid = _visible_dividend_category_slugs()
    out: List[str] = []
    seen = set()
    for item in data:
        slug = str(item).strip()
        if slug and slug in valid and slug not in seen:
            seen.add(slug)
            out.append(slug)
    return out or ["dividends", "other"]


def _transfer_telegram_chat_id(
    db: Session,
    target_user: User,
    chat_id: Optional[int],
) -> Optional[str]:
    """Передаёт chat_id целевому пользователю, снимая его с любой другой учётки."""
    if chat_id is None:
        return None
    moved_username: Optional[str] = None
    q = db.query(User).filter(User.telegram_chat_id == int(chat_id))
    if target_user.id is not None:
        q = q.filter(User.id != target_user.id)
    holders = q.all()
    for holder in holders:
        if moved_username is None and holder.telegram_username:
            moved_username = holder.telegram_username
        holder.telegram_chat_id = None
        holder.telegram_username = None
    return moved_username


@router.get("", response_model=List[UserAdminOut])
def list_users(db: Session = Depends(get_db), _=Depends(require_admin)):
    return (
        db.query(User)
        .filter(User.is_active == True, User.company_slug == get_request_company())
        .order_by(User.name)
        .all()
    )


@router.get("/managers-for-select", response_model=List[UserOut])
def managers_for_select(db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    """Список менеджеров для фильтров и форм: админ — все; администрация — только из списка; менеджер — себя."""
    if current_user.role == "admin":
        return (
            db.query(User)
            .filter(
                User.role == "manager",
                User.is_active == True,
                User.company_slug == get_request_company(),
            )
            .order_by(User.name)
            .all()
        )
    if current_user.role == "administration":
        from app.core.access import parse_visible_manager_ids
        mids = parse_visible_manager_ids(current_user)
        if not mids:
            return []
        return (
            db.query(User)
            .filter(
                User.id.in_(mids),
                User.role == "manager",
                User.is_active == True,
                User.company_slug == get_request_company(),
            )
            .order_by(User.name)
            .all()
        )
    if current_user.role == "manager":
        return [current_user] if current_user.is_active else []
    return []


def _guard_company_fields(data, current: User) -> None:
    """Доступ к другим компаниям выдаёт только главный админ: у остальных админов эти поля игнорируются."""
    if current.is_main_admin:
        return
    for f in ("multi_company_access", "admin_accessible_company_slugs"):
        data.model_fields_set.discard(f)


class CompanyAccessBody(BaseModel):
    slugs: List[str]


@router.put("/{user_id}/company-access", response_model=UserAdminOut)
def set_company_access(user_id: int, body: CompanyAccessBody, db: Session = Depends(get_db), current: User = Depends(require_admin)):
    """Главный админ открывает пользователю другие компании. В каждой создаётся зеркальная учётная запись."""
    if not current.is_main_admin:
        raise HTTPException(status_code=403, detail="Доступ к другим компаниям выдаёт только главный админ")
    user = db.query(User).filter(User.id == user_id, User.company_slug == get_request_company()).first()
    if not user:
        raise HTTPException(status_code=404, detail="User not found")
    if user.role == "admin":
        raise HTTPException(status_code=400, detail="Для админа доступ к организациям задаётся в карточке (переключатель организаций)")
    if user.linked_from_company:
        raise HTTPException(status_code=400, detail=f"Это зеркальная учётная запись — доступ меняется в «домашней» компании ({user.linked_from_company})")
    try:
        new = ca.normalize_granted(body.slugs, user.company_slug)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    previous = ca.parse_slugs(user.granted_company_slugs)
    user.granted_company_slugs = json.dumps(new) if new else None
    db.commit()
    ca.sync_company_group(user, previous)
    db.refresh(user)
    return user


@router.post("", response_model=UserAdminOut)
def create_user(data: UserCreate, db: Session = Depends(get_db), current: User = Depends(require_admin)):
    _guard_company_fields(data, current)
    email_norm = normalize_email(str(data.email))
    if (
        db.query(User)
        .filter(
            func.lower(User.email) == email_norm,
            User.company_slug == get_request_company(),
        )
        .first()
    ):
        raise HTTPException(status_code=400, detail="Email уже зарегистрирован")
    plain = (data.password or "").strip()
    if len(plain) < 4:
        raise HTTPException(status_code=400, detail="Пароль: минимум 4 символа")
    if data.role not in ("admin", "manager", "mop", "accountant", "financier", "administration", "employee"):
        raise HTTPException(status_code=400, detail="Недопустимая роль")
    vm_json = None
    if data.role == "administration":
        has_sales_access = bool(getattr(data, "can_view_sales", False))
        needs_manager_scope = bool(
            getattr(data, "can_view_subscriptions", False)
            or getattr(data, "can_view_accesses", False)
            or getattr(data, "can_enter_cash_flow", False)
        )
        vm_json = json.dumps(
            _validate_visible_manager_ids(
                db,
                getattr(data, "visible_manager_ids", None),
                require_any=(not has_sales_access or needs_manager_scope),
            )
        )
    admin_notify_json = None
    admin_access_json = None
    if data.role == "admin":
        admin_notify_json = json.dumps(_validate_notify_manager_ids(db, getattr(data, "admin_telegram_notify_manager_ids", None) or []))
        home = get_request_company()
        create_unset = data.model_dump(exclude_unset=True)
        raw_slugs = getattr(data, "admin_accessible_company_slugs", None)
        if "admin_accessible_company_slugs" not in create_unset:
            admin_access_json = _encode_admin_accessible_company_slugs([home], home)
        elif raw_slugs is None:
            admin_access_json = None
        else:
            admin_access_json = _encode_admin_accessible_company_slugs(raw_slugs, home)
    pd = None
    if data.role == "employee" and getattr(data, "payment_details", None):
        pd = str(data.payment_details).strip() or None
    mca = bool(getattr(data, "multi_company_access", False)) if data.role == "employee" else False
    ad_budget = bool(getattr(data, "is_ad_budget_employee", False)) if data.role == "employee" else False
    team_expense_enabled = bool(getattr(data, "team_expense_control_enabled", False)) if data.role in _TEAM_EXPENSE_ROLES else False
    team_expense_visible_json = None
    if data.role in _TEAM_EXPENSE_ROLES:
        team_expense_visible_json = json.dumps(
            _validate_team_expense_visible_user_ids(db, getattr(data, "team_expense_visible_user_ids", None))
        )
    mop_pct = None
    if data.role == "mop":
        raw_pct = getattr(data, "mop_default_commission_percent", None)
        mop_pct = _validate_mop_commission_percent(raw_pct) if raw_pct is not None else Decimal("10")
    user = User(
        company_slug=get_request_company(),
        name=data.name,
        email=email_norm,
        role=data.role,
        telegram_id=data.telegram_id,
        telegram_chat_id=data.telegram_chat_id,
        telegram_username=data.telegram_username,
        is_active=data.is_active,
        web_access=data.web_access,
        can_view_subscriptions=bool(getattr(data, "can_view_subscriptions", False)) if data.role == "administration" else False,
        can_view_accesses=bool(getattr(data, "can_view_accesses", False)) if data.role == "administration" else False,
        can_enter_cash_flow=bool(getattr(data, "can_enter_cash_flow", False)) if data.role == "administration" else False,
        can_view_sales=bool(getattr(data, "can_view_sales", False)) if data.role in ("manager", "administration") else False,
        can_view_crm=bool(getattr(data, "can_view_crm", False)) if data.role in ("manager", "administration", "mop") else False,
        is_sales_rop=bool(getattr(data, "is_sales_rop", False)) if data.role in ("manager", "administration", "mop") else False,
        mop_default_commission_percent=mop_pct,
        can_view_finance_ceo=bool(getattr(data, "can_view_finance_ceo", False)) if data.role == "accountant" else False,
        can_view_finance_pl=bool(getattr(data, "can_view_finance_pl", False)) if data.role == "accountant" else False,
        can_view_finance_cashflow=bool(getattr(data, "can_view_finance_cashflow", False)) if data.role == "accountant" else False,
        can_view_finance_projects_cost=bool(getattr(data, "can_view_finance_projects_cost", False)) if data.role == "accountant" else False,
        can_view_finance_received_payments=bool(getattr(data, "can_view_finance_received_payments", False)) if data.role == "accountant" else False,
        can_view_finance_expenses=bool(getattr(data, "can_view_finance_expenses", False)) if data.role == "accountant" else False,
        can_view_finance_lending=bool(getattr(data, "can_view_finance_lending", False)) if data.role == "accountant" else False,
        see_all_partners=data.see_all_partners if data.role == "manager" else False,
        visible_manager_ids=vm_json,
        payment_details=pd,
        multi_company_access=mca,
        is_ad_budget_employee=ad_budget,
        team_expense_control_enabled=team_expense_enabled,
        team_expense_visible_user_ids=team_expense_visible_json,
        admin_telegram_notify_all=bool(getattr(data, "admin_telegram_notify_all", False)) if data.role == "admin" else False,
        admin_telegram_notify_manager_ids=admin_notify_json if data.role == "admin" else None,
        admin_accessible_company_slugs=admin_access_json if data.role == "admin" else None,
        hashed_password=get_password_hash(plain),
        admin_stored_password=plain,
    )
    moved_username = _transfer_telegram_chat_id(db, user, data.telegram_chat_id)
    user.telegram_chat_id = int(data.telegram_chat_id) if data.telegram_chat_id is not None else None
    user.telegram_username = _normalize_telegram_username(data.telegram_username) or moved_username
    db.add(user)
    db.commit()
    db.refresh(user)
    from app.services.feed_events import emit_user_created
    emit_user_created(user.id, user.name, user.email)
    return user


def _validate_mop_commission_percent(val: Optional[Decimal]) -> Optional[Decimal]:
    if val is None:
        return None
    v = Decimal(str(val)).quantize(Decimal("0.01"))
    if v < 1 or v > 20:
        raise HTTPException(status_code=400, detail="% комиссии МОП: от 1 до 20")
    return v


def _sync_mop_commission_defaults(user: User, data: UserUpdate) -> None:
    if user.role != "mop":
        user.mop_default_commission_percent = None
        return
    patch = data.model_dump(exclude_unset=True)
    if "mop_default_commission_percent" in patch:
        raw = patch.get("mop_default_commission_percent")
        user.mop_default_commission_percent = (
            _validate_mop_commission_percent(raw) if raw is not None else Decimal("10")
        )
    elif user.mop_default_commission_percent is None:
        user.mop_default_commission_percent = Decimal("10")


def _apply_update(user: User, data: UserUpdate):
    for field, value in data.model_dump(exclude_unset=True).items():
        if field == "visible_manager_ids":
            continue
        if field == "admin_telegram_notify_manager_ids":
            continue
        if field == "admin_accessible_company_slugs":
            continue
        if field == "team_expense_visible_user_ids":
            continue
        if field == "admin_telegram_notify_all":
            continue
        if field == "can_enter_cash_flow":
            continue
        if field == "can_view_sales":
            continue
        if field == "can_view_crm":
            continue
        if field == "is_sales_rop":
            continue
        if field == "mop_default_commission_percent":
            continue
        if field in _ACCOUNTANT_FINANCE_FIELDS:
            continue
        if field in ("telegram_chat_id", "telegram_username"):
            continue
        if field == "password":
            pv = (value or "").strip()
            if not pv:
                continue
            if len(pv) < 4:
                raise HTTPException(status_code=400, detail="Пароль: минимум 4 символа")
            setattr(user, "hashed_password", get_password_hash(pv))
            user.admin_stored_password = pv
        elif field == "email" and value is not None:
            setattr(user, "email", normalize_email(str(value)))
        elif field == "payment_details":
            nv = None if value is None else (str(value).strip() or None)
            ov = (user.payment_details or "").strip() or None
            user.payment_details = nv
            if user.role == "employee" and nv != ov:
                user.payment_details_updated_at = datetime.now(timezone.utc)
        elif field == "multi_company_access":
            if user.role == "employee":
                user.multi_company_access = bool(value)
        elif field == "is_ad_budget_employee":
            if user.role == "employee":
                user.is_ad_budget_employee = bool(value)
        elif field == "team_expense_control_enabled":
            if user.role in _TEAM_EXPENSE_ROLES:
                user.team_expense_control_enabled = bool(value)
        else:
            setattr(user, field, value)


def _sync_telegram_binding(user: User, data: UserUpdate, db: Session) -> None:
    patch = data.model_dump(exclude_unset=True)
    has_chat = "telegram_chat_id" in patch
    has_username = "telegram_username" in patch
    if not has_chat and not has_username:
        return

    moved_username: Optional[str] = None
    if has_chat:
        chat_id = patch.get("telegram_chat_id")
        if chat_id is None:
            user.telegram_chat_id = None
        else:
            moved_username = _transfer_telegram_chat_id(db, user, int(chat_id))
            user.telegram_chat_id = int(chat_id)

    if has_username:
        user.telegram_username = _normalize_telegram_username(patch.get("telegram_username"))
    elif moved_username and not user.telegram_username:
        user.telegram_username = moved_username


def _sync_visible_managers_after_user_update(db: Session, user: User, data: UserUpdate) -> None:
    from app.core.access import parse_visible_manager_ids

    if data.role is not None and data.role != "administration":
        user.visible_manager_ids = None
        user.can_view_subscriptions = False
        user.can_view_accesses = False
        user.can_enter_cash_flow = False
    if data.visible_manager_ids is not None:
        if user.role != "administration":
            raise HTTPException(status_code=400, detail="Список менеджеров задаётся только для роли «Администрация»")
        require_any = (
            not bool(getattr(user, "can_view_sales", False))
            or bool(getattr(user, "can_view_subscriptions", False))
            or bool(getattr(user, "can_view_accesses", False))
            or bool(getattr(user, "can_enter_cash_flow", False))
            or bool(data.can_enter_cash_flow)
        )
        user.visible_manager_ids = json.dumps(_validate_visible_manager_ids(db, data.visible_manager_ids, require_any=require_any))
    administration_requires_manager_scope = (
        user.role == "administration"
        and (
            not bool(getattr(user, "can_view_sales", False))
            or bool(getattr(user, "can_view_subscriptions", False))
            or bool(getattr(user, "can_view_accesses", False))
            or bool(getattr(user, "can_enter_cash_flow", False))
            or bool(data.can_enter_cash_flow)
        )
    )
    if administration_requires_manager_scope and not parse_visible_manager_ids(user):
        raise HTTPException(status_code=400, detail="Укажите хотя бы одного менеджера для роли «Администрация»")
    if user.role != "administration":
        user.can_view_subscriptions = False
        user.can_view_accesses = False
        user.can_enter_cash_flow = False
    if data.role is not None and data.role != "employee":
        user.payment_details = None
        user.multi_company_access = False
        user.is_ad_budget_employee = False
    if data.role is not None and data.role not in _TEAM_EXPENSE_ROLES:
        user.team_expense_control_enabled = False
        user.team_expense_visible_user_ids = None
    if user.role in _TEAM_EXPENSE_ROLES and data.team_expense_visible_user_ids is not None:
        user.team_expense_visible_user_ids = json.dumps(
            _validate_team_expense_visible_user_ids(db, data.team_expense_visible_user_ids)
        )
    if data.role is not None and data.role != "admin":
        user.admin_accessible_company_slugs = None


def _sync_administration_cash_flow_input(db: Session, user: User, data: UserUpdate) -> None:
    if user.role != "administration":
        user.can_enter_cash_flow = False
        return
    if data.can_enter_cash_flow is not None:
        user.can_enter_cash_flow = bool(data.can_enter_cash_flow)


def _check_email_change_tenant_unique(db: Session, user: User, data: UserUpdate) -> None:
    em = getattr(data, "email", None)
    if em is None:
        return
    ne = normalize_email(str(em))
    if ne == user.email:
        return
    if (
        db.query(User)
        .filter(
            func.lower(User.email) == ne,
            User.id != user.id,
            User.company_slug == get_request_company(),
        )
        .first()
    ):
        raise HTTPException(status_code=400, detail="Email уже зарегистрирован")


def _sync_mirrors(user: User) -> None:
    """Пароль, роль, статус и права «домашней» учётки копируются в зеркала других компаний."""
    if user.role == "admin" or user.linked_from_company or not user.granted_company_slugs:
        return
    try:
        ca.sync_company_group(user)
    except Exception:  # зеркала не должны ломать сохранение основной карточки
        import logging
        logging.getLogger(__name__).exception("Не удалось обновить зеркальные учётные записи")


def _sync_admin_company_access(db: Session, user: User, data: UserUpdate, previous_role: Optional[str]) -> None:
    """Только admin: ограничение переключателя организаций; NULL = все (как раньше)."""
    unset = data.model_dump(exclude_unset=True)
    if user.role != "admin":
        user.admin_accessible_company_slugs = None
        return
    home = user.company_slug
    if "admin_accessible_company_slugs" in unset:
        raw = unset.get("admin_accessible_company_slugs")
        if raw is None:
            user.admin_accessible_company_slugs = None
        elif not isinstance(raw, list):
            raise HTTPException(status_code=400, detail="admin_accessible_company_slugs: ожидается список slug")
        else:
            user.admin_accessible_company_slugs = _encode_admin_accessible_company_slugs(raw, home)
        return
    if unset.get("role") == "admin" and previous_role != "admin":
        user.admin_accessible_company_slugs = _encode_admin_accessible_company_slugs([home], home)


def _sync_admin_telegram_prefs(db: Session, user: User, data: UserUpdate) -> None:
    if user.role != "admin":
        user.admin_telegram_notify_all = False
        user.admin_telegram_notify_manager_ids = None
        return
    if data.admin_telegram_notify_all is not None:
        user.admin_telegram_notify_all = bool(data.admin_telegram_notify_all)
    if data.admin_telegram_notify_manager_ids is not None:
        user.admin_telegram_notify_manager_ids = json.dumps(_validate_notify_manager_ids(db, data.admin_telegram_notify_manager_ids))


def _sync_sales_access(user: User, data: UserUpdate) -> None:
    if user.role not in ("manager", "administration"):
        user.can_view_sales = False
    elif data.can_view_sales is not None:
        user.can_view_sales = bool(data.can_view_sales)

    if user.role not in ("manager", "administration", "mop"):
        user.can_view_crm = False
        user.is_sales_rop = False
    else:
        if data.can_view_crm is not None:
            user.can_view_crm = bool(data.can_view_crm)
        if data.is_sales_rop is not None:
            user.is_sales_rop = bool(data.is_sales_rop)
        if user.is_sales_rop and not user.can_view_crm and user.role != "mop":
            user.can_view_crm = True


def _sync_accountant_finance_access(user: User, data: UserUpdate) -> None:
    if user.role != "accountant":
        for field in _ACCOUNTANT_FINANCE_FIELDS:
            setattr(user, field, False)
        return
    patch = data.model_dump(exclude_unset=True)
    for field in _ACCOUNTANT_FINANCE_FIELDS:
        if field in patch:
            setattr(user, field, bool(patch.get(field)))


@router.put("/{user_id}", response_model=UserAdminOut)
def update_user(user_id: int, data: UserUpdate, db: Session = Depends(get_db), current: User = Depends(require_admin)):
    _guard_company_fields(data, current)
    user = db.query(User).filter(User.id == user_id, User.company_slug == get_request_company()).first()
    if not user:
        raise HTTPException(status_code=404, detail="User not found")
    previous_role = user.role
    _check_email_change_tenant_unique(db, user, data)
    _apply_update(user, data)
    _sync_telegram_binding(user, data, db)
    _sync_sales_access(user, data)
    _sync_mop_commission_defaults(user, data)
    _sync_accountant_finance_access(user, data)
    _sync_visible_managers_after_user_update(db, user, data)
    _sync_administration_cash_flow_input(db, user, data)
    _sync_admin_company_access(db, user, data, previous_role)
    _sync_admin_telegram_prefs(db, user, data)
    db.commit()
    db.refresh(user)
    _sync_mirrors(user)
    return user


@router.patch("/{user_id}", response_model=UserAdminOut)
def patch_user(user_id: int, data: UserUpdate, db: Session = Depends(get_db), current: User = Depends(require_admin)):
    _guard_company_fields(data, current)
    user = db.query(User).filter(User.id == user_id, User.company_slug == get_request_company()).first()
    if not user:
        raise HTTPException(status_code=404, detail="User not found")
    previous_role = user.role
    _check_email_change_tenant_unique(db, user, data)
    _apply_update(user, data)
    _sync_telegram_binding(user, data, db)
    _sync_sales_access(user, data)
    _sync_mop_commission_defaults(user, data)
    _sync_accountant_finance_access(user, data)
    _sync_visible_managers_after_user_update(db, user, data)
    _sync_administration_cash_flow_input(db, user, data)
    _sync_admin_company_access(db, user, data, previous_role)
    _sync_admin_telegram_prefs(db, user, data)
    db.commit()
    db.refresh(user)
    _sync_mirrors(user)
    return user


@router.get("/{user_id}/assigned-partners")
def get_assigned_partners(user_id: int, db: Session = Depends(get_db), _=Depends(require_admin)):
    user = db.query(User).filter(User.id == user_id, User.company_slug == get_request_company()).first()
    if not user or user.role != "manager":
        raise HTTPException(status_code=400, detail="Только для менеджеров")
    ids = (
        db.query(Partner.id)
        .filter(
            Partner.manager_id == user_id,
            Partner.is_deleted == False,
            Partner.trashed_at.is_(None),
            Partner.company_slug == get_request_company(),
        )
        .all()
    )
    return {"partner_ids": [r[0] for r in ids]}


@router.put("/{user_id}/assigned-partners")
def set_assigned_partners(
    user_id: int,
    body: AssignedPartnersBody,
    db: Session = Depends(get_db),
    _=Depends(require_admin),
):
    user = db.query(User).filter(User.id == user_id, User.company_slug == get_request_company()).first()
    if not user or user.role != "manager":
        raise HTTPException(status_code=400, detail="Только для менеджеров")
    db.query(Partner).filter(
        Partner.manager_id == user_id,
        Partner.company_slug == get_request_company(),
    ).update(
        {Partner.manager_id: None}, synchronize_session=False
    )
    for pid in body.partner_ids:
        p = (
            db.query(Partner)
            .filter(
                Partner.id == pid,
                Partner.is_deleted == False,
                Partner.trashed_at.is_(None),
                Partner.company_slug == get_request_company(),
            )
            .first()
        )
        if p:
            p.manager_id = user_id
    db.commit()
    return {"ok": True, "partner_ids": body.partner_ids}


@router.delete("/{user_id}")
def delete_user(user_id: int, db: Session = Depends(get_db), _=Depends(require_admin)):
    user = db.query(User).filter(User.id == user_id, User.company_slug == get_request_company()).first()
    if not user:
        raise HTTPException(status_code=404, detail="User not found")
    user.is_active = False
    db.commit()
    _sync_mirrors(user)
    return {"ok": True}


# ── Internal endpoints for bot (no auth required, internal network only) ──────

@router.get("/internal/by-chat/{chat_id}")
def get_user_by_chat(chat_id: int, db: Session = Depends(get_db)):
    user = (
        db.query(User)
        .filter(
            User.telegram_chat_id == chat_id,
            User.is_active == True,
            User.company_slug == get_request_company(),
        )
        .first()
    )
    if not user:
        raise HTTPException(status_code=404, detail="User not found")
    return {
        "id": user.id,
        "name": user.name,
        "role": user.role,
        "telegram_chat_id": user.telegram_chat_id,
        "team_expense_control_enabled": bool(getattr(user, "team_expense_control_enabled", False)),
    }


@router.get("/internal/telegram-dividend-settings/{chat_id}")
def get_internal_telegram_dividend_settings(
    chat_id: int,
    db: Session = Depends(get_db),
    _auth: bool = Depends(_verify_internal_secret),
):
    user = (
        db.query(User)
        .filter(
            User.telegram_chat_id == chat_id,
            User.is_active == True,
            User.company_slug == get_request_company(),
        )
        .first()
    )
    if not user:
        raise HTTPException(status_code=404, detail="User not found")
    if user.role != "admin":
        raise HTTPException(status_code=403, detail="Команда /d доступна только администратору")
    allowed = _decode_dividend_allowed_categories(user.telegram_dividend_allowed_categories)
    default_category = (user.telegram_dividend_default_category or "").strip() or "dividends"
    if default_category not in allowed:
        default_category = allowed[0]
    visible = _visible_dividend_categories()
    return {
        "available_categories": visible,
        "allowed_categories": [x for x in visible if x["slug"] in allowed],
        "default_category": default_category,
    }


@router.get("/internal/managers")
def get_managers(db: Session = Depends(get_db)):
    managers = db.query(User).filter(
        User.role.in_(["manager", "admin"]),
        User.is_active == True,
        User.telegram_chat_id.isnot(None),
        User.company_slug == get_request_company(),
    ).all()
    return [{"id": u.id, "name": u.name, "telegram_chat_id": u.telegram_chat_id} for u in managers]


@router.get("/internal/telegram-chat-by-user/{user_id}")
def internal_telegram_chat_by_user(user_id: int, db: Session = Depends(get_db)):
    """Для бота: chat id пользователя с привязанным Telegram (менеджер/админ)."""
    u = db.query(User).filter(
        User.id == user_id,
        User.is_active == True,
        User.telegram_chat_id.isnot(None),
        User.company_slug == get_request_company(),
    ).first()
    if not u:
        raise HTTPException(status_code=404, detail="User or telegram not linked")
    return {"telegram_chat_id": int(u.telegram_chat_id), "name": u.name}


@router.get("/internal/telegram-cc-chats")
def internal_telegram_cc_chats(
    route_manager_id: Optional[int] = None,
    db: Session = Depends(get_db),
):
    """Для бота: chat_id получателей копий переписки менеджер–бухгалтерия (админ по настройкам + администрация)."""
    from app.services.telegram_cc import collect_telegram_cc_chat_ids

    return {"chat_ids": collect_telegram_cc_chat_ids(db, route_manager_id)}


@router.get("/internal/accountants")
def internal_accountants(db: Session = Depends(get_db)):
    """Активные бухгалтеры с Telegram — для пересылки сообщений из бота."""
    rows = (
        db.query(User)
        .filter(
            User.role == "accountant",
            User.is_active == True,
            User.telegram_chat_id.isnot(None),
            User.company_slug == get_request_company(),
        )
        .order_by(User.id.asc())
        .all()
    )
    return [
        {"id": u.id, "name": u.name, "telegram_chat_id": int(u.telegram_chat_id)}
        for u in rows
    ]


@router.get("/internal/administration")
def internal_administration(db: Session = Depends(get_db)):
    """Активные пользователи role=administration с Telegram — получатели команд /pay из бота."""
    rows = (
        db.query(User)
        .filter(
            User.role == "administration",
            User.is_active == True,
            User.telegram_chat_id.isnot(None),
            User.company_slug == get_request_company(),
        )
        .order_by(User.id.asc())
        .all()
    )
    return [
        {"id": u.id, "name": u.name, "telegram_chat_id": int(u.telegram_chat_id)}
        for u in rows
    ]


@router.get("/internal/administration-status")
def internal_administration_status(db: Session = Depends(get_db)):
    """Для диагностики бота: все активные administration текущей компании, даже без Chat ID."""
    rows = (
        db.query(User)
        .filter(
            User.role == "administration",
            User.is_active == True,
            User.company_slug == get_request_company(),
        )
        .order_by(User.id.asc())
        .all()
    )
    return [
        {
            "id": u.id,
            "name": u.name,
            "telegram_chat_id": int(u.telegram_chat_id) if u.telegram_chat_id is not None else None,
            "telegram_username": u.telegram_username,
            "has_telegram_chat": bool(u.telegram_chat_id),
        }
        for u in rows
    ]


@router.get("/internal/team-expense-meta/{chat_id}")
def internal_team_expense_meta(
    chat_id: int,
    db: Session = Depends(get_db),
    _auth: bool = Depends(_verify_internal_secret),
):
    """Для бота /ex: проверка доступа, категории ДДС и список проектов для привязки."""
    user = (
        db.query(User)
        .filter(
            User.telegram_chat_id == chat_id,
            User.is_active == True,
            User.company_slug == get_request_company(),
        )
        .first()
    )
    if not user:
        raise HTTPException(status_code=404, detail="User not found")
    if user.role != "admin" and (user.role not in _TEAM_EXPENSE_ROLES or not bool(getattr(user, "team_expense_control_enabled", False))):
        raise HTTPException(status_code=403, detail="Для вас не включён контроль расходов команды")
    projects_q = db.query(Payment).filter(Payment.is_archived == False)
    if user.role == "manager":
        projects_q = filter_payments_query(projects_q, db, user)
    else:
        projects_q = projects_q.filter(
            Payment.trashed_at.is_(None),
            Payment.company_slug == get_request_company(),
        )
    projects = projects_q.order_by(Payment.description.asc(), Payment.id.desc()).limit(30).all()
    return {
        "user": {"id": user.id, "name": user.name, "role": user.role},
        "expense_categories": expense_categories_for_api(),
        "pc_cost_categories": pc_cost_categories_for_api(),
        "projects": [
            {"id": p.id, "label": (p.description or "").strip() or f"Проект #{p.id}"}
            for p in projects
        ],
    }


@router.post("/internal/team-expense")
def internal_team_expense(
    body: InternalTeamExpenseIn,
    db: Session = Depends(get_db),
    _auth: bool = Depends(_verify_internal_secret),
):
    """Для бота /ex: расход сотрудника в общий ДДС с фиксацией автора и опциональной привязкой к проекту."""
    user = (
        db.query(User)
        .filter(
            User.telegram_chat_id == body.chat_id,
            User.is_active == True,
            User.company_slug == get_request_company(),
        )
        .first()
    )
    if not user:
        raise HTTPException(status_code=404, detail="User not found")
    if user.role != "admin" and (user.role not in _TEAM_EXPENSE_ROLES or not bool(getattr(user, "team_expense_control_enabled", False))):
        raise HTTPException(status_code=403, detail="Для вас не включён контроль расходов команды")

    chosen_category = (body.flow_category or "").strip().lower()
    if chosen_category not in EXPENSE_CATEGORY_LABELS:
        raise HTTPException(status_code=400, detail="Категория расхода не найдена")

    pay_id = body.payment_id
    cost_cat: Optional[str] = None
    project_label = None
    try:
        pay_id, cost_cat = validate_pc_cost_allocation(pay_id, body.cost_category)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    if pay_id is not None:
        p = (
            db.query(Payment)
            .filter(
                Payment.id == pay_id,
                Payment.company_slug == get_request_company(),
                Payment.is_archived == False,
                Payment.trashed_at.is_(None),
            )
            .first()
        )
        if not p:
            raise HTTPException(status_code=404, detail="Проект не найден")
        if user.role == "manager":
            assert_payment_access(db, user, p)
        project_label = (p.description or "").strip() or f"Проект #{p.id}"

    entry_date = body.entry_date or datetime.now(timezone.utc).date()
    period_month = f"{entry_date.year:04d}-{entry_date.month:02d}"
    category_label = EXPENSE_CATEGORY_LABELS.get(chosen_category, chosen_category)
    raw_note = (body.note or "").strip()
    note = f"Добавлено из Telegram командой /ex пользователем {user.name}"
    if project_label:
        note += f". Проект: {project_label}"
    if raw_note:
        note += f". {raw_note}"

    row = CashFlowEntry(
        company_slug=get_request_company(),
        period_month=period_month,
        entry_date=entry_date,
        direction="expense",
        label=f"{category_label} (/ex)",
        amount_uzs=body.amount_uzs,
        amount_usd=body.amount_usd,
        apply_fx_to_uzs=False,
        payment_method=body.payment_method,
        flow_category=chosen_category,
        recipient=user.name,
        payment_id=pay_id,
        cost_category=cost_cat,
        created_by_user_id=user.id,
        notes=note,
        template_line_id=None,
    )
    db.add(row)
    db.commit()
    db.refresh(row)
    notify_rows = (
        db.query(User)
        .filter(
            User.is_active == True,
            User.telegram_chat_id.isnot(None),
            User.company_slug == get_request_company(),
        )
        .all()
    )
    notification_chat_ids = []
    for receiver in notify_rows:
        if receiver.id == user.id or receiver.role not in _TEAM_EXPENSE_ROLES:
            continue
        try:
            visible_ids = [int(x) for x in json.loads(receiver.team_expense_visible_user_ids or "[]")]
        except Exception:
            visible_ids = []
        if user.id in visible_ids:
            notification_chat_ids.append(int(receiver.telegram_chat_id))
    return {
        "ok": True,
        "entry_id": row.id,
        "author_name": user.name,
        "period_month": row.period_month,
        "entry_date": str(row.entry_date) if row.entry_date else None,
        "label": row.label,
        "flow_category": chosen_category,
        "flow_category_label": category_label,
        "payment_id": row.payment_id,
        "project_label": project_label,
        "cost_category": cost_cat,
        "cost_category_label": PC_COST_CATEGORY_LABELS.get(cost_cat, cost_cat) if cost_cat else None,
        "notification_chat_ids": notification_chat_ids,
    }


@router.post("/internal/telegram-dividend")
def internal_telegram_dividend(
    body: InternalTelegramDividendIn,
    db: Session = Depends(get_db),
    _auth: bool = Depends(_verify_internal_secret),
):
    """Для бота: фиксирует изъятие прибыли через команду /d как расход в ДДС."""
    user = (
        db.query(User)
        .filter(
            User.telegram_chat_id == body.chat_id,
            User.is_active == True,
            User.company_slug == get_request_company(),
        )
        .first()
    )
    if not user:
        raise HTTPException(status_code=404, detail="User not found")
    if user.role != "admin":
        raise HTTPException(status_code=403, detail="Команда /d доступна только администратору")

    chosen_category = (body.flow_category or "").strip() or (user.telegram_dividend_default_category or "").strip() or "dividends"
    if chosen_category not in _visible_dividend_category_slugs():
        raise HTTPException(status_code=400, detail="Категория /d не найдена")
    category_label = EXPENSE_CATEGORY_LABELS.get(chosen_category, chosen_category)

    entry_date = body.entry_date or datetime.now(timezone.utc).date()
    period_month = f"{entry_date.year:04d}-{entry_date.month:02d}"
    note = (body.note or "").strip()
    note_prefix = "Добавлено из Telegram командой /d"
    if note:
        note = f"{note_prefix}. {note}"
    else:
        note = note_prefix

    row = CashFlowEntry(
        company_slug=get_request_company(),
        period_month=period_month,
        entry_date=entry_date,
        direction="expense",
        label="Изъятие прибыли (/d)" if chosen_category == "dividends" else f"{category_label} (/d)",
        amount_uzs=body.amount_uzs,
        amount_usd=body.amount_usd,
        apply_fx_to_uzs=False,
        payment_method=body.payment_method,
        flow_category=chosen_category,
        recipient=user.name,
        payment_id=None,
        notes=note,
        template_line_id=None,
    )
    db.add(row)
    db.commit()
    db.refresh(row)
    return {
        "ok": True,
        "entry_id": row.id,
        "period_month": row.period_month,
        "entry_date": str(row.entry_date) if row.entry_date else None,
        "label": row.label,
        "flow_category": row.flow_category,
        "flow_category_label": category_label,
        "amount_uzs": str(row.amount_uzs),
        "amount_usd": str(row.amount_usd),
    }

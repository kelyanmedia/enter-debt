"""Договор файлом → ИИ читает → черновик (партнёр, проект, график оплат) → подтверждение. Работает во всех компаниях."""
from __future__ import annotations

import calendar
import json
import logging
import re
import threading
import uuid
from datetime import date, datetime, timezone
from decimal import Decimal
from pathlib import Path
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, File, HTTPException, UploadFile
from pydantic import BaseModel
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.api.routes.company_settings import get_claude_api_key, get_claude_model
from app.core import contract_ai
from app.core.access import assert_partner_access
from app.core.event_ai import EventAIError
from app.core.security import require_payment_write
from app.core.whiteway_import import norm_name
from app.db.database import get_db, get_request_company, iter_registered_company_slugs, open_session_for_company, set_company_context
from app.models.contract_intake import ContractIntake
from app.models.partner import Partner
from app.models.payment import NotificationLog, Payment, PaymentMonth
from app.models.user import User
from app.services.vat import gross_amount_from_net

log = logging.getLogger(__name__)
router = APIRouter(prefix="/api/contract-intake", tags=["contract-intake"])
UPLOAD_DIR = Path(__file__).resolve().parent.parent.parent.parent / "uploads" / "contract_intake"

CATEGORY_LABELS = {
    "smm": "SMM", "target": "Таргет", "personal_brand": "Личный бренд", "content": "Контент", "web": "Web", "seo": "SEO", "ppc": "PPC",
    "mobile_app": "Моб. приложение", "tech_support": "Тех. сопр.", "events": "Ивенты", "hosting_domain": "Хостинг/домен",
    "influence": "Influence", "ugc": "UGC", "media_pr": "СМИ", "outdoor": "Наружная реклама",
}
MONTHS_RU = ["Январь", "Февраль", "Март", "Апрель", "Май", "Июнь", "Июль", "Август", "Сентябрь", "Октябрь", "Ноябрь", "Декабрь"]
_MONTH_RE = re.compile(r"^(20\d\d)-(0[1-9]|1[0-2])$")
_LEGAL = re.compile(r"\b(ооо|ooo|мчж|mchj|ип|ип\.|чп|ао|сп|ооо\.|llc|ltd|xk|хк|yatt|ятт|jsc|ок|qk)\b", re.I)


def _loads(raw: Optional[str], default: Any) -> Any:
    try:
        return json.loads(raw) if raw else default
    except (TypeError, ValueError):
        return default


def _num(v: Any) -> float:
    try:
        return float(str(v).replace(" ", "").replace(",", ".")) if v not in (None, "") else 0.0
    except ValueError:
        return 0.0


def _slug() -> str:
    return get_request_company()


def _short_name(name: str) -> str:
    """«ООО «TH GROUP MANAGEMENT»» → «TH GROUP MANAGEMENT»: так партнёры называются в списке."""
    s = re.sub(r"[«»\"“”'`]", " ", name or "")
    s = _LEGAL.sub(" ", s)
    return re.sub(r"\s+", " ", s).strip() or (name or "").strip()


def _as_date(v: Any) -> Optional[date]:
    try:
        return date.fromisoformat(str(v)[:10]) if v else None
    except ValueError:
        return None


def _month_label(m: str) -> str:
    mm = _MONTH_RE.match(m or "")
    return f"{MONTHS_RU[int(mm.group(2)) - 1]} {mm.group(1)}" if mm else ""


def _next_month(m: str) -> str:
    y, mo = int(m[:4]), int(m[5:7])
    return f"{y + (mo == 12)}-{(mo % 12) + 1:02d}"


def _partners(db: Session, slug: str) -> List[Partner]:
    return (
        db.query(Partner)
        .filter(Partner.company_slug == slug, Partner.is_deleted == False, Partner.trashed_at.is_(None))  # noqa: E712
        .order_by(Partner.name).all()
    )


def _find_partner(db: Session, slug: str, name: str, inn: str = "") -> Optional[Partner]:
    key = norm_name(_short_name(name))
    inn = re.sub(r"\D", "", inn or "")
    for p in _partners(db, slug):
        if key and norm_name(_short_name(p.name)) == key:
            return p
        if len(inn) >= 9 and inn in re.sub(r"[^\d ]", " ", p.comment or "").split():
            return p
    return None


# ---------- Предложение ----------

def _party_comment(party: Dict[str, Any], contract: Dict[str, Any]) -> str:
    parts = [
        f"Юр. лицо: {party.get('name')}" if party.get("name") else "",
        f"ИНН/ПИНФЛ: {party.get('inn')}" if party.get("inn") else "",
        f"Адрес: {party.get('address')}" if party.get("address") else "",
        f"Реквизиты: {party.get('bank')}" if party.get("bank") else "",
    ]
    return "\n".join(x for x in parts if x)


def _contract_ref(contract: Dict[str, Any]) -> str:
    d = _as_date(contract.get("date"))
    num = (contract.get("number") or "").strip()
    return " ".join(x for x in [f"Договор № {num}" if num else "Договор", f"от {d.strftime('%d.%m.%Y')}" if d else ""] if x)


def _partner_from(db: Session, slug: str, party: Dict[str, Any], contract: Dict[str, Any]) -> Dict[str, Any]:
    found = _find_partner(db, slug, party.get("name") or "", party.get("inn") or "")
    return {
        "mode": "existing" if found else "new", "id": found.id if found else None,
        "name": found.name if found else _short_name(party.get("name") or ""),
        "contact_person": (party.get("signer") or "").strip(), "phone": (party.get("phone") or "").strip(),
        "email": (party.get("email") or "").strip(), "comment": _party_comment(party, contract),
    }


def _schedule_from(data: Dict[str, Any]) -> List[Dict[str, Any]]:
    money = data.get("money") or {}
    contract = data.get("contract") or {}
    start = _as_date(money.get("start_date")) or _as_date(contract.get("date")) or date.today()
    cursor = f"{start.year}-{start.month:02d}"
    rows: List[Dict[str, Any]] = []
    for r in (data.get("schedule") or [])[:60]:
        amount = _num(r.get("amount"))
        if amount <= 0:
            continue
        month = r.get("month") if _MONTH_RE.match(r.get("month") or "") else cursor
        due = _as_date(r.get("due_date"))
        label = (r.get("label") or "").strip()
        cond = (r.get("condition") or "").strip()
        rows.append({"month": month, "amount": amount, "description": label[:300], "note": cond[:300], "due_date": due.isoformat() if due else ""})
        cursor = _next_month(month) if money.get("payment_type") == "recurring" else month
    if not rows and money.get("payment_type") == "recurring" and _num(money.get("monthly_amount")) > 0:
        n = int(money.get("months_count") or 0) or (round(_num(money.get("total")) / _num(money.get("monthly_amount"))) if _num(money.get("total")) else 1)
        for _ in range(max(1, min(n, 60))):
            rows.append({"month": cursor, "amount": _num(money.get("monthly_amount")), "description": _month_label(cursor), "note": "", "due_date": ""})
            cursor = _next_month(cursor)
    return rows


def _make_proposal(db: Session, slug: str, data: Dict[str, Any], client_side: str = "customer") -> Dict[str, Any]:
    contract, money, service = data.get("contract") or {}, data.get("money") or {}, data.get("service") or {}
    party = data.get(client_side) or {}
    schedule = _schedule_from(data)
    recurring = money.get("payment_type") == "recurring"
    total = _num(money.get("total")) or sum(r["amount"] for r in schedule)
    if not total and recurring:
        total = _num(money.get("monthly_amount")) * (int(money.get("months_count") or 0) or 1)
    rate = _num(money.get("vat_rate"))
    vat_rate = 0 if money.get("vat") in ("none", "unknown") else 12 if rate >= 9 else 6 if rate > 0 else 12
    end = _as_date(money.get("end_date"))
    terms = (money.get("payment_terms") or "").strip()
    return {
        "client_side": client_side,
        "partner": _partner_from(db, slug, party, contract),
        "project": {
            "description": (service.get("name") or contract.get("title") or "Проект по договору").strip()[:300],
            "category": service.get("category") if service.get("category") in CATEGORY_LABELS else "",
            "payment_type": "recurring" if recurring else "one_time",
            "amount": total, "vat_rate": vat_rate, "vat_included": money.get("vat") != "on_top",
            "contract_months": (int(money.get("months_count") or 0) or len(schedule) or None) if recurring else None,
            "day_of_month": None,
            "deadline_date": end.isoformat() if end and not recurring else "",
            "notes": "\n".join(x for x in [_contract_ref(contract), terms, (service.get("details") or "").strip()] if x)[:2000],
        },
        "schedule": schedule,
        "create_schedule": bool(schedule),
    }


def _clean_proposal(db: Session, slug: str, raw: Dict[str, Any], user: User) -> Dict[str, Any]:
    """Правки пользователя → проверенное предложение (мягко: полная проверка — при подтверждении)."""
    rp, rj = raw.get("partner") or {}, raw.get("project") or {}
    mode = "existing" if rp.get("mode") == "existing" else "new"
    partner: Dict[str, Any] = {
        "mode": mode, "id": None, "name": str(rp.get("name") or "").strip()[:200],
        "contact_person": str(rp.get("contact_person") or "").strip()[:200], "phone": str(rp.get("phone") or "").strip()[:50],
        "email": str(rp.get("email") or "").strip()[:200], "comment": str(rp.get("comment") or "").strip()[:2000],
    }
    if mode == "existing":
        pt = db.query(Partner).filter(Partner.id == int(rp.get("id") or 0), Partner.company_slug == slug,
                                      Partner.is_deleted == False, Partner.trashed_at.is_(None)).first()  # noqa: E712
        if not pt:
            raise HTTPException(status_code=400, detail="Выберите партнёра из списка или создайте нового")
        assert_partner_access(db, user, pt.id)
        partner.update(id=pt.id, name=pt.name)
    rate = int(_num(rj.get("vat_rate")))
    months = int(_num(rj.get("contract_months"))) or None
    day = int(_num(rj.get("day_of_month"))) or None
    dl = _as_date(rj.get("deadline_date"))
    project = {
        "description": str(rj.get("description") or "").strip()[:300],
        "category": rj.get("category") if rj.get("category") in CATEGORY_LABELS else "",
        "payment_type": "recurring" if rj.get("payment_type") == "recurring" else "one_time",
        "amount": max(0.0, _num(rj.get("amount"))), "vat_rate": rate if rate in (0, 6, 12) else 0, "vat_included": bool(rj.get("vat_included", True)),
        "contract_months": months if months and 0 < months <= 120 else None,
        "day_of_month": day if day and 1 <= day <= 31 else None,
        "deadline_date": dl.isoformat() if dl else "",
        "notes": str(rj.get("notes") or "").strip()[:2000],
    }
    schedule = []
    for r in (raw.get("schedule") or [])[:120]:
        if not isinstance(r, dict):
            continue
        due = _as_date(r.get("due_date"))
        schedule.append({
            "month": r.get("month") if _MONTH_RE.match(str(r.get("month") or "")) else "", "amount": max(0.0, _num(r.get("amount"))),
            "description": str(r.get("description") or "").strip()[:300], "note": str(r.get("note") or "").strip()[:300],
            "due_date": due.isoformat() if due else "",
        })
    return {
        "client_side": "executor" if raw.get("client_side") == "executor" else "customer",
        "partner": partner, "project": project, "schedule": schedule,
        "create_schedule": bool(raw.get("create_schedule")) and bool(schedule), "edited": True,
    }


def _hints(db: Session, slug: str, d: ContractIntake, data: Dict[str, Any], prop: Dict[str, Any]) -> List[Dict[str, str]]:
    """Что человеку стоит увидеть перед подтверждением: чего нет в договоре, расхождения, дубли."""
    out: List[Dict[str, str]] = []
    if data.get("is_contract") is False:
        out.append({"level": "warning", "text": "Документ не похож на договор — проверьте, что загружен нужный файл."})
    partner, project = prop.get("partner") or {}, prop.get("project") or {}
    if partner.get("mode") == "new":
        missing = [t for f, t in (("contact_person", "контактного лица"), ("phone", "телефона"), ("email", "email")) if not partner.get(f)]
        if len(missing) == 3:
            out.append({"level": "info", "text": "В договоре о партнёре есть только юридическое лицо и реквизиты — контактного лица, телефона и email нет. "
                                                  "Поля оставлены пустыми: заполните сейчас или позже в «Партнёрах»."})
        elif missing:
            out.append({"level": "info", "text": f"В договоре нет {', '.join(missing)} партнёра — поля оставлены пустыми, их можно заполнить вручную."})
    else:
        out.append({"level": "ok", "text": f"Партнёр «{partner.get('name')}» уже есть в системе — новый не создаётся, проект добавится к нему."})
    if not project.get("category"):
        out.append({"level": "warning", "text": "Не удалось определить направление услуги — выберите его вручную, иначе проект не попадёт в нужную вкладку."})
    if _num(project.get("amount")) <= 0:
        out.append({"level": "error", "text": "В договоре не найдена сумма — укажите её вручную."})
    sched = prop.get("schedule") or []
    if prop.get("create_schedule") and sched:
        s = sum(_num(r.get("amount")) for r in sched)
        amount = _num(project.get("amount"))
        if s - amount > 0.5:
            out.append({"level": "error", "text": f"Платежи по графику ({s:,.0f}) больше суммы договора ({amount:,.0f}) — поправьте суммы.".replace(",", " ")})
        elif amount - s > 0.5:
            out.append({"level": "warning", "text": f"График покрывает {s:,.0f} из {amount:,.0f} — остаток {amount - s:,.0f} в график не попал.".replace(",", " ")})
        if any(not r.get("month") for r in sched):
            out.append({"level": "error", "text": "У части платежей не указан месяц."})
    ref = _contract_ref(data.get("contract") or {})
    if d.status == "review" and (data.get("contract") or {}).get("number"):
        for other in db.query(ContractIntake).filter(ContractIntake.company_slug == slug, ContractIntake.status == "done", ContractIntake.id != d.id).all():
            od = _loads(other.data_json, {}) or {}
            if _contract_ref(od.get("contract") or {}) == ref and norm_name(_short_name((od.get("customer") or {}).get("name") or "")) == norm_name(_short_name((data.get("customer") or {}).get("name") or "")):
                out.append({"level": "warning", "text": f"Похоже, этот договор уже добавляли ({ref}, файл «{other.filename}»). Проверьте, чтобы не получилось дубля."})
                break
    for n in (data.get("notes") or [])[:6]:
        if str(n).strip():
            out.append({"level": "info", "text": f"ИИ: {str(n).strip()}"})
    return out


# ---------- Выдача ----------

def _out(d: ContractIntake, full: bool = False, db: Optional[Session] = None) -> Dict[str, Any]:
    prop = _loads(d.proposal_json, None)
    out: Dict[str, Any] = {
        "id": d.id, "filename": d.filename, "status": d.status, "stage": d.stage, "error": d.error, "model": d.model,
        "created_by": d.created_by, "created_at": d.created_at.isoformat() if d.created_at else None,
        "finished_at": d.finished_at.isoformat() if d.finished_at else None,
        "partner_name": ((prop or {}).get("partner") or {}).get("name"),
        "project_name": ((prop or {}).get("project") or {}).get("description"),
        "amount": ((prop or {}).get("project") or {}).get("amount"),
    }
    if full and db is not None:
        data = _loads(d.data_json, None)
        applied = _loads(d.applied_json, None)
        out.update(data=data, proposal=prop, applied=applied)
        if data and prop:
            out["hints"] = _hints(db, d.company_slug, d, data, prop)
        if d.status == "review":
            out["options"] = {
                "partners": [{"id": p.id, "name": p.name} for p in _partners(db, d.company_slug)],
                "categories": [{"id": k, "label": v} for k, v in CATEGORY_LABELS.items()],
            }
        if d.status == "done" and applied:
            pay = db.query(Payment).filter(Payment.id == applied.get("payment_id")).first()
            out["result"] = {
                "partner_id": applied.get("partner_id"), "partner_created": bool(applied.get("partner_created")),
                "payment_id": applied.get("payment_id"), "months": applied.get("months") or 0,
                "payment_exists": bool(pay and not pay.trashed_at),
                "amount": float(pay.amount) if pay else None,
                "category_label": CATEGORY_LABELS.get((prop.get("project") or {}).get("category") or "", ""),
            }
    return out


def _get(db: Session, doc_id: int) -> ContractIntake:
    d = db.query(ContractIntake).filter(ContractIntake.id == doc_id, ContractIntake.company_slug == _slug()).first()
    if not d:
        raise HTTPException(status_code=404, detail="Договор не найден")
    return d


# ---------- Разбор ----------

def _set_stage(db: Session, d: ContractIntake, stage: str) -> None:
    d.stage = stage
    db.commit()


def finish_extraction(db: Session, d: ContractIntake, data: Dict[str, Any]) -> None:
    """ИИ вернул данные → черновик на подтверждение. Отдельной функцией, чтобы проверять без обращения к Claude."""
    d.data_json = json.dumps(data, ensure_ascii=False)
    d.proposal_json = json.dumps(_make_proposal(db, d.company_slug, data), ensure_ascii=False)
    d.status, d.stage, d.error = "review", "review", None
    d.finished_at = datetime.now(timezone.utc)
    db.commit()


def _process(slug: str, doc_id: int, api_key: str, model: str) -> None:
    set_company_context(slug)
    db = open_session_for_company(slug)
    try:
        d = db.query(ContractIntake).filter(ContractIntake.id == doc_id).first()
        if not d:
            return
        try:
            _set_stage(db, d, "reading")
            body = (UPLOAD_DIR / d.stored_name).read_bytes()
            _set_stage(db, d, "ai")
            data, t_in, t_out, served = contract_ai.extract_contract(api_key, model, d.filename, body)
            d.model, d.input_tokens, d.output_tokens = served, t_in, t_out
            _set_stage(db, d, "saving")
            finish_extraction(db, d, data)
        except EventAIError as e:
            db.rollback()
            d.status, d.error = "error", str(e)
            db.commit()
        except Exception as e:  # noqa: BLE001
            log.exception("contract intake %s failed", doc_id)
            db.rollback()
            d.status, d.error = "error", f"Не удалось разобрать договор: {e}"
            db.commit()
    finally:
        db.close()


def recover_interrupted() -> None:
    """После перезапуска сервера: зависшие «в обработке» → ошибка с кнопкой «Разобрать заново»."""
    for slug in iter_registered_company_slugs():
        try:
            db = open_session_for_company(slug)
        except Exception:  # noqa: BLE001
            continue
        try:
            rows = db.query(ContractIntake).filter(ContractIntake.company_slug == slug, ContractIntake.status == "processing").all()
            for d in rows:
                d.status, d.error = "error", "Сервер перезапустился во время разбора. Нажмите «Разобрать заново»."
            if rows:
                db.commit()
        except Exception as e:  # noqa: BLE001
            log.warning("contract intake recover [%s]: %s", slug, e)
        finally:
            db.close()


def _start(d: ContractIntake, api_key: str, model: str) -> None:
    threading.Thread(target=_process, args=(d.company_slug, d.id, api_key, model), daemon=True).start()


@router.get("/status")
def status(db: Session = Depends(get_db), user: User = Depends(require_payment_write)):
    return {"has_key": bool(get_claude_api_key(db)), "model": get_claude_model(db), "extensions": list(contract_ai.EXTENSIONS)}


@router.get("")
def list_contracts(db: Session = Depends(get_db), user: User = Depends(require_payment_write)):
    rows = db.query(ContractIntake).filter(ContractIntake.company_slug == _slug()).order_by(ContractIntake.id.desc()).limit(100).all()
    return [_out(d) for d in rows]


@router.post("/upload")
async def upload(file: UploadFile = File(...), db: Session = Depends(get_db), user: User = Depends(require_payment_write)):
    api_key = get_claude_api_key(db)
    if not api_key:
        raise HTTPException(status_code=400, detail="Не задан ключ Claude API. Администратор добавляет его в «Настройки → Claude API».")
    name = (file.filename or "contract.pdf").strip()
    ext = next((e for e in contract_ai.EXTENSIONS if name.lower().endswith(e)), None)
    if not ext:
        raise HTTPException(status_code=400, detail="Принимаются договоры в PDF, Word (.docx) или фото (.jpg, .png). Старый .doc сохраните как PDF.")
    body = await file.read()
    if not body:
        raise HTTPException(status_code=400, detail="Файл пустой")
    if len(body) > contract_ai.MAX_BYTES:
        raise HTTPException(status_code=400, detail="Файл больше 20 МБ. Сожмите PDF или загрузите только сам договор.")
    UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
    stored = f"{uuid.uuid4().hex}{ext}"
    (UPLOAD_DIR / stored).write_bytes(body)
    d = ContractIntake(company_slug=_slug(), filename=name[:300], stored_name=stored, status="processing", stage="received", created_by=user.name)
    db.add(d)
    db.commit()
    db.refresh(d)
    _start(d, api_key, get_claude_model(db))
    return _out(d)


@router.get("/{doc_id}")
def get_contract(doc_id: int, db: Session = Depends(get_db), user: User = Depends(require_payment_write)):
    return _out(_get(db, doc_id), full=True, db=db)


@router.post("/{doc_id}/retry")
def retry(doc_id: int, db: Session = Depends(get_db), user: User = Depends(require_payment_write)):
    d = _get(db, doc_id)
    if d.status != "error":
        raise HTTPException(status_code=400, detail="Заново можно разобрать только файл с ошибкой")
    if not (UPLOAD_DIR / d.stored_name).is_file():
        raise HTTPException(status_code=400, detail="Исходный файл не сохранился — загрузите договор ещё раз")
    api_key = get_claude_api_key(db)
    if not api_key:
        raise HTTPException(status_code=400, detail="Не задан ключ Claude API. Администратор добавляет его в «Настройки → Claude API».")
    d.status, d.stage, d.error = "processing", "received", None
    d.created_at = datetime.now(timezone.utc)
    db.commit()
    _start(d, api_key, get_claude_model(db))
    return _out(d)


# ---------- Черновик → система ----------

class DraftIn(BaseModel):
    proposal: Optional[Dict[str, Any]] = None
    # Сменить сторону-клиента (customer | executor): партнёр пересобирается из другой стороны договора
    client_side: Optional[str] = None


def _save_draft(db: Session, d: ContractIntake, body: DraftIn, user: User) -> None:
    if d.status != "review":
        raise HTTPException(status_code=400, detail="Править можно только договор, который ждёт подтверждения")
    if body.proposal is not None:
        d.proposal_json = json.dumps(_clean_proposal(db, d.company_slug, body.proposal, user), ensure_ascii=False)
    if body.client_side in ("customer", "executor"):
        prop = _loads(d.proposal_json, {}) or {}
        data = _loads(d.data_json, {}) or {}
        prop["client_side"] = body.client_side
        prop["partner"] = _partner_from(db, d.company_slug, data.get(body.client_side) or {}, data.get("contract") or {})
        d.proposal_json = json.dumps(prop, ensure_ascii=False)
    db.flush()


def _apply(db: Session, d: ContractIntake, user: User) -> None:
    slug = d.company_slug
    prop = _loads(d.proposal_json, None)
    if not prop:
        raise HTTPException(status_code=400, detail="У договора нет данных для добавления. Разберите его заново.")
    pp, pj = prop["partner"], prop["project"]
    if not pj["description"]:
        raise HTTPException(status_code=400, detail="Укажите название проекта")
    if not pj["category"]:
        raise HTTPException(status_code=400, detail="Выберите направление услуги")
    if pj["amount"] <= 0:
        raise HTTPException(status_code=400, detail="Укажите сумму договора больше нуля")
    schedule = prop.get("schedule") or [] if prop.get("create_schedule") else []
    if any(not r["month"] for r in schedule):
        raise HTTPException(status_code=400, detail="В графике оплат у каждого платежа должен быть месяц")
    if any(r["amount"] <= 0 for r in schedule):
        raise HTTPException(status_code=400, detail="В графике оплат есть платёж без суммы — укажите сумму или удалите строку")
    if sum(r["amount"] for r in schedule) - pj["amount"] > 0.5 and pj["category"] != "hosting_domain":
        raise HTTPException(status_code=400, detail="Платежи по графику больше суммы договора. Уменьшите суммы платежей или увеличьте сумму договора.")

    partner_created = False
    if pp["mode"] == "existing":
        partner = db.query(Partner).filter(Partner.id == pp["id"], Partner.company_slug == slug, Partner.is_deleted == False,  # noqa: E712
                                           Partner.trashed_at.is_(None)).first()
        if not partner:
            raise HTTPException(status_code=400, detail="Выбранный партнёр удалён. Выберите другого или создайте нового.")
        assert_partner_access(db, user, partner.id)
    else:
        if not pp["name"]:
            raise HTTPException(status_code=400, detail="Укажите название партнёра")
        partner = _find_partner(db, slug, pp["name"])  # мог появиться, пока договор ждал подтверждения
        if partner:
            assert_partner_access(db, user, partner.id)
        else:
            cd = _as_date(((_loads(d.data_json, {}) or {}).get("contract") or {}).get("date"))
            partner = Partner(
                company_slug=slug, name=pp["name"], contact_person=pp["contact_person"] or None, phone=pp["phone"] or None,
                email=pp["email"] or None, partner_type="A", status="active", manager_id=user.id if user.role == "manager" else None,
                comment="\n".join(x for x in [pp["comment"], f"Создан из договора: {d.filename}"] if x), cooperation_start_date=cd,
            )
            db.add(partner)
            db.flush()
            partner_created = True

    # НДС сверху: в системе сумма проекта хранится уже с НДС, платежи графика пересчитываются в той же пропорции
    factor = 1.0
    amount = Decimal(str(pj["amount"]))
    if pj["vat_rate"] and not pj["vat_included"]:
        amount = gross_amount_from_net(amount, pj["vat_rate"])
        factor = float(amount) / pj["amount"]
    pay = Payment(
        company_slug=slug, partner_id=partner.id, payment_type=pj["payment_type"], description=pj["description"], amount=amount,
        vat_rate=pj["vat_rate"], vat_included_in_amount=bool(pj["vat_rate"]) and pj["vat_included"],
        contract_months=pj["contract_months"], day_of_month=pj["day_of_month"], deadline_date=_as_date(pj["deadline_date"]),
        status="pending", project_category=pj["category"], billing_notes=pj["notes"] or None, notify_accounting=True,
    )
    db.add(pay)
    db.flush()
    left = amount
    for r in schedule:
        a = Decimal(str(round(r["amount"] * factor, 2)))
        if factor != 1.0:
            a = min(a, left)  # копейки округления не должны вывести график за сумму договора
        left -= a
        y, m = int(r["month"][:4]), int(r["month"][5:7])
        due = _as_date(r["due_date"])
        if not due:
            last = calendar.monthrange(y, m)[1]
            due = date(y, m, min(pj["day_of_month"] or last, last))
        db.add(PaymentMonth(payment_id=pay.id, month=r["month"], due_date=due, amount=a, status="pending",
                            description=(r["description"] or _month_label(r["month"]))[:300], note=r["note"] or None))
    d.applied_json = json.dumps({
        "partner_id": partner.id, "partner_created": partner_created, "payment_id": pay.id, "months": len(schedule),
        "by": user.name, "at": datetime.now(timezone.utc).isoformat(),
    }, ensure_ascii=False)
    d.status, d.stage = "done", "done"
    db.flush()


@router.put("/{doc_id}/draft")
def save_draft(doc_id: int, body: DraftIn, db: Session = Depends(get_db), user: User = Depends(require_payment_write)):
    """Сохранить правки черновика. В систему ничего не добавляет."""
    d = _get(db, doc_id)
    _save_draft(db, d, body, user)
    db.commit()
    return _out(d, full=True, db=db)


@router.post("/{doc_id}/confirm")
def confirm(doc_id: int, body: DraftIn, db: Session = Depends(get_db), user: User = Depends(require_payment_write)):
    """Подтвердить: создать партнёра (если нового), проект и график оплат. Одна транзакция — либо всё, либо ничего."""
    d = _get(db, doc_id)
    try:
        _save_draft(db, d, body, user)
        _apply(db, d, user)
        db.commit()
    except HTTPException:
        db.rollback()
        raise
    except Exception as e:  # noqa: BLE001
        log.exception("contract intake %s: confirm failed", doc_id)
        db.rollback()
        raise HTTPException(status_code=500, detail=f"Не добавлено — в систему ничего не записано: {e}") from e
    applied = _loads(d.applied_json, {}) or {}
    try:
        from app.services.feed_events import emit_payment_created
        emit_payment_created(applied["payment_id"], applied["partner_id"], (_loads(d.proposal_json, {}) or {})["project"]["description"])
    except Exception:  # noqa: BLE001 — лента событий не должна ломать подтверждение
        log.warning("contract intake %s: feed event skipped", doc_id, exc_info=True)
    return _out(d, full=True, db=db)


@router.post("/{doc_id}/reject")
def reject(doc_id: int, db: Session = Depends(get_db), user: User = Depends(require_payment_write)):
    d = _get(db, doc_id)
    if d.status != "review":
        raise HTTPException(status_code=400, detail="Отклонить можно только договор, который ждёт подтверждения")
    d.status = "rejected"
    db.commit()
    return _out(d, full=True, db=db)


@router.post("/{doc_id}/reopen")
def reopen(doc_id: int, db: Session = Depends(get_db), user: User = Depends(require_payment_write)):
    d = _get(db, doc_id)
    if d.status != "rejected":
        raise HTTPException(status_code=400, detail="На проверку можно вернуть только отклонённый договор")
    d.status = "review"
    db.commit()
    return _out(d, full=True, db=db)


@router.post("/{doc_id}/undo")
def undo(doc_id: int, db: Session = Depends(get_db), user: User = Depends(require_payment_write)):
    """Отменить добавление: убрать проект, график и партнёра, которых создал этот договор. Договор возвращается в черновик."""
    d = _get(db, doc_id)
    if d.status != "done":
        raise HTTPException(status_code=400, detail="Отменить можно только уже добавленный договор")
    ap = _loads(d.applied_json, {}) or {}
    slug = d.company_slug
    kept: List[str] = []
    pay = db.query(Payment).filter(Payment.id == ap.get("payment_id"), Payment.company_slug == slug).first()
    if pay:
        paid = db.query(PaymentMonth).filter(PaymentMonth.payment_id == pay.id, PaymentMonth.status == "paid").count()
        if paid or pay.status == "paid" or pay.paid_at:
            raise HTTPException(status_code=400, detail="По этому проекту уже отмечены оплаты. Сначала снимите их в разделе «Проекты», потом отменяйте добавление.")
    try:
        if pay:
            try:
                with db.begin_nested():
                    db.query(NotificationLog).filter(NotificationLog.payment_id == pay.id).delete(synchronize_session=False)
                    db.query(PaymentMonth).filter(PaymentMonth.payment_id == pay.id).delete(synchronize_session=False)
                    db.delete(pay)
                    db.flush()
            except IntegrityError:
                # На проект уже что-то ссылается (комиссии, история) — убираем штатно, в корзину
                pay.trashed_at = datetime.now(timezone.utc)
                kept.append(f"проект «{pay.description}» перенесён в корзину — на него уже ссылаются другие записи")
        if ap.get("partner_created"):
            partner = db.query(Partner).filter(Partner.id == ap.get("partner_id"), Partner.company_slug == slug).first()
            if partner:
                if db.query(Payment).filter(Payment.partner_id == partner.id).count():
                    kept.append(f"партнёр «{partner.name}» — у него есть другие проекты")
                else:
                    try:
                        with db.begin_nested():
                            db.delete(partner)
                            db.flush()
                    except IntegrityError:
                        kept.append(f"партнёр «{partner.name}» — на него ссылаются другие записи")
        d.status, d.stage, d.applied_json = "review", "review", None
        db.commit()
    except HTTPException:
        db.rollback()
        raise
    except Exception as e:  # noqa: BLE001
        log.exception("contract intake %s: undo failed", doc_id)
        db.rollback()
        raise HTTPException(status_code=500, detail=f"Отмена не выполнена — ничего не изменено: {e}") from e
    return {**_out(d, full=True, db=db), "kept": kept}


@router.delete("/{doc_id}")
def delete_contract(doc_id: int, db: Session = Depends(get_db), user: User = Depends(require_payment_write)):
    """Убрать договор из списка. Созданные по нему партнёр и проект остаются (чтобы убрать и их — сначала «Отменить добавление»)."""
    d = _get(db, doc_id)
    if d.status == "processing":
        raise HTTPException(status_code=400, detail="Договор ещё разбирается — дождитесь окончания")
    try:
        (UPLOAD_DIR / d.stored_name).unlink(missing_ok=True)
    except OSError:
        pass
    db.delete(d)
    db.commit()
    return {"ok": True}

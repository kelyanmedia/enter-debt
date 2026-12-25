"""Режим WhiteWay: лист месяца → Проекты / Projects Cost / ДДС / Подписки, с журналом и откатом.

Правила учёта:
- Лист сначала черновик: в финансы ничего не попадает, пока его не провели.
- Проведение создаёт партнёров, проекты, строку графика оплат за месяц, расходы в ДДС (начислены на месяц листа) и подписки.
- Приход от клиента считается полученным только после ручной отметки факта с датой.
- Факт выплаты расхода ставит дату операции в ДДС. Частичная оплата делит запись на оплаченную и остаток.
- Каждая созданная/изменённая запись пишется в журнал; откат удаляет ровно созданное и возвращает изменённое.
"""
from __future__ import annotations

import json
from calendar import monthrange
from datetime import date, datetime, timezone
from typing import Any, Dict, List, Optional, Tuple

from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile
from pydantic import BaseModel
from sqlalchemy import func
from sqlalchemy.orm import Session

from app.api.routes.company_settings import company_has_feature
from app.api.routes.payments import sync_payment_status_from_months
from app.core import whiteway_import as wi
from app.core.security import get_current_user
from app.db.database import get_db, get_request_company
from app.finance.cash_flow_catalog import expense_categories_for_api
from app.models.cash_flow import CashFlowEntry
from app.models.partner import Partner
from app.models.pl_manual_line import PlManualLine, PlManualMonthCell
from app.models.payment import Payment, PaymentMonth
from app.models.subscription_item import SubscriptionItem
from app.models.user import User
from app.models.whiteway_sheet import WwFact, WwPosting, WwRow, WwSheet

router = APIRouter(prefix="/api/whiteway", tags=["whiteway"])

VIEW_ROLES = {"admin", "manager", "financier", "administration", "accountant"}
MONEY_ROLES = {"admin", "financier", "accountant"}  # проведение, откат, факты оплат
BLOCKS = ("project", "fixed", "salary", "subscription")
MAX_FILE = 15 * 1024 * 1024
SOURCE_NOTE = "Лист месяца WhiteWay"
MONTH_LABELS = ["Январь", "Февраль", "Март", "Апрель", "Май", "Июнь", "Июль", "Август", "Сентябрь", "Октябрь", "Ноябрь", "Декабрь"]
SECTIONS = {
    "partners": "Партнёры", "payments": "Проекты", "payment_months": "Проекты · график оплат",
    "cash_flow_entries": "ДДС · расход", "subscription_items": "Подписки",
    "users": "Команда", "pl_manual_month_cells": "P&L · учредители", "pl_manual_lines": "P&L · учредители",
}
MODELS = {
    "partners": Partner, "payments": Payment, "payment_months": PaymentMonth,
    "cash_flow_entries": CashFlowEntry, "subscription_items": SubscriptionItem,
    "users": User, "pl_manual_month_cells": PlManualMonthCell, "pl_manual_lines": PlManualLine,
}


def _slug() -> str:
    return get_request_company()


def _ensure(db: Session, user: User, money: bool = False) -> None:
    if not company_has_feature(db, "month_sheet"):
        raise HTTPException(status_code=404, detail="Раздел доступен только в режиме WhiteWay")
    if user.role not in VIEW_ROLES:
        raise HTTPException(status_code=403, detail="Нет доступа к разделу")
    if money and user.role not in MONEY_ROLES:
        raise HTTPException(status_code=403, detail="Проводить лист и отмечать оплаты могут администратор, финансист и бухгалтер")


def _f(v: Any) -> float:
    try:
        return float(v or 0)
    except (TypeError, ValueError):
        return 0.0


def _loads(raw: Optional[str], default: Any) -> Any:
    try:
        return json.loads(raw) if raw else default
    except json.JSONDecodeError:
        return default


def _month_ok(month: str) -> str:
    try:
        datetime.strptime(month, "%Y-%m")
    except (ValueError, TypeError):
        raise HTTPException(status_code=400, detail="Месяц в формате ГГГГ-ММ")
    return month


def _month_label(month: str) -> str:
    return f"{MONTH_LABELS[int(month[5:7]) - 1]} {month[:4]}"


def _last_day(month: str) -> date:
    y, m = int(month[:4]), int(month[5:7])
    return date(y, m, monthrange(y, m)[1])


def _sheet(db: Session, sheet_id: int) -> WwSheet:
    s = db.query(WwSheet).filter(WwSheet.id == sheet_id, WwSheet.company_slug == _slug()).first()
    if not s:
        raise HTTPException(status_code=404, detail="Лист не найден")
    return s


def _row(db: Session, row_id: int) -> WwRow:
    r = db.query(WwRow).filter(WwRow.id == row_id, WwRow.company_slug == _slug()).first()
    if not r:
        raise HTTPException(status_code=404, detail="Строка не найдена")
    return r


def _columns(s: WwSheet) -> List[Dict[str, str]]:
    return _loads(s.cost_columns_json, None) or [dict(c) for c in wi.DEFAULT_COST_COLUMNS]


def _draft_only(s: WwSheet) -> None:
    if s.status != "draft":
        raise HTTPException(status_code=400, detail="Лист проведён. Чтобы менять строки, сначала откатите проведение.")


# ---------- Представление ----------

def _unit_amount(r: WwRow, cost_key: str) -> float:
    if cost_key == "dev":
        return _f(r.dev_amount)
    if r.block == "project":
        return _f(_loads(r.costs_json, {}).get(cost_key))
    return _f(r.amount)


def _pay_state(amount: float, facts: List[WwFact]) -> Dict[str, Any]:
    paid = sum(_f(f.amount) for f in facts)
    status = "none" if amount <= 0 and paid <= 0 else "paid" if paid >= amount - 0.5 else "partial" if paid > 0 else "unpaid"
    return {
        "amount": amount, "paid": paid, "left": max(0.0, amount - paid), "status": status,
        "last_paid_on": max((f.paid_on for f in facts), default=None),
        "facts": [
            {"id": f.id, "amount": _f(f.amount), "paid_on": f.paid_on.isoformat(), "method": f.method, "note": f.note, "created_by": f.created_by}
            for f in sorted(facts, key=lambda x: (x.paid_on, x.id))
        ],
    }


def _view(db: Session, s: WwSheet) -> Dict[str, Any]:
    rows = db.query(WwRow).filter(WwRow.sheet_id == s.id).order_by(WwRow.sort, WwRow.id).all()
    facts = db.query(WwFact).filter(WwFact.sheet_id == s.id).all()
    by_unit: Dict[Tuple[int, str, str], List[WwFact]] = {}
    for f in facts:
        by_unit.setdefault((f.row_id, f.kind, f.cost_key or ""), []).append(f)
    cols = _columns(s)
    out_rows: Dict[str, List[Dict[str, Any]]] = {b: [] for b in BLOCKS}
    t = {"turnover": 0.0, "received": 0.0, "project_costs": 0.0, "fixed": 0.0, "salary": 0.0, "expense_paid": 0.0, "subscriptions_usd": 0.0, "dev": 0.0}
    for r in rows:
        item: Dict[str, Any] = {"id": r.id, "block": r.block, "name": r.name, "note": r.note, "source_row": r.source_row}
        if r.block == "project":
            costs = _loads(r.costs_json, {})
            cells = {c["key"]: _pay_state(_f(costs.get(c["key"])), by_unit.get((r.id, "expense", c["key"]), [])) for c in cols}
            cost_total = sum(x["amount"] for x in cells.values())
            income = _pay_state(_f(r.contract_sum), by_unit.get((r.id, "income", ""), []))
            item.update(
                start_date=r.start_date.isoformat() if r.start_date else None, pm=r.pm, contract_sum=_f(r.contract_sum),
                client=r.client, pay_day=r.pay_day,
                file_paid=_f(r.file_paid) if r.file_paid is not None else None, file_unpaid=bool(r.file_unpaid),
                income=income, costs=cells, cost_total=cost_total, profit=_f(r.contract_sum) - cost_total,
            )
            t["turnover"] += _f(r.contract_sum)
            t["received"] += income["paid"]
            t["project_costs"] += cost_total
            t["expense_paid"] += sum(x["paid"] for x in cells.values())
        elif r.block in ("fixed", "salary"):
            pay = _pay_state(_f(r.amount), by_unit.get((r.id, "expense", ""), []))
            item.update(amount=_f(r.amount), category=r.category, employee=r.employee, pay=pay,
                        dev_amount=_f(r.dev_amount) if r.dev_amount is not None else None)
            t[r.block] += _f(r.amount)
            t["expense_paid"] += pay["paid"]
            t["dev"] += _f(r.dev_amount)
        else:
            item.update(amount=_f(r.amount) if r.amount is not None else None, amount_usd=_f(r.amount_usd) if r.amount_usd is not None else None)
            t["subscriptions_usd"] += _f(r.amount_usd)
        out_rows[r.block].append(item)
    t["expense"] = t["project_costs"] + t["fixed"] + t["salary"]
    t["expense_left"] = max(0.0, t["expense"] - t["expense_paid"])
    t["receivable"] = max(0.0, t["turnover"] - t["received"])
    t["profit"] = t["turnover"] - t["expense"]
    t["margin"] = t["profit"] / t["turnover"] if t["turnover"] else None
    t["cash_profit"] = t["received"] - t["expense_paid"]  # по факту: получено минус выплачено

    declared = _loads(s.declared_json, {})
    checks: List[Dict[str, Any]] = []
    for key, label in (("turnover", "Оборот"), ("expense", "Расход"), ("profit", "Прибыль")):
        if key in declared:
            ok = abs(_f(declared[key]) - t[key]) <= 1
            checks.append({"label": label, "file": _f(declared[key]), "system": t[key], "ok": ok})
    if "margin" in declared and t["margin"] is not None:
        checks.append({"label": "Рентабельность", "file": _f(declared["margin"]), "system": t["margin"], "ok": abs(_f(declared["margin"]) - t["margin"]) < 0.0005, "percent": True})

    return {
        "exists": True, "id": s.id, "month": s.period_month, "month_label": _month_label(s.period_month),
        "status": s.status, "source": s.source, "filename": s.filename, "cost_columns": cols,
        "created_by": s.created_by, "created_at": s.created_at.isoformat() if s.created_at else None,
        "posted_by": s.posted_by, "posted_at": s.posted_at.isoformat() if s.posted_at else None,
        "rows": out_rows, "totals": t, "checks": checks, "import_report": _loads(s.import_report_json, None),
        "import_id": s.import_id, "options": {**DEFAULT_POST_OPTS, **(_loads(s.options_json, {}) or {})} if s.import_id else None,
    }


@router.get("/meta")
def meta(db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    _ensure(db, user)
    months = db.query(WwSheet.period_month, WwSheet.status).filter(WwSheet.company_slug == _slug()).order_by(WwSheet.period_month).all()
    return {
        "categories": expense_categories_for_api(),
        "months": [{"month": m, "status": st} for m, st in months],
        "can_money": user.role in MONEY_ROLES,
    }


@router.get("/sheet")
def get_sheet(month: str, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    _ensure(db, user)
    _month_ok(month)
    s = db.query(WwSheet).filter(WwSheet.company_slug == _slug(), WwSheet.period_month == month).first()
    if not s:
        prev = db.query(WwSheet).filter(WwSheet.company_slug == _slug(), WwSheet.period_month < month).order_by(WwSheet.period_month.desc()).first()
        return {"exists": False, "month": month, "month_label": _month_label(month), "prev_month": prev.period_month if prev else None}
    return _view(db, s)


# ---------- Создание и правка черновика ----------

class SheetCreate(BaseModel):
    month: str
    mode: str = "empty"  # empty | copy


def _add_rows(db: Session, s: WwSheet, parsed: Dict[str, Any]) -> None:
    n = 0
    for block, key in (("project", "projects"), ("fixed", "fixed"), ("salary", "salary"), ("subscription", "subscriptions")):
        for it in parsed.get(key) or []:
            n += 1
            db.add(WwRow(
                company_slug=s.company_slug, sheet_id=s.id, block=block, sort=n, name=(it.get("name") or "")[:300],
                start_date=it.get("start_date"), pm=(it.get("pm") or None), contract_sum=it.get("contract_sum"),
                file_paid=it.get("file_paid"), file_unpaid=bool(it.get("file_unpaid")),
                costs_json=json.dumps(it.get("costs") or {}) if block == "project" else None,
                amount=it.get("amount"), amount_usd=it.get("amount_usd"), category=it.get("category"),
                client=(it.get("client") or None), pay_day=it.get("pay_day"), dev_amount=it.get("dev_amount"),
                employee=(it.get("employee") or None), note=(it.get("note") or None), source_row=it.get("source_row"),
            ))


@router.post("/sheet")
def create_sheet(body: SheetCreate, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    _ensure(db, user)
    month = _month_ok(body.month)
    if db.query(WwSheet).filter(WwSheet.company_slug == _slug(), WwSheet.period_month == month).first():
        raise HTTPException(status_code=400, detail="Лист за этот месяц уже есть")
    s = WwSheet(company_slug=_slug(), period_month=month, status="draft", source="manual", created_by=user.name)
    db.add(s)
    db.flush()
    if body.mode == "copy":
        prev = db.query(WwSheet).filter(WwSheet.company_slug == _slug(), WwSheet.period_month < month).order_by(WwSheet.period_month.desc()).first()
        if not prev:
            raise HTTPException(status_code=400, detail="Нет прошлого листа, с которого можно скопировать")
        s.source, s.cost_columns_json = "copy", prev.cost_columns_json
        # Переносим состав строк и суммы; факты оплат и отметки из файла — нет, они у каждого месяца свои
        for r in db.query(WwRow).filter(WwRow.sheet_id == prev.id).order_by(WwRow.sort, WwRow.id).all():
            db.add(WwRow(
                company_slug=s.company_slug, sheet_id=s.id, block=r.block, sort=r.sort, name=r.name, pm=r.pm,
                contract_sum=r.contract_sum, costs_json=r.costs_json, amount=r.amount, amount_usd=r.amount_usd,
                category=r.category, employee=r.employee, note=r.note,
            ))
    db.commit()
    return _view(db, s)


@router.delete("/sheet/{sheet_id}")
def delete_sheet(sheet_id: int, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    _ensure(db, user, money=True)
    s = _sheet(db, sheet_id)
    _draft_only(s)
    db.query(WwFact).filter(WwFact.sheet_id == s.id).delete(synchronize_session=False)
    db.query(WwRow).filter(WwRow.sheet_id == s.id).delete(synchronize_session=False)
    db.query(WwPosting).filter(WwPosting.sheet_id == s.id).delete(synchronize_session=False)
    db.delete(s)
    db.commit()
    return {"ok": True}


class ColumnsIn(BaseModel):
    columns: List[Dict[str, str]]


@router.put("/sheet/{sheet_id}/columns")
def set_columns(sheet_id: int, body: ColumnsIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    _ensure(db, user)
    s = _sheet(db, sheet_id)
    _draft_only(s)
    used: set = set()
    cols = []
    for c in body.columns:
        label = (c.get("label") or "").strip()
        if not label:
            continue
        key = (c.get("key") or "").strip()
        if not key or key in used:
            key = wi.cost_column_for(label, used)["key"]
        used.add(key)
        cols.append({
            "key": key, "label": label[:60],
            "flow_category": c.get("flow_category") or "contractor", "cost_category": c.get("cost_category") or "contractor",
        })
    if not cols:
        raise HTTPException(status_code=400, detail="Нужна хотя бы одна колонка расходов")
    s.cost_columns_json = json.dumps(cols, ensure_ascii=False)
    db.commit()
    return _view(db, s)


class RowIn(BaseModel):
    block: Optional[str] = None
    name: Optional[str] = None
    start_date: Optional[date] = None
    clear_start_date: bool = False
    pm: Optional[str] = None
    contract_sum: Optional[float] = None
    costs: Optional[Dict[str, Optional[float]]] = None
    amount: Optional[float] = None
    amount_usd: Optional[float] = None
    category: Optional[str] = None
    employee: Optional[str] = None
    note: Optional[str] = None


def _apply_row(r: WwRow, body: RowIn) -> None:
    data = body.model_dump(exclude_unset=True)
    for k in ("name", "pm", "employee", "note", "category"):
        if k in data:
            setattr(r, k, (data[k] or "").strip() or ("" if k == "name" else None))
    for k in ("contract_sum", "amount", "amount_usd"):
        if k in data:
            v = data[k]
            if v is not None and v < 0:
                raise HTTPException(status_code=400, detail="Сумма не может быть отрицательной")
            setattr(r, k, v)
    if "start_date" in data and data["start_date"] is not None:
        r.start_date = data["start_date"]
    if data.get("clear_start_date"):
        r.start_date = None
    if "costs" in data and data["costs"] is not None:
        costs = _loads(r.costs_json, {})
        for k, v in data["costs"].items():
            if v is None or v == 0:
                costs.pop(k, None)
            elif v < 0:
                raise HTTPException(status_code=400, detail="Сумма не может быть отрицательной")
            else:
                costs[k] = v
        r.costs_json = json.dumps(costs)


@router.post("/sheet/{sheet_id}/rows")
def add_row(sheet_id: int, body: RowIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    _ensure(db, user)
    s = _sheet(db, sheet_id)
    _draft_only(s)
    if body.block not in BLOCKS:
        raise HTTPException(status_code=400, detail="Неизвестный блок")
    last = db.query(func.max(WwRow.sort)).filter(WwRow.sheet_id == s.id).scalar() or 0
    r = WwRow(company_slug=s.company_slug, sheet_id=s.id, block=body.block, sort=last + 1, name="")
    if body.block == "fixed":
        r.category = "other"
    _apply_row(r, body)
    db.add(r)
    db.commit()
    return _view(db, s)


@router.patch("/rows/{row_id}")
def edit_row(row_id: int, body: RowIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    _ensure(db, user)
    r = _row(db, row_id)
    s = _sheet(db, r.sheet_id)
    _draft_only(s)
    _apply_row(r, body)
    db.commit()
    return _view(db, s)


@router.delete("/rows/{row_id}")
def delete_row(row_id: int, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    _ensure(db, user)
    r = _row(db, row_id)
    s = _sheet(db, r.sheet_id)
    _draft_only(s)
    db.query(WwFact).filter(WwFact.row_id == r.id).delete(synchronize_session=False)
    db.delete(r)
    db.commit()
    return _view(db, s)


# ---------- Импорт файла ----------

async def _read_upload(file: UploadFile) -> bytes:
    name = (file.filename or "").lower()
    if not name.endswith((".xlsx", ".xlsm")):
        raise HTTPException(status_code=400, detail="Нужен файл Excel (.xlsx). В Google Таблицах: Файл → Скачать → Microsoft Excel.")
    content = await file.read()
    if len(content) > MAX_FILE:
        raise HTTPException(status_code=400, detail="Файл больше 15 МБ")
    return content


@router.post("/import/inspect")
async def import_inspect(month: str = Form(...), file: UploadFile = File(...), db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    _ensure(db, user)
    content = await _read_upload(file)
    try:
        return wi.list_sheets(content, _month_ok(month))
    except wi.SheetImportError as e:
        raise HTTPException(status_code=400, detail=str(e))


@router.post("/import")
async def import_file(
    month: str = Form(...), sheet_name: str = Form(""), file: UploadFile = File(...),
    db: Session = Depends(get_db), user: User = Depends(get_current_user),
):
    """Файл → черновик листа месяца. В финансы ничего не пишется, пока лист не провели."""
    _ensure(db, user)
    month = _month_ok(month)
    content = await _read_upload(file)
    try:
        parsed = wi.parse_month_sheet(content, sheet_name or None)
    except wi.SheetImportError as e:
        raise HTTPException(status_code=400, detail=str(e))
    s = db.query(WwSheet).filter(WwSheet.company_slug == _slug(), WwSheet.period_month == month).first()
    if s:
        _draft_only(s)
        db.query(WwFact).filter(WwFact.sheet_id == s.id).delete(synchronize_session=False)
        db.query(WwRow).filter(WwRow.sheet_id == s.id).delete(synchronize_session=False)
    else:
        s = WwSheet(company_slug=_slug(), period_month=month, status="draft", created_by=user.name)
        db.add(s)
        db.flush()
    s.source, s.filename = "file", (file.filename or "")[:300]
    s.cost_columns_json = json.dumps(parsed["cost_columns"] or wi.DEFAULT_COST_COLUMNS, ensure_ascii=False)
    s.declared_json = json.dumps(parsed["declared"])
    _add_rows(db, s, parsed)
    red = [p["name"] for p in parsed["projects"] if p["file_unpaid"]]
    s.import_report_json = json.dumps({
        "sheet": parsed["sheet"], "filename": file.filename, "by": user.name, "at": datetime.now(timezone.utc).isoformat(),
        "counts": {k: len(parsed[k]) for k in ("projects", "fixed", "salary", "subscriptions")},
        "cost_columns": [c["label"] for c in parsed["cost_columns"]],
        "unpaid_in_file": red,
    }, ensure_ascii=False)
    db.commit()
    return _view(db, s)


# ---------- Журнал и откат ----------

def _log(db: Session, s: WwSheet, batch: int, target: str, obj: Any, action: str, label: str, user: User,
         amount: Any = None, row: Optional[WwRow] = None, cost_key: str = "", fact: Optional[WwFact] = None,
         prev: Optional[Dict[str, Any]] = None, section: Optional[str] = None) -> None:
    db.add(WwPosting(
        company_slug=s.company_slug, sheet_id=s.id, import_id=s.import_id, batch=batch, row_id=row.id if row else None, cost_key=cost_key or "",
        fact_id=fact.id if fact else None, target=target, target_id=obj.id, action=action,
        section=section or SECTIONS[target], label=label[:400], amount=amount,
        prev_json=json.dumps(prev, default=str) if prev is not None else None, created_by=user.name,
    ))


def _next_batch(db: Session, s: WwSheet) -> int:
    return (db.query(func.max(WwPosting.batch)).filter(WwPosting.sheet_id == s.id).scalar() or 0) + 1


def _restore(obj: Any, prev: Dict[str, Any]) -> None:
    for k, v in prev.items():
        col = getattr(type(obj), k).property.columns[0].type.python_type
        if v is not None and col is date:
            v = date.fromisoformat(str(v)[:10])
        elif v is not None and col is datetime:
            v = datetime.fromisoformat(str(v))
        setattr(obj, k, v)


def _revert(db: Session, postings: List[WwPosting]) -> int:
    """Откат записей журнала, от последних к первым: созданное удаляем, изменённое возвращаем."""
    n = 0
    touched_payments: set = set()
    for p in sorted(postings, key=lambda x: -x.id):
        model = MODELS[p.target]
        obj = db.query(model).filter(model.id == p.target_id).first()
        if obj is not None:
            if p.target == "payment_months":
                touched_payments.add(obj.payment_id)
            if p.action == "created":
                db.delete(obj)
                db.flush()
            elif p.action == "updated" and p.prev_json:
                _restore(obj, json.loads(p.prev_json))
        p.reverted_at = datetime.now(timezone.utc)
        n += 1
    for pid in touched_payments:
        _sync_payment(db, pid)
    return n


def _sync_payment(db: Session, payment_id: int) -> None:
    """Статус проекта по графику оплат. Перечитываем из базы, чтобы даты были одного вида (с зоной или без)."""
    db.flush()
    db.expire_all()
    pay = db.query(Payment).filter(Payment.id == payment_id).first()
    if pay:
        sync_payment_status_from_months(pay)
        db.flush()


def _base_posting(db: Session, s: WwSheet, row_id: int, target: str, cost_key: str = "") -> Optional[WwPosting]:
    return (
        db.query(WwPosting)
        .filter(WwPosting.sheet_id == s.id, WwPosting.row_id == row_id, WwPosting.target == target,
                WwPosting.cost_key == (cost_key or ""), WwPosting.fact_id.is_(None), WwPosting.reverted_at.is_(None))
        .order_by(WwPosting.id.desc()).first()
    )


# ---------- Применение факта оплаты ----------

def _paid_dt(d: date) -> datetime:
    return datetime(d.year, d.month, d.day, 12, 0, tzinfo=timezone.utc)


def _apply_fact(db: Session, s: WwSheet, r: WwRow, f: WwFact, batch: int, user: User) -> None:
    """Факт → запись в системе. Полная оплата датирует базовую запись, частичная — отделяет оплаченную часть."""
    amount = _f(f.amount)
    if f.kind == "expense":
        bp = _base_posting(db, s, r.id, "cash_flow_entries", f.cost_key)
        e = db.query(CashFlowEntry).filter(CashFlowEntry.id == bp.target_id).first() if bp else None
        if not e:
            return
        ym = f"{f.paid_on.year:04d}-{f.paid_on.month:02d}"
        if e.entry_date is not None:
            # базовая запись уже закрыта прошлым фактом — это переплата, фиксируем отдельной записью
            pass
        elif amount >= _f(e.amount_uzs) - 0.5:
            prev = {"entry_date": e.entry_date, "period_month": e.period_month, "payment_method": e.payment_method, "amount_uzs": _f(e.amount_uzs)}
            e.entry_date, e.period_month, e.payment_method, e.amount_uzs = f.paid_on, ym, f.method, amount
            _log(db, s, batch, "cash_flow_entries", e, "updated", f"Выплачено {f.paid_on:%d.%m.%Y}: {e.label}", user, amount, r, f.cost_key, f, prev)
            return
        else:
            prev = {"amount_uzs": _f(e.amount_uzs)}
            e.amount_uzs = _f(e.amount_uzs) - amount
            _log(db, s, batch, "cash_flow_entries", e, "updated", f"Остаток к выплате: {e.label}", user, _f(e.amount_uzs), r, f.cost_key, f, prev)
        part = CashFlowEntry(
            company_slug=e.company_slug, period_month=ym, entry_date=f.paid_on, direction="expense", label=e.label,
            amount_uzs=amount, amount_usd=0, apply_fx_to_uzs=False, payment_method=f.method, flow_category=e.flow_category,
            recipient=e.recipient, payment_id=e.payment_id, cost_category=e.cost_category, created_by_user_id=user.id,
            notes=f"{SOURCE_NOTE} {s.period_month} · частичная выплата",
        )
        db.add(part)
        db.flush()
        _log(db, s, batch, "cash_flow_entries", part, "created", f"Выплачено {f.paid_on:%d.%m.%Y} (часть): {e.label}", user, amount, r, f.cost_key, f)
        return

    bp = _base_posting(db, s, r.id, "payment_months")
    pm = db.query(PaymentMonth).filter(PaymentMonth.id == bp.target_id).first() if bp else None
    if not pm:
        return
    pay = db.query(Payment).filter(Payment.id == pm.payment_id).first()
    base_amount = _f(pm.amount if pm.amount is not None else (pay.amount if pay else 0))
    label = f"Поступление {f.paid_on:%d.%m.%Y}: {r.name}"
    if pm.status == "paid":
        closed_by_us = (
            db.query(WwPosting)
            .filter(WwPosting.sheet_id == s.id, WwPosting.target == "payment_months", WwPosting.target_id == pm.id,
                    WwPosting.fact_id.isnot(None), WwPosting.reverted_at.is_(None)).first()
        )
        if not closed_by_us:
            return  # строка графика уже была оплачена в системе до листа — второй раз приход не пишем
    if pm.status != "paid" and amount >= base_amount - 0.5:
        prev = {"status": pm.status, "paid_at": pm.paid_at, "confirmed_by": pm.confirmed_by,
                "received_payment_method": pm.received_payment_method, "amount": _f(pm.amount) if pm.amount is not None else None}
        pm.status, pm.paid_at, pm.confirmed_by, pm.received_payment_method, pm.amount = "paid", _paid_dt(f.paid_on), user.id, f.method, amount
        _log(db, s, batch, "payment_months", pm, "updated", label, user, amount, r, "", f, prev, section="Оплаты · поступление")
    else:
        if pm.status != "paid":
            prev = {"amount": _f(pm.amount) if pm.amount is not None else None}
            pm.amount = base_amount - amount
            _log(db, s, batch, "payment_months", pm, "updated", f"Остаток к оплате: {r.name}", user, _f(pm.amount), r, "", f, prev)
        part = PaymentMonth(
            payment_id=pm.payment_id, month=pm.month, due_date=pm.due_date, amount=amount, status="paid",
            description=f"{r.name} {_month_label(s.period_month)} · частичная оплата"[:300],
            paid_at=_paid_dt(f.paid_on), confirmed_by=user.id, received_payment_method=f.method, note=SOURCE_NOTE,
        )
        db.add(part)
        db.flush()
        _log(db, s, batch, "payment_months", part, "created", f"{label} (часть)", user, amount, r, "", f, section="Оплаты · поступление")
    _sync_payment(db, pm.payment_id)


def _reapply_unit(db: Session, s: WwSheet, r: WwRow, kind: str, cost_key: str, user: User) -> None:
    """Пересобрать записи системы по всем фактам одной ячейки: откатываем прежние и применяем заново по датам."""
    facts = (
        db.query(WwFact).filter(WwFact.row_id == r.id, WwFact.kind == kind, WwFact.cost_key == (cost_key or ""))
        .order_by(WwFact.paid_on, WwFact.id).all()
    )
    target = "cash_flow_entries" if kind == "expense" else "payment_months"
    old = (
        db.query(WwPosting)
        .filter(WwPosting.sheet_id == s.id, WwPosting.row_id == r.id, WwPosting.target == target,
                WwPosting.cost_key == (cost_key or ""), WwPosting.fact_id.isnot(None), WwPosting.reverted_at.is_(None)).all()
    )
    _revert(db, old)
    batch = _next_batch(db, s)
    for f in facts:
        _apply_fact(db, s, r, f, batch, user)


# ---------- Проведение ----------

def _find_partner(db: Session, name: str, slug: Optional[str] = None) -> Optional[Partner]:
    """Партнёр по названию без учёта регистра, пробелов и знаков: «Food city» = «Foodcity»."""
    key = wi.norm_name(name)
    if not key:
        return None
    rows = (
        db.query(Partner)
        .filter(Partner.company_slug == (slug or _slug()), Partner.is_deleted == False, Partner.trashed_at.is_(None))  # noqa: E712
        .order_by(Partner.id).all()
    )
    return next((p for p in rows if wi.norm_name(p.name) == key), None)


def _expense(db: Session, s: WwSheet, user: User, label: str, amount: float, flow: str,
             recipient: Optional[str] = None, payment_id: Optional[int] = None, cost_cat: Optional[str] = None) -> CashFlowEntry:
    e = CashFlowEntry(
        company_slug=s.company_slug, period_month=s.period_month, entry_date=None, direction="expense", label=label[:300],
        amount_uzs=amount, amount_usd=0, apply_fx_to_uzs=False, payment_method="transfer", flow_category=flow,
        recipient=(recipient or None) and recipient[:120], payment_id=payment_id, cost_category=cost_cat if payment_id else None,
        created_by_user_id=user.id, notes=f"{SOURCE_NOTE} {s.period_month}",
    )
    db.add(e)
    db.flush()
    return e


DEFAULT_POST_OPTS = {"receivable": True, "costs": True, "fixed": True, "salary": True, "subscriptions": True, "dev": False}


def _due_date(month: str, day: Optional[int]) -> date:
    last = _last_day(month)
    return last.replace(day=min(int(day), last.day)) if day and day >= 1 else last


def _manager_for(db: Session, slug: str, pm: Optional[str]) -> Optional[int]:
    """PM из листа → пользователь системы по имени (если такой есть)."""
    key = wi.norm_name(pm or "")
    if not key:
        return None
    for u in db.query(User).filter(User.company_slug == slug, User.is_active == True).all():  # noqa: E712
        if wi.norm_name(u.name) == key or wi.norm_name((u.name or "").split(" ")[0]) == key:
            return u.id
    return None


def _post_core(db: Session, s: WwSheet, user: User) -> None:
    """Проведение листа. Что именно проводить — в s.options_json (по умолчанию всё, кроме «Развития»)."""
    opts = {**DEFAULT_POST_OPTS, **(_loads(s.options_json, {}) or {})}
    rows = db.query(WwRow).filter(WwRow.sheet_id == s.id).order_by(WwRow.sort, WwRow.id).all()
    if not rows:
        raise HTTPException(status_code=400, detail="В листе нет строк")
    nameless = [r for r in rows if not (r.name or "").strip() and r.block in ("project", "fixed", "subscription")]
    if nameless:
        raise HTTPException(status_code=400, detail=f"Есть строки без названия ({len(nameless)}). Заполните или удалите их.")
    batch = _next_batch(db, s)
    cols = {c["key"]: c for c in _columns(s)}
    ml = _month_label(s.period_month)

    for r in rows:
        if r.block == "project":
            if not (opts["receivable"] or opts["costs"]):
                continue
            client = (r.client or r.name).strip()
            sub_project = wi.norm_name(client) != wi.norm_name(r.name)  # «UGC Kiwi» у клиента «kiwi» — отдельный проект
            partner = _find_partner(db, client, s.company_slug)
            if partner:
                _log(db, s, batch, "partners", partner, "linked", f"Найден партнёр «{partner.name}»", user, row=r)
            else:
                partner = Partner(company_slug=s.company_slug, name=client[:200], partner_type="A", status="active",
                                  manager_id=_manager_for(db, s.company_slug, r.pm),
                                  comment=f"Создан из листа месяца {ml}" + (f" · PM {r.pm}" if r.pm else ""),
                                  cooperation_start_date=r.start_date)
                db.add(partner)
                db.flush()
                _log(db, s, batch, "partners", partner, "created", f"Новый партнёр «{partner.name}»", user, row=r)
            q = db.query(Payment).filter(Payment.company_slug == s.company_slug, Payment.partner_id == partner.id,
                                         Payment.trashed_at.is_(None), Payment.is_archived == False)  # noqa: E712
            pays = q.order_by(Payment.id.desc()).all()
            if sub_project:
                pay = next((x for x in pays if wi.norm_name(x.description) == wi.norm_name(r.name)), None)
            else:
                ours = [x for x in pays if (x.billing_notes or "").startswith("Создан из листа месяца") and wi.norm_name(x.description) == wi.norm_name(f"Проект {r.name}")]
                pay = (ours or pays or [None])[0]
            if pay:
                _log(db, s, batch, "payments", pay, "linked", f"Найден проект «{partner.name} — {pay.description}»", user, row=r)
            else:
                pay = Payment(
                    company_slug=s.company_slug, partner_id=partner.id, payment_type="recurring",
                    description=(r.name.strip() if sub_project else f"Проект {r.name.strip()}")[:300],
                    amount=_f(r.contract_sum), status="pending", project_category="smm", notify_accounting=False,
                    day_of_month=r.pay_day, billing_notes=f"Создан из листа месяца {ml}" + (f" · PM {r.pm}" if r.pm else ""),
                )
                db.add(pay)
                db.flush()
                _log(db, s, batch, "payments", pay, "created", f"Новый проект «{r.name}»", user, _f(r.contract_sum), r)
            if opts["receivable"] and _f(r.contract_sum) > 0:
                pm = db.query(PaymentMonth).filter(PaymentMonth.payment_id == pay.id, PaymentMonth.month == s.period_month).order_by(PaymentMonth.id).first()
                if pm:
                    _log(db, s, batch, "payment_months", pm, "linked", f"В графике уже есть строка за {ml}: {r.name}", user, _f(pm.amount), r)
                else:
                    pm = PaymentMonth(payment_id=pay.id, month=s.period_month, due_date=_due_date(s.period_month, r.pay_day),
                                      amount=_f(r.contract_sum), status="pending", description=f"{r.name} {ml}"[:300], note=SOURCE_NOTE)
                    db.add(pm)
                    db.flush()
                    _log(db, s, batch, "payment_months", pm, "created", f"Ожидается оплата за {ml}: {r.name}", user, _f(r.contract_sum), r,
                         section="Дебиторка · график оплат")
            if opts["costs"]:
                for key, v in _loads(r.costs_json, {}).items():
                    if _f(v) <= 0 or key not in cols:
                        continue
                    c = cols[key]
                    e = _expense(db, s, user, f"{c['label']} · {r.name}", _f(v), c.get("flow_category") or "contractor",
                                 payment_id=pay.id, cost_cat=c.get("cost_category") or "contractor")
                    _log(db, s, batch, "cash_flow_entries", e, "created", e.label, user, _f(v), r, key, section="ДДС · расход + Projects Cost")
        elif r.block == "fixed":
            if opts["fixed"] and _f(r.amount) > 0:
                e = _expense(db, s, user, r.name, _f(r.amount), r.category or "other")
                _log(db, s, batch, "cash_flow_entries", e, "created", f"Постоянный расход: {r.name}", user, _f(r.amount), r)
            if opts["dev"] and _f(r.dev_amount) > 0:
                e = _expense(db, s, user, f"Развитие · {r.name}", _f(r.dev_amount), "fund_development")
                _log(db, s, batch, "cash_flow_entries", e, "created", e.label, user, _f(r.dev_amount), r, "dev", section="ДДС · бюджет на развитие")
        elif r.block == "salary" and opts["salary"] and _f(r.amount) > 0:
            who = " · ".join(x for x in [(r.name or "").strip(), (r.employee or "").strip()] if x) or "сотрудник"
            e = _expense(db, s, user, f"ЗП · {who}", _f(r.amount), "salary", recipient=r.employee)
            _log(db, s, batch, "cash_flow_entries", e, "created", e.label, user, _f(r.amount), r, section="ДДС · расход (зарплата)")
        elif r.block == "subscription" and opts["subscriptions"]:
            it = db.query(SubscriptionItem).filter(SubscriptionItem.company_slug == s.company_slug, func.lower(SubscriptionItem.name) == r.name.strip().lower()).first()
            if it:
                _log(db, s, batch, "subscription_items", it, "linked", f"Подписка «{it.name}» уже есть", user, row=r)
            else:
                usd = r.amount_usd is not None
                it = SubscriptionItem(company_slug=s.company_slug, category="services", name=r.name.strip()[:300], status="active",
                                      amount=r.amount_usd if usd else r.amount, currency="USD" if usd else "UZS", recurrence="monthly",
                                      notes=f"Из листа месяца {ml}")
                db.add(it)
                db.flush()
                _log(db, s, batch, "subscription_items", it, "created", f"Новая подписка «{it.name}»", user, r.amount_usd if usd else r.amount, r)
    db.flush()
    # Факты, внесённые ещё в черновике
    for r in rows:
        units = {(f.kind, f.cost_key or "") for f in db.query(WwFact).filter(WwFact.row_id == r.id).all()}
        for kind, key in units:
            _reapply_unit(db, s, r, kind, key, user)
    s.status, s.posted_by, s.posted_at = "posted", user.name, datetime.now(timezone.utc)


@router.post("/sheet/{sheet_id}/post")
def post_sheet(sheet_id: int, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    _ensure(db, user, money=True)
    s = _sheet(db, sheet_id)
    if s.status == "posted":
        raise HTTPException(status_code=400, detail="Лист уже проведён")
    _post_core(db, s, user)
    db.commit()
    return _view(db, s)


def _blocking_sheets(db: Session, s: WwSheet) -> List[str]:
    """Другие проведённые листы, которые опираются на партнёров/проекты, созданные этим листом."""
    mine = db.query(WwPosting).filter(WwPosting.sheet_id == s.id, WwPosting.reverted_at.is_(None), WwPosting.action == "created",
                                      WwPosting.target.in_(("partners", "payments"))).all()
    keys = {(p.target, p.target_id) for p in mine}
    if not keys:
        return []
    others = db.query(WwPosting).filter(WwPosting.company_slug == s.company_slug, WwPosting.sheet_id != s.id, WwPosting.sheet_id != 0,
                                        WwPosting.reverted_at.is_(None), WwPosting.action == "linked",
                                        WwPosting.target.in_(("partners", "payments"))).all()
    ids = {p.sheet_id for p in others if (p.target, p.target_id) in keys}
    if not ids:
        return []
    return [_month_label(x.period_month) for x in db.query(WwSheet).filter(WwSheet.id.in_(ids)).order_by(WwSheet.period_month).all()]


@router.post("/sheet/{sheet_id}/rollback")
def rollback_sheet(sheet_id: int, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    """Откат проведения: всё созданное листом удаляется, изменённое возвращается. Лист и факты остаются в черновике."""
    _ensure(db, user, money=True)
    s = _sheet(db, sheet_id)
    if s.status != "posted":
        raise HTTPException(status_code=400, detail="Лист не проведён — откатывать нечего")
    blocking = _blocking_sheets(db, s)
    if blocking:
        raise HTTPException(status_code=400, detail="Этот лист создал клиентов и проекты, на которые опираются более поздние листы: "
                            + ", ".join(blocking) + ". Сначала откатите их (или весь импорт целиком).")
    active = db.query(WwPosting).filter(WwPosting.sheet_id == s.id, WwPosting.reverted_at.is_(None)).all()
    n = _revert(db, active)
    s.status, s.posted_by, s.posted_at = "draft", None, None
    db.commit()
    return {**_view(db, s), "reverted": n}


@router.get("/sheet/{sheet_id}/journal")
def journal(sheet_id: int, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    _ensure(db, user)
    s = _sheet(db, sheet_id)
    names = {r.id: (r.name, r.block, r.employee) for r in db.query(WwRow).filter(WwRow.sheet_id == s.id).all()}
    rows = db.query(WwPosting).filter(WwPosting.sheet_id == s.id).order_by(WwPosting.id.desc()).limit(2000).all()
    return [
        {
            "id": p.id, "batch": p.batch, "row_id": p.row_id, "row_name": (names.get(p.row_id) or ("", "", ""))[0],
            "block": (names.get(p.row_id) or ("", "", ""))[1], "target": p.target, "target_id": p.target_id, "action": p.action,
            "section": p.section, "label": p.label, "amount": _f(p.amount) if p.amount is not None else None,
            "created_by": p.created_by, "created_at": p.created_at.isoformat() if p.created_at else None,
            "reverted": p.reverted_at is not None,
        }
        for p in rows
    ]


# ---------- Факты оплат ----------

class FactIn(BaseModel):
    kind: str  # income | expense
    cost_key: str = ""
    amount: float
    paid_on: date
    method: str = "transfer"
    note: Optional[str] = None


def _check_fact(r: WwRow, kind: str, cost_key: str, amount: float, paid_on: date, method: str) -> None:
    if kind not in ("income", "expense"):
        raise HTTPException(status_code=400, detail="Неизвестный вид оплаты")
    if kind == "income" and r.block != "project":
        raise HTTPException(status_code=400, detail="Поступление отмечается только у проекта")
    if r.block == "subscription":
        raise HTTPException(status_code=400, detail="Оплата подписок идёт строкой «Подписка» в постоянных расходах")
    if amount <= 0:
        raise HTTPException(status_code=400, detail="Сумма должна быть больше нуля")
    if paid_on > date.today():
        raise HTTPException(status_code=400, detail="Дата оплаты не может быть в будущем")
    if method not in ("transfer", "cash", "card"):
        raise HTTPException(status_code=400, detail="Способ: перечисление, наличные или карта")
    if kind == "expense" and r.block == "project" and not cost_key:
        raise HTTPException(status_code=400, detail="Не указана колонка расхода")


@router.post("/rows/{row_id}/facts")
def add_fact(row_id: int, body: FactIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    _ensure(db, user, money=True)
    r = _row(db, row_id)
    s = _sheet(db, r.sheet_id)
    key = body.cost_key if (body.kind == "expense" and r.block == "project") else ""
    _check_fact(r, body.kind, key, body.amount, body.paid_on, body.method)
    f = WwFact(company_slug=s.company_slug, sheet_id=s.id, row_id=r.id, kind=body.kind, cost_key=key, amount=body.amount,
               paid_on=body.paid_on, method=body.method, note=(body.note or "").strip() or None, created_by=user.name)
    db.add(f)
    db.flush()
    if s.status == "posted":
        _reapply_unit(db, s, r, body.kind, key, user)
    db.commit()
    return _view(db, s)


@router.delete("/facts/{fact_id}")
def delete_fact(fact_id: int, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    _ensure(db, user, money=True)
    f = db.query(WwFact).filter(WwFact.id == fact_id, WwFact.company_slug == _slug()).first()
    if not f:
        raise HTTPException(status_code=404, detail="Оплата не найдена")
    r, s = _row(db, f.row_id), _sheet(db, f.sheet_id)
    kind, key = f.kind, f.cost_key or ""
    db.delete(f)
    db.flush()
    if s.status == "posted":
        _reapply_unit(db, s, r, kind, key, user)
    db.commit()
    return _view(db, s)


class BulkIn(BaseModel):
    what: str  # expenses | salary | fixed | project_costs | income_file
    paid_on: date
    method: str = "transfer"


@router.post("/sheet/{sheet_id}/facts/bulk")
def bulk_facts(sheet_id: int, body: BulkIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    """Отметить одной датой всё неоплаченное: расходы (все или по блоку) либо поступления, которые в файле не красные."""
    _ensure(db, user, money=True)
    s = _sheet(db, sheet_id)
    if body.paid_on > date.today():
        raise HTTPException(status_code=400, detail="Дата оплаты не может быть в будущем")
    if body.what not in ("expenses", "salary", "fixed", "project_costs", "income_file"):
        raise HTTPException(status_code=400, detail="Неизвестная операция")
    view = _view(db, s)
    rows = {r.id: r for r in db.query(WwRow).filter(WwRow.sheet_id == s.id).all()}
    todo: List[Tuple[WwRow, str, str, float]] = []
    if body.what == "income_file":
        for it in view["rows"]["project"]:
            if not it["file_unpaid"] and it["income"]["left"] > 0.5 and (it["file_paid"] or 0) > 0:
                todo.append((rows[it["id"]], "income", "", min(it["income"]["left"], it["file_paid"])))
    else:
        if body.what in ("expenses", "project_costs"):
            for it in view["rows"]["project"]:
                todo += [(rows[it["id"]], "expense", k, c["left"]) for k, c in it["costs"].items() if c["left"] > 0.5]
        for block in ("fixed", "salary"):
            if body.what in ("expenses", block):
                todo += [(rows[it["id"]], "expense", "", it["pay"]["left"]) for it in view["rows"][block] if it["pay"]["left"] > 0.5]
    for r, kind, key, amount in todo:
        db.add(WwFact(company_slug=s.company_slug, sheet_id=s.id, row_id=r.id, kind=kind, cost_key=key, amount=amount,
                      paid_on=body.paid_on, method=body.method, note="отмечено списком", created_by=user.name))
    db.flush()
    if s.status == "posted":
        for r, kind, key, _ in todo:
            _reapply_unit(db, s, r, kind, key, user)
    db.commit()
    return {**_view(db, s), "marked": len(todo)}

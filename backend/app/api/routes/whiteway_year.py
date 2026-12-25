"""Режим WhiteWay: загрузка всей книги P&L за год.

Файл → анализ (код + при наличии ключа Claude — ИИ) → план предложений. Человек принимает или отклоняет каждое.
«Применить» записывает принятое одной транзакцией: либо всё, либо ничего. Каждая запись — в журнале, импорт откатывается целиком.
"""
from __future__ import annotations

import json
import secrets
import threading
import uuid
from datetime import date, datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, File, HTTPException, UploadFile
from pydantic import BaseModel
from sqlalchemy import func
from sqlalchemy.orm import Session

from app.api.routes import whiteway_sheet as ws
from app.api.routes.company_settings import get_claude_api_key, get_claude_model
from app.core import whiteway_import as wi
from app.core import whiteway_plan as wp
from app.core.security import get_current_user, get_password_hash
from app.db.database import get_db, open_session_for_company, reset_company_context, set_company_context
from app.models.partner import Partner
from app.models.pl_manual_line import PlManualLine, PlManualMonthCell
from app.models.subscription_item import SubscriptionItem
from app.models.user import User
from app.models.whiteway_sheet import WwFact, WwImport, WwPosting, WwRow, WwSheet

router = APIRouter(prefix="/api/whiteway/imports", tags=["whiteway"])

UPLOAD_DIR = Path(__file__).resolve().parent.parent.parent.parent / "uploads" / "whiteway"
BUSY = ("analyzing", "applying", "reverting")
# Ход фоновой работы: в памяти процесса, чтобы не писать в базу посреди большой транзакции
_PROGRESS: Dict[int, str] = {}


def _imp(db: Session, import_id: int) -> WwImport:
    imp = db.query(WwImport).filter(WwImport.id == import_id, WwImport.company_slug == ws._slug()).first()
    if not imp:
        raise HTTPException(status_code=404, detail="Загрузка не найдена")
    return imp


def _brief(imp: WwImport) -> Dict[str, Any]:
    return {
        "id": imp.id, "filename": imp.filename, "year": imp.year, "status": imp.status,
        "stage": _PROGRESS.get(imp.id) or imp.stage, "error": imp.error, "model": imp.model,
        "created_by": imp.created_by, "created_at": imp.created_at.isoformat() if imp.created_at else None,
        "applied_by": imp.applied_by, "applied_at": imp.applied_at.isoformat() if imp.applied_at else None,
    }


def _detail(imp: WwImport) -> Dict[str, Any]:
    return {**_brief(imp), "plan": ws._loads(imp.plan_json, None), "result": ws._loads(imp.result_json, None)}


def _existing(db: Session, slug: str) -> Dict[str, Any]:
    return {
        "partners": [n for (n,) in db.query(Partner.name).filter(Partner.company_slug == slug, Partner.is_deleted == False, Partner.trashed_at.is_(None)).all()],  # noqa: E712
        "users": [n for (n,) in db.query(User.name).filter(User.company_slug == slug, User.is_active == True).all()],  # noqa: E712
        "subscriptions": [n for (n,) in db.query(SubscriptionItem.name).filter(SubscriptionItem.company_slug == slug).all()],
        "sheets": {m: st for m, st in db.query(WwSheet.period_month, WwSheet.status).filter(WwSheet.company_slug == slug).all()},
    }


# ---------- Анализ ----------

def _analyze(slug: str, import_id: int, api_key: Optional[str], model: str) -> None:
    set_company_context(slug)  # поток свой: метка компании нужна журналу запросов Claude
    db = open_session_for_company(slug)
    try:
        imp = db.query(WwImport).filter(WwImport.id == import_id).first()
        if not imp:
            return
        try:
            _PROGRESS[import_id] = "Читаю вкладки месяцев…"
            content = (UPLOAD_DIR / imp.stored_name).read_bytes()
            plan = wp.build_plan(content, imp.filename or "", _existing(db, slug), date.today())
            if api_key:
                _PROGRESS[import_id] = "ИИ проверяет клиентов, статьи расходов и итоги…"
                wp.ai_review(plan, api_key, model)
                imp.model = plan["ai"].get("model")
            imp.plan_json, imp.year, imp.status, imp.stage = json.dumps(plan, ensure_ascii=False, default=str), plan["year"], "review", None
        except wi.SheetImportError as e:
            imp.status, imp.error = "error", str(e)
        except Exception as e:  # noqa: BLE001
            imp.status, imp.error = "error", f"Не удалось разобрать файл: {e}"[:600]
        db.commit()
    finally:
        _PROGRESS.pop(import_id, None)
        db.close()


@router.post("")
async def upload(file: UploadFile = File(...), db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    """Загрузка книги P&L. В финансы ничего не пишется — только строится план."""
    ws._ensure(db, user, money=True)
    content = await ws._read_upload(file)
    UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
    stored = f"{uuid.uuid4().hex}.xlsx"
    (UPLOAD_DIR / stored).write_bytes(content)
    imp = WwImport(company_slug=ws._slug(), filename=(file.filename or "")[:300], stored_name=stored, status="analyzing", created_by=user.name)
    db.add(imp)
    db.commit()
    threading.Thread(target=_analyze, args=(ws._slug(), imp.id, get_claude_api_key(db), get_claude_model(db)), daemon=True).start()
    return _brief(imp)


@router.get("")
def list_imports(db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    ws._ensure(db, user)
    rows = db.query(WwImport).filter(WwImport.company_slug == ws._slug()).order_by(WwImport.id.desc()).limit(30).all()
    return {"imports": [_brief(i) for i in rows], "claude_ready": bool(get_claude_api_key(db)), "can_apply": user.role in ws.MONEY_ROLES}


@router.get("/{import_id}")
def get_import(import_id: int, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    ws._ensure(db, user)
    return _detail(_imp(db, import_id))


class DecisionsIn(BaseModel):
    decisions: Dict[str, bool] = {}
    team: Dict[str, bool] = {}  # ключ сотрудника → создавать ли


@router.put("/{import_id}/decisions")
def set_decisions(import_id: int, body: DecisionsIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    ws._ensure(db, user, money=True)
    imp = _imp(db, import_id)
    if imp.status != "review":
        raise HTTPException(status_code=400, detail="Решения можно менять только до применения")
    plan = ws._loads(imp.plan_json, {})
    for p in plan.get("proposals", []):
        if p["id"] in body.decisions and not p.get("locked"):
            p["decision"] = bool(body.decisions[p["id"]])
    for t in plan.get("team", []):
        if t["key"] in body.team and not t.get("existing"):
            t["create"] = bool(body.team[t["key"]])
    n_team = sum(1 for t in plan.get("team", []) if t.get("create"))
    for p in plan.get("proposals", []):
        if p["id"] == "y:team":
            p["title"], p["count"] = f"Команда: создать {n_team} сотрудников", n_team
    imp.plan_json = json.dumps(plan, ensure_ascii=False, default=str)
    db.commit()
    return _detail(imp)


@router.post("/{import_id}/reject")
def reject(import_id: int, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    ws._ensure(db, user, money=True)
    imp = _imp(db, import_id)
    if imp.status not in ("review", "error"):
        raise HTTPException(status_code=400, detail="Отклонить можно только план, который ещё не применён")
    imp.status = "rejected"
    db.commit()
    return _brief(imp)


# ---------- Применение ----------

def _year_log(db: Session, imp: WwImport, target: str, obj: Any, action: str, label: str, user: User,
              amount: Any = None, prev: Optional[Dict[str, Any]] = None) -> None:
    db.add(WwPosting(company_slug=imp.company_slug, sheet_id=0, import_id=imp.id, batch=1, cost_key="", target=target, target_id=obj.id,
                     action=action, section=ws.SECTIONS[target], label=label[:400], amount=amount,
                     prev_json=json.dumps(prev, default=str) if prev is not None else None, created_by=user.name))


def _create_team(db: Session, imp: WwImport, plan: Dict[str, Any], user: User) -> int:
    existing = {wi.norm_name((u.name or "").split(" ")[0]) for u in db.query(User).filter(User.company_slug == imp.company_slug).all()}
    n = 0
    for t in plan.get("team", []):
        if not t.get("create") or t["key"] in existing:
            continue
        email = f"{wi._translit(t['key']) or 'member'}-{secrets.token_hex(3)}@team.{imp.company_slug}.local"
        u = User(company_slug=imp.company_slug, name=t["name"][:100], email=email, role=t["role"], is_active=True, web_access=False,
                 hashed_password=get_password_hash(secrets.token_urlsafe(24)))
        db.add(u)
        db.flush()
        _year_log(db, imp, "users", u, "created", f"{'Менеджер' if t['role'] == 'manager' else 'Сотрудник'} «{u.name}»" + (f" · {t['job']}" if t.get("job") else ""), user)
        existing.add(t["key"])
        n += 1
    return n


def _create_tab_subscriptions(db: Session, imp: WwImport, plan: Dict[str, Any], user: User) -> int:
    """Сервисы из вкладки «Подписки», которых нет в блоках месяцев."""
    have = {wi.norm_name(n) for (n,) in db.query(SubscriptionItem.name).filter(SubscriptionItem.company_slug == imp.company_slug).all()}
    n = 0
    for s in plan.get("subscriptions", []):
        if s["key"] in have or s.get("source") == "месяцы":
            continue
        it = SubscriptionItem(company_slug=imp.company_slug, category="services", name=s["name"][:300], status="active", amount=s.get("amount_usd"),
                              currency="USD", recurrence="yearly" if s.get("yearly") else "monthly", notes=f"Из книги P&L {plan.get('year')}")
        db.add(it)
        db.flush()
        _year_log(db, imp, "subscription_items", it, "created", f"Новая подписка «{it.name}»", user, s.get("amount_usd"))
        have.add(s["key"])
        n += 1
    return n


def _founders(db: Session, imp: WwImport, month: str, founders: Dict[str, float], user: User) -> List[str]:
    lines = db.query(PlManualLine).filter(PlManualLine.company_slug == imp.company_slug, PlManualLine.section == "expenses_fixed").all()
    skipped = []
    for name, amount in founders.items():
        key = wi.norm_name(name)
        line = next((ln for ln in lines if wi.norm_name(ln.label).startswith(key)), None)
        if not line:
            skipped.append(name)
            continue
        cell = db.query(PlManualMonthCell).filter(PlManualMonthCell.line_id == line.id, PlManualMonthCell.period_month == month).first()
        label = f"P&L {ws._month_label(month)}: {line.label}"
        if cell:
            prev = {"amount_uzs": ws._f(cell.amount_uzs)}
            cell.amount_uzs = amount
            db.flush()
            _year_log(db, imp, "pl_manual_month_cells", cell, "updated", label, user, amount, prev)
        else:
            cell = PlManualMonthCell(line_id=line.id, period_month=month, amount_uzs=amount, amount_usd=0)
            db.add(cell)
            db.flush()
            _year_log(db, imp, "pl_manual_month_cells", cell, "created", label, user, amount)
    return skipped


def _apply_plan(db: Session, imp: WwImport, plan: Dict[str, Any], user: User) -> Dict[str, Any]:
    today = date.today()
    dec = {p["id"]: bool(p.get("decision")) and not p.get("locked") for p in plan.get("proposals", [])}
    clients = {c["key"]: c for c in plan.get("clients", [])}
    alias = {p["id"][2:]: True for p in plan.get("proposals", []) if p["kind"] == "alias" and dec.get(p["id"])}
    ai_alias = {a["key"]: a["same_as"] for a in (plan.get("ai") or {}).get("aliases", []) if alias.get(a["key"])}
    result: Dict[str, Any] = {"months": [], "team_created": 0, "subscriptions_created": 0, "notes": []}

    if dec.get("y:team"):
        _PROGRESS[imp.id] = "Создаю команду…"
        result["team_created"] = _create_team(db, imp, plan, user)
    if dec.get("y:subscriptions"):
        result["subscriptions_created"] = _create_tab_subscriptions(db, imp, plan, user)

    for m in plan.get("months", []):
        mo = m["month"]
        if not dec.get(f"m:{mo}:sheet"):
            continue
        _PROGRESS[imp.id] = f"Провожу {m['label'].lower()}…"
        on = lambda kind: dec.get(f"m:{mo}:{kind}", False)  # noqa: E731
        opts = {"receivable": on("receivable"), "costs": on("costs"), "fixed": on("fixed"), "salary": on("salary"), "dev": on("dev"),
                "subscriptions": bool(dec.get("y:subscriptions"))}
        s = db.query(WwSheet).filter(WwSheet.company_slug == imp.company_slug, WwSheet.period_month == mo).first()
        if s and s.status == "posted":
            result["notes"].append(f"{m['label']}: лист уже был проведён — пропущен.")
            continue
        if s:
            db.query(WwFact).filter(WwFact.sheet_id == s.id).delete(synchronize_session=False)
            db.query(WwRow).filter(WwRow.sheet_id == s.id).delete(synchronize_session=False)
        else:
            s = WwSheet(company_slug=imp.company_slug, period_month=mo, status="draft", created_by=user.name)
            db.add(s)
            db.flush()
        parsed = json.loads(json.dumps(m["parsed"]))
        for p in parsed["projects"]:
            c = clients.get(wi.norm_name(p["name"])) or {}
            partner = ai_alias.get(c.get("key", "")) or c.get("partner")
            p["client"] = partner if partner and wi.norm_name(partner) != wi.norm_name(p["name"]) else None
            p["pay_day"] = c.get("pay_day")
            p["start_date"] = date.fromisoformat(p["start_date"]) if p.get("start_date") else None
        for key in ("projects", "fixed", "subscriptions"):
            for it in parsed[key]:
                if not (it.get("name") or "").strip():
                    it["name"] = f"Без названия (строка {it.get('source_row') or '?'})"
        s.source, s.filename, s.import_id = "file", imp.filename, imp.id
        s.options_json = json.dumps(opts)
        s.cost_columns_json = json.dumps(parsed["cost_columns"] or wi.DEFAULT_COST_COLUMNS, ensure_ascii=False)
        s.declared_json = json.dumps(parsed.get("declared") or {})
        s.import_report_json = json.dumps({
            "sheet": m["tab"], "filename": imp.filename, "by": user.name, "at": datetime.now(timezone.utc).isoformat(),
            "counts": {k: len(parsed[k]) for k in ("projects", "fixed", "salary", "subscriptions")},
            "cost_columns": [c["label"] for c in parsed["cost_columns"]],
            "unpaid_in_file": [p["name"] for p in parsed["projects"] if p["file_unpaid"]],
        }, ensure_ascii=False)
        ws._add_rows(db, s, parsed)
        db.flush()
        rows = db.query(WwRow).filter(WwRow.sheet_id == s.id).order_by(WwRow.sort, WwRow.id).all()
        last = ws._last_day(mo)

        def fact(r: WwRow, kind: str, key: str, amount: float, paid_on: date) -> None:
            db.add(WwFact(company_slug=s.company_slug, sheet_id=s.id, row_id=r.id, kind=kind, cost_key=key, amount=amount,
                          paid_on=min(paid_on, today), method="transfer", note="Из книги P&L", created_by=user.name))

        income_n = 0
        for r in rows:
            if r.block == "project":
                if on("income") and opts["receivable"] and not r.file_unpaid and ws._f(r.contract_sum) > 0 and ws._f(r.file_paid) > 0:
                    fact(r, "income", "", ws._f(r.file_paid), ws._due_date(mo, r.pay_day))
                    income_n += 1
                if on("paid") and opts["costs"]:
                    for key, v in ws._loads(r.costs_json, {}).items():
                        if ws._f(v) > 0:
                            fact(r, "expense", key, ws._f(v), last)
            elif r.block in ("fixed", "salary") and on("paid"):
                if opts[r.block] and ws._f(r.amount) > 0:
                    fact(r, "expense", "", ws._f(r.amount), last)
                if r.block == "fixed" and opts["dev"] and ws._f(r.dev_amount) > 0:
                    fact(r, "expense", "dev", ws._f(r.dev_amount), last)
        db.flush()
        if any(opts[k] for k in ("receivable", "costs", "fixed", "salary", "dev")):
            ws._post_core(db, s, user)
        if on("founders") and m.get("founders"):
            skipped = _founders(db, imp, mo, m["founders"], user)
            if skipped:
                result["notes"].append(f"{m['label']}: в P&L нет строки учредителя для «{', '.join(skipped)}» — пропущено.")
        db.flush()
        result["months"].append({"month": mo, "label": m["label"], "sheet_id": s.id, "status": s.status, "income_marked": income_n})
    return result


def _journal_summary(db: Session, imp: WwImport) -> Dict[str, Any]:
    q = (
        db.query(WwPosting.sheet_id, WwPosting.section, WwPosting.action, func.count(WwPosting.id), func.coalesce(func.sum(WwPosting.amount), 0))
        .filter(WwPosting.import_id == imp.id, WwPosting.reverted_at.is_(None), WwPosting.action != "linked")
        .group_by(WwPosting.sheet_id, WwPosting.section, WwPosting.action).all()
    )
    sheets = {s.id: s.period_month for s in db.query(WwSheet).filter(WwSheet.import_id == imp.id).all()}
    by_month: Dict[str, List[Dict[str, Any]]] = {}
    totals: Dict[str, Dict[str, Any]] = {}
    for sheet_id, section, action, n, amount in q:
        key = sheets.get(sheet_id, "year")
        by_month.setdefault(key, []).append({"section": section, "action": action, "count": n, "amount": float(amount or 0)})
        t = totals.setdefault(f"{section}|{action}", {"section": section, "action": action, "count": 0, "amount": 0.0})
        t["count"] += n
        t["amount"] += float(amount or 0)
    return {"by_month": by_month, "totals": sorted(totals.values(), key=lambda x: (x["section"], x["action"]))}


def _run(slug: str, import_id: int, user_id: int, what: str) -> None:
    """Фоновая работа: применение или откат. Одна транзакция — при ошибке в финансах не остаётся ничего."""
    token = set_company_context(slug)
    db = open_session_for_company(slug)
    try:
        imp = db.query(WwImport).filter(WwImport.id == import_id).first()
        user = db.query(User).filter(User.id == user_id).first()
        if not imp or not user:
            return
        before = imp.status
        try:
            if what == "apply":
                plan = json.loads(imp.plan_json)
                result = _apply_plan(db, imp, plan, user)
                db.flush()
                result["journal"] = _journal_summary(db, imp)
                imp.result_json = json.dumps(result, ensure_ascii=False, default=str)
                imp.status, imp.applied_by, imp.applied_at, imp.error = "applied", user.name, datetime.now(timezone.utc), None
            else:
                _PROGRESS[import_id] = "Откатываю записи…"
                active = db.query(WwPosting).filter(WwPosting.import_id == imp.id, WwPosting.reverted_at.is_(None)).all()
                n = ws._revert(db, active)
                for s in db.query(WwSheet).filter(WwSheet.import_id == imp.id).all():
                    s.status, s.posted_by, s.posted_at = "draft", None, None
                prev = ws._loads(imp.result_json, {}) or {}
                imp.result_json = json.dumps({**prev, "reverted": n, "journal": {"by_month": {}, "totals": []}}, ensure_ascii=False, default=str)
                imp.status, imp.error = "reverted", None
            db.commit()
        except Exception as e:  # noqa: BLE001
            db.rollback()
            imp = db.query(WwImport).filter(WwImport.id == import_id).first()
            detail = getattr(e, "detail", None) or str(e)
            if imp:
                imp.status = "review" if what == "apply" else "applied"
                imp.error = (("Не применено — в систему ничего не записано. " if what == "apply" else "Откат не выполнен — данные остались как были. ") + str(detail))[:800]
                db.commit()
            _ = before
    finally:
        _PROGRESS.pop(import_id, None)
        db.close()
        reset_company_context(token)


def _start(db: Session, imp: WwImport, user: User, what: str, status: str) -> Dict[str, Any]:
    busy = db.query(WwImport).filter(WwImport.company_slug == imp.company_slug, WwImport.status.in_(("applying", "reverting"))).first()
    if busy:
        raise HTTPException(status_code=409, detail="Сейчас уже выполняется другая загрузка — дождитесь её окончания")
    imp.status, imp.error = status, None
    db.commit()
    threading.Thread(target=_run, args=(imp.company_slug, imp.id, user.id, what), daemon=True).start()
    return _brief(imp)


@router.post("/{import_id}/apply")
def apply(import_id: int, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    ws._ensure(db, user, money=True)
    imp = _imp(db, import_id)
    if imp.status != "review":
        raise HTTPException(status_code=400, detail="Этот план уже применён или отклонён")
    plan = ws._loads(imp.plan_json, {})
    if not any(p.get("decision") and not p.get("locked") for p in plan.get("proposals", []) if p["kind"] == "sheet"):
        raise HTTPException(status_code=400, detail="Не выбран ни один месяц")
    return _start(db, imp, user, "apply", "applying")


@router.post("/{import_id}/revert")
def revert(import_id: int, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    """Откат всего импорта: созданное удаляется, изменённое возвращается. Листы месяцев остаются черновиками."""
    ws._ensure(db, user, money=True)
    imp = _imp(db, import_id)
    if imp.status != "applied":
        raise HTTPException(status_code=400, detail="Откатить можно только применённую загрузку")
    return _start(db, imp, user, "revert", "reverting")


@router.get("/{import_id}/journal")
def journal(import_id: int, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    ws._ensure(db, user)
    return _journal_summary(db, _imp(db, import_id))


def recover_interrupted() -> None:
    """После перезапуска сервера фоновая работа по импорту уже не идёт — возвращаем импорту понятный статус.

    Применение и откат идут одной транзакцией, поэтому прерванные ничего не записали: статус просто откатывается назад.
    """
    from app.db.database import iter_registered_company_slugs

    seen = set()
    for slug in iter_registered_company_slugs():
        db = open_session_for_company(slug)
        try:
            key = str(db.get_bind().url)
            if key in seen:
                continue
            seen.add(key)
            for old, new, msg in (
                ("analyzing", "error", "Сервер перезапустился во время разбора. Загрузите файл ещё раз."),
                ("applying", "review", "Сервер перезапустился во время применения — в систему ничего не записано. Примените ещё раз."),
                ("reverting", "applied", "Сервер перезапустился во время отката — откат не выполнен. Запустите его ещё раз."),
            ):
                db.query(WwImport).filter(WwImport.status == old).update({"status": new, "error": msg}, synchronize_session=False)
            db.commit()
        except Exception:  # noqa: BLE001
            db.rollback()
        finally:
            db.close()

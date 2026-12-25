"""Режим Events: «Введение» (загрузка файлов, разбор ИИ) и «Сметы и расходы» (сверка по проектам)."""
from __future__ import annotations

import json
import logging
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, File, HTTPException, UploadFile
from pydantic import BaseModel
from sqlalchemy.orm import Session

from app.api.routes.company_settings import _key_row, company_has_feature, get_claude_api_key, get_claude_model
from app.core import event_ai, event_checks
from app.core.security import get_current_user
from app.db.database import get_db, get_request_company, open_session_for_company, set_company_context
from app.models.company_setting import CompanySetting
from app.models.event_control import EventDocument, EventLineLog, EventLineMark, EventProject
from app.models.user import User

log = logging.getLogger(__name__)
router = APIRouter(prefix="/api/event-control", tags=["event-control"])

UPLOAD_DIR = Path(__file__).resolve().parent.parent.parent.parent / "uploads" / "event_control"
MAX_FILE_BYTES = 15 * 1024 * 1024
ALLOWED_ROLES = {"admin", "manager", "financier", "administration"}
KIND_LABELS = {"estimate": "Смета для клиента", "expense_sheet": "Учётный лист расходов", "other": "Неизвестный тип файла"}


def _slug() -> str:
    return get_request_company()


def _ensure(db: Session, user: User) -> None:
    if not company_has_feature(db, "event_control"):
        raise HTTPException(status_code=404, detail="Раздел доступен только в режиме Events")
    if user.role not in ALLOWED_ROLES:
        raise HTTPException(status_code=403, detail="Нет доступа к разделу")


def _loads(raw: Optional[str], default: Any) -> Any:
    if not raw:
        return default
    try:
        return json.loads(raw)
    except json.JSONDecodeError:
        return default


def _count(issues: List[Dict[str, Any]]) -> Dict[str, int]:
    out = {"error": 0, "warning": 0, "info": 0}
    for it in issues:
        out[it.get("level", "info")] = out.get(it.get("level", "info"), 0) + 1
    return out


def _doc_out(d: EventDocument, full: bool = False) -> Dict[str, Any]:
    issues = _loads(d.issues_json, [])
    out: Dict[str, Any] = {
        "id": d.id, "project_id": d.project_id, "kind": d.kind, "kind_label": KIND_LABELS.get(d.kind or "", ""),
        "filename": d.filename, "status": d.status, "stage": d.stage, "error": d.error, "model": d.model,
        "summary": d.summary, "issue_counts": _count(issues), "created_by": d.created_by,
        "created_at": d.created_at.isoformat() if d.created_at else None,
        "finished_at": d.finished_at.isoformat() if d.finished_at else None,
        "tokens_in": d.tokens_in, "tokens_out": d.tokens_out,
    }
    if full:
        out.update(report=_loads(d.report_json, []), issues=issues, data=_loads(d.data_json, None))
    return out


def _f(v: Any) -> Optional[float]:
    return float(v) if v is not None else None


def _project_dict(p: EventProject) -> Dict[str, Any]:
    return {
        "id": p.id, "name": p.name, "client": p.client, "brand": p.brand, "event_date": p.event_date,
        "manager": p.manager, "contract_no": p.contract_no, "contract_sum_vat": _f(p.contract_sum_vat),
        "contract_sum_no_vat": _f(p.contract_sum_no_vat), "main_variant": p.main_variant,
    }


def _latest(db: Session, project_id: int, kind: str) -> Optional[EventDocument]:
    return (
        db.query(EventDocument)
        .filter(EventDocument.company_slug == _slug(), EventDocument.project_id == project_id,
                EventDocument.kind == kind, EventDocument.status == "done")
        .order_by(EventDocument.id.desc()).first()
    )


def _pick_variant(p: EventProject, estimate: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    variants = (estimate or {}).get("variants") or []
    if not variants:
        return None
    for v in variants:
        if p.main_variant and v.get("name") == p.main_variant:
            return v
    return variants[0]


# ---------- Обработка файла (в фоне) ----------

def _set_stage(db: Session, doc: EventDocument, stage: str) -> None:
    doc.stage = stage
    db.commit()


def _resolve_project(db: Session, slug: str, data: Dict[str, Any]) -> tuple[EventProject, bool]:
    info = data.get("project") or {}
    name = (info.get("name") or "").strip() or "Проект без названия"
    project: Optional[EventProject] = None
    mid = int(data.get("match_project_id") or 0)
    if mid:
        project = db.query(EventProject).filter(EventProject.id == mid, EventProject.company_slug == slug).first()
    if not project:
        for p in db.query(EventProject).filter(EventProject.company_slug == slug).all():
            if p.name.strip().lower() == name.lower():
                project = p
                break
    created = project is None
    if project is None:
        project = EventProject(company_slug=slug, name=name[:300])
        db.add(project)
    # Заполняем только пустые поля: вручную исправленное и данные прошлых файлов не затираем.
    for field in ("client", "brand", "event_date", "manager", "contract_no"):
        val = (info.get(field) or "").strip()
        if val and not getattr(project, field):
            setattr(project, field, val[:300] if field in ("client", "brand") else val[:120 if field == "event_date" else 200])
    for field in ("contract_sum_vat", "contract_sum_no_vat"):
        val = float(info.get(field) or 0)
        if val and not getattr(project, field):
            setattr(project, field, val)
    db.flush()
    return project, created


def _build_report(data: Dict[str, Any], project: EventProject, created: bool, issues: List[Dict[str, Any]], sheets: int, rows: int) -> List[Dict[str, Any]]:
    kind = data.get("kind")
    steps: List[Dict[str, Any]] = [
        {"title": "Файл прочитан", "detail": f"Листов: {sheets}, заполненных строк: {rows}"},
        {"title": f"Тип файла: {KIND_LABELS.get(kind or '', kind)}", "detail": data.get("summary") or ""},
        {
            "title": f"Проект «{project.name}» — {'создан новый' if created else 'файл добавлен в существующий'}",
            "detail": " · ".join(x for x in [project.client, project.event_date, project.manager] if x),
            "link": f"/events/projects?id={project.id}", "link_label": "Открыть проект",
        },
    ]
    if kind == "estimate":
        for v in data.get("variants") or []:
            s = event_checks.variant_sums(v)
            total = s["grand_total"] or s["lines_subtotal"]
            steps.append({
                "title": f"Смета «{v.get('name') or 'основная'}»: {len(v.get('lines') or [])} позиций",
                "detail": f"Сумма позиций {event_checks.fmt(s['lines_subtotal'])}, итог с АК и НДС {event_checks.fmt(total)}",
                "link": f"/events/projects?id={project.id}&tab=estimate", "link_label": "Вкладка «Смета»",
            })
    elif kind == "expense_sheet":
        s = event_checks.expense_sums(data)
        steps.append({
            "title": f"Расходы: {len(data.get('expenses') or [])} строк",
            "detail": f"С НДС {event_checks.fmt(s['sum_vat'])}, оплачено {event_checks.fmt(s['paid'])}, остаток {event_checks.fmt(s['remaining'])}",
            "link": f"/events/projects?id={project.id}&tab=expenses", "link_label": "Вкладка «Расходы»",
        })
    c = _count(issues)
    steps.append({
        "title": "Проверка арифметики: расхождений нет" if not (c["error"] or c["warning"]) else
                 f"Проверка арифметики: ошибок {c['error']}, предупреждений {c['warning']}",
        "detail": "Проверены суммы строк, разделов, итоги, комиссия и НДС" if kind == "estimate" else
                  "Проверены суммы, оплаты, остатки, итоги, прибыль и рентабельность",
        "link": f"/events/projects?id={project.id}&tab=check", "link_label": "Вкладка «Сверка»",
        "level": "error" if c["error"] else "warning" if c["warning"] else "ok",
    })
    return steps


def _process(slug: str, doc_id: int, api_key: str, model: str) -> None:
    set_company_context(slug)  # поток свой: метка компании нужна журналу запросов Claude
    db = open_session_for_company(slug)
    try:
        doc = db.query(EventDocument).filter(EventDocument.id == doc_id).first()
        if not doc:
            return
        try:
            _set_stage(db, doc, "reading")
            text = event_ai.xlsx_to_text((UPLOAD_DIR / doc.stored_name).read_bytes())
            sheets, rows = text.count("=== Лист"), sum(1 for ln in text.splitlines() if ln.startswith("R"))

            _set_stage(db, doc, "ai")
            existing = [
                {"id": p.id, "name": p.name, "client": p.client, "event_date": p.event_date}
                for p in db.query(EventProject).filter(EventProject.company_slug == slug).all()
            ]
            data, t_in, t_out, served = event_ai.extract_document(api_key, model, doc.filename, text, existing)
            doc.tokens_in, doc.tokens_out, doc.model = t_in, t_out, served
            if data.get("kind") == "other":
                raise event_ai.EventAIError(
                    "Файл не похож ни на смету, ни на учётный лист расходов. " + (data.get("summary") or "")
                )

            _set_stage(db, doc, "checking")
            issues = event_checks.check_document(data)
            for note in data.get("observations") or []:
                issues.append({"level": "info", "code": "ai_note", "text": f"Замечание ИИ: {note}"})

            _set_stage(db, doc, "saving")
            project, created = _resolve_project(db, slug, data)
            doc.project_id = project.id
            doc.kind = data.get("kind")
            doc.summary = data.get("summary")
            doc.data_json = json.dumps(data, ensure_ascii=False)
            doc.issues_json = json.dumps(issues, ensure_ascii=False)
            doc.report_json = json.dumps(_build_report(data, project, created, issues, sheets, rows), ensure_ascii=False)
            doc.status, doc.stage = "done", "done"
            db.flush()
            _carry_marks(db, doc)
        except event_ai.EventAIError as e:
            db.rollback()
            doc.status, doc.error = "error", str(e)
        except Exception as e:  # noqa: BLE001 — фоновый поток: любую ошибку показываем пользователю, а не теряем
            log.exception("event document %s failed", doc_id)
            db.rollback()
            doc.status, doc.error = "error", f"Внутренняя ошибка обработки: {e}"
        doc.finished_at = datetime.now(timezone.utc)
        db.commit()
    finally:
        db.close()


# ---------- Документы ----------

@router.get("/status")
def status(db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    """Доступен ли раздел пользователю и готов ли Claude API."""
    enabled = company_has_feature(db, "event_control") and user.role in ALLOWED_ROLES
    row = _key_row(db, _slug())  # ключ общий на всю систему
    return {
        "enabled": enabled,
        "claude_ready": bool(get_claude_api_key(db)) if enabled else False,
        "key_status": (row["status"] if row else None) if enabled else None,
        "key_error": (row["error"] if row else None) if enabled else None,
        "model": get_claude_model(db) if enabled else None,
    }


@router.get("/documents")
def list_documents(db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    _ensure(db, user)
    rows = db.query(EventDocument).filter(EventDocument.company_slug == _slug()).order_by(EventDocument.id.desc()).limit(100).all()
    names = {p.id: p.name for p in db.query(EventProject).filter(EventProject.company_slug == _slug()).all()}
    return [{**_doc_out(d), "project_name": names.get(d.project_id)} for d in rows]


@router.post("/upload")
async def upload(file: UploadFile = File(...), db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    _ensure(db, user)
    api_key = get_claude_api_key(db)
    if not api_key:
        raise HTTPException(status_code=400, detail="Не задан ключ Claude API. Администратор добавляет его в «Настройки → Claude API».")
    name = (file.filename or "file.xlsx").strip()
    if not name.lower().endswith((".xlsx", ".xlsm")):
        raise HTTPException(status_code=400, detail="Пока принимаются только файлы Excel (.xlsx). Старый .xls сохраните как .xlsx.")
    body = await file.read()
    if not body:
        raise HTTPException(status_code=400, detail="Файл пустой")
    if len(body) > MAX_FILE_BYTES:
        raise HTTPException(status_code=400, detail="Файл больше 15 МБ")
    UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
    stored = f"{uuid.uuid4().hex}.xlsx"
    (UPLOAD_DIR / stored).write_bytes(body)
    row = db.query(CompanySetting).filter(CompanySetting.company_slug == _slug()).first()
    model = get_claude_model(db)
    doc = EventDocument(
        company_slug=_slug(), filename=name[:400], stored_name=stored, status="processing", stage="received",
        model=model, created_by=user.name,
    )
    db.add(doc)
    db.commit()
    db.refresh(doc)
    threading.Thread(target=_process, args=(_slug(), doc.id, api_key, model), daemon=True).start()
    return _doc_out(doc, full=True)


def _get_doc(db: Session, doc_id: int) -> EventDocument:
    d = db.query(EventDocument).filter(EventDocument.id == doc_id, EventDocument.company_slug == _slug()).first()
    if not d:
        raise HTTPException(status_code=404, detail="Файл не найден")
    return d


@router.get("/documents/{doc_id}")
def get_document(doc_id: int, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    _ensure(db, user)
    d = _get_doc(db, doc_id)
    out = _doc_out(d, full=True)
    if d.project_id:
        p = db.query(EventProject).filter(EventProject.id == d.project_id).first()
        out["project_name"] = p.name if p else None
    return out


@router.post("/documents/{doc_id}/retry")
def retry_document(doc_id: int, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    """Повторный разбор файла, который не разобрался (ошибка ИИ, перезапуск сервера)."""
    _ensure(db, user)
    d = _get_doc(db, doc_id)
    if d.status != "error":
        raise HTTPException(status_code=400, detail="Повторить можно только файл, который не разобран")
    if not (UPLOAD_DIR / d.stored_name).is_file():
        raise HTTPException(status_code=400, detail="Исходный файл не сохранился. Удалите запись и загрузите файл заново.")
    api_key = get_claude_api_key(db)
    if not api_key:
        raise HTTPException(status_code=400, detail="Не задан ключ Claude API. Администратор добавляет его в «Настройки → Claude API».")
    model = get_claude_model(db)
    d.status, d.stage, d.error, d.model = "processing", "received", None, model
    db.commit()
    db.refresh(d)
    threading.Thread(target=_process, args=(_slug(), d.id, api_key, model), daemon=True).start()
    return _doc_out(d, full=True)


def recover_interrupted() -> None:
    """После перезапуска сервера фоновые разборы уже не идут: снимаем «вечную» обработку, чтобы файл можно было повторить."""
    from app.db.database import iter_registered_company_slugs

    seen = set()
    for slug in iter_registered_company_slugs():
        db = open_session_for_company(slug)
        try:
            key = str(db.get_bind().url)
            if key in seen:
                continue
            seen.add(key)
            db.query(EventDocument).filter(EventDocument.status == "processing").update(
                {"status": "error", "error": "Сервер перезапустился во время разбора. Нажмите «Разобрать заново»."},
                synchronize_session=False,
            )
            db.query(EventProject).filter(EventProject.ai_review_status == "running").update(
                {"ai_review_status": "error", "ai_review_error": "Сервер перезапустился во время проверки. Запустите её ещё раз."},
                synchronize_session=False,
            )
            db.commit()
        except Exception:  # noqa: BLE001 — восстановление не должно мешать запуску
            db.rollback()
        finally:
            db.close()


@router.delete("/documents/{doc_id}")
def delete_document(doc_id: int, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    _ensure(db, user)
    d = _get_doc(db, doc_id)
    if d.status == "processing":
        raise HTTPException(status_code=400, detail="Файл ещё обрабатывается")
    try:
        (UPLOAD_DIR / d.stored_name).unlink(missing_ok=True)
    except OSError:
        pass
    db.query(EventLineMark).filter(EventLineMark.document_id == d.id).delete(synchronize_session=False)
    db.add(EventLineLog(company_slug=_slug(), project_id=d.project_id, document_id=d.id, filename=d.filename,
                        note=f"Файл «{d.filename}» удалён", created_by=user.name))
    db.delete(d)
    db.commit()
    return {"ok": True}


# ---------- Статусы оплаты по строкам ----------

PAY_STATUSES = {"unpaid": "Не оплачено", "partial": "Частично", "paid": "Оплачено", "free": "Не требуется"}


def _num(v: Any) -> float:
    try:
        return float(v or 0)
    except (TypeError, ValueError):
        return 0.0


def _line_amount(kind: str, line: Dict[str, Any]) -> float:
    return _num(line.get("total")) if kind == "estimate" else _num(line.get("sum_vat"))


def _line_name(kind: str, line: Dict[str, Any]) -> str:
    if kind == "estimate":
        return (line.get("name") or "").strip()
    return " · ".join(x for x in [(line.get("contractor") or "").strip(), (line.get("subject") or "").strip()] if x)


def _default_pay(kind: str, line: Dict[str, Any]) -> Dict[str, Any]:
    """Статус без ручной отметки: для расходника — по колонкам «с НДС»/«оплачено», для сметы — «не оплачено»."""
    amount = _line_amount(kind, line)
    if kind == "expense_sheet":
        paid = _num(line.get("paid"))
        if amount > 0 and paid >= amount - 1:
            return {"status": "paid", "paid_amount": paid}
        if paid > 0:
            return {"status": "partial", "paid_amount": paid}
    if amount == 0:
        return {"status": "free", "paid_amount": None}
    return {"status": "unpaid", "paid_amount": None}


def _marks(db: Session, doc_id: int) -> Dict[tuple, EventLineMark]:
    rows = db.query(EventLineMark).filter(EventLineMark.company_slug == _slug(), EventLineMark.document_id == doc_id).all()
    return {(m.variant or "", m.row): m for m in rows}


def _with_pay(kind: str, lines: List[Dict[str, Any]], marks: Dict[tuple, EventLineMark], variant: str = "") -> List[Dict[str, Any]]:
    out = []
    for l in lines:
        m = marks.get((variant, l.get("row")))
        if m:
            pay = {
                "status": m.status, "paid_amount": _f(m.paid_amount), "payee": m.payee, "note": m.note,
                "updated_by": m.updated_by, "updated_at": m.updated_at.isoformat() if m.updated_at else None, "manual": True,
            }
        else:
            pay = {**_default_pay(kind, l), "payee": None, "note": None, "updated_by": None, "updated_at": None, "manual": False}
        item = {**l, "pay": pay}
        if kind == "expense_sheet":
            item["pay_kind"] = event_checks.pay_kind(l.get("pay_method"))
        out.append(item)
    return out


def _pay_summary(kind: str, lines: List[Dict[str, Any]]) -> Dict[str, Any]:
    """Сколько строк и денег в каждом статусе; «оплачено» учитывает частичные суммы."""
    out: Dict[str, Any] = {k: {"count": 0, "amount": 0.0} for k in PAY_STATUSES}
    paid_money, total = 0.0, 0.0
    for l in lines:
        st, amount = l["pay"]["status"], _line_amount(kind, l)
        out[st]["count"] += 1
        out[st]["amount"] += amount
        if st != "free":
            total += amount
            paid_money += amount if st == "paid" else min(amount, _num(l["pay"].get("paid_amount"))) if st == "partial" else 0.0
    out["total"] = total
    out["paid_money"] = paid_money
    out["left_money"] = max(0.0, total - paid_money)
    return out


def _doc_lines(doc: EventDocument) -> List[tuple]:
    """Все строки файла как (вариант, строка-dict)."""
    data = _loads(doc.data_json, {}) or {}
    if doc.kind == "estimate":
        return [(v.get("name") or "", l) for v in data.get("variants") or [] for l in v.get("lines") or []]
    return [("", l) for l in data.get("expenses") or []]


def _carry_marks(db: Session, doc: EventDocument) -> int:
    """Новая версия сметы/расходника: переносим ручные отметки из прошлой версии по названию строки."""
    prev = (
        db.query(EventDocument)
        .filter(EventDocument.company_slug == doc.company_slug, EventDocument.project_id == doc.project_id,
                EventDocument.kind == doc.kind, EventDocument.status == "done", EventDocument.id != doc.id)
        .order_by(EventDocument.id.desc()).first()
    )
    if not prev:
        return 0
    old = db.query(EventLineMark).filter(EventLineMark.document_id == prev.id).all()
    by_name = {((m.variant or ""), (m.line_name or "").lower()): m for m in old}
    n = 0
    for variant, l in _doc_lines(doc):
        m = by_name.get((variant, _line_name(doc.kind or "", l).lower()))
        if not m:
            continue
        db.add(EventLineMark(
            company_slug=doc.company_slug, document_id=doc.id, variant=variant, row=l.get("row"), line_name=m.line_name,
            status=m.status, paid_amount=m.paid_amount, payee=m.payee, note=m.note, updated_by=m.updated_by,
        ))
        n += 1
    if n:
        db.add(EventLineLog(
            company_slug=doc.company_slug, project_id=doc.project_id, document_id=doc.id, filename=doc.filename,
            note=f"Новая версия файла: перенесено отметок оплаты из «{prev.filename}» — {n}", created_by="система",
        ))
    return n


class LineMarkIn(BaseModel):
    variant: str = ""
    rows: List[int]
    status: str
    paid_amount: Optional[float] = None
    payee: Optional[str] = None
    note: Optional[str] = None


@router.put("/documents/{doc_id}/lines")
def mark_lines(doc_id: int, body: LineMarkIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    """Отметить статус оплаты одной или нескольких строк. Каждое изменение пишется в историю."""
    _ensure(db, user)
    d = _get_doc(db, doc_id)
    if d.status != "done" or d.kind not in ("estimate", "expense_sheet"):
        raise HTTPException(status_code=400, detail="Отмечать оплату можно только в разобранной смете или расходнике")
    if body.status not in PAY_STATUSES:
        raise HTTPException(status_code=400, detail="Неизвестный статус")
    if not body.rows:
        raise HTTPException(status_code=400, detail="Не выбраны строки")
    lines = {l.get("row"): l for v, l in _doc_lines(d) if v == (body.variant or "")}
    missing = [r for r in body.rows if r not in lines]
    if missing:
        raise HTTPException(status_code=400, detail=f"В файле нет строк: {', '.join(map(str, missing))}")
    if body.status == "partial" and len(body.rows) == 1 and not (body.paid_amount and body.paid_amount > 0):
        raise HTTPException(status_code=400, detail="Для частичной оплаты укажите, сколько оплачено")
    marks = _marks(db, d.id)
    for r in body.rows:
        line = lines[r]
        name = _line_name(d.kind, line)
        m = marks.get((body.variant or "", r))
        old = m.status if m else _default_pay(d.kind, line)["status"]
        amount = _line_amount(d.kind, line)
        paid = body.paid_amount if body.status == "partial" else (amount if body.status == "paid" else None)
        if body.status == "partial" and len(body.rows) > 1:
            paid = None
        if not m:
            m = EventLineMark(company_slug=_slug(), document_id=d.id, variant=body.variant or "", row=r)
            db.add(m)
        m.line_name, m.status, m.paid_amount = name[:400], body.status, paid
        if body.payee is not None:
            m.payee = body.payee.strip()[:300] or None
        if body.note is not None:
            m.note = body.note.strip() or None
        m.updated_by = user.name
        db.add(EventLineLog(
            company_slug=_slug(), project_id=d.project_id, document_id=d.id, filename=d.filename, variant=body.variant or None,
            row=r, line_name=name[:400], old_status=old, new_status=body.status, paid_amount=paid,
            payee=m.payee, note=m.note, created_by=user.name,
        ))
    db.commit()
    p = _get_project(db, d.project_id) if d.project_id else None
    return _project_view(db, p, full=True) if p else {"ok": True}


@router.get("/projects/{project_id}/history")
def project_history(project_id: int, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    _ensure(db, user)
    _get_project(db, project_id)
    rows = (
        db.query(EventLineLog).filter(EventLineLog.company_slug == _slug(), EventLineLog.project_id == project_id)
        .order_by(EventLineLog.id.desc()).limit(500).all()
    )
    return [
        {
            "id": r.id, "document_id": r.document_id, "filename": r.filename, "variant": r.variant, "row": r.row,
            "line_name": r.line_name, "old_status": r.old_status, "new_status": r.new_status,
            "paid_amount": _f(r.paid_amount), "payee": r.payee, "note": r.note, "created_by": r.created_by,
            "created_at": r.created_at.isoformat() if r.created_at else None,
        }
        for r in rows
    ]


# ---------- Проекты и сверка ----------

def _project_view(db: Session, p: EventProject, full: bool) -> Dict[str, Any]:
    est_doc, exp_doc = _latest(db, p.id, "estimate"), _latest(db, p.id, "expense_sheet")
    estimate = _loads(est_doc.data_json, None) if est_doc else None
    expense = _loads(exp_doc.data_json, None) if exp_doc else None
    variant = _pick_variant(p, estimate)
    review = _loads(p.ai_review_json, None)
    pairs = [(x["estimate_index"], x["expense_index"]) for x in (review or {}).get("pairs", [])] if review else None
    # Пары ИИ привязаны к конкретным файлам: после новой загрузки они устаревают.
    if review and (review.get("estimate_doc_id") != (est_doc.id if est_doc else None)
                   or review.get("expense_doc_id") != (exp_doc.id if exp_doc else None)
                   or review.get("variant") != (variant or {}).get("name")):
        pairs, review = None, {**review, "stale": True}
    recon = event_checks.reconcile(_project_dict(p), variant, expense, pairs)
    doc_issues: List[Dict[str, Any]] = []
    for d, label in ((est_doc, "Смета"), (exp_doc, "Расходы")):
        for it in _loads(d.issues_json, []) if d else []:
            if d is est_doc and it.get("variant") and variant and it["variant"] != variant.get("name"):
                continue
            doc_issues.append({**it, "source": label})
    all_issues = doc_issues + [{**it, "source": "Сверка"} for it in recon["issues"]]
    out: Dict[str, Any] = {
        **_project_dict(p),
        "has_estimate": bool(est_doc), "has_expenses": bool(exp_doc),
        "issue_counts": _count(all_issues), "summary": recon["summary"],
        "created_at": p.created_at.isoformat() if p.created_at else None,
    }
    if full:
        docs = (
            db.query(EventDocument).filter(EventDocument.company_slug == _slug(), EventDocument.project_id == p.id)
            .order_by(EventDocument.id.desc()).all()
        )
        est_marks = _marks(db, est_doc.id) if est_doc else {}
        exp_marks = _marks(db, exp_doc.id) if exp_doc else {}
        variants_out = []
        for v in (estimate or {}).get("variants") or []:
            vl = _with_pay("estimate", v.get("lines") or [], est_marks, v.get("name") or "")
            variants_out.append({
                "name": v.get("name"), "sums": event_checks.variant_sums(v), "lines": vl, "totals": v.get("totals") or [],
                "pay": _pay_summary("estimate", vl),
            })
        exp_lines = _with_pay("expense_sheet", (expense or {}).get("expenses") or [], exp_marks)
        docs_out = []
        for d in docs:
            item = _doc_out(d)
            if d.status == "done" and d.kind in ("estimate", "expense_sheet"):
                dm = _marks(db, d.id)
                item["marked"] = len(dm)
                item["is_current"] = d.id in (est_doc.id if est_doc else None, exp_doc.id if exp_doc else None)
            docs_out.append(item)
        out.update(
            documents=docs_out,
            expense_pay=_pay_summary("expense_sheet", exp_lines) if expense else None,
            estimate_doc_id=est_doc.id if est_doc else None, expense_doc_id=exp_doc.id if exp_doc else None,
            variants=variants_out,
            active_variant=(variant or {}).get("name"),
            expenses=exp_lines,
            expense_sums=event_checks.expense_sums(expense) if expense else None,
            issues=all_issues, rows=recon["rows"], recon_ready=recon["ready"],
            matched_by="ai" if pairs is not None else "names",
            ai_review=review, ai_review_at=p.ai_review_at.isoformat() if p.ai_review_at else None,
            ai_review_status=p.ai_review_status, ai_review_error=p.ai_review_error,
        )
    return out


def _get_project(db: Session, project_id: int) -> EventProject:
    p = db.query(EventProject).filter(EventProject.id == project_id, EventProject.company_slug == _slug()).first()
    if not p:
        raise HTTPException(status_code=404, detail="Проект не найден")
    return p


@router.get("/projects")
def list_projects(db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    _ensure(db, user)
    rows = db.query(EventProject).filter(EventProject.company_slug == _slug()).order_by(EventProject.id.desc()).all()
    return [_project_view(db, p, full=False) for p in rows]


@router.get("/projects/{project_id}")
def get_project(project_id: int, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    _ensure(db, user)
    return _project_view(db, _get_project(db, project_id), full=True)


class ProjectPatch(BaseModel):
    name: Optional[str] = None
    client: Optional[str] = None
    event_date: Optional[str] = None
    manager: Optional[str] = None
    contract_sum_vat: Optional[float] = None
    contract_sum_no_vat: Optional[float] = None
    main_variant: Optional[str] = None


@router.patch("/projects/{project_id}")
def patch_project(project_id: int, body: ProjectPatch, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    _ensure(db, user)
    p = _get_project(db, project_id)
    for field, value in body.model_dump(exclude_unset=True).items():
        if field == "name":
            if not (value or "").strip():
                raise HTTPException(status_code=400, detail="Название не может быть пустым")
            value = value.strip()[:300]
        setattr(p, field, value)
    db.commit()
    return _project_view(db, p, full=True)


@router.delete("/projects/{project_id}")
def delete_project(project_id: int, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    _ensure(db, user)
    if user.role != "admin":
        raise HTTPException(status_code=403, detail="Удалять проекты может только администратор")
    p = _get_project(db, project_id)
    docs = db.query(EventDocument).filter(EventDocument.company_slug == _slug(), EventDocument.project_id == p.id).all()
    for d in docs:
        try:
            (UPLOAD_DIR / d.stored_name).unlink(missing_ok=True)
        except OSError:
            pass
        db.query(EventLineMark).filter(EventLineMark.document_id == d.id).delete(synchronize_session=False)
        db.delete(d)
    db.query(EventLineLog).filter(EventLineLog.company_slug == _slug(), EventLineLog.project_id == p.id).delete(synchronize_session=False)
    db.delete(p)
    db.commit()
    return {"ok": True}


def _review(slug: str, project_id: int, api_key: str, model: str, payload: Dict[str, Any], meta: Dict[str, Any]) -> None:
    set_company_context(slug)  # поток свой: метка компании нужна журналу запросов Claude
    db = open_session_for_company(slug)
    try:
        p = db.query(EventProject).filter(EventProject.id == project_id).first()
        if not p:
            return
        try:
            result, _, _, model = event_ai.review_project(api_key, model, **payload)
            seen_i, seen_j, pairs = set(), set(), []
            for x in result.get("pairs") or []:
                i, j = x.get("estimate_index"), x.get("expense_index")
                if i in seen_i or j in seen_j:
                    continue
                seen_i.add(i)
                seen_j.add(j)
                pairs.append({"estimate_index": i, "expense_index": j})
            p.ai_review_json = json.dumps({
                "summary": result.get("summary"), "findings": result.get("findings") or [], "pairs": pairs, "model": model, **meta,
            }, ensure_ascii=False)
            p.ai_review_at = datetime.now(timezone.utc)
            p.ai_review_status, p.ai_review_error = None, None
        except event_ai.EventAIError as e:
            p.ai_review_status, p.ai_review_error = "error", str(e)
        except Exception as e:  # noqa: BLE001 — фоновый поток: ошибку показываем пользователю
            log.exception("ai review for project %s failed", project_id)
            p.ai_review_status, p.ai_review_error = "error", f"Внутренняя ошибка: {e}"
        db.commit()
    finally:
        db.close()


@router.post("/projects/{project_id}/ai-review")
def ai_review(project_id: int, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    """ИИ-консультант: сопоставляет строки сметы и расходов по смыслу и пишет находки. Работает в фоне, страница опрашивает проект."""
    _ensure(db, user)
    p = _get_project(db, project_id)
    api_key = get_claude_api_key(db)
    if not api_key:
        raise HTTPException(status_code=400, detail="Не задан ключ Claude API. Администратор добавляет его в «Настройки → Claude API».")
    if p.ai_review_status == "running":
        return _project_view(db, p, full=True)
    est_doc, exp_doc = _latest(db, p.id, "estimate"), _latest(db, p.id, "expense_sheet")
    variant = _pick_variant(p, _loads(est_doc.data_json, None) if est_doc else None)
    expense = _loads(exp_doc.data_json, None) if exp_doc else None
    if not variant and not expense:
        raise HTTPException(status_code=400, detail="В проекте нет ни сметы, ни расходов — консультанту нечего смотреть")
    view = _project_view(db, p, full=True)
    row = db.query(CompanySetting).filter(CompanySetting.company_slug == _slug()).first()
    model = get_claude_model(db)
    payload = {
        "project": _project_dict(p), "estimate_lines": (variant or {}).get("lines") or [],
        "expenses": (expense or {}).get("expenses") or [],
        "known_issues": [it["text"] for it in view["issues"] if it.get("code") != "ai_note"], "totals": view["summary"],
    }
    meta = {
        "estimate_doc_id": est_doc.id if est_doc else None, "expense_doc_id": exp_doc.id if exp_doc else None,
        "variant": (variant or {}).get("name"),
    }
    p.ai_review_status, p.ai_review_error = "running", None
    db.commit()
    threading.Thread(target=_review, args=(_slug(), p.id, api_key, model, payload, meta), daemon=True).start()
    return _project_view(db, p, full=True)

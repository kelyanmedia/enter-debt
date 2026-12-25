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
from app.core.whiteway_import import norm_name
from app.models.event_control import EventDocument, EventLineLog, EventLineMark, EventProject
from app.models.partner import Partner
from app.models.payment import Payment, PaymentMonth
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
        out.update(report=_loads(d.report_json, []), issues=issues, data=_loads(d.data_json, None),
                   proposal=_loads(d.proposal_json, None), applied=_loads(d.applied_json, None))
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
            # В систему ничего не пишем: готовим предложение и ждём подтверждения пользователя.
            doc.kind = data.get("kind")
            doc.summary = data.get("summary")
            doc.data_json = json.dumps(data, ensure_ascii=False)
            doc.issues_json = json.dumps(issues, ensure_ascii=False)
            doc.report_json = json.dumps([
                {"title": "Файл прочитан", "detail": f"Листов: {sheets}, заполненных строк: {rows}"},
                {"title": f"Тип файла: {KIND_LABELS.get(doc.kind or '', doc.kind)}", "detail": data.get("summary") or ""},
            ], ensure_ascii=False)
            doc.proposal_json = json.dumps(_make_proposal(db, slug, data), ensure_ascii=False)
            doc.status, doc.stage = "review", "review"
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
    out = []
    for d in rows:
        name = names.get(d.project_id)
        if not name and d.status in ("review", "rejected"):
            name = ((_loads(d.proposal_json, {}) or {}).get("project") or {}).get("name")
        out.append({**_doc_out(d), "project_name": name})
    return out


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
    return _doc_full(db, d)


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


# ---------- Черновик: проверка и подтверждение перед добавлением в систему ----------

_PROJECT_TEXT = {"name": 300, "client": 300, "brand": 300, "event_date": 120, "manager": 200, "contract_no": 200}


def _partners(db: Session, slug: str) -> List[Partner]:
    return (
        db.query(Partner)
        .filter(Partner.company_slug == slug, Partner.is_deleted == False, Partner.trashed_at.is_(None))  # noqa: E712
        .order_by(Partner.name).all()
    )


def _find_partner(db: Session, slug: str, name: str) -> Optional[Partner]:
    key = norm_name(name or "")
    return next((p for p in _partners(db, slug) if norm_name(p.name) == key), None) if key else None


def _live_payment(db: Session, slug: str, payment_id: Optional[int]) -> Optional[Payment]:
    if not payment_id:
        return None
    return db.query(Payment).filter(Payment.id == payment_id, Payment.company_slug == slug, Payment.trashed_at.is_(None)).first()


def _suggest_amount(data: Dict[str, Any], variant_name: Optional[str] = None) -> Dict[str, Any]:
    """Сумма проекта для системы: для сметы — итог выбранного варианта с АК и НДС, для расходника — сумма договора."""
    if data.get("kind") == "estimate":
        variants = data.get("variants") or []
        v = next((x for x in variants if x.get("name") == variant_name), variants[0] if variants else None)
        if v:
            sums = event_checks.variant_sums(v)
            return {"amount": sums["grand_total"] or sums["lines_subtotal"], "vat": sums["vat"] > 0, "variant": v.get("name")}
    info = data.get("project") or {}
    return {"amount": _num(info.get("contract_sum_vat")), "vat": _num(info.get("contract_sum_vat")) > _num(info.get("contract_sum_no_vat")) > 0, "variant": None}


def _make_proposal(db: Session, slug: str, data: Dict[str, Any]) -> Dict[str, Any]:
    """Что ИИ предлагает добавить. Ничего не создаёт — только ищет совпадения с тем, что уже есть."""
    info = data.get("project") or {}
    name = (info.get("name") or "").strip() or "Проект без названия"
    match: Optional[EventProject] = None
    mid = int(data.get("match_project_id") or 0)
    if mid:
        match = db.query(EventProject).filter(EventProject.id == mid, EventProject.company_slug == slug).first()
    if not match:
        match = next((p for p in db.query(EventProject).filter(EventProject.company_slug == slug).all()
                      if p.name.strip().lower() == name.lower()), None)
    sug = _suggest_amount(data)
    project = {
        "mode": "existing" if match else "new", "id": match.id if match else None, "name": match.name if match else name,
        **{f: ((getattr(match, f) if match else None) or (info.get(f) or "").strip() or "") for f in ("client", "brand", "event_date", "manager", "contract_no")},
        "contract_sum_vat": (_f(match.contract_sum_vat) if match else None) or _num(info.get("contract_sum_vat")) or None,
        "contract_sum_no_vat": (_f(match.contract_sum_no_vat) if match else None) or _num(info.get("contract_sum_no_vat")) or None,
        "main_variant": (match.main_variant if match else None) or sug["variant"],
    }
    client = (project["client"] or project["brand"] or "").strip()
    linked_partner = None
    if match and match.partner_id:
        linked_partner = db.query(Partner).filter(Partner.id == match.partner_id, Partner.company_slug == slug).first()
    found = linked_partner or _find_partner(db, slug, client)
    partner = (
        {"mode": "existing", "id": found.id, "name": found.name} if found
        else {"mode": "new", "id": None, "name": client} if client
        else {"mode": "skip", "id": None, "name": ""}
    )
    pay = _live_payment(db, slug, match.payment_id) if match else None
    system = (
        {"mode": "linked", "payment_id": pay.id, "description": pay.description, "amount": _f(pay.amount), "vat": float(pay.vat_rate or 0) > 0} if pay
        else {"mode": "new" if sug["amount"] > 0 and partner["mode"] != "skip" else "skip", "payment_id": None,
              "description": name[:300], "amount": sug["amount"], "vat": sug["vat"]}
    )
    return {"project": project, "partner": partner, "system": system}


def _clean_proposal(db: Session, slug: str, raw: Dict[str, Any], old: Dict[str, Any]) -> Dict[str, Any]:
    """Правки пользователя → проверенное предложение. Неизвестные поля отбрасываем, ссылки проверяем."""
    rp, rpa, rs = (raw.get("project") or {}), (raw.get("partner") or {}), (raw.get("system") or {})
    project: Dict[str, Any] = {"mode": "existing" if rp.get("mode") == "existing" else "new", "id": None}
    if project["mode"] == "existing":
        ep = db.query(EventProject).filter(EventProject.id == int(rp.get("id") or 0), EventProject.company_slug == slug).first()
        if not ep:
            raise HTTPException(status_code=400, detail="Выберите проект из списка или создайте новый")
        project["id"] = ep.id
    for f, limit in _PROJECT_TEXT.items():
        project[f] = str(rp.get(f) or "").strip()[:limit]
    if not project["name"]:
        raise HTTPException(status_code=400, detail="Название проекта не может быть пустым")
    for f in ("contract_sum_vat", "contract_sum_no_vat"):
        project[f] = _num(rp.get(f)) or None
    project["main_variant"] = str(rp.get("main_variant") or "").strip()[:200] or None

    mode = rpa.get("mode") if rpa.get("mode") in ("existing", "new", "skip") else "skip"
    partner: Dict[str, Any] = {"mode": mode, "id": None, "name": str(rpa.get("name") or "").strip()[:200]}
    if mode == "existing":
        pt = db.query(Partner).filter(Partner.id == int(rpa.get("id") or 0), Partner.company_slug == slug,
                                      Partner.is_deleted == False, Partner.trashed_at.is_(None)).first()  # noqa: E712
        if not pt:
            raise HTTPException(status_code=400, detail="Выберите партнёра из списка")
        partner.update(id=pt.id, name=pt.name)
    elif mode == "new" and not partner["name"]:
        raise HTTPException(status_code=400, detail="Укажите название нового партнёра")

    old_sys = old.get("system") or {}
    smode = rs.get("mode") if rs.get("mode") in ("new", "skip", "linked") else "skip"
    if smode == "linked" and not (old_sys.get("mode") == "linked" and project["id"] == (old.get("project") or {}).get("id")):
        smode = "skip"  # «уже привязан» верно только для того проекта, для которого это нашла система
    system: Dict[str, Any] = {
        "mode": smode, "payment_id": old_sys.get("payment_id") if smode == "linked" else None,
        "description": str(rs.get("description") or project["name"]).strip()[:300], "amount": _num(rs.get("amount")), "vat": bool(rs.get("vat")),
    }
    if smode == "new":
        if partner["mode"] == "skip":
            raise HTTPException(status_code=400, detail="Чтобы создать проект в системе, выберите или создайте партнёра")
        if system["amount"] <= 0:
            raise HTTPException(status_code=400, detail="Укажите сумму проекта больше нуля или отключите создание проекта в системе")
    return {"project": project, "partner": partner, "system": system, "edited": True}


_LINE_TEXT = ("group", "section", "name", "unit", "comment")
_LINE_NUM = ("unit_price", "total", "fact_total")
_EXP_TEXT = ("contractor", "subject", "contract_no", "contract_date")


def _merge_data(orig: Dict[str, Any], patch: Dict[str, Any]) -> Dict[str, Any]:
    """Правки строк. Клиент присылает строки (с номером row); удалённых строк в списке просто нет.

    Меняются только редактируемые поля; итоги файла (totals) не трогаем — сверка покажет расхождение, если оно появилось.
    """
    data = json.loads(json.dumps(orig))
    if isinstance(patch.get("variants"), list):
        by_name = {v.get("name"): v for v in patch["variants"] if isinstance(v, dict)}
        for v in data.get("variants") or []:
            pv = by_name.get(v.get("name"))
            if not pv or not isinstance(pv.get("lines"), list):
                continue
            src = {l.get("row"): l for l in v.get("lines") or []}
            out = []
            for pl in pv["lines"]:
                base = src.get(pl.get("row")) if isinstance(pl, dict) else None
                if base is None:
                    continue
                line = dict(base)
                for f in _LINE_TEXT:
                    if f in pl:
                        line[f] = str(pl.get(f) or "")[:500]
                for f in _LINE_NUM:
                    if f in pl:
                        line[f] = _num(pl.get(f))
                out.append(line)
            v["lines"] = out
    if isinstance(patch.get("expenses"), list):
        src = {e.get("row"): e for e in data.get("expenses") or []}
        out = []
        for pe in patch["expenses"]:
            base = src.get(pe.get("row")) if isinstance(pe, dict) else None
            if base is None:
                continue
            line = dict(base)
            for f in _EXP_TEXT:
                if f in pe:
                    line[f] = str(pe.get(f) or "")[:500]
            for f in [k for k in base.keys() if isinstance(base.get(k), (int, float)) and k != "row"]:
                if f in pe:
                    line[f] = _num(pe.get(f))
            out.append(line)
        data["expenses"] = out
    return data


def _review_options(db: Session, slug: str, d: EventDocument) -> Dict[str, Any]:
    data = _loads(d.data_json, {}) or {}
    return {
        "projects": [
            {"id": p.id, "name": p.name, "client": p.client, "event_date": p.event_date, "partner_id": p.partner_id,
             "linked": bool(_live_payment(db, slug, p.payment_id))}
            for p in db.query(EventProject).filter(EventProject.company_slug == slug).order_by(EventProject.id.desc()).all()
        ],
        "partners": [{"id": p.id, "name": p.name} for p in _partners(db, slug)],
        "variants": [
            {"name": v.get("name"), **{k: s[k] for k in ("lines_subtotal", "grand_total", "vat")}, "amount": s["grand_total"] or s["lines_subtotal"]}
            for v in data.get("variants") or [] for s in [event_checks.variant_sums(v)]
        ],
        "expense_sums": event_checks.expense_sums(data) if d.kind == "expense_sheet" else None,
    }


def _system_links(db: Session, slug: str, p: Optional[EventProject]) -> Optional[Dict[str, Any]]:
    """Что у проекта мероприятия есть в основной системе — для блока «Партнёр и проект в системе»."""
    if not p:
        return None
    partner = db.query(Partner).filter(Partner.id == p.partner_id, Partner.company_slug == slug).first() if p.partner_id else None
    pay = _live_payment(db, slug, p.payment_id)
    suggest = _find_partner(db, slug, p.client or p.brand or "") if not partner else None
    return {
        "project_id": p.id, "project_name": p.name, "client": p.client or p.brand or "",
        "partner": {"id": partner.id, "name": partner.name} if partner else None,
        "payment": {"id": pay.id, "description": pay.description, "amount": _f(pay.amount)} if pay else None,
        "suggest_partner": {"id": suggest.id, "name": suggest.name} if suggest else None,
    }


def _doc_full(db: Session, d: EventDocument) -> Dict[str, Any]:
    out = _doc_out(d, full=True)
    slug = d.company_slug
    p = db.query(EventProject).filter(EventProject.id == d.project_id).first() if d.project_id else None
    out["project_name"] = p.name if p else ((out.get("proposal") or {}).get("project") or {}).get("name")
    if d.status == "review":
        out["options"] = _review_options(db, slug, d)
    if d.status == "done":
        out["system"] = _system_links(db, slug, p)
        out["options"] = {"partners": [{"id": x.id, "name": x.name} for x in _partners(db, slug)],
                          "suggest": _suggest_amount(_loads(d.data_json, {}) or {}, p.main_variant if p else None)}
    return out


def _link_system(db: Session, slug: str, project: EventProject, partner: Dict[str, Any], system: Dict[str, Any],
                 user: User, source: str) -> Dict[str, Any]:
    """Привязывает проект мероприятия к партнёру и проекту основной системы; создаёт их, если попросили."""
    created: Dict[str, Any] = {"partner_created": None, "payment_created": None}
    if partner.get("mode") == "existing":
        project.partner_id = partner["id"]
    elif partner.get("mode") == "new":
        found = _find_partner(db, slug, partner["name"])  # тот же партнёр мог появиться, пока файл ждал подтверждения
        if not found:
            found = Partner(company_slug=slug, name=partner["name"], partner_type="A", status="active",
                            manager_id=user.id if user.role == "manager" else None, comment=f"Создан из раздела Events: {source}")
            db.add(found)
            db.flush()
            created["partner_created"] = found.id
        project.partner_id = found.id
    if system.get("mode") == "new":
        if not project.partner_id:
            raise HTTPException(status_code=400, detail="Чтобы создать проект в системе, выберите или создайте партнёра")
        if _live_payment(db, slug, project.payment_id):
            raise HTTPException(status_code=400, detail="У этого мероприятия уже есть проект в системе")
        vat = bool(system.get("vat"))
        pay = Payment(
            company_slug=slug, partner_id=project.partner_id, payment_type="one_time", description=system["description"][:300],
            amount=_num(system.get("amount")), vat_rate=12 if vat else 0, vat_included_in_amount=vat, status="pending",
            project_category="events", notify_accounting=False, billing_notes=f"Создан из раздела Events: {source}",
        )
        db.add(pay)
        db.flush()
        project.payment_id = pay.id
        created["payment_created"] = pay.id
    db.flush()
    return created


def _apply_draft(db: Session, d: EventDocument, user: User) -> None:
    slug = d.company_slug
    prop = _loads(d.proposal_json, None)
    data = _loads(d.data_json, None)
    if not prop or not data:
        raise HTTPException(status_code=400, detail="У файла нет данных для добавления. Разберите его заново.")
    pp = prop["project"]
    created_project = pp.get("mode") != "existing"
    if created_project:
        project = EventProject(company_slug=slug, name=pp["name"])
        db.add(project)
    else:
        project = db.query(EventProject).filter(EventProject.id == pp.get("id"), EventProject.company_slug == slug).first()
        if not project:
            raise HTTPException(status_code=400, detail="Выбранный проект удалён. Выберите другой или создайте новый.")
    before = {f: getattr(project, f) for f in (*_PROJECT_TEXT, "contract_sum_vat", "contract_sum_no_vat", "main_variant")}
    before = {k: (float(v) if hasattr(v, "quantize") else v) for k, v in before.items()}
    # Пользователь видел и подтвердил эти поля — записываем как есть; пустое поле существующий проект не затирает.
    for f in _PROJECT_TEXT:
        val = (pp.get(f) or "").strip()
        if val or created_project:
            setattr(project, f, val or None if f != "name" else val)
    for f in ("contract_sum_vat", "contract_sum_no_vat"):
        if pp.get(f):
            setattr(project, f, pp[f])
    if d.kind == "estimate" and pp.get("main_variant"):
        project.main_variant = pp["main_variant"]
    db.flush()
    had_partner, had_payment = project.partner_id, project.payment_id
    created = _link_system(db, slug, project, prop.get("partner") or {}, prop.get("system") or {}, user, d.filename)
    d.project_id = project.id
    issues = _loads(d.issues_json, [])
    head = _loads(d.report_json, [])[:2]
    steps = head + _build_report(data, project, created_project, issues, 0, 0)[2:]
    partner = db.query(Partner).filter(Partner.id == project.partner_id).first() if project.partner_id else None
    if partner:
        steps.insert(3, {"title": f"Партнёр «{partner.name}» — {'создан новый' if created['partner_created'] else 'привязан существующий'}",
                         "detail": "Раздел «Партнёры» основной системы", "link": "/partners", "link_label": "Партнёры"})
    pay = _live_payment(db, slug, project.payment_id)
    if pay:
        steps.insert(4 if partner else 3, {
            "title": f"Проект в системе «{pay.description}» — {'создан' if created['payment_created'] else 'уже был привязан'}",
            "detail": f"Сумма {event_checks.fmt(_f(pay.amount) or 0)} · раздел «Проекты» и дебиторка", "link": "/payments", "link_label": "Проекты",
        })
    d.report_json = json.dumps(steps, ensure_ascii=False)
    d.applied_json = json.dumps({
        "project_id": project.id, "project_created": created_project, "project_before": None if created_project else before,
        "partner_before": had_partner, "payment_before": had_payment, **created,
        "by": user.name, "at": datetime.now(timezone.utc).isoformat(),
    }, ensure_ascii=False)
    d.status, d.stage = "done", "done"
    d.finished_at = datetime.now(timezone.utc)
    db.flush()
    _carry_marks(db, d)
    db.add(EventLineLog(company_slug=slug, project_id=project.id, document_id=d.id, filename=d.filename,
                        note=f"Файл «{d.filename}» подтверждён и добавлен в проект", created_by=user.name))


def _undo_applied(db: Session, d: EventDocument, user: User) -> List[str]:
    """Откат подтверждения: убираем ровно то, что создал этот файл. Возвращает, что осталось нетронутым и почему."""
    slug = d.company_slug
    ap = _loads(d.applied_json, None) or {}
    kept: List[str] = []
    project = db.query(EventProject).filter(EventProject.id == d.project_id, EventProject.company_slug == slug).first() if d.project_id else None
    if ap.get("payment_created"):
        pay = db.query(Payment).filter(Payment.id == ap["payment_created"], Payment.company_slug == slug).first()
        if pay:
            months = db.query(PaymentMonth).filter(PaymentMonth.payment_id == pay.id).count()
            if months or pay.status == "paid" or pay.paid_at:
                kept.append(f"проект в системе «{pay.description}» — по нему уже есть оплаты или график")
            else:
                if project and project.payment_id == pay.id:
                    project.payment_id = ap.get("payment_before")
                db.delete(pay)
                db.flush()
    if ap.get("partner_created"):
        partner = db.query(Partner).filter(Partner.id == ap["partner_created"], Partner.company_slug == slug).first()
        if partner:
            used = db.query(Payment).filter(Payment.partner_id == partner.id).count()
            others = db.query(EventProject).filter(EventProject.company_slug == slug, EventProject.partner_id == partner.id,
                                                   EventProject.id != (project.id if project else 0)).count()
            if used or others:
                kept.append(f"партнёр «{partner.name}» — у него есть проекты")
            else:
                if project and project.partner_id == partner.id:
                    project.partner_id = ap.get("partner_before")
                db.delete(partner)
                db.flush()
    if project and not ap.get("partner_created") and "partner_before" in ap and not _live_payment(db, slug, project.payment_id):
        project.partner_id = ap.get("partner_before")  # привязку к существующему партнёру тоже возвращаем как было
    db.query(EventLineMark).filter(EventLineMark.document_id == d.id).delete(synchronize_session=False)
    d.project_id = None
    d.status, d.stage, d.applied_json, d.finished_at = "review", "review", None, None
    d.report_json = json.dumps(_loads(d.report_json, [])[:2], ensure_ascii=False)
    db.flush()
    if project:
        others = db.query(EventDocument).filter(EventDocument.project_id == project.id, EventDocument.id != d.id).count()
        if ap.get("project_created") and not others:
            if _live_payment(db, slug, project.payment_id):
                kept.append(f"проект мероприятия «{project.name}» — к нему привязан проект в системе")
            else:
                db.query(EventLineLog).filter(EventLineLog.company_slug == slug, EventLineLog.project_id == project.id).delete(synchronize_session=False)
                db.delete(project)
        else:
            for f, val in (ap.get("project_before") or {}).items():
                setattr(project, f, val)
            db.add(EventLineLog(company_slug=slug, project_id=project.id, document_id=d.id, filename=d.filename,
                                note=f"Добавление файла «{d.filename}» отменено", created_by=user.name))
    db.flush()
    return kept


class DraftIn(BaseModel):
    proposal: Optional[Dict[str, Any]] = None
    data: Optional[Dict[str, Any]] = None


def _save_draft(db: Session, d: EventDocument, body: DraftIn) -> None:
    if d.status != "review":
        raise HTTPException(status_code=400, detail="Править можно только файл, который ждёт подтверждения")
    if body.data is not None:
        data = _merge_data(_loads(d.data_json, {}) or {}, body.data)
        if d.kind == "estimate" and not any(v.get("lines") for v in data.get("variants") or []):
            raise HTTPException(status_code=400, detail="В смете не осталось ни одной позиции")
        if d.kind == "expense_sheet" and not data.get("expenses"):
            raise HTTPException(status_code=400, detail="В расходнике не осталось ни одной строки")
        notes = [i for i in _loads(d.issues_json, []) if i.get("code") == "ai_note"]
        d.data_json = json.dumps(data, ensure_ascii=False)
        d.issues_json = json.dumps(event_checks.check_document(data) + notes, ensure_ascii=False)
    if body.proposal is not None:
        d.proposal_json = json.dumps(_clean_proposal(db, d.company_slug, body.proposal, _loads(d.proposal_json, {}) or {}), ensure_ascii=False)
    db.flush()


@router.put("/documents/{doc_id}/draft")
def save_draft(doc_id: int, body: DraftIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    """Сохранить правки черновика (проект, партнёр, строки). В систему ничего не добавляет."""
    _ensure(db, user)
    d = _get_doc(db, doc_id)
    _save_draft(db, d, body)
    db.commit()
    return _doc_full(db, d)


@router.post("/documents/{doc_id}/confirm")
def confirm_document(doc_id: int, body: DraftIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    """Подтвердить: добавить файл в проект и, если отмечено, создать партнёра и проект в системе. Одна транзакция."""
    _ensure(db, user)
    d = _get_doc(db, doc_id)
    try:
        _save_draft(db, d, body)
        _apply_draft(db, d, user)
        db.commit()
    except HTTPException:
        db.rollback()
        raise
    except Exception as e:  # noqa: BLE001
        log.exception("event document %s: confirm failed", doc_id)
        db.rollback()
        raise HTTPException(status_code=500, detail=f"Не добавлено — в систему ничего не записано: {e}") from e
    return _doc_full(db, d)


@router.post("/documents/{doc_id}/reject")
def reject_document(doc_id: int, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    _ensure(db, user)
    d = _get_doc(db, doc_id)
    if d.status != "review":
        raise HTTPException(status_code=400, detail="Отклонить можно только файл, который ждёт подтверждения")
    d.status = "rejected"
    db.commit()
    return _doc_full(db, d)


@router.post("/documents/{doc_id}/reopen")
def reopen_document(doc_id: int, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    """Вернуть отклонённый файл на проверку."""
    _ensure(db, user)
    d = _get_doc(db, doc_id)
    if d.status != "rejected":
        raise HTTPException(status_code=400, detail="На проверку можно вернуть только отклонённый файл")
    d.status = "review"
    db.commit()
    return _doc_full(db, d)


@router.post("/documents/{doc_id}/undo")
def undo_document(doc_id: int, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    """Отменить добавление: файл возвращается в черновик, созданное им в системе удаляется."""
    _ensure(db, user)
    d = _get_doc(db, doc_id)
    if d.status != "done":
        raise HTTPException(status_code=400, detail="Отменить можно только уже добавленный файл")
    if not d.proposal_json:
        # Файл добавлен до появления шага подтверждения: предложение строим по его текущему состоянию
        d.proposal_json = json.dumps(_make_proposal(db, d.company_slug, _loads(d.data_json, {}) or {}), ensure_ascii=False)
        if not d.applied_json:
            others = db.query(EventDocument).filter(EventDocument.project_id == d.project_id, EventDocument.id != d.id).count()
            d.applied_json = json.dumps({"project_id": d.project_id, "project_created": not others}, ensure_ascii=False)
    try:
        kept = _undo_applied(db, d, user)
        d.proposal_json = json.dumps(_make_proposal(db, d.company_slug, _loads(d.data_json, {}) or {}), ensure_ascii=False)
        db.commit()
    except Exception as e:  # noqa: BLE001
        log.exception("event document %s: undo failed", doc_id)
        db.rollback()
        raise HTTPException(status_code=500, detail=f"Отмена не выполнена — ничего не изменено: {e}") from e
    return {**_doc_full(db, d), "kept": kept}


class LinkIn(BaseModel):
    partner: Dict[str, Any] = {}
    system: Dict[str, Any] = {}


@router.post("/projects/{project_id}/link-system")
def link_project_to_system(project_id: int, body: LinkIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    """Для уже добавленного мероприятия: выбрать/создать партнёра и создать проект в основной системе."""
    _ensure(db, user)
    p = _get_project(db, project_id)
    slug = _slug()
    old = {"project": {"id": p.id}, "system": {"mode": "skip"}}
    clean = _clean_proposal(db, slug, {"project": {"mode": "existing", "id": p.id, "name": p.name}, "partner": body.partner, "system": body.system}, old)
    try:
        created = _link_system(db, slug, p, clean["partner"], clean["system"], user, f"мероприятие «{p.name}»")
        db.commit()
    except HTTPException:
        db.rollback()
        raise
    return {"links": _system_links(db, slug, p), **created}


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
    out = []
    for p in rows:
        try:
            out.append(_project_view(db, p, full=False))
        except Exception:  # noqa: BLE001 — один проект с битыми данными не должен ронять весь список
            log.exception("event project %s: view failed", p.id)
            out.append({
                **_project_dict(p), "has_estimate": False, "has_expenses": False, "issue_counts": {"error": 1, "warning": 0, "info": 0},
                "summary": None, "created_at": p.created_at.isoformat() if p.created_at else None,
                "broken": "Проект не удалось посчитать — откройте его или загрузите файл заново.",
            })
    return out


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

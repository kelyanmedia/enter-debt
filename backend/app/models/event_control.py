"""Режим Events: проекты мероприятий и загруженные документы (сметы, учётные листы расходов)."""

from sqlalchemy import Column, DateTime, ForeignKey, Integer, Numeric, String, Text
from sqlalchemy.sql import func

from app.db.database import Base


class EventProject(Base):
    __tablename__ = "event_projects"

    id = Column(Integer, primary_key=True, index=True)
    company_slug = Column(String(32), nullable=False, index=True, default="kelyanmedia")
    name = Column(String(300), nullable=False)
    client = Column(String(300), nullable=True)
    brand = Column(String(300), nullable=True)
    event_date = Column(String(120), nullable=True)  # как в документе: «15 октября», «25.12.2026 · 01.01.2027»
    manager = Column(String(200), nullable=True)
    contract_no = Column(String(200), nullable=True)
    contract_sum_vat = Column(Numeric(18, 2), nullable=True)
    contract_sum_no_vat = Column(Numeric(18, 2), nullable=True)
    # Какой вариант сметы считать основным при сверке (имя варианта/листа)
    main_variant = Column(String(200), nullable=True)
    ai_review_json = Column(Text, nullable=True)
    ai_review_at = Column(DateTime(timezone=True), nullable=True)
    ai_review_status = Column(String(16), nullable=True)  # running | error | None
    ai_review_error = Column(Text, nullable=True)
    # Связь с основной системой: партнёр и проект (раздел «Проекты»), созданные или выбранные при подтверждении файла
    partner_id = Column(Integer, nullable=True)
    payment_id = Column(Integer, nullable=True)
    created_at = Column(DateTime(timezone=True), server_default=func.now())


class EventDocument(Base):
    """Один загруженный файл. data_json — нормализованный разбор ИИ, issues_json — найденные расхождения."""

    __tablename__ = "event_documents"

    id = Column(Integer, primary_key=True, index=True)
    company_slug = Column(String(32), nullable=False, index=True, default="kelyanmedia")
    project_id = Column(Integer, ForeignKey("event_projects.id", ondelete="SET NULL"), nullable=True, index=True)
    kind = Column(String(24), nullable=True)  # estimate | expense_sheet | other
    filename = Column(String(400), nullable=False)
    stored_name = Column(String(120), nullable=False)
    # processing — разбор; review — ИИ разобрал, ждёт подтверждения (в систему ещё ничего не добавлено);
    # done — подтверждён и добавлен; rejected — отклонён; error — не разобран
    status = Column(String(16), nullable=False, default="processing")
    stage = Column(String(40), nullable=True)  # received | reading | ai | checking | saving
    error = Column(Text, nullable=True)
    model = Column(String(64), nullable=True)
    summary = Column(Text, nullable=True)
    data_json = Column(Text, nullable=True)
    issues_json = Column(Text, nullable=True)
    report_json = Column(Text, nullable=True)
    # Предложение ИИ «что добавить в систему» (проект, партнёр, проект в системе) с правками пользователя
    proposal_json = Column(Text, nullable=True)
    # Что реально создано при подтверждении — чтобы «Отменить добавление» убрало ровно это
    applied_json = Column(Text, nullable=True)
    tokens_in = Column(Integer, nullable=True)
    tokens_out = Column(Integer, nullable=True)
    created_by = Column(String(200), nullable=True)
    created_at = Column(DateTime(timezone=True), server_default=func.now())
    finished_at = Column(DateTime(timezone=True), nullable=True)


class EventLineMark(Base):
    """Отметка оплаты по строке файла (позиция сметы или строка расходника). Ключ: файл + вариант + номер строки Excel."""

    __tablename__ = "event_line_marks"

    id = Column(Integer, primary_key=True, index=True)
    company_slug = Column(String(32), nullable=False, index=True, default="kelyanmedia")
    document_id = Column(Integer, ForeignKey("event_documents.id", ondelete="CASCADE"), nullable=False, index=True)
    variant = Column(String(200), nullable=False, default="")
    row = Column(Integer, nullable=False)
    line_name = Column(String(400), nullable=True)
    status = Column(String(16), nullable=False, default="unpaid")  # unpaid | partial | paid | free
    paid_amount = Column(Numeric(18, 2), nullable=True)
    payee = Column(String(300), nullable=True)
    note = Column(Text, nullable=True)
    updated_by = Column(String(200), nullable=True)
    updated_at = Column(DateTime(timezone=True), server_default=func.now(), onupdate=func.now())


class EventLineLog(Base):
    """История: кто, когда и как поменял статус оплаты строки."""

    __tablename__ = "event_line_logs"

    id = Column(Integer, primary_key=True, index=True)
    company_slug = Column(String(32), nullable=False, index=True, default="kelyanmedia")
    project_id = Column(Integer, nullable=True, index=True)
    document_id = Column(Integer, nullable=True, index=True)
    filename = Column(String(400), nullable=True)
    variant = Column(String(200), nullable=True)
    row = Column(Integer, nullable=True)
    line_name = Column(String(400), nullable=True)
    old_status = Column(String(16), nullable=True)
    new_status = Column(String(16), nullable=True)
    paid_amount = Column(Numeric(18, 2), nullable=True)
    payee = Column(String(300), nullable=True)
    note = Column(Text, nullable=True)
    created_by = Column(String(200), nullable=True)
    created_at = Column(DateTime(timezone=True), server_default=func.now())

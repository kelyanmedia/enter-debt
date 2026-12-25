"""Режим WhiteWay: лист месяца (проекты, постоянные расходы, ЗП, подписки), факты оплат и журнал проведения."""
from sqlalchemy import Boolean, Column, Date, DateTime, ForeignKey, Integer, Numeric, String, Text
from sqlalchemy.sql import func

from app.db.database import Base


class WwSheet(Base):
    __tablename__ = "ww_sheets"

    id = Column(Integer, primary_key=True, index=True)
    company_slug = Column(String(32), nullable=False, index=True)
    period_month = Column(String(7), nullable=False, index=True)  # YYYY-MM
    status = Column(String(16), nullable=False, default="draft")  # draft | posted
    source = Column(String(16), nullable=False, default="manual")  # manual | file | copy
    filename = Column(String(300), nullable=True)
    # Колонки себестоимости проектов: [{key, label, flow_category, cost_category}]
    cost_columns_json = Column(Text, nullable=True)
    # Что было в блоке «Баланс» файла: {turnover, expense, profit, margin}
    declared_json = Column(Text, nullable=True)
    import_report_json = Column(Text, nullable=True)
    import_id = Column(Integer, nullable=True, index=True)  # лист создан импортом всей книги P&L
    # Что проводить: {receivable, costs, fixed, salary, dev, subscriptions}; пусто — всё, кроме dev
    options_json = Column(Text, nullable=True)
    created_by = Column(String(200), nullable=True)
    created_at = Column(DateTime(timezone=True), server_default=func.now())
    posted_by = Column(String(200), nullable=True)
    posted_at = Column(DateTime(timezone=True), nullable=True)


class WwRow(Base):
    __tablename__ = "ww_rows"

    id = Column(Integer, primary_key=True, index=True)
    company_slug = Column(String(32), nullable=False, index=True)
    sheet_id = Column(Integer, ForeignKey("ww_sheets.id", ondelete="CASCADE"), nullable=False, index=True)
    block = Column(String(16), nullable=False)  # project | fixed | salary | subscription
    sort = Column(Integer, nullable=False, default=0)
    name = Column(String(300), nullable=False, default="")
    # project
    start_date = Column(Date, nullable=True)
    pm = Column(String(200), nullable=True)
    contract_sum = Column(Numeric(18, 2), nullable=True)
    file_paid = Column(Numeric(18, 2), nullable=True)  # «Оплата факт» как в файле — справочно
    file_unpaid = Column(Boolean, nullable=False, default=False)  # в файле строка красная = оплаты не было
    costs_json = Column(Text, nullable=True)  # {key: amount}
    # fixed / salary / subscription
    amount = Column(Numeric(18, 2), nullable=True)
    amount_usd = Column(Numeric(18, 2), nullable=True)
    category = Column(String(64), nullable=True)  # статья ДДС для постоянных расходов
    employee = Column(String(200), nullable=True)
    note = Column(String(500), nullable=True)
    source_row = Column(Integer, nullable=True)  # номер строки в файле
    client = Column(String(200), nullable=True)  # партнёр в системе, если отличается от названия строки
    pay_day = Column(Integer, nullable=True)  # день месяца, когда клиент обычно платит
    dev_amount = Column(Numeric(18, 2), nullable=True)  # колонка «Развитие»: траты из бюджета развития


class WwFact(Base):
    """Фактическая оплата с датой: приход от клиента или выплата расхода."""

    __tablename__ = "ww_facts"

    id = Column(Integer, primary_key=True, index=True)
    company_slug = Column(String(32), nullable=False, index=True)
    sheet_id = Column(Integer, ForeignKey("ww_sheets.id", ondelete="CASCADE"), nullable=False, index=True)
    row_id = Column(Integer, ForeignKey("ww_rows.id", ondelete="CASCADE"), nullable=False, index=True)
    kind = Column(String(10), nullable=False)  # income | expense
    cost_key = Column(String(40), nullable=False, default="")  # колонка себестоимости; пусто для остальных
    amount = Column(Numeric(18, 2), nullable=False)
    paid_on = Column(Date, nullable=False)
    method = Column(String(20), nullable=False, default="transfer")  # transfer | cash | card
    note = Column(String(500), nullable=True)
    created_by = Column(String(200), nullable=True)
    created_at = Column(DateTime(timezone=True), server_default=func.now())


class WwPosting(Base):
    """Журнал: какая строка листа какую запись в системе создала/изменила. По нему делается откат."""

    __tablename__ = "ww_postings"

    id = Column(Integer, primary_key=True, index=True)
    company_slug = Column(String(32), nullable=False, index=True)
    sheet_id = Column(Integer, nullable=False, index=True)  # 0 — запись уровня импорта (команда, P&L учредителей)
    import_id = Column(Integer, nullable=True, index=True)
    batch = Column(Integer, nullable=False, default=1)
    row_id = Column(Integer, nullable=True, index=True)
    cost_key = Column(String(40), nullable=False, default="")
    fact_id = Column(Integer, nullable=True, index=True)
    target = Column(String(40), nullable=False)  # partners | payments | payment_months | cash_flow_entries | subscription_items
    target_id = Column(Integer, nullable=False)
    action = Column(String(12), nullable=False)  # created | linked | updated
    section = Column(String(60), nullable=True)  # раздел системы для показа
    label = Column(String(400), nullable=True)
    amount = Column(Numeric(18, 2), nullable=True)
    prev_json = Column(Text, nullable=True)  # прежние значения для отката изменений
    created_by = Column(String(200), nullable=True)
    created_at = Column(DateTime(timezone=True), server_default=func.now())
    reverted_at = Column(DateTime(timezone=True), nullable=True)


class WwImport(Base):
    """Загрузка всей книги P&L: план по месяцам с предложениями, которые человек подтверждает или отклоняет."""

    __tablename__ = "ww_imports"

    id = Column(Integer, primary_key=True, index=True)
    company_slug = Column(String(32), nullable=False, index=True)
    filename = Column(String(300), nullable=True)
    stored_name = Column(String(120), nullable=True)
    year = Column(Integer, nullable=True)
    status = Column(String(16), nullable=False, default="analyzing")  # analyzing | review | applied | reverted | rejected | error
    stage = Column(String(200), nullable=True)
    error = Column(Text, nullable=True)
    plan_json = Column(Text, nullable=True)
    result_json = Column(Text, nullable=True)
    model = Column(String(64), nullable=True)  # модель Claude, если ИИ участвовал
    created_by = Column(String(200), nullable=True)
    created_at = Column(DateTime(timezone=True), server_default=func.now())
    applied_by = Column(String(200), nullable=True)
    applied_at = Column(DateTime(timezone=True), nullable=True)

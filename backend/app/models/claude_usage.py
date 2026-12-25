"""Журнал запросов к Claude API — общий на всю систему (все компании пишут в одну таблицу основной БД)."""

from sqlalchemy import Boolean, Column, Date, DateTime, Integer, String, Text
from sqlalchemy.sql import func

from app.db.database import Base


class ClaudeRequest(Base):
    __tablename__ = "claude_requests"

    id = Column(Integer, primary_key=True)
    created_at = Column(DateTime(timezone=True), server_default=func.now(), nullable=False)
    # День по времени Ташкента — по нему строится счётчик «запросов в день»
    day = Column(Date, nullable=False, index=True)
    # Из какой компании пришёл запрос (журнал общий, поэтому это просто метка, а не изоляция)
    company_slug = Column(String(32), nullable=False)
    feature = Column(String(32), nullable=False)
    model = Column(String(64), nullable=True)
    ok = Column(Boolean, nullable=False, default=True)
    error = Column(Text, nullable=True)
    input_tokens = Column(Integer, nullable=False, default=0)
    output_tokens = Column(Integer, nullable=False, default=0)
    duration_ms = Column(Integer, nullable=False, default=0)

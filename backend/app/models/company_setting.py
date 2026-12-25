"""Общие настройки компании: режим системы и подключение Claude API."""

from sqlalchemy import Column, DateTime, String, Text
from sqlalchemy.sql import func

from app.db.database import Base


class CompanySetting(Base):
    __tablename__ = "company_settings"

    company_slug = Column(String(32), primary_key=True)
    # standard / events — см. app.core.companies.COMPANY_MODES; NULL = режим по умолчанию для компании
    mode = Column(String(32), nullable=True)
    # Ключ Claude API хранится зашифрованным (Fernet от SECRET_KEY); наружу отдаётся только признак «задан».
    claude_api_key_enc = Column(Text, nullable=True)
    claude_model = Column(String(64), nullable=True)
    # Результат последней проверки ключа: ok | invalid | no_model | no_credit | network
    claude_key_status = Column(String(16), nullable=True)
    claude_key_error = Column(Text, nullable=True)
    claude_key_checked_at = Column(DateTime(timezone=True), nullable=True)
    updated_at = Column(DateTime(timezone=True), onupdate=func.now())

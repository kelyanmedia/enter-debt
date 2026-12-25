from sqlalchemy import Column, DateTime, Integer, String, Text
from sqlalchemy.sql import func

from app.db.database import Base


class ContractIntake(Base):
    """Договор, загруженный файлом: ИИ читает его и предлагает партнёра, проект и график оплат.

    В систему ничего не попадает, пока пользователь не подтвердит черновик.
    """

    __tablename__ = "contract_intakes"

    id = Column(Integer, primary_key=True, index=True)
    company_slug = Column(String(32), nullable=False, index=True)
    filename = Column(String(300), nullable=False)
    stored_name = Column(String(120), nullable=False)
    # processing — ИИ читает; review — ждёт подтверждения; done — добавлен; rejected — отклонён; error — не разобран
    status = Column(String(16), nullable=False, default="processing")
    stage = Column(String(16), nullable=True)
    error = Column(Text, nullable=True)
    model = Column(String(80), nullable=True)
    input_tokens = Column(Integer, nullable=True)
    output_tokens = Column(Integer, nullable=True)
    data_json = Column(Text, nullable=True)       # что ИИ прочитал в договоре
    proposal_json = Column(Text, nullable=True)   # что предлагается создать (с правками пользователя)
    applied_json = Column(Text, nullable=True)    # что реально создано — для «Отменить добавление»
    created_by = Column(String(200), nullable=True)
    created_at = Column(DateTime(timezone=True), server_default=func.now())
    finished_at = Column(DateTime(timezone=True), nullable=True)

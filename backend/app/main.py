import logging
from typing import List, Optional

from apscheduler.schedulers.background import BackgroundScheduler
from zoneinfo import ZoneInfo
from fastapi import Depends, FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import HTMLResponse
from starlette.responses import JSONResponse

from app.core.companies import COMPANY_SLUG_ORDER, SEED_ADMIN_ONLY_SLUGS, normalize_company_slug
from sqlalchemy import func
from sqlalchemy.exc import OperationalError, ProgrammingError
from sqlalchemy.orm import Session

from app.db.database import (
    Base,
    get_db,
    get_engine_for_slug,
    iter_company_engines,
    iter_company_sessionmakers,
    iter_registered_company_slugs,
    is_registered_company_slug,
    log_company_database_binding,
    reset_company_context,
    set_company_context,
)
from app.models import user, partner, payment
import app.models.telegram_join  # noqa: F401 — таблица telegram_join_requests
import app.models.feed_notification  # noqa: F401 — лента событий
import app.models.ceo_metric_override  # noqa: F401 — ручные значения CEO dashboard
from app.api.routes import auth, users, partners, payments, dashboard, notifications, archive, payment_months, telegram_join, feed_notifications, contract_requests, employee_tasks, employee_payment_records, finance_projects_cost, finance_cash_flow, finance_lending, sales_companies, trash
from app.api.routes import commissions, subscription_items, access_entries, company_assets, event_assets, event_control, contract_intake, whiteway_sheet, whiteway_year, company_settings, company_ui, pm_commissions
from app.api.routes import sale_pipelines
from app.api.routes import sales_analytics
from app.api.routes import sales_calendar
from app.api.routes import sales_plan
from app.api.routes import sales_automations
import app.models.commission  # noqa: F401
import app.models.pm_commission_log  # noqa: F401
import app.models.sale_pipeline  # noqa: F401 — CRM воронки продаж
import app.models.employee_task  # noqa: F401
import app.models.subscription_item  # noqa: F401
import app.models.employee_payment_record  # noqa: F401
import app.models.access_entry  # noqa: F401
import app.models.company_asset  # noqa: F401 — имущество
import app.models.event_asset  # noqa: F401 — активы мероприятий
import app.models.whiteway_sheet  # noqa: F401 — лист месяца (режим WhiteWay)
import app.models.contract_intake  # noqa: F401 — договоры, разобранные ИИ (все компании)
import app.models.event_control  # noqa: F401 — сметы и расходники (режим Events)
import app.models.claude_usage  # noqa: F401 — общий журнал запросов к Claude
import app.models.company_setting  # noqa: F401 — режим компании и Claude API
import app.models.cash_flow  # noqa: F401 — ДДС
import app.models.company_ui  # noqa: F401 — подписи разделов/линий по компании
import app.models.ceo_dashboard_block  # noqa: F401 — блоки CEO Dashboard по компании
import app.models.pl_manual_line  # noqa: F401 — ручные строки P&L по компании
import app.models.available_funds_manual  # noqa: F401
import app.models.lending_record  # noqa: F401 — кредитование
import app.models.sales_company  # noqa: F401 — продажи / CRM-lite
import app.models.sale_deal_task  # noqa: F401 — задачи по сделкам
import app.models.sale_meeting  # noqa: F401 — календарь встреч
import app.models.sales_plan  # noqa: F401 — план продаж
import app.models.sale_deal_field_requirement  # noqa: F401 — обязательные поля сделки
from app.core.config import settings
from app.core.security import get_current_user, get_password_hash, normalize_email
from app.models.user import User
from app.schemas.schemas import Token, UserOut
from app.api.routes.auth import CompanyOut, LoginRequest, compute_companies_list, perform_json_login

app = FastAPI(title="EnterDebt API", version="1.0.0", redirect_slashes=False)


@app.get("/", response_class=HTMLResponse, include_in_schema=False)
def api_root():
    """Подсказка в браузере: :8000 — API, панель на :3000."""
    return """<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>EnterDebt API</title>
<style>
body{font-family:system-ui,-apple-system,sans-serif;max-width:560px;margin:40px auto;padding:0 20px;color:#1e293b;line-height:1.55}
h1{font-size:1.2rem;font-weight:700}
a{color:#1a6b3c}
ul{padding-left:1.15rem}
.note{color:#64748b;font-size:.875rem;margin-top:1.75rem;border-top:1px solid #e2e8f0;padding-top:1rem}
code{background:#f1f5f9;padding:2px 6px;border-radius:4px;font-size:.9em}
</style>
</head>
<body>
<h1>Это API (порт 8000)</h1>
<p>Страница <code>/health</code> отдаёт только JSON — в браузере может выглядеть «пусто»; так и нужно для проверки сервера.</p>
<p><strong>Веб-панель</strong> запускается отдельно:</p>
<ul>
  <li><a href="http://127.0.0.1:3000/login">Войти в панель</a> — Next.js, обычно порт <strong>3000</strong></li>
  <li><a href="/docs">Документация API (/docs)</a></li>
  <li><a href="/health">/health</a> (JSON)</li>
</ul>
<p class="note">Сначала поднимите бэкенд (uvicorn), затем в другом терминале <code>npm run dev</code> в папке frontend.</p>
</body>
</html>"""


_scheduler: Optional[BackgroundScheduler] = None
log = logging.getLogger(__name__)


def _subscription_reminders_job():
    from datetime import datetime, timezone

    from app.services.subscription_reminders import run_subscription_reminders

    for slug, Session in iter_company_sessionmakers():
        db = Session()
        tok = set_company_context(slug)
        try:
            r = run_subscription_reminders(db, datetime.now(timezone.utc))
            log.info("Subscription reminders [%s]: %s", slug, r)
        except Exception:
            log.exception("Subscription reminders failed [%s]", slug)
        finally:
            db.close()
            reset_company_context(tok)


def _employee_task_reminders_job():
    from datetime import datetime, timezone

    from app.services.employee_tasks_telegram_reminders import run_employee_task_check_reminders

    for slug, Session in iter_company_sessionmakers():
        db = Session()
        tok = set_company_context(slug)
        try:
            r = run_employee_task_check_reminders(db, datetime.now(timezone.utc))
            log.info("Employee task TG reminders [%s]: %s", slug, r)
        except Exception:
            log.exception("Employee task TG reminders failed [%s]", slug)
        finally:
            db.close()
            reset_company_context(tok)


def _sale_deal_task_reminders_job():
    from app.services.sale_deal_task_reminders import process_sale_deal_task_reminders

    try:
        process_sale_deal_task_reminders()
    except Exception:
        log.exception("Sale deal task reminders failed")


def _paid_without_act_auto_archive_job():
    from app.services.paid_without_act_auto_archive import process_paid_without_act_auto_archive

    try:
        r = process_paid_without_act_auto_archive()
        if r.get("archived"):
            log.info("Paid without act auto-archive: %s", r)
    except Exception:
        log.exception("Paid without act auto-archive failed")


def _trash_purge_job():
    from app.services.trash_purge import purge_expired_trash

    for slug, Session in iter_company_sessionmakers():
        db = Session()
        tok = set_company_context(slug)
        try:
            r = purge_expired_trash(db)
            log.info("Trash purge [%s]: %s", slug, r)
        except Exception:
            log.exception("Trash purge failed [%s]", slug)
        finally:
            db.close()
            reset_company_context(tok)


def _weekly_tg_report_job():
    from app.services.weekly_tg_report import run_weekly_cash_report

    for slug, Session in iter_company_sessionmakers():
        db = Session()
        tok = set_company_context(slug)
        try:
            r = run_weekly_cash_report(db)
            log.info("Weekly cash Telegram report [%s]: %s", slug, r)
        except Exception:
            log.exception("Weekly cash Telegram report failed [%s]", slug)
        finally:
            db.close()
            reset_company_context(tok)


@app.middleware("http")
async def company_context_middleware(request: Request, call_next):
    if request.method == "OPTIONS":
        return await call_next(request)
    raw = request.headers.get("x-company-slug")
    slug = normalize_company_slug(raw)
    if not is_registered_company_slug(slug):
        return JSONResponse(
            status_code=400,
            content={
                "detail": (
                    f"Неизвестная компания. Укажите заголовок X-Company-Slug "
                    f"({', '.join(COMPANY_SLUG_ORDER)})."
                )
            },
        )
    token = set_company_context(slug)
    try:
        return await call_next(request)
    finally:
        reset_company_context(token)


app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(auth.router)
app.include_router(users.router)
app.include_router(partners.router)
app.include_router(payments.router)
app.include_router(dashboard.router)
app.include_router(dashboard.router_dashboard_no_api_prefix)
app.include_router(notifications.router)
app.include_router(feed_notifications.router)
app.include_router(archive.router)
app.include_router(payment_months.router)
app.include_router(telegram_join.router)
app.include_router(contract_requests.router)
app.include_router(employee_tasks.router)
app.include_router(employee_payment_records.router)
app.include_router(finance_projects_cost.router)
app.include_router(finance_projects_cost.router_finance_no_api_prefix)
app.include_router(finance_cash_flow.router)
app.include_router(finance_lending.router)
app.include_router(sales_companies.router)
app.include_router(sale_pipelines.router)
app.include_router(sales_analytics.router)
app.include_router(sales_calendar.router)
app.include_router(sales_plan.router)
app.include_router(sales_automations.router)
app.include_router(commissions.router)
app.include_router(pm_commissions.router)
app.include_router(subscription_items.router)
app.include_router(access_entries.router)
app.include_router(company_assets.router)
app.include_router(event_assets.router)
app.include_router(event_control.router)
app.include_router(contract_intake.router)
app.include_router(whiteway_sheet.router)
app.include_router(whiteway_year.router)
app.include_router(company_settings.router)
app.include_router(company_ui.router)
app.include_router(trash.router)


# Если nginx проксирует с location /api/ { proxy_pass http://backend/; }, на API приходит путь без префикса /api
@app.post("/auth/login", response_model=Token, tags=["auth"], include_in_schema=False)
def _auth_login_no_api_prefix(data: LoginRequest, db: Session = Depends(get_db)):
    return perform_json_login(data, db)


@app.get("/auth/companies", response_model=List[CompanyOut], tags=["auth"], include_in_schema=False)
def _auth_companies_no_api_prefix():
    return compute_companies_list()


@app.get("/auth/me", response_model=UserOut, tags=["auth"], include_in_schema=False)
def _auth_me_no_api_prefix(current_user: User = Depends(get_current_user)):
    return current_user


@app.on_event("startup")
def startup():
    global _scheduler
    log_company_database_binding()
    for _, eng in iter_company_engines():
        Base.metadata.create_all(bind=eng)
    _migrate()
    seed_initial_data()
    _ensure_ceo_dashboard_defaults_all_companies()
    # Фоновые разборы не переживают перезапуск: снимаем зависшие статусы «обрабатывается»
    event_control.recover_interrupted()
    contract_intake.recover_interrupted()
    whiteway_year.recover_interrupted()
    try:
        _scheduler = BackgroundScheduler(timezone=ZoneInfo("Asia/Tashkent"))
        _scheduler.add_job(
            _weekly_tg_report_job,
            "cron",
            day_of_week="fri",
            hour=18,
            minute=0,
            id="weekly_cash_telegram",
            replace_existing=True,
        )
        _scheduler.add_job(
            _subscription_reminders_job,
            "cron",
            hour=9,
            minute=0,
            id="subscription_reminders_telegram",
            replace_existing=True,
        )
        _scheduler.add_job(
            _employee_task_reminders_job,
            "cron",
            day="26,28,30",
            hour=9,
            minute=0,
            id="employee_task_reminders_telegram",
            replace_existing=True,
        )
        _scheduler.add_job(
            _sale_deal_task_reminders_job,
            "interval",
            minutes=1,
            id="sale_deal_task_reminders",
            replace_existing=True,
        )
        _scheduler.add_job(
            _paid_without_act_auto_archive_job,
            "interval",
            minutes=1,
            id="paid_without_act_auto_archive",
            replace_existing=True,
        )
        _scheduler.add_job(
            _trash_purge_job,
            "cron",
            hour=3,
            minute=30,
            id="trash_purge_daily",
            replace_existing=True,
        )
        _scheduler.start()
        log.info(
            "APScheduler: weekly cash report — пт 18:00; subscription reminders — ежедневно 09:00; "
            "employee task reminders — 26,28,30 в 09:00 Asia/Tashkent; "
            "sale deal task reminders / paid-without-act archive — каждую минуту; trash purge — ежедневно 03:30"
        )
    except Exception as e:
        log.warning("APScheduler not started: %s", e)


@app.on_event("shutdown")
def shutdown_scheduler():
    global _scheduler
    if _scheduler is not None:
        _scheduler.shutdown(wait=False)
        _scheduler = None


def _migrate():
    """Idempotent column additions for existing deployments."""
    import logging
    from sqlalchemy import inspect, text
    log = logging.getLogger(__name__)
    migrations = [
        "ALTER TABLE users ADD COLUMN IF NOT EXISTS web_access BOOLEAN DEFAULT TRUE",
        "ALTER TABLE users ADD COLUMN IF NOT EXISTS can_view_subscriptions BOOLEAN NOT NULL DEFAULT FALSE",
        "ALTER TABLE users ADD COLUMN IF NOT EXISTS can_view_accesses BOOLEAN NOT NULL DEFAULT FALSE",
        "ALTER TABLE users ADD COLUMN IF NOT EXISTS can_view_sales BOOLEAN NOT NULL DEFAULT FALSE",
        "ALTER TABLE users ADD COLUMN IF NOT EXISTS can_view_crm BOOLEAN NOT NULL DEFAULT FALSE",
        "ALTER TABLE users ADD COLUMN IF NOT EXISTS is_sales_rop BOOLEAN NOT NULL DEFAULT FALSE",
        "UPDATE users SET web_access = TRUE WHERE web_access IS NULL",
        "ALTER TABLE users ADD COLUMN IF NOT EXISTS see_all_partners BOOLEAN DEFAULT FALSE",
        "ALTER TABLE users ADD COLUMN IF NOT EXISTS team_expense_control_enabled BOOLEAN NOT NULL DEFAULT FALSE",
        "ALTER TABLE users ADD COLUMN IF NOT EXISTS team_expense_visible_user_ids TEXT",
        "UPDATE users SET see_all_partners = FALSE WHERE see_all_partners IS NULL",
        "ALTER TABLE payments ADD COLUMN IF NOT EXISTS contract_months INTEGER",
        "ALTER TABLE payments ADD COLUMN IF NOT EXISTS vat_rate NUMERIC(5,2) NOT NULL DEFAULT 0",
        "ALTER TABLE payments ADD COLUMN IF NOT EXISTS vat_included_in_amount BOOLEAN NOT NULL DEFAULT FALSE",
        "ALTER TABLE payments ADD COLUMN IF NOT EXISTS notify_accounting BOOLEAN DEFAULT TRUE",
        "ALTER TABLE payments ADD COLUMN IF NOT EXISTS contract_url VARCHAR(500)",
        "ALTER TABLE payments ADD COLUMN IF NOT EXISTS service_period VARCHAR(20)",
        "ALTER TABLE payment_months ADD COLUMN IF NOT EXISTS description VARCHAR(300)",
        "ALTER TABLE users ADD COLUMN IF NOT EXISTS feed_cleared_at TIMESTAMP WITH TIME ZONE",
        "ALTER TABLE users ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMP WITH TIME ZONE",
        "ALTER TABLE payments ADD COLUMN IF NOT EXISTS project_category VARCHAR(20)",
        "ALTER TABLE payment_months ADD COLUMN IF NOT EXISTS act_issued BOOLEAN NOT NULL DEFAULT FALSE",
        "ALTER TABLE payment_months ADD COLUMN IF NOT EXISTS act_issued_at TIMESTAMP WITH TIME ZONE",
        "ALTER TABLE payment_months ADD COLUMN IF NOT EXISTS due_date DATE",
        "ALTER TABLE payment_months ADD COLUMN IF NOT EXISTS confirmed_by INTEGER REFERENCES users(id)",
        "ALTER TABLE users ADD COLUMN IF NOT EXISTS visible_manager_ids TEXT",
        "ALTER TABLE users ADD COLUMN IF NOT EXISTS payment_details TEXT",
        """CREATE TABLE IF NOT EXISTS employee_tasks (
            id SERIAL PRIMARY KEY,
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            work_date DATE NOT NULL,
            project_name VARCHAR(300) NOT NULL,
            task_description VARCHAR(600) NOT NULL,
            task_url VARCHAR(800),
            hours NUMERIC(10,2),
            amount NUMERIC(15,2),
            currency VARCHAR(3) NOT NULL DEFAULT 'USD',
            status VARCHAR(30) NOT NULL DEFAULT 'not_started',
            created_at TIMESTAMP WITH TIME ZONE DEFAULT now(),
            updated_at TIMESTAMP WITH TIME ZONE
        )""",
        "ALTER TABLE employee_tasks ADD COLUMN IF NOT EXISTS paid BOOLEAN NOT NULL DEFAULT FALSE",
        "ALTER TABLE employee_tasks ADD COLUMN IF NOT EXISTS paid_at TIMESTAMP WITH TIME ZONE",
        "ALTER TABLE employee_tasks ADD COLUMN IF NOT EXISTS done_at TIMESTAMP WITH TIME ZONE",
        "ALTER TABLE employee_tasks ADD COLUMN IF NOT EXISTS budget_amount NUMERIC(15, 2)",
        "ALTER TABLE employee_tasks ADD COLUMN IF NOT EXISTS allocated_payment_id INTEGER REFERENCES payments(id) ON DELETE SET NULL",
        "CREATE INDEX IF NOT EXISTS ix_employee_tasks_allocated_payment_id ON employee_tasks (allocated_payment_id)",
        "ALTER TABLE employee_tasks ADD COLUMN IF NOT EXISTS cost_category VARCHAR(20)",
        "ALTER TABLE employee_tasks ADD COLUMN IF NOT EXISTS pl_salary_uzs_locked NUMERIC(15, 2)",
        "ALTER TABLE employee_tasks ADD COLUMN IF NOT EXISTS pl_usd_to_uzs_rate_applied NUMERIC(15, 4)",
        "ALTER TABLE employee_payment_records ADD COLUMN IF NOT EXISTS budget_amount NUMERIC(15, 2) NOT NULL DEFAULT 0",
        "ALTER TABLE employee_payment_records ADD COLUMN IF NOT EXISTS pl_salary_uzs_locked NUMERIC(15, 2)",
        "ALTER TABLE employee_payment_records ADD COLUMN IF NOT EXISTS pl_usd_to_uzs_rate_applied NUMERIC(15, 4)",
        "ALTER TABLE users ADD COLUMN IF NOT EXISTS payment_details_updated_at TIMESTAMP WITH TIME ZONE",
        "ALTER TABLE users ADD COLUMN IF NOT EXISTS multi_company_access BOOLEAN NOT NULL DEFAULT FALSE",
        "ALTER TABLE users ADD COLUMN IF NOT EXISTS is_ad_budget_employee BOOLEAN NOT NULL DEFAULT FALSE",
        "ALTER TABLE users ADD COLUMN IF NOT EXISTS admin_telegram_notify_all BOOLEAN NOT NULL DEFAULT FALSE",
        "ALTER TABLE users ADD COLUMN IF NOT EXISTS admin_telegram_notify_manager_ids TEXT",
        "ALTER TABLE users ADD COLUMN IF NOT EXISTS telegram_dividend_allowed_categories TEXT",
        "ALTER TABLE users ADD COLUMN IF NOT EXISTS telegram_dividend_default_category VARCHAR(64)",
        "ALTER TABLE users ADD COLUMN IF NOT EXISTS admin_accessible_company_slugs TEXT",
        "ALTER TABLE users ADD COLUMN IF NOT EXISTS can_enter_cash_flow BOOLEAN NOT NULL DEFAULT FALSE",
        "ALTER TABLE users ADD COLUMN IF NOT EXISTS can_view_sales BOOLEAN NOT NULL DEFAULT FALSE",
        "ALTER TABLE users ADD COLUMN IF NOT EXISTS can_view_crm BOOLEAN NOT NULL DEFAULT FALSE",
        "ALTER TABLE users ADD COLUMN IF NOT EXISTS is_sales_rop BOOLEAN NOT NULL DEFAULT FALSE",
        "ALTER TABLE users ADD COLUMN IF NOT EXISTS can_view_finance_ceo BOOLEAN NOT NULL DEFAULT FALSE",
        "ALTER TABLE users ADD COLUMN IF NOT EXISTS can_view_finance_pl BOOLEAN NOT NULL DEFAULT FALSE",
        "ALTER TABLE users ADD COLUMN IF NOT EXISTS can_view_finance_cashflow BOOLEAN NOT NULL DEFAULT FALSE",
        "ALTER TABLE users ADD COLUMN IF NOT EXISTS can_view_finance_projects_cost BOOLEAN NOT NULL DEFAULT FALSE",
        "ALTER TABLE users ADD COLUMN IF NOT EXISTS can_view_finance_received_payments BOOLEAN NOT NULL DEFAULT FALSE",
        "ALTER TABLE users ADD COLUMN IF NOT EXISTS can_view_finance_expenses BOOLEAN NOT NULL DEFAULT FALSE",
        "ALTER TABLE users ADD COLUMN IF NOT EXISTS can_view_finance_lending BOOLEAN NOT NULL DEFAULT FALSE",
        # Commissions table
        """CREATE TABLE IF NOT EXISTS commissions (
            id SERIAL PRIMARY KEY,
            project_name VARCHAR(300) NOT NULL,
            project_type VARCHAR(20) NOT NULL,
            project_cost NUMERIC(15,2) NOT NULL,
            production_cost NUMERIC(15,2) NOT NULL DEFAULT 0,
            manager_percent NUMERIC(5,2) NOT NULL,
            actual_payment NUMERIC(15,2),
            received_amount_1 NUMERIC(15,2),
            received_amount_2 NUMERIC(15,2),
            commission_paid_full BOOLEAN NOT NULL DEFAULT FALSE,
            project_date DATE NOT NULL,
            note VARCHAR(500),
            manager_id INTEGER NOT NULL REFERENCES users(id),
            created_at TIMESTAMP WITH TIME ZONE DEFAULT now(),
            updated_at TIMESTAMP WITH TIME ZONE
        )""",
        "ALTER TABLE commissions ADD COLUMN IF NOT EXISTS payment_id INTEGER REFERENCES payments(id) ON DELETE SET NULL",
        "CREATE INDEX IF NOT EXISTS ix_commissions_payment_id ON commissions (payment_id)",
        "ALTER TABLE commissions ADD COLUMN IF NOT EXISTS received_amount_1_on DATE",
        "ALTER TABLE commissions ADD COLUMN IF NOT EXISTS received_amount_2_on DATE",
        "ALTER TABLE partners ADD COLUMN IF NOT EXISTS cooperation_start_date DATE",
        "ALTER TABLE partners ADD COLUMN IF NOT EXISTS client_joined_date DATE",
        "UPDATE partners SET partner_type = 'A' WHERE partner_type IN ('regular', 'recurring')",
        "UPDATE partners SET partner_type = 'B' WHERE partner_type = 'one_time'",
        "UPDATE partners SET partner_type = 'C' WHERE partner_type = 'service'",
        """CREATE TABLE IF NOT EXISTS subscription_items (
            id SERIAL PRIMARY KEY,
            category VARCHAR(20) NOT NULL,
            name VARCHAR(300) NOT NULL,
            vendor VARCHAR(300),
            amount NUMERIC(15,2),
            currency VARCHAR(3) NOT NULL DEFAULT 'USD',
            billing_note VARCHAR(200),
            next_due_date DATE,
            notes TEXT,
            link_url VARCHAR(800),
            created_at TIMESTAMP WITH TIME ZONE DEFAULT now(),
            updated_at TIMESTAMP WITH TIME ZONE
        )""",
        "CREATE INDEX IF NOT EXISTS ix_subscription_items_category ON subscription_items (category)",
        "ALTER TABLE subscription_items ADD COLUMN IF NOT EXISTS phone_number VARCHAR(32)",
        "ALTER TABLE subscription_items ADD COLUMN IF NOT EXISTS next_deadline_at TIMESTAMP WITH TIME ZONE",
        "ALTER TABLE subscription_items ADD COLUMN IF NOT EXISTS recurrence VARCHAR(10) NOT NULL DEFAULT 'once'",
        "ALTER TABLE subscription_items ADD COLUMN IF NOT EXISTS reminder_days_before SMALLINT NOT NULL DEFAULT 0",
        "ALTER TABLE subscription_items ADD COLUMN IF NOT EXISTS reminder_sent_for_deadline_at TIMESTAMP WITH TIME ZONE",
        "ALTER TABLE subscription_items ADD COLUMN IF NOT EXISTS status VARCHAR(20) NOT NULL DEFAULT 'active'",
        "ALTER TABLE subscription_items ADD COLUMN IF NOT EXISTS tag VARCHAR(320)",
        "ALTER TABLE subscription_items ADD COLUMN IF NOT EXISTS payer_code VARCHAR(8)",
        "ALTER TABLE subscription_items ADD COLUMN IF NOT EXISTS payment_method VARCHAR(200)",
        """CREATE TABLE IF NOT EXISTS employee_payment_records (
            id SERIAL PRIMARY KEY,
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            paid_on DATE NOT NULL,
            period_year INTEGER,
            period_month INTEGER,
            amount NUMERIC(15,2) NOT NULL,
            currency VARCHAR(3) NOT NULL DEFAULT 'USD',
            note TEXT,
            receipt_path VARCHAR(500),
            created_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
            created_at TIMESTAMP WITH TIME ZONE DEFAULT now()
        )""",
        "CREATE INDEX IF NOT EXISTS ix_employee_payment_records_user_id ON employee_payment_records (user_id)",
        """CREATE TABLE IF NOT EXISTS access_entries (
            id SERIAL PRIMARY KEY,
            employee_name VARCHAR(160) NOT NULL,
            category VARCHAR(24) NOT NULL,
            title VARCHAR(220) NOT NULL,
            login VARCHAR(320),
            password TEXT,
            phone_number VARCHAR(40),
            twofa_code VARCHAR(120),
            reserve_email VARCHAR(220),
            device_model VARCHAR(220),
            serial_number VARCHAR(220),
            charge_cycles SMALLINT,
            photo_url VARCHAR(900),
            notes TEXT,
            created_at TIMESTAMP WITH TIME ZONE DEFAULT now(),
            updated_at TIMESTAMP WITH TIME ZONE
        )""",
        "CREATE INDEX IF NOT EXISTS ix_access_entries_employee_name ON access_entries (employee_name)",
        "CREATE INDEX IF NOT EXISTS ix_access_entries_category ON access_entries (category)",
        "ALTER TABLE access_entries ADD COLUMN IF NOT EXISTS service_type VARCHAR(120)",
        "ALTER TABLE access_entries ADD COLUMN IF NOT EXISTS shared_with_administration BOOLEAN NOT NULL DEFAULT FALSE",
        """CREATE TABLE IF NOT EXISTS company_assets (
            id SERIAL PRIMARY KEY,
            company_slug VARCHAR(32) NOT NULL DEFAULT 'kelyanmedia',
            name VARCHAR(300) NOT NULL,
            purchased_on DATE,
            serial_number VARCHAR(220),
            seller_contacts TEXT,
            notes TEXT,
            photo_path VARCHAR(500),
            created_at TIMESTAMP WITH TIME ZONE DEFAULT now(),
            updated_at TIMESTAMP WITH TIME ZONE
        )""",
        "CREATE INDEX IF NOT EXISTS ix_company_assets_company_slug ON company_assets (company_slug)",
        "ALTER TABLE company_assets ADD COLUMN IF NOT EXISTS assigned_to_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL",
        "ALTER TABLE company_assets ADD COLUMN IF NOT EXISTS issued_on DATE",
        "ALTER TABLE company_assets ADD COLUMN IF NOT EXISTS issued_items TEXT",
        "ALTER TABLE company_assets ADD COLUMN IF NOT EXISTS storage_location VARCHAR(320)",
        "ALTER TABLE company_assets ADD COLUMN IF NOT EXISTS icloud_login VARCHAR(320)",
        "ALTER TABLE company_assets ADD COLUMN IF NOT EXISTS icloud_password TEXT",
        "CREATE INDEX IF NOT EXISTS ix_company_assets_assigned_to_user_id ON company_assets (assigned_to_user_id)",
        """CREATE TABLE IF NOT EXISTS cash_flow_template_lines (
            id SERIAL PRIMARY KEY,
            template_group VARCHAR(40) NOT NULL,
            sort_order INTEGER NOT NULL DEFAULT 0,
            label VARCHAR(200) NOT NULL,
            default_amount_uzs NUMERIC(15,2) NOT NULL DEFAULT 0,
            default_amount_usd NUMERIC(15,2) NOT NULL DEFAULT 0,
            flow_category VARCHAR(64) NOT NULL,
            payment_method VARCHAR(20) NOT NULL DEFAULT 'transfer',
            direction VARCHAR(10) NOT NULL DEFAULT 'expense'
        )""",
        "CREATE INDEX IF NOT EXISTS ix_cash_flow_tpl_group ON cash_flow_template_lines (template_group)",
        """CREATE TABLE IF NOT EXISTS cash_flow_entries (
            id SERIAL PRIMARY KEY,
            period_month VARCHAR(7) NOT NULL,
            direction VARCHAR(10) NOT NULL,
            label VARCHAR(300) NOT NULL,
            amount_uzs NUMERIC(15,2) NOT NULL DEFAULT 0,
            amount_usd NUMERIC(15,2) NOT NULL DEFAULT 0,
            apply_fx_to_uzs BOOLEAN NOT NULL DEFAULT FALSE,
            payment_method VARCHAR(20) NOT NULL DEFAULT 'transfer',
            flow_category VARCHAR(64),
            recipient VARCHAR(120),
            payment_id INTEGER REFERENCES payments(id) ON DELETE SET NULL,
            notes VARCHAR(500),
            template_line_id INTEGER REFERENCES cash_flow_template_lines(id) ON DELETE SET NULL,
            created_at TIMESTAMP WITH TIME ZONE DEFAULT now()
        )""",
        "CREATE INDEX IF NOT EXISTS ix_cash_flow_entries_period ON cash_flow_entries (period_month)",
        "ALTER TABLE cash_flow_entries ADD COLUMN IF NOT EXISTS entry_date DATE",
        "ALTER TABLE payments ADD COLUMN IF NOT EXISTS trashed_at TIMESTAMP WITH TIME ZONE",
        "ALTER TABLE partners ADD COLUMN IF NOT EXISTS trashed_at TIMESTAMP WITH TIME ZONE",
        "CREATE INDEX IF NOT EXISTS ix_payments_trashed_at ON payments (trashed_at) WHERE trashed_at IS NOT NULL",
        "CREATE INDEX IF NOT EXISTS ix_partners_trashed_at ON partners (trashed_at) WHERE trashed_at IS NOT NULL",
        "ALTER TABLE payment_months ADD COLUMN IF NOT EXISTS received_payment_method VARCHAR(20)",
        "ALTER TABLE payments ADD COLUMN IF NOT EXISTS received_payment_method VARCHAR(20)",
        "ALTER TABLE payments ADD COLUMN IF NOT EXISTS projects_cost_prime_uzs NUMERIC(15,2)",
        "ALTER TABLE payments ADD COLUMN IF NOT EXISTS projects_cost_design_uzs NUMERIC(15,2) NOT NULL DEFAULT 0",
        "ALTER TABLE payments ADD COLUMN IF NOT EXISTS projects_cost_dev_uzs NUMERIC(15,2) NOT NULL DEFAULT 0",
        "ALTER TABLE payments ADD COLUMN IF NOT EXISTS projects_cost_other_uzs NUMERIC(15,2) NOT NULL DEFAULT 0",
        "ALTER TABLE payments ADD COLUMN IF NOT EXISTS projects_cost_seo_uzs NUMERIC(15,2) NOT NULL DEFAULT 0",
        "ALTER TABLE payments ADD COLUMN IF NOT EXISTS founder_income_percent NUMERIC(5,2)",
        "UPDATE payments SET projects_cost_other_uzs = COALESCE(projects_cost_other_uzs, 0) + COALESCE(projects_cost_prime_uzs, 0) WHERE projects_cost_prime_uzs IS NOT NULL",
        "UPDATE payments SET projects_cost_prime_uzs = NULL",
        """CREATE TABLE IF NOT EXISTS available_funds_manual (
            period_month VARCHAR(7) PRIMARY KEY,
            deposits_uzs NUMERIC(15,2) NOT NULL DEFAULT 0
        )""",
        "ALTER TABLE available_funds_manual ADD COLUMN IF NOT EXISTS adjust_account_uzs NUMERIC(15,2) NOT NULL DEFAULT 0",
        "ALTER TABLE available_funds_manual ADD COLUMN IF NOT EXISTS adjust_cards_uzs NUMERIC(15,2) NOT NULL DEFAULT 0",
        "ALTER TABLE available_funds_manual ADD COLUMN IF NOT EXISTS usd_to_uzs_rate NUMERIC(15,4) NOT NULL DEFAULT 0",
        "ALTER TABLE payments ADD COLUMN IF NOT EXISTS billing_variant VARCHAR(40)",
        "ALTER TABLE payments ADD COLUMN IF NOT EXISTS billing_notes TEXT",
        "ALTER TABLE payments ADD COLUMN IF NOT EXISTS hosting_contact_name VARCHAR(200)",
        "ALTER TABLE payments ADD COLUMN IF NOT EXISTS hosting_payment_kind VARCHAR(120)",
        "ALTER TABLE payments ADD COLUMN IF NOT EXISTS hosting_renewal_anchor DATE",
        "ALTER TABLE payments ADD COLUMN IF NOT EXISTS hosting_prepaid_years INTEGER NOT NULL DEFAULT 0",
        """UPDATE payments SET hosting_renewal_anchor = deadline_date, hosting_prepaid_years = 0
           WHERE project_category = 'hosting_domain' AND hosting_renewal_anchor IS NULL AND deadline_date IS NOT NULL""",
        """CREATE TABLE IF NOT EXISTS lending_records (
            id SERIAL PRIMARY KEY,
            company_slug VARCHAR(32) NOT NULL DEFAULT 'kelyanmedia',
            entity_name VARCHAR(500) NOT NULL,
            record_type VARCHAR(32) NOT NULL,
            issued_on DATE NOT NULL DEFAULT CURRENT_DATE,
            principal_uzs NUMERIC(15,2) NOT NULL,
            monthly_rate_percent NUMERIC(10,4),
            total_repayment_uzs NUMERIC(15,2) NOT NULL DEFAULT 0,
            deadline_date DATE,
            period_note VARCHAR(500),
            note TEXT,
            created_at TIMESTAMP WITH TIME ZONE DEFAULT now(),
            updated_at TIMESTAMP WITH TIME ZONE
        )""",
        "ALTER TABLE lending_records ADD COLUMN IF NOT EXISTS company_slug VARCHAR(32) NOT NULL DEFAULT 'kelyanmedia'",
        "ALTER TABLE lending_records ADD COLUMN IF NOT EXISTS payment_id INTEGER REFERENCES payments(id) ON DELETE SET NULL",
        "ALTER TABLE lending_records ADD COLUMN IF NOT EXISTS issued_on DATE NOT NULL DEFAULT CURRENT_DATE",
        "ALTER TABLE lending_records ALTER COLUMN deadline_date DROP NOT NULL",
        "CREATE INDEX IF NOT EXISTS ix_lending_records_company_slug ON lending_records (company_slug)",
        "CREATE INDEX IF NOT EXISTS ix_lending_records_payment_id ON lending_records (payment_id)",
        "ALTER TABLE lending_records ADD COLUMN IF NOT EXISTS lending_category VARCHAR(16) NOT NULL DEFAULT 'external'",
        "ALTER TABLE lending_records ADD COLUMN IF NOT EXISTS closed_at TIMESTAMP WITH TIME ZONE",
        "CREATE INDEX IF NOT EXISTS ix_lending_records_closed_at ON lending_records (closed_at)",
        """CREATE TABLE IF NOT EXISTS sales_company_groups (
            id SERIAL PRIMARY KEY,
            company_slug VARCHAR(32) NOT NULL DEFAULT 'kelyanmedia',
            name VARCHAR(120) NOT NULL,
            note TEXT,
            created_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
            created_at TIMESTAMP WITH TIME ZONE DEFAULT now()
        )""",
        "CREATE INDEX IF NOT EXISTS ix_sales_company_groups_company_slug ON sales_company_groups (company_slug)",
        """CREATE TABLE IF NOT EXISTS sales_companies (
            id SERIAL PRIMARY KEY,
            company_slug VARCHAR(32) NOT NULL DEFAULT 'kelyanmedia',
            company_name VARCHAR(300) NOT NULL,
            brand_name VARCHAR(220),
            client_type VARCHAR(1),
            status VARCHAR(120),
            comment TEXT,
            group_id INTEGER REFERENCES sales_company_groups(id) ON DELETE SET NULL,
            assigned_manager_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
            brought_by_manager_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
            position VARCHAR(220),
            contact_name VARCHAR(220),
            phone VARCHAR(80),
            email VARCHAR(220),
            contact_actuality_date DATE,
            contact TEXT,
            lpr_name VARCHAR(220),
            lpr_role VARCHAR(160),
            lvr_name VARCHAR(220),
            lvr_role VARCHAR(160),
            previous_jobs TEXT,
            created_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
            created_at TIMESTAMP WITH TIME ZONE DEFAULT now(),
            updated_at TIMESTAMP WITH TIME ZONE
        )""",
        "ALTER TABLE sales_companies ADD COLUMN IF NOT EXISTS client_type VARCHAR(1)",
        "ALTER TABLE sales_companies ADD COLUMN IF NOT EXISTS brand_name VARCHAR(220)",
        "ALTER TABLE sales_companies ADD COLUMN IF NOT EXISTS group_id INTEGER REFERENCES sales_company_groups(id) ON DELETE SET NULL",
        "ALTER TABLE sales_companies ADD COLUMN IF NOT EXISTS brought_by_manager_id INTEGER REFERENCES users(id) ON DELETE SET NULL",
        "ALTER TABLE sales_companies ADD COLUMN IF NOT EXISTS brought_by_name VARCHAR(220)",
        "ALTER TABLE sales_companies ADD COLUMN IF NOT EXISTS contact_name VARCHAR(220)",
        "ALTER TABLE sales_companies ADD COLUMN IF NOT EXISTS phone VARCHAR(80)",
        "ALTER TABLE sales_companies ADD COLUMN IF NOT EXISTS email VARCHAR(220)",
        "ALTER TABLE sales_companies ADD COLUMN IF NOT EXISTS contact_actuality_date DATE",
        "ALTER TABLE sales_companies ADD COLUMN IF NOT EXISTS lpr_name VARCHAR(220)",
        "ALTER TABLE sales_companies ADD COLUMN IF NOT EXISTS lpr_role VARCHAR(160)",
        "ALTER TABLE sales_companies ADD COLUMN IF NOT EXISTS lvr_name VARCHAR(220)",
        "ALTER TABLE sales_companies ADD COLUMN IF NOT EXISTS lvr_role VARCHAR(160)",
        "ALTER TABLE sales_companies ADD COLUMN IF NOT EXISTS trashed_at TIMESTAMP WITH TIME ZONE",
        "CREATE INDEX IF NOT EXISTS ix_sales_companies_company_slug ON sales_companies (company_slug)",
        "CREATE INDEX IF NOT EXISTS ix_sales_companies_group_id ON sales_companies (group_id)",
        "CREATE INDEX IF NOT EXISTS ix_sales_companies_assigned_manager_id ON sales_companies (assigned_manager_id)",
        "CREATE INDEX IF NOT EXISTS ix_sales_companies_brought_by_manager_id ON sales_companies (brought_by_manager_id)",
        "CREATE INDEX IF NOT EXISTS ix_sales_companies_trashed_at ON sales_companies (trashed_at) WHERE trashed_at IS NOT NULL",
        """CREATE TABLE IF NOT EXISTS sales_company_interactions (
            id SERIAL PRIMARY KEY,
            company_slug VARCHAR(32) NOT NULL DEFAULT 'kelyanmedia',
            sales_company_id INTEGER NOT NULL REFERENCES sales_companies(id) ON DELETE CASCADE,
            interaction_date DATE NOT NULL,
            project_name VARCHAR(300),
            status VARCHAR(120),
            note TEXT,
            created_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
            created_at TIMESTAMP WITH TIME ZONE DEFAULT now()
        )""",
        "CREATE INDEX IF NOT EXISTS ix_sales_company_interactions_company_id ON sales_company_interactions (sales_company_id)",
        "CREATE INDEX IF NOT EXISTS ix_sales_company_interactions_company_slug ON sales_company_interactions (company_slug)",
        """CREATE TABLE IF NOT EXISTS sales_wishlist_items (
            id SERIAL PRIMARY KEY,
            company_slug VARCHAR(32) NOT NULL DEFAULT 'kelyanmedia',
            company_name VARCHAR(300) NOT NULL,
            potential_entry VARCHAR(300),
            reason TEXT,
            comment TEXT,
            offer TEXT,
            assigned_manager_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
            created_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
            activated_company_id INTEGER REFERENCES sales_companies(id) ON DELETE SET NULL,
            activated_at TIMESTAMP WITH TIME ZONE,
            created_at TIMESTAMP WITH TIME ZONE DEFAULT now(),
            updated_at TIMESTAMP WITH TIME ZONE
        )""",
        "CREATE INDEX IF NOT EXISTS ix_sales_wishlist_items_company_slug ON sales_wishlist_items (company_slug)",
        "CREATE INDEX IF NOT EXISTS ix_sales_wishlist_items_assigned_manager_id ON sales_wishlist_items (assigned_manager_id)",
        "CREATE INDEX IF NOT EXISTS ix_sales_wishlist_items_activated_company_id ON sales_wishlist_items (activated_company_id)",
        # ── Multi-tenant: одна БД, колонка company_slug ─────────────────────────
        "ALTER TABLE users ADD COLUMN IF NOT EXISTS company_slug VARCHAR(32) NOT NULL DEFAULT 'kelyanmedia'",
        "ALTER TABLE partners ADD COLUMN IF NOT EXISTS company_slug VARCHAR(32) NOT NULL DEFAULT 'kelyanmedia'",
        "ALTER TABLE payments ADD COLUMN IF NOT EXISTS company_slug VARCHAR(32) NOT NULL DEFAULT 'kelyanmedia'",
        "UPDATE payments p SET company_slug = pr.company_slug FROM partners pr WHERE p.partner_id = pr.id",
        "ALTER TABLE commissions ADD COLUMN IF NOT EXISTS company_slug VARCHAR(32) NOT NULL DEFAULT 'kelyanmedia'",
        "UPDATE commissions c SET company_slug = u.company_slug FROM users u WHERE c.manager_id = u.id",
        "ALTER TABLE employee_tasks ADD COLUMN IF NOT EXISTS company_slug VARCHAR(32) NOT NULL DEFAULT 'kelyanmedia'",
        "UPDATE employee_tasks t SET company_slug = u.company_slug FROM users u WHERE t.user_id = u.id",
        "ALTER TABLE employee_payment_records ADD COLUMN IF NOT EXISTS company_slug VARCHAR(32) NOT NULL DEFAULT 'kelyanmedia'",
        "UPDATE employee_payment_records r SET company_slug = u.company_slug FROM users u WHERE r.user_id = u.id",
        "ALTER TABLE cash_flow_template_lines ADD COLUMN IF NOT EXISTS company_slug VARCHAR(32) NOT NULL DEFAULT 'kelyanmedia'",
        "ALTER TABLE cash_flow_entries ADD COLUMN IF NOT EXISTS company_slug VARCHAR(32) NOT NULL DEFAULT 'kelyanmedia'",
        "ALTER TABLE cash_flow_entries ADD COLUMN IF NOT EXISTS created_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL",
        "CREATE INDEX IF NOT EXISTS ix_cash_flow_entries_created_by_user_id ON cash_flow_entries (created_by_user_id)",
        "ALTER TABLE cash_flow_entries ADD COLUMN IF NOT EXISTS cost_category VARCHAR(20)",
        "ALTER TABLE cash_flow_entries ADD COLUMN IF NOT EXISTS employee_task_id INTEGER REFERENCES employee_tasks(id) ON DELETE CASCADE",
        "CREATE INDEX IF NOT EXISTS ix_cash_flow_entries_employee_task_id ON cash_flow_entries (employee_task_id)",
        "ALTER TABLE ceo_metric_overrides ADD COLUMN IF NOT EXISTS company_slug VARCHAR(32) NOT NULL DEFAULT 'kelyanmedia'",
        "ALTER TABLE feed_notifications ADD COLUMN IF NOT EXISTS company_slug VARCHAR(32) NOT NULL DEFAULT 'kelyanmedia'",
        "ALTER TABLE telegram_join_requests ADD COLUMN IF NOT EXISTS company_slug VARCHAR(32) NOT NULL DEFAULT 'kelyanmedia'",
        "ALTER TABLE subscription_items ADD COLUMN IF NOT EXISTS company_slug VARCHAR(32) NOT NULL DEFAULT 'kelyanmedia'",
        "ALTER TABLE access_entries ADD COLUMN IF NOT EXISTS company_slug VARCHAR(32) NOT NULL DEFAULT 'kelyanmedia'",
        "ALTER TABLE notification_logs ADD COLUMN IF NOT EXISTS company_slug VARCHAR(32) NOT NULL DEFAULT 'kelyanmedia'",
        "UPDATE notification_logs n SET company_slug = p.company_slug FROM payments p WHERE n.payment_id = p.id",
        "ALTER TABLE available_funds_manual ADD COLUMN IF NOT EXISTS company_slug VARCHAR(32) NOT NULL DEFAULT 'kelyanmedia'",
        "ALTER TABLE available_funds_manual DROP CONSTRAINT IF EXISTS available_funds_manual_pkey",
        "ALTER TABLE available_funds_manual ADD PRIMARY KEY (company_slug, period_month)",
        "ALTER TABLE ceo_metric_overrides DROP CONSTRAINT IF EXISTS uq_ceo_metric_year",
        "CREATE UNIQUE INDEX IF NOT EXISTS uq_ceo_metric_company_metric_year ON ceo_metric_overrides (company_slug, metric, year)",
        "ALTER TABLE users DROP CONSTRAINT IF EXISTS users_email_key",
        "DROP INDEX IF EXISTS ix_users_email",
        "CREATE UNIQUE INDEX IF NOT EXISTS uq_users_email_company ON users (lower(email::text), company_slug)",
        "DROP INDEX IF EXISTS uq_telegram_join_chat",
        "ALTER TABLE telegram_join_requests DROP CONSTRAINT IF EXISTS telegram_join_requests_telegram_chat_id_key",
        "CREATE UNIQUE INDEX IF NOT EXISTS uq_telegram_join_company_chat ON telegram_join_requests (company_slug, telegram_chat_id)",
        """CREATE TABLE IF NOT EXISTS company_payments_segments (
            id SERIAL PRIMARY KEY,
            company_slug VARCHAR(32) NOT NULL,
            segment_key VARCHAR(32) NOT NULL,
            label VARCHAR(120) NOT NULL,
            sort_order INTEGER NOT NULL DEFAULT 0,
            is_visible BOOLEAN NOT NULL DEFAULT TRUE
        )""",
        "CREATE UNIQUE INDEX IF NOT EXISTS uq_company_payments_segment ON company_payments_segments (company_slug, segment_key)",
        "CREATE INDEX IF NOT EXISTS ix_company_payments_segments_slug ON company_payments_segments (company_slug)",
        """CREATE TABLE IF NOT EXISTS company_project_lines (
            id SERIAL PRIMARY KEY,
            company_slug VARCHAR(32) NOT NULL,
            category_slug VARCHAR(32) NOT NULL,
            label VARCHAR(120) NOT NULL,
            sort_order INTEGER NOT NULL DEFAULT 0,
            is_visible BOOLEAN NOT NULL DEFAULT TRUE
        )""",
        "CREATE UNIQUE INDEX IF NOT EXISTS uq_company_project_line ON company_project_lines (company_slug, category_slug)",
        "CREATE INDEX IF NOT EXISTS ix_company_project_lines_slug ON company_project_lines (company_slug)",
        """CREATE TABLE IF NOT EXISTS company_founder_income_settings (
            id SERIAL PRIMARY KEY,
            company_slug VARCHAR(32) NOT NULL,
            default_percent NUMERIC(5,2) NOT NULL DEFAULT 0
        )""",
        "CREATE UNIQUE INDEX IF NOT EXISTS uq_company_founder_income_settings_slug ON company_founder_income_settings (company_slug)",
        "CREATE INDEX IF NOT EXISTS ix_company_founder_income_settings_slug ON company_founder_income_settings (company_slug)",
        """CREATE TABLE IF NOT EXISTS ceo_dashboard_blocks (
            id SERIAL PRIMARY KEY,
            company_slug VARCHAR(32) NOT NULL,
            kind VARCHAR(32) NOT NULL,
            pl_row_id VARCHAR(80),
            title VARCHAR(200),
            sort_order INTEGER NOT NULL DEFAULT 0
        )""",
        "CREATE INDEX IF NOT EXISTS ix_ceo_dashboard_blocks_company ON ceo_dashboard_blocks (company_slug)",
        """CREATE TABLE IF NOT EXISTS pl_manual_lines (
            id SERIAL PRIMARY KEY,
            company_slug VARCHAR(32) NOT NULL,
            section VARCHAR(32) NOT NULL,
            label VARCHAR(200) NOT NULL,
            sort_order INTEGER NOT NULL DEFAULT 0,
            link_to_net_profit BOOLEAN NOT NULL DEFAULT FALSE
        )""",
        "CREATE INDEX IF NOT EXISTS ix_pl_manual_lines_company ON pl_manual_lines (company_slug)",
        """CREATE TABLE IF NOT EXISTS pl_manual_month_cells (
            id SERIAL PRIMARY KEY,
            line_id INTEGER NOT NULL REFERENCES pl_manual_lines(id) ON DELETE CASCADE,
            period_month VARCHAR(7) NOT NULL,
            amount_uzs NUMERIC(15,2) NOT NULL DEFAULT 0,
            amount_usd NUMERIC(15,2) NOT NULL DEFAULT 0
        )""",
        "CREATE UNIQUE INDEX IF NOT EXISTS uq_pl_manual_cell_line_month ON pl_manual_month_cells (line_id, period_month)",
        "CREATE INDEX IF NOT EXISTS ix_pl_manual_month_cells_line ON pl_manual_month_cells (line_id)",
        # ── Комиссия проектного менеджера (ПМ) ─────────────────────────────────
        "ALTER TABLE payments ADD COLUMN IF NOT EXISTS planned_deadline DATE",
        "ALTER TABLE payments ADD COLUMN IF NOT EXISTS effective_planned_deadline DATE",
        "ALTER TABLE payments ADD COLUMN IF NOT EXISTS actual_close_date DATE",
        "ALTER TABLE payments ADD COLUMN IF NOT EXISTS quality_ok BOOLEAN NOT NULL DEFAULT TRUE",
        "ALTER TABLE payments ADD COLUMN IF NOT EXISTS quality_fail_reason TEXT",
        "ALTER TABLE payments ADD COLUMN IF NOT EXISTS nps_score INTEGER",
        "ALTER TABLE payments ADD COLUMN IF NOT EXISTS portfolio_case BOOLEAN",
        "ALTER TABLE payments ADD COLUMN IF NOT EXISTS deadline_shift_reason TEXT",
        "ALTER TABLE payments ADD COLUMN IF NOT EXISTS pm_commission_rate NUMERIC(5,2)",
        "ALTER TABLE payments ADD COLUMN IF NOT EXISTS pm_commission_amount NUMERIC(15,2)",
        "ALTER TABLE payments ADD COLUMN IF NOT EXISTS pm_commission_status VARCHAR(20) NOT NULL DEFAULT 'forecast'",
        "ALTER TABLE payments ADD COLUMN IF NOT EXISTS pm_commission_paid_uzs NUMERIC(15,2) NOT NULL DEFAULT 0",
        "ALTER TABLE payments ADD COLUMN IF NOT EXISTS pm_commission_enabled BOOLEAN NOT NULL DEFAULT FALSE",
        "ALTER TABLE payments ADD COLUMN IF NOT EXISTS pm_closed_at TIMESTAMP WITH TIME ZONE",
        "ALTER TABLE users ADD COLUMN IF NOT EXISTS admin_stored_password TEXT",
        """CREATE TABLE IF NOT EXISTS pm_commission_logs (
            id SERIAL PRIMARY KEY,
            company_slug VARCHAR(32) NOT NULL DEFAULT 'kelyanmedia',
            payment_id INTEGER NOT NULL REFERENCES payments(id) ON DELETE CASCADE,
            pm_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
            action VARCHAR(32) NOT NULL,
            rate_percent NUMERIC(5,2),
            amount NUMERIC(15,2),
            profit NUMERIC(15,2),
            inputs_json TEXT,
            actor_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
            override_reason TEXT,
            created_at TIMESTAMP WITH TIME ZONE DEFAULT now()
        )""",
        "CREATE INDEX IF NOT EXISTS ix_pm_commission_logs_payment_id ON pm_commission_logs (payment_id)",
        "CREATE INDEX IF NOT EXISTS ix_pm_commission_logs_company_slug ON pm_commission_logs (company_slug)",
        # ── CRM: Воронки продаж ─────────────────────────────────────────────────
        """CREATE TABLE IF NOT EXISTS sale_pipelines (
            id SERIAL PRIMARY KEY,
            company_slug VARCHAR(32) NOT NULL,
            name VARCHAR(200) NOT NULL,
            sort_order INTEGER NOT NULL DEFAULT 0,
            created_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
            created_at TIMESTAMP WITH TIME ZONE DEFAULT now(),
            updated_at TIMESTAMP WITH TIME ZONE
        )""",
        "CREATE INDEX IF NOT EXISTS ix_sale_pipelines_company_slug ON sale_pipelines (company_slug)",
        """CREATE TABLE IF NOT EXISTS sale_pipeline_stages (
            id SERIAL PRIMARY KEY,
            company_slug VARCHAR(32) NOT NULL,
            pipeline_id INTEGER NOT NULL REFERENCES sale_pipelines(id) ON DELETE CASCADE,
            name VARCHAR(200) NOT NULL,
            color VARCHAR(20),
            sort_order INTEGER NOT NULL DEFAULT 0,
            is_closed_won BOOLEAN NOT NULL DEFAULT FALSE,
            is_closed_lost BOOLEAN NOT NULL DEFAULT FALSE,
            created_at TIMESTAMP WITH TIME ZONE DEFAULT now()
        )""",
        "CREATE INDEX IF NOT EXISTS ix_sale_pipeline_stages_pipeline_id ON sale_pipeline_stages (pipeline_id)",
        """CREATE TABLE IF NOT EXISTS sale_deals (
            id SERIAL PRIMARY KEY,
            company_slug VARCHAR(32) NOT NULL,
            pipeline_id INTEGER NOT NULL REFERENCES sale_pipelines(id) ON DELETE CASCADE,
            stage_id INTEGER REFERENCES sale_pipeline_stages(id) ON DELETE SET NULL,
            title VARCHAR(300) NOT NULL,
            contact_name VARCHAR(220),
            company_name VARCHAR(300),
            budget NUMERIC(15,2),
            currency VARCHAR(3) NOT NULL DEFAULT 'USD',
            notes TEXT,
            tags TEXT,
            assigned_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
            sales_company_id INTEGER REFERENCES sales_companies(id) ON DELETE SET NULL,
            created_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
            sort_order INTEGER NOT NULL DEFAULT 0,
            created_at TIMESTAMP WITH TIME ZONE DEFAULT now(),
            updated_at TIMESTAMP WITH TIME ZONE,
            closed_at TIMESTAMP WITH TIME ZONE
        )""",
        "CREATE INDEX IF NOT EXISTS ix_sale_deals_company_slug ON sale_deals (company_slug)",
        "CREATE INDEX IF NOT EXISTS ix_sale_deals_pipeline_id ON sale_deals (pipeline_id)",
        "CREATE INDEX IF NOT EXISTS ix_sale_deals_stage_id ON sale_deals (stage_id)",
        """CREATE TABLE IF NOT EXISTS sale_deal_comments (
            id SERIAL PRIMARY KEY,
            company_slug VARCHAR(32) NOT NULL,
            deal_id INTEGER NOT NULL REFERENCES sale_deals(id) ON DELETE CASCADE,
            body TEXT NOT NULL,
            kind VARCHAR(20) NOT NULL DEFAULT 'comment',
            meta_json TEXT,
            created_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
            created_at TIMESTAMP WITH TIME ZONE DEFAULT now()
        )""",
        "CREATE INDEX IF NOT EXISTS ix_sale_deal_comments_deal_id ON sale_deal_comments (deal_id)",
        "ALTER TABLE sale_deals ADD COLUMN IF NOT EXISTS short_note TEXT",
        "ALTER TABLE sale_deals ADD COLUMN IF NOT EXISTS phone VARCHAR(80)",
        "ALTER TABLE sale_deals ADD COLUMN IF NOT EXISTS email VARCHAR(220)",
        "ALTER TABLE sale_deals ADD COLUMN IF NOT EXISTS source VARCHAR(120)",
        "ALTER TABLE sale_deals ADD COLUMN IF NOT EXISTS client_geo VARCHAR(8) NOT NULL DEFAULT 'UZ'",
        "ALTER TABLE sale_deals ADD COLUMN IF NOT EXISTS service_type VARCHAR(40) NOT NULL DEFAULT 'seo'",
        "ALTER TABLE sale_deals ADD COLUMN IF NOT EXISTS contact_position VARCHAR(200)",
        "ALTER TABLE sale_deals ADD COLUMN IF NOT EXISTS contact_role VARCHAR(120)",
        """CREATE TABLE IF NOT EXISTS sale_deal_field_requirements (
            id SERIAL PRIMARY KEY,
            company_slug VARCHAR(32) NOT NULL,
            manager_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            required_fields TEXT NOT NULL DEFAULT '[]',
            created_at TIMESTAMP WITH TIME ZONE DEFAULT now(),
            updated_at TIMESTAMP WITH TIME ZONE,
            CONSTRAINT uq_sale_deal_field_req_company_manager UNIQUE (company_slug, manager_user_id)
        )""",
        "CREATE INDEX IF NOT EXISTS ix_sale_deal_field_requirements_company_slug ON sale_deal_field_requirements (company_slug)",
        "CREATE INDEX IF NOT EXISTS ix_sale_deal_field_requirements_manager_user_id ON sale_deal_field_requirements (manager_user_id)",
        """CREATE TABLE IF NOT EXISTS sale_meetings (
            id SERIAL PRIMARY KEY,
            company_slug VARCHAR(32) NOT NULL,
            contact_name VARCHAR(220) NOT NULL,
            company_name VARCHAR(300) NOT NULL,
            sales_company_id INTEGER REFERENCES sales_companies(id) ON DELETE SET NULL,
            sale_deal_id INTEGER REFERENCES sale_deals(id) ON DELETE SET NULL,
            service_type VARCHAR(40) NOT NULL DEFAULT 'discovery',
            starts_at TIMESTAMP WITH TIME ZONE NOT NULL,
            duration_minutes INTEGER NOT NULL DEFAULT 60,
            notes TEXT,
            created_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
            created_at TIMESTAMP WITH TIME ZONE DEFAULT now(),
            updated_at TIMESTAMP WITH TIME ZONE
        )""",
        "CREATE INDEX IF NOT EXISTS ix_sale_meetings_company_slug ON sale_meetings (company_slug)",
        "CREATE INDEX IF NOT EXISTS ix_sale_meetings_starts_at ON sale_meetings (starts_at)",
        """CREATE TABLE IF NOT EXISTS sale_meeting_participants (
            id SERIAL PRIMARY KEY,
            meeting_id INTEGER NOT NULL REFERENCES sale_meetings(id) ON DELETE CASCADE,
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE
        )""",
        "CREATE INDEX IF NOT EXISTS ix_sale_meeting_participants_meeting_id ON sale_meeting_participants (meeting_id)",
        """CREATE TABLE IF NOT EXISTS sale_deal_tasks (
            id SERIAL PRIMARY KEY,
            company_slug VARCHAR(32) NOT NULL,
            deal_id INTEGER NOT NULL REFERENCES sale_deals(id) ON DELETE CASCADE,
            task_type VARCHAR(40) NOT NULL DEFAULT 'call',
            title VARCHAR(300),
            notes TEXT,
            due_at TIMESTAMP WITH TIME ZONE NOT NULL,
            remind_minutes_before INTEGER NOT NULL DEFAULT 15,
            reminder_sent_at TIMESTAMP WITH TIME ZONE,
            status VARCHAR(20) NOT NULL DEFAULT 'pending',
            assigned_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
            created_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
            created_at TIMESTAMP WITH TIME ZONE DEFAULT now(),
            completed_at TIMESTAMP WITH TIME ZONE
        )""",
        "CREATE INDEX IF NOT EXISTS ix_sale_deal_tasks_deal_id ON sale_deal_tasks (deal_id)",
        "CREATE INDEX IF NOT EXISTS ix_sale_deal_tasks_due_at ON sale_deal_tasks (due_at)",
        "ALTER TABLE sale_deal_tasks ADD COLUMN IF NOT EXISTS result TEXT",
        """UPDATE payments p
           SET status = 'paid',
               paid_at = agg.max_paid_at,
               confirmed_by = COALESCE(p.confirmed_by, agg.last_confirmed_by),
               received_payment_method = COALESCE(agg.last_method, p.received_payment_method)
           FROM (
             SELECT
               pm.payment_id,
               MAX(pm.paid_at) AS max_paid_at,
               (ARRAY_AGG(pm.confirmed_by ORDER BY pm.paid_at DESC NULLS LAST, pm.id DESC))[1] AS last_confirmed_by,
               (ARRAY_AGG(pm.received_payment_method ORDER BY pm.paid_at DESC NULLS LAST, pm.id DESC))[1] AS last_method,
               COUNT(*) AS total,
               COUNT(*) FILTER (WHERE pm.status = 'paid') AS paid_count
             FROM payment_months pm
             GROUP BY pm.payment_id
             HAVING COUNT(*) > 0 AND COUNT(*) = COUNT(*) FILTER (WHERE pm.status = 'paid')
           ) agg
           WHERE p.id = agg.payment_id
             AND p.trashed_at IS NULL
             AND p.is_archived = FALSE
             AND p.status NOT IN ('paid', 'archived', 'postponed')""",
        """CREATE TABLE IF NOT EXISTS sales_plan_categories (
            id SERIAL PRIMARY KEY,
            company_slug VARCHAR(32) NOT NULL,
            name VARCHAR(200) NOT NULL,
            color VARCHAR(20) NOT NULL DEFAULT '#3b82f6',
            avg_check BIGINT,
            sort_order INTEGER NOT NULL DEFAULT 0,
            is_archived BOOLEAN NOT NULL DEFAULT FALSE,
            created_at TIMESTAMP WITH TIME ZONE DEFAULT now(),
            updated_at TIMESTAMP WITH TIME ZONE
        )""",
        "CREATE INDEX IF NOT EXISTS ix_sales_plan_categories_company_slug ON sales_plan_categories (company_slug)",
        """CREATE TABLE IF NOT EXISTS sales_plan_entries (
            id SERIAL PRIMARY KEY,
            company_slug VARCHAR(32) NOT NULL,
            manager_user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
            category_id INTEGER NOT NULL REFERENCES sales_plan_categories(id) ON DELETE CASCADE,
            year INTEGER NOT NULL,
            month INTEGER NOT NULL,
            plan_amount BIGINT NOT NULL DEFAULT 0,
            fact_amount BIGINT NOT NULL DEFAULT 0,
            created_at TIMESTAMP WITH TIME ZONE DEFAULT now(),
            updated_at TIMESTAMP WITH TIME ZONE,
            CONSTRAINT uq_sales_plan_entry_mgr_cat_year_month UNIQUE (manager_user_id, category_id, year, month)
        )""",
        "CREATE INDEX IF NOT EXISTS ix_sales_plan_entries_company_slug ON sales_plan_entries (company_slug)",
        "CREATE INDEX IF NOT EXISTS ix_sales_plan_entries_category_id ON sales_plan_entries (category_id)",
        "ALTER TABLE sales_plan_entries ADD COLUMN IF NOT EXISTS manager_user_id INTEGER REFERENCES users(id) ON DELETE CASCADE",
        "CREATE INDEX IF NOT EXISTS ix_sales_plan_entries_manager_user_id ON sales_plan_entries (manager_user_id)",
        "ALTER TABLE sales_plan_entries DROP CONSTRAINT IF EXISTS uq_sales_plan_entry_cat_year_month",
        """DO $$ BEGIN
            IF NOT EXISTS (
                SELECT 1 FROM pg_constraint WHERE conname = 'uq_sales_plan_entry_mgr_cat_year_month'
            ) THEN
                ALTER TABLE sales_plan_entries
                    ADD CONSTRAINT uq_sales_plan_entry_mgr_cat_year_month
                    UNIQUE (manager_user_id, category_id, year, month);
            END IF;
        END $$""",
    ]
    for sql in migrations:
        # Защита от случайного удаления данных (разрешены DROP CONSTRAINT / DROP INDEX для миграций схемы)
        su = sql.upper()
        safe_schema = "DROP CONSTRAINT" in su or "DROP INDEX" in su
        forbidden = ("DELETE FROM" in su) or (
            not safe_schema and any(kw in su for kw in ("DROP", "TRUNCATE", "ALTER TABLE USERS SET"))
        )
        if forbidden:
            log.error(f"MIGRATION BLOCKED (destructive SQL): {sql[:80]}")
            continue
        for _slug, eng in iter_company_engines():
            try:
                with eng.connect() as conn:
                    conn.execute(text(sql))
                    conn.commit()
            except Exception as e:
                log.warning("Migration skipped [%s] (%s...): %s", _slug, sql[:60], e)

    # SQLite не умеет ALTER TABLE ... ADD COLUMN IF NOT EXISTS, поэтому для новой
    # ручной логики «чистой прибыли» добиваем колонку отдельно через inspector.
    for _slug, eng in iter_company_engines():
        try:
            cols = {c["name"] for c in inspect(eng).get_columns("pl_manual_lines")}
        except Exception:
            continue
        if "link_to_net_profit" in cols:
            continue
        try:
            with eng.connect() as conn:
                conn.execute(
                    text(
                        "ALTER TABLE pl_manual_lines "
                        "ADD COLUMN link_to_net_profit BOOLEAN NOT NULL DEFAULT FALSE"
                    )
                )
                conn.commit()
        except Exception as e:
            log.warning(
                "Migration skipped [%s] (pl_manual_lines.link_to_net_profit): %s",
                _slug,
                e,
            )

    # Founder Income: процент проекта хранится в payments и может отсутствовать в старой SQLite БД.
    for _slug, eng in iter_company_engines():
        try:
            cols = {c["name"] for c in inspect(eng).get_columns("payments")}
        except Exception:
            continue
        if "founder_income_percent" in cols:
            continue
        try:
            with eng.connect() as conn:
                conn.execute(text("ALTER TABLE payments ADD COLUMN founder_income_percent NUMERIC(5,2)"))
                conn.commit()
        except Exception as e:
            log.warning(
                "Migration skipped [%s] (payments.founder_income_percent): %s",
                _slug,
                e,
            )

    # Карточки имущества существовали до выдачи сотруднику и учёта iCloud.
    # SQLite требует проверять каждую добавляемую колонку отдельно.
    _asset_columns = {
        "assigned_to_user_id": "INTEGER",
        "issued_on": "DATE",
        "issued_items": "TEXT",
        "storage_location": "VARCHAR(320)",
        "icloud_login": "VARCHAR(320)",
        "icloud_password": "TEXT",
    }
    for _slug, eng in iter_company_engines():
        try:
            cols = {c["name"] for c in inspect(eng).get_columns("company_assets")}
        except Exception:
            continue
        for column, column_type in _asset_columns.items():
            if column in cols:
                continue
            try:
                with eng.connect() as conn:
                    conn.execute(text(f"ALTER TABLE company_assets ADD COLUMN {column} {column_type}"))
                    conn.commit()
            except Exception as e:
                log.warning("Migration skipped [%s] (company_assets.%s): %s", _slug, column, e)

    for _slug, eng in iter_company_engines():
        try:
            cols = {c["name"] for c in inspect(eng).get_columns("event_assets")}
            for _col, _typ in (("added_on", "DATE"), ("price", "NUMERIC(14, 2)"), ("market_rent", "NUMERIC(14, 2)"), ("photo_path", "VARCHAR(500)")):
                if _col not in cols:
                    with eng.connect() as conn:
                        conn.execute(text(f"ALTER TABLE event_assets ADD COLUMN {_col} {_typ}"))
                        conn.commit()
        except Exception as e:
            log.warning("Migration skipped [%s] (event_assets.added_on): %s", _slug, e)
        try:
            ucols = {c["name"] for c in inspect(eng).get_columns("event_asset_usages")}
            if "export_id" not in ucols:
                with eng.connect() as conn:
                    conn.execute(text("ALTER TABLE event_asset_usages ADD COLUMN export_id VARCHAR(40)"))
                    conn.commit()
        except Exception as e:
            log.warning("Migration skipped [%s] (event_asset_usages.export_id): %s", _slug, e)
        try:
            scols = {c["name"] for c in inspect(eng).get_columns("company_settings")}
            for _col, _typ in (("claude_key_status", "VARCHAR(16)"), ("claude_key_error", "TEXT"), ("claude_key_checked_at", "TIMESTAMP")):
                if _col not in scols:
                    with eng.connect() as conn:
                        conn.execute(text(f"ALTER TABLE company_settings ADD COLUMN {_col} {_typ}"))
                        conn.commit()
        except Exception as e:
            log.warning("Migration skipped [%s] (company_settings.claude_key_*): %s", _slug, e)
        try:
            pcols = {c["name"] for c in inspect(eng).get_columns("event_projects")}
            for _col, _typ in (("ai_review_status", "VARCHAR(16)"), ("ai_review_error", "TEXT"), ("partner_id", "INTEGER"), ("payment_id", "INTEGER")):
                if _col not in pcols:
                    with eng.connect() as conn:
                        conn.execute(text(f"ALTER TABLE event_projects ADD COLUMN {_col} {_typ}"))
                        conn.commit()
        except Exception as e:
            log.warning("Migration skipped [%s] (event_projects.ai_review_*): %s", _slug, e)
        try:
            dcols = {c["name"] for c in inspect(eng).get_columns("event_documents")}
            for _col in ("proposal_json", "applied_json"):
                if _col not in dcols:
                    with eng.connect() as conn:
                        conn.execute(text(f"ALTER TABLE event_documents ADD COLUMN {_col} TEXT"))
                        conn.commit()
        except Exception as e:
            log.warning("Migration skipped [%s] (event_documents.proposal_json): %s", _slug, e)

    for _slug, eng in iter_company_engines():
        try:
            ucols = {c["name"] for c in inspect(eng).get_columns("users")}
        except Exception:
            continue
        for _col, _typ in (("granted_company_slugs", "TEXT"), ("linked_from_company", "VARCHAR(32)")):
            if _col in ucols:
                continue
            try:
                with eng.connect() as conn:
                    conn.execute(text(f"ALTER TABLE users ADD COLUMN {_col} {_typ}"))
                    conn.commit()
            except Exception as e:
                log.warning("Migration skipped [%s] (users.%s): %s", _slug, _col, e)

    # Такой же добор для ДДС: старые строки не должны внезапно начать конвертироваться
    # по курсу, поэтому по умолчанию флаг автоконвертации = FALSE.
    for _slug, eng in iter_company_engines():
        try:
            cols = {c["name"] for c in inspect(eng).get_columns("cash_flow_entries")}
        except Exception:
            continue
        if "apply_fx_to_uzs" in cols:
            continue
        try:
            with eng.connect() as conn:
                conn.execute(
                    text(
                        "ALTER TABLE cash_flow_entries "
                        "ADD COLUMN apply_fx_to_uzs BOOLEAN NOT NULL DEFAULT FALSE"
                    )
                )
                conn.commit()
        except Exception as e:
            log.warning(
                "Migration skipped [%s] (cash_flow_entries.apply_fx_to_uzs): %s",
                _slug,
                e,
            )

    # SQLite: добираем настройки Telegram /d отдельно, т.к. IF NOT EXISTS в ALTER TABLE может не поддерживаться.
    for _slug, eng in iter_company_engines():
        try:
            cols = {c["name"] for c in inspect(eng).get_columns("users")}
        except Exception:
            continue
        missing = []
        if "telegram_dividend_allowed_categories" not in cols:
            missing.append(
                "ALTER TABLE users ADD COLUMN telegram_dividend_allowed_categories TEXT"
            )
        if "telegram_dividend_default_category" not in cols:
            missing.append(
                "ALTER TABLE users ADD COLUMN telegram_dividend_default_category VARCHAR(64)"
            )
        if "can_view_sales" not in cols:
            missing.append(
                "ALTER TABLE users ADD COLUMN can_view_sales BOOLEAN NOT NULL DEFAULT FALSE"
            )
        if "can_view_crm" not in cols:
            missing.append(
                "ALTER TABLE users ADD COLUMN can_view_crm BOOLEAN NOT NULL DEFAULT FALSE"
            )
        if "is_sales_rop" not in cols:
            missing.append(
                "ALTER TABLE users ADD COLUMN is_sales_rop BOOLEAN NOT NULL DEFAULT FALSE"
            )
        if "can_view_finance_ceo" not in cols:
            missing.append(
                "ALTER TABLE users ADD COLUMN can_view_finance_ceo BOOLEAN NOT NULL DEFAULT FALSE"
            )
        if "can_view_finance_pl" not in cols:
            missing.append(
                "ALTER TABLE users ADD COLUMN can_view_finance_pl BOOLEAN NOT NULL DEFAULT FALSE"
            )
        if "can_view_finance_cashflow" not in cols:
            missing.append(
                "ALTER TABLE users ADD COLUMN can_view_finance_cashflow BOOLEAN NOT NULL DEFAULT FALSE"
            )
        if "can_view_finance_projects_cost" not in cols:
            missing.append(
                "ALTER TABLE users ADD COLUMN can_view_finance_projects_cost BOOLEAN NOT NULL DEFAULT FALSE"
            )
        if "can_view_finance_received_payments" not in cols:
            missing.append(
                "ALTER TABLE users ADD COLUMN can_view_finance_received_payments BOOLEAN NOT NULL DEFAULT FALSE"
            )
        if "can_view_finance_expenses" not in cols:
            missing.append(
                "ALTER TABLE users ADD COLUMN can_view_finance_expenses BOOLEAN NOT NULL DEFAULT FALSE"
            )
        if "can_view_finance_lending" not in cols:
            missing.append(
                "ALTER TABLE users ADD COLUMN can_view_finance_lending BOOLEAN NOT NULL DEFAULT FALSE"
            )
        if "team_expense_control_enabled" not in cols:
            missing.append(
                "ALTER TABLE users ADD COLUMN team_expense_control_enabled BOOLEAN NOT NULL DEFAULT FALSE"
            )
        if "team_expense_visible_user_ids" not in cols:
            missing.append(
                "ALTER TABLE users ADD COLUMN team_expense_visible_user_ids TEXT"
            )
        for sql in missing:
            try:
                with eng.connect() as conn:
                    conn.execute(text(sql))
                    conn.commit()
            except Exception as e:
                log.warning("Migration skipped [%s] (%s): %s", _slug, sql, e)

    # SQLite/local dev: новые CRM/кредитные поля. На PostgreSQL их уже закрывают IF NOT EXISTS выше,
    # а SQLite старых версий пропускает эти ALTER, поэтому добавляем недостающие колонки вручную.
    sqlite_column_migrations = {
        "lending_records": [
            ("payment_id", "ALTER TABLE lending_records ADD COLUMN payment_id INTEGER REFERENCES payments(id) ON DELETE SET NULL"),
            ("issued_on", "ALTER TABLE lending_records ADD COLUMN issued_on DATE NOT NULL DEFAULT CURRENT_DATE"),
            ("lending_category", "ALTER TABLE lending_records ADD COLUMN lending_category VARCHAR(16) NOT NULL DEFAULT 'external'"),
            ("closed_at", "ALTER TABLE lending_records ADD COLUMN closed_at TIMESTAMP"),
        ],
        "sales_companies": [
            ("client_type", "ALTER TABLE sales_companies ADD COLUMN client_type VARCHAR(1)"),
            ("brand_name", "ALTER TABLE sales_companies ADD COLUMN brand_name VARCHAR(220)"),
            ("group_id", "ALTER TABLE sales_companies ADD COLUMN group_id INTEGER REFERENCES sales_company_groups(id) ON DELETE SET NULL"),
            ("brought_by_manager_id", "ALTER TABLE sales_companies ADD COLUMN brought_by_manager_id INTEGER REFERENCES users(id) ON DELETE SET NULL"),
            ("brought_by_name", "ALTER TABLE sales_companies ADD COLUMN brought_by_name VARCHAR(220)"),
            ("contact_name", "ALTER TABLE sales_companies ADD COLUMN contact_name VARCHAR(220)"),
            ("phone", "ALTER TABLE sales_companies ADD COLUMN phone VARCHAR(80)"),
            ("email", "ALTER TABLE sales_companies ADD COLUMN email VARCHAR(220)"),
            ("contact_actuality_date", "ALTER TABLE sales_companies ADD COLUMN contact_actuality_date DATE"),
            ("lpr_name", "ALTER TABLE sales_companies ADD COLUMN lpr_name VARCHAR(220)"),
            ("lpr_role", "ALTER TABLE sales_companies ADD COLUMN lpr_role VARCHAR(160)"),
            ("lvr_name", "ALTER TABLE sales_companies ADD COLUMN lvr_name VARCHAR(220)"),
            ("lvr_role", "ALTER TABLE sales_companies ADD COLUMN lvr_role VARCHAR(160)"),
            ("trashed_at", "ALTER TABLE sales_companies ADD COLUMN trashed_at TIMESTAMP"),
        ],
        "cash_flow_entries": [
            ("created_by_user_id", "ALTER TABLE cash_flow_entries ADD COLUMN created_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL"),
            ("cost_category", "ALTER TABLE cash_flow_entries ADD COLUMN cost_category VARCHAR(20)"),
            ("employee_task_id", "ALTER TABLE cash_flow_entries ADD COLUMN employee_task_id INTEGER REFERENCES employee_tasks(id) ON DELETE CASCADE"),
        ],
        "sale_deals": [
            ("short_note", "ALTER TABLE sale_deals ADD COLUMN short_note TEXT"),
            ("phone", "ALTER TABLE sale_deals ADD COLUMN phone VARCHAR(80)"),
            ("email", "ALTER TABLE sale_deals ADD COLUMN email VARCHAR(220)"),
            ("source", "ALTER TABLE sale_deals ADD COLUMN source VARCHAR(120)"),
            ("notes", "ALTER TABLE sale_deals ADD COLUMN notes TEXT"),
            ("tags", "ALTER TABLE sale_deals ADD COLUMN tags TEXT"),
            ("sales_company_id", "ALTER TABLE sale_deals ADD COLUMN sales_company_id INTEGER REFERENCES sales_companies(id) ON DELETE SET NULL"),
            ("closed_at", "ALTER TABLE sale_deals ADD COLUMN closed_at TIMESTAMP"),
            ("payment_id", "ALTER TABLE sale_deals ADD COLUMN payment_id INTEGER REFERENCES payments(id) ON DELETE SET NULL"),
            ("commission_id", "ALTER TABLE sale_deals ADD COLUMN commission_id INTEGER REFERENCES commissions(id) ON DELETE SET NULL"),
            ("client_geo", "ALTER TABLE sale_deals ADD COLUMN client_geo VARCHAR(8) NOT NULL DEFAULT 'UZ'"),
            ("service_type", "ALTER TABLE sale_deals ADD COLUMN service_type VARCHAR(40) NOT NULL DEFAULT 'seo'"),
            ("contact_position", "ALTER TABLE sale_deals ADD COLUMN contact_position VARCHAR(200)"),
            ("contact_role", "ALTER TABLE sale_deals ADD COLUMN contact_role VARCHAR(120)"),
        ],
        "sale_deal_field_requirements": [
            ("required_fields", "ALTER TABLE sale_deal_field_requirements ADD COLUMN required_fields TEXT NOT NULL DEFAULT '[]'"),
        ],
        "users": [
            ("admin_stored_password", "ALTER TABLE users ADD COLUMN admin_stored_password TEXT"),
            ("mop_default_commission_percent", "ALTER TABLE users ADD COLUMN mop_default_commission_percent NUMERIC(5,2)"),
        ],
        "payments": [
            ("vat_rate", "ALTER TABLE payments ADD COLUMN vat_rate NUMERIC(5,2) NOT NULL DEFAULT 0"),
            ("vat_included_in_amount", "ALTER TABLE payments ADD COLUMN vat_included_in_amount BOOLEAN NOT NULL DEFAULT 0"),
            ("planned_deadline", "ALTER TABLE payments ADD COLUMN planned_deadline DATE"),
            ("effective_planned_deadline", "ALTER TABLE payments ADD COLUMN effective_planned_deadline DATE"),
            ("actual_close_date", "ALTER TABLE payments ADD COLUMN actual_close_date DATE"),
            ("quality_ok", "ALTER TABLE payments ADD COLUMN quality_ok BOOLEAN NOT NULL DEFAULT 1"),
            ("quality_fail_reason", "ALTER TABLE payments ADD COLUMN quality_fail_reason TEXT"),
            ("nps_score", "ALTER TABLE payments ADD COLUMN nps_score INTEGER"),
            ("portfolio_case", "ALTER TABLE payments ADD COLUMN portfolio_case BOOLEAN"),
            ("deadline_shift_reason", "ALTER TABLE payments ADD COLUMN deadline_shift_reason TEXT"),
            ("pm_commission_rate", "ALTER TABLE payments ADD COLUMN pm_commission_rate NUMERIC(5,2)"),
            ("pm_commission_amount", "ALTER TABLE payments ADD COLUMN pm_commission_amount NUMERIC(15,2)"),
            ("pm_commission_status", "ALTER TABLE payments ADD COLUMN pm_commission_status VARCHAR(20) NOT NULL DEFAULT 'forecast'"),
            ("pm_commission_paid_uzs", "ALTER TABLE payments ADD COLUMN pm_commission_paid_uzs NUMERIC(15,2) NOT NULL DEFAULT 0"),
            ("pm_commission_enabled", "ALTER TABLE payments ADD COLUMN pm_commission_enabled BOOLEAN NOT NULL DEFAULT FALSE"),
            ("pm_closed_at", "ALTER TABLE payments ADD COLUMN pm_closed_at TIMESTAMP"),
        ],
    }
    for _slug, eng in iter_company_engines():
        insp = inspect(eng)
        for table, specs in sqlite_column_migrations.items():
            try:
                cols = {c["name"] for c in insp.get_columns(table)}
            except Exception:
                continue
            for col, sql in specs:
                if col in cols:
                    continue
                try:
                    with eng.connect() as conn:
                        conn.execute(text(sql))
                        conn.commit()
                except Exception as e:
                    log.warning("Migration skipped [%s] (%s.%s): %s", _slug, table, col, e)


_MASTER_ADMIN_EMAIL = "agasi@gmail.com"
_MASTER_ADMIN_PASSWORD = "KM2026admin_controlpanel"


def _ensure_ceo_dashboard_defaults_all_companies():
    """Для каждой зарегистрированной компании: если блоков CEO ещё нет — создать четыре стандартных графика."""
    from app.services.ceo_layout_defaults import ensure_ceo_layout_defaults

    for slug in iter_registered_company_slugs():
        eng = get_engine_for_slug(slug)
        tok = set_company_context(slug)
        db = Session(bind=eng)
        try:
            ensure_ceo_layout_defaults(db, slug)
        except Exception:
            log.exception("CEO dashboard default blocks [%s]", slug)
        finally:
            db.close()
            reset_company_context(tok)


def seed_initial_data():
    from app.models.user import User as UserModel

    email_key = normalize_email(_MASTER_ADMIN_EMAIL)
    # Глобальный UNIQUE на users.telegram_chat_id: один chat_id — только у одной строки в БД.
    primary_slug = COMPANY_SLUG_ORDER[0]

    for slug in iter_registered_company_slugs():
        eng = get_engine_for_slug(slug)
        tok = set_company_context(slug)
        db = Session(bind=eng)
        try:
            from app.services.cash_flow_seed import seed_cash_flow_templates
            from app.services.pl_manual_defaults import ensure_pl_manual_defaults

            seed_cash_flow_templates(db)
            ensure_pl_manual_defaults(db, slug)

            def _assign_admin_telegram(target: UserModel) -> None:
                if not settings.ADMIN_TELEGRAM_CHAT_ID:
                    return
                if slug != primary_slug:
                    return
                dup = (
                    db.query(UserModel)
                    .filter(
                        UserModel.telegram_chat_id == settings.ADMIN_TELEGRAM_CHAT_ID,
                        UserModel.id != target.id,
                    )
                    .first()
                )
                if dup:
                    dup.telegram_chat_id = None
                target.telegram_chat_id = settings.ADMIN_TELEGRAM_CHAT_ID

            master = (
                db.query(UserModel)
                .filter(
                    func.lower(UserModel.email) == email_key,
                    UserModel.company_slug == slug,
                )
                .first()
            )
            if master:
                # Прод/стейдж: не перетираем существующего пользователя при каждом рестарте API.
                # Иначе деплой неожиданно сбрасывает пароль/роль и меняет данные в боевой БД.
                pass
            elif db.query(UserModel).filter(UserModel.company_slug == slug).first() is None:
                users_data = [
                    {
                        "name": "Администратор",
                        "email": _MASTER_ADMIN_EMAIL,
                        "password": _MASTER_ADMIN_PASSWORD,
                        "role": "admin",
                        "telegram_chat_id": settings.ADMIN_TELEGRAM_CHAT_ID,
                    },
                    {"name": "Rustam Karimov", "email": "rustam@kelyanmedia.uz", "password": "rustam123", "role": "manager"},
                    {"name": "Alisher Toshmatov", "email": "alisher@kelyanmedia.uz", "password": "alisher123", "role": "manager"},
                    {"name": "Бухгалтерия", "email": "buh@entergroup.uz", "password": "buh123", "role": "accountant"},
                ]
                if slug in SEED_ADMIN_ONLY_SLUGS:
                    users_data = users_data[:1]
                for u in users_data:
                    tid = u.get("telegram_chat_id")
                    if tid is not None and slug != primary_slug:
                        tid = None
                    db_user = UserModel(
                        company_slug=slug,
                        name=u["name"],
                        email=normalize_email(u["email"]),
                        hashed_password=get_password_hash(u["password"]),
                        admin_stored_password=u["password"],
                        role=u["role"],
                        is_active=True,
                        web_access=True,
                        see_all_partners=False,
                        telegram_chat_id=tid,
                    )
                    db.add(db_user)
                db.commit()
            else:
                # В существующей БД не создаём новых seed-пользователей автоматически:
                # деплой не должен менять пользователей/доступы без явной команды.
                pass
        except (OperationalError, ProgrammingError) as e:
            db.rollback()
            log.warning(
                "Сид для company_slug=%s пропущен: схема БД не совпадает с текущим кодом (%s). "
                "Для локального SQLite удалите backend/data_*.db и перезапустите uvicorn, либо подключите PostgreSQL по README.",
                slug,
                e,
            )
        finally:
            db.close()
            reset_company_context(tok)


@app.get("/health")
def health():
    return {"status": "ok"}

"""Справочник компаний (slug → отображаемое имя). Slug совпадает с ключами в multi-DB."""

from typing import Dict, Optional, Tuple

# ВАЖНО: slug "enter_group_media" исторически хранит данные компании, которая теперь называется
# «Enter Group Events». Slug не меняем (иначе пришлось бы переносить данные и токены входа), меняется только название.
# Новая компания «Enter Group Media» — отдельный slug "enter_media" с пустыми данными.
COMPANY_LABELS: Dict[str, str] = {
    "kelyanmedia": "KelyanMedia",
    "whiteway": "WhiteWay",
    "enter_group_media": "Enter Group Events",
    "enter_media": "Enter Group Media",
}

# Порядок в UI и при перечислении движков
COMPANY_SLUG_ORDER: Tuple[str, ...] = ("kelyanmedia", "whiteway", "enter_group_media", "enter_media")

# Компании, у которых при первом запуске создаётся только главный админ (без демо-менеджеров и бухгалтерии).
SEED_ADMIN_ONLY_SLUGS: Tuple[str, ...] = ("enter_media",)

# Режимы системы: набор дополнительных функций, доступных компании. Режим выбирается в «Настройки → Claude API».
COMPANY_MODES: Dict[str, Dict[str, object]] = {
    "standard": {
        "label": "Стандартный",
        "description": "Базовые разделы: проекты, дебиторка, финансы, продажи, подписки.",
        "features": [],
    },
    "events": {
        "label": "Events",
        "description": "Для ивент-компаний: «Активы» (оборудование, отметки вывоза, PDF), «Введение» (загрузка смет и расходников, разбор ИИ) и «Сметы и расходы» (сверка и поиск ошибок).",
        "features": ["event_assets", "event_control"],
    },
    "whiteway": {
        "label": "WhiteWay",
        "description": "Лист месяца как в привычной таблице: проекты, постоянные расходы, ЗП и подписки. Проведение в Проекты, Projects Cost и ДДС с журналом и откатом, факт оплат по датам.",
        "features": ["month_sheet"],
        "only": ["whiteway"],
    },
}


def company_modes_for(slug: str) -> Dict[str, Dict[str, object]]:
    """Режимы, которые можно включить этой компании (часть режимов — только для своей компании)."""
    return {k: v for k, v in COMPANY_MODES.items() if not v.get("only") or slug in v["only"]}  # type: ignore[operator]

# Режим по умолчанию (пока админ не выбрал вручную)
COMPANY_DEFAULT_MODE: Dict[str, str] = {
    "enter_group_media": "events",
}


def company_default_mode(slug: str) -> str:
    return COMPANY_DEFAULT_MODE.get(slug, "standard")


def normalize_company_slug(raw: Optional[str]) -> str:
    """Заголовок X-Company-Slug → внутренний slug. Пусто = KelyanMedia (бот и старые клиенты)."""
    if raw is None or not str(raw).strip():
        return "kelyanmedia"
    s = str(raw).strip().lower().replace("-", "_")
    aliases = {
        "enter": "enter_group_media",
        "egm": "enter_group_media",
        "entergroup": "enter_group_media",
        "enter_group": "enter_group_media",
    }
    return aliases.get(s, s)

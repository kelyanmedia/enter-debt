"""Режим WhiteWay: разбор листа месяца из Excel-выгрузки привычной таблицы.

Таблица разбирается кодом по заголовкам блоков («Расходы по проекту», «Постоянные расходы», «ЗП», «подписки», «Баланс»).
Красный шрифт в колонках суммы договора / оплаты означает «оплаты не было».
"""
from __future__ import annotations

import io
import re
from datetime import date, datetime
from typing import Any, Dict, List, Optional, Tuple

import openpyxl

MONTHS_RU = ["январь", "февраль", "март", "апрель", "май", "июнь", "июль", "август", "сентябрь", "октябрь", "ноябрь", "декабрь"]

DEFAULT_COST_COLUMNS: List[Dict[str, str]] = [
    {"key": "smm", "label": "SMM (зп)", "flow_category": "salary", "cost_category": "contractor"},
    {"key": "designer", "label": "Дизайнер", "flow_category": "contractor", "cost_category": "design"},
    {"key": "storymaker", "label": "Сторисмейкер", "flow_category": "contractor", "cost_category": "contractor"},
    {"key": "operator", "label": "Оператор", "flow_category": "contractor", "cost_category": "contractor"},
    {"key": "models", "label": "Модели", "flow_category": "contractor", "cost_category": "contractor"},
]

# Постоянные расходы → статья ДДС (по ключевым словам в названии)
FIXED_CATEGORY_WORDS: List[Tuple[str, str]] = [
    ("офис", "office"), ("аренд", "office"), ("быт", "office"), ("мик", "office"),
    ("подпис", "subscriptions"), ("бух", "accounting"), ("налог", "taxes"),
    ("интернет", "it_infra"), ("хостинг", "it_infra"), ("связь", "it_infra"),
    ("тимбилд", "other"), ("обед", "lunch"), ("маркет", "marketing"), ("реклам", "marketing"),
    ("дорог", "travel"), ("такси", "travel"), ("канц", "printing"), ("распеч", "printing"),
    ("рекрут", "recruiting"), ("развит", "fund_development"),
    ("контекст", "marketing"), ("таргет", "marketing"), ("hh", "recruiting"), ("ваканс", "recruiting"), ("бонус", "salary"), ("преми", "salary"),
]


class SheetImportError(Exception):
    pass


def guess_fixed_category(name: str) -> str:
    n = (name or "").lower()
    for word, cat in FIXED_CATEGORY_WORDS:
        if word in n:
            return cat
    return "other"


def cost_column_for(label: str, used: set) -> Dict[str, str]:
    """Колонка себестоимости по заголовку из файла: знакомые — со своей статьёй, новые — как «подрядчик»."""
    l = (label or "").strip().lower()
    known = [("smm", "smm"), ("смм", "smm"), ("дизайн", "designer"), ("сторис", "storymaker"), ("оператор", "operator"), ("модел", "models")]
    for word, key in known:
        if word in l and key not in used:
            base = next(c for c in DEFAULT_COST_COLUMNS if c["key"] == key)
            return {**base, "label": label.strip()}
    key = "c" + re.sub(r"[^a-z0-9]", "", _translit(l))[:20] or "col"
    i, k = 2, key
    while k in used:
        k, i = f"{key}{i}", i + 1
    return {"key": k, "label": label.strip(), "flow_category": "contractor", "cost_category": "contractor"}


def _translit(s: str) -> str:
    table = dict(zip("абвгдеёжзийклмнопрстуфхцчшщъыьэюя", "abvgdeezzijklmnoprstufhccss_y_eua"))
    return "".join(table.get(ch, ch) for ch in s)


def open_workbook(content: bytes):
    try:
        return openpyxl.load_workbook(io.BytesIO(content), data_only=True)
    except Exception as e:  # noqa: BLE001
        raise SheetImportError(f"Не удалось открыть файл как Excel (.xlsx): {e}") from e


def list_sheets(content: bytes, month: Optional[str] = None) -> Dict[str, Any]:
    """Листы файла и какой из них похож на нужный месяц (по названию вкладки)."""
    wb = open_workbook(content)
    names = [ws.title for ws in wb.worksheets if ws.sheet_state == "visible"]
    suggested = None
    if month:
        want = MONTHS_RU[int(month[5:7]) - 1]
        suggested = next((n for n in names if n.strip().lower().startswith(want[:5])), None)
    if not suggested:
        suggested = next((n for n in names if _has_project_block(wb[n])), names[0] if names else None)
    return {"sheets": names, "suggested": suggested}


def _has_project_block(ws) -> bool:
    for row in ws.iter_rows(min_row=1, max_row=min(ws.max_row, 15)):
        for c in row:
            if isinstance(c.value, str) and "расходы по проекту" in c.value.lower():
                return True
    return False


def _text(v: Any) -> str:
    return str(v).strip() if v is not None else ""


def _num(v: Any) -> Optional[float]:
    if v is None or isinstance(v, bool):
        return None
    if isinstance(v, (int, float)):
        return float(v)
    s = re.sub(r"[^\d,.\-]", "", str(v)).replace(",", ".")
    if s.count(".") > 1:
        s = s.replace(".", "", s.count(".") - 1)
    try:
        return float(s) if s not in ("", "-", ".") else None
    except ValueError:
        return None


def _date(v: Any) -> Optional[date]:
    if isinstance(v, datetime):
        return v.date()
    if isinstance(v, date):
        return v
    m = re.match(r"^\s*(\d{1,2})[./](\d{1,2})[./](\d{2,4})\s*$", _text(v))
    if m:
        d, mo, y = int(m.group(1)), int(m.group(2)), int(m.group(3))
        try:
            return date(y + 2000 if y < 100 else y, mo, d)
        except ValueError:
            return None
    return None


def _is_red(cell) -> bool:
    """Красный шрифт: R заметно больше G и B."""
    try:
        color = cell.font.color if cell.font else None
        rgb = color.rgb if color is not None and color.type == "rgb" else None
    except Exception:  # noqa: BLE001
        return False
    if not isinstance(rgb, str) or len(rgb) < 6:
        return False
    h = rgb[-6:]
    try:
        r, g, b = int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16)
    except ValueError:
        return False
    return r >= 180 and g <= 90 and b <= 90


def _is_usd(cell) -> bool:
    fmt = cell.number_format or ""
    return "$" in fmt or "USD" in fmt.upper() or (isinstance(cell.value, str) and "$" in cell.value)


def parse_month_sheet(content: bytes, sheet_name: Optional[str] = None, wb: Any = None) -> Dict[str, Any]:
    wb = wb or open_workbook(content)
    if sheet_name:
        if sheet_name not in wb.sheetnames:
            raise SheetImportError(f"В файле нет листа «{sheet_name}»")
        ws = wb[sheet_name]
    else:
        ws = next((w for w in wb.worksheets if w.sheet_state == "visible" and _has_project_block(w)), wb.worksheets[0])

    merged: Dict[Tuple[int, int], Tuple[int, int]] = {}
    for rng in ws.merged_cells.ranges:
        for r in range(rng.min_row, rng.max_row + 1):
            for c in range(rng.min_col, rng.max_col + 1):
                merged[(r, c)] = (rng.min_row, rng.min_col)

    def val(r: int, c: int) -> Any:
        r0, c0 = merged.get((r, c), (r, c))
        return ws.cell(row=r0, column=c0).value

    max_row, max_col = ws.max_row, min(ws.max_column, 40)

    def find_marker(words: Tuple[str, ...], exact: bool = False, after: int = 0) -> Optional[int]:
        for r in range(after + 1, max_row + 1):
            for c in range(1, 4):
                t = _text(ws.cell(row=r, column=c).value).lower()
                if not t:
                    continue
                if (exact and t in words) or (not exact and any(w in t for w in words)):
                    return r
        return None

    def header_row(start: int) -> Optional[int]:
        for r in range(start, min(start + 4, max_row) + 1):
            if any("наименование" in _text(ws.cell(row=r, column=c).value).lower() for c in range(1, max_col + 1)):
                return r
        return None

    def is_total(r: int) -> bool:
        return any(_text(ws.cell(row=r, column=c).value).lower().startswith(("total", "итого")) for c in range(1, 3))

    def body(head: int) -> List[int]:
        rows, blank = [], 0
        for r in range(head + 1, max_row + 1):
            if is_total(r):
                break
            if all(ws.cell(row=r, column=c).value in (None, "") for c in range(1, 8)):
                blank += 1
                if blank >= 2:
                    break
                continue
            blank = 0
            rows.append(r)
        return rows

    def cols(head: int) -> Dict[int, str]:
        return {c: _text(ws.cell(row=head, column=c).value) for c in range(1, max_col + 1) if _text(ws.cell(row=head, column=c).value)}

    out: Dict[str, Any] = {"sheet": ws.title, "projects": [], "fixed": [], "salary": [], "subscriptions": [], "cost_columns": [], "declared": {}, "notes": []}

    # --- Проекты ---
    m = find_marker(("расходы по проекту",))
    head = header_row(m + 1) if m else None
    if not head:
        raise SheetImportError(
            f"На листе «{ws.title}» не найден блок «Расходы по проекту» с колонкой «Наименование проекта». "
            "Выберите вкладку месяца или заполните лист вручную."
        )
    hc = cols(head)

    def col_of(*words: str) -> Optional[int]:
        return next((c for c, t in hc.items() if any(w in t.lower() for w in words)), None)

    c_name, c_date, c_pm = col_of("наименование"), col_of("дата"), col_of("pm", "менеджер", "рм")
    c_contract, c_paid, c_total = col_of("стоим", "по дог"), col_of("оплата факт", "факт"), col_of("итого расход", "итого")
    c_profit = col_of("грязная прибыль", "прибыль")
    # Колонки правее «Грязной прибыли» — доли учредителей по проекту (например, «Ани»)
    share_cols = {c: t for c, t in hc.items() if c_profit and c > c_profit}
    if not c_name or not c_contract:
        raise SheetImportError("В блоке проектов не найдены колонки «Наименование проекта» и «Стоимость проекта по договору».")
    first_cost = max(x for x in (c_contract, c_paid) if x) + 1
    last_cost = (c_total - 1) if c_total else max(hc)
    used: set = set()
    cost_cols: List[Tuple[int, Dict[str, str]]] = []
    for c in range(first_cost, last_cost + 1):
        if c in hc:
            col = cost_column_for(hc[c], used)
            used.add(col["key"])
            cost_cols.append((c, col))
    out["cost_columns"] = [c for _, c in cost_cols]

    for r in body(head):
        name = _text(val(r, c_name))
        contract = _num(val(r, c_contract))
        paid = _num(val(r, c_paid)) if c_paid else None
        costs = {col["key"]: v for c, col in cost_cols if (v := _num(ws.cell(row=r, column=c).value))}
        if not name and not contract and not costs:
            continue
        red = bool(contract) and (_is_red(ws.cell(row=r, column=c_contract)) or (bool(c_paid) and _is_red(ws.cell(row=r, column=c_paid))))
        file_total = _num(ws.cell(row=r, column=c_total).value) if c_total else None
        shares = {t: v for c, t in share_cols.items() if (v := _num(ws.cell(row=r, column=c).value))}
        out["projects"].append({
            "source_row": r, "name": name, "start_date": _date(val(r, c_date)) if c_date else None,
            "pm": _text(val(r, c_pm)) if c_pm else "", "contract_sum": contract, "file_paid": paid,
            "file_unpaid": red, "costs": costs, "file_cost_total": file_total, "shares": shares,
        })
    # Строка «Total по проектам»: что файл сам считает итогом (формула может не захватывать все строки)
    proj_head = header_row(m + 1)
    for r in range(proj_head + 1, min(proj_head + 120, max_row) + 1):
        if is_total(r):
            out["file_totals"] = {
                "contract": _num(ws.cell(row=r, column=c_contract).value), "paid": _num(ws.cell(row=r, column=c_paid).value) if c_paid else None,
                "cost": _num(ws.cell(row=r, column=c_total).value) if c_total else None,
            }
            break

    # --- Постоянные расходы ---
    m = find_marker(("постоянные расходы",))
    head = header_row(m + 1) if m else None
    if head:
        hc = cols(head)
        c_n = next((c for c, t in hc.items() if "наименование" in t.lower()), 2)
        c_a = next((c for c, t in hc.items() if "стоим" in t.lower() or "сумма" in t.lower()), c_n + 1)
        # «Развитие» — траты из бюджета развития: в «Расход» месяца в таблице не входят
        c_dev = next((c for c, t in hc.items() if "развит" in t.lower()), None)
        for r in body(head):
            name, amount = _text(val(r, c_n)), _num(ws.cell(row=r, column=c_a).value)
            dv = ws.cell(row=r, column=c_dev).value if c_dev else None
            dev = float(dv) if isinstance(dv, (int, float)) and not isinstance(dv, bool) and dv > 0 else None  # текст-заметки в колонке не считаем
            if not name and not amount and not dev:
                continue
            out["fixed"].append({"source_row": r, "name": name, "amount": amount, "dev_amount": dev, "category": guess_fixed_category(name)})

    # --- ЗП ---
    m = find_marker(("зп", "зарплата", "зарплаты"), exact=True)
    head = header_row(m + 1) if m else None
    if head:
        hc = cols(head)
        c_role = next((c for c, t in hc.items() if "наименование" in t.lower()), 2)
        c_emp = next((c for c, t in hc.items() if "сотрудник" in t.lower()), c_role + 1)
        c_sum = next((c for c, t in hc.items() if "сумма" in t.lower()), c_emp + 1)
        c_note = next((c for c, t in hc.items() if "примеч" in t.lower()), None)
        for r in body(head):
            role, emp, amount = _text(val(r, c_role)), _text(val(r, c_emp)), _num(ws.cell(row=r, column=c_sum).value)
            if not emp and not amount:
                continue
            note_cell = ws.cell(row=r, column=c_note) if c_note else None
            note = ""
            if note_cell is not None and note_cell.value not in (None, ""):
                nv = _num(note_cell.value)
                note = f"${nv:,.2f}".replace(",", " ") if nv is not None and _is_usd(note_cell) else _text(note_cell.value)
            out["salary"].append({"source_row": r, "name": role, "employee": emp, "amount": amount, "note": note})

    # --- Подписки ---
    m = find_marker(("подписки",), exact=True)
    head = header_row(m + 1) if m else None
    if head:
        for r in body(head):
            name = _text(val(r, 2))
            cell = ws.cell(row=r, column=3)
            amount = _num(cell.value)
            if not name:
                continue
            usd = amount is not None and (_is_usd(cell) or amount < 5000)
            out["subscriptions"].append({"source_row": r, "name": name, "amount_usd": amount if usd else None, "amount": None if usd else amount})

    # --- Баланс из файла (для сверки) ---
    labels = {"оборот": "turnover", "расход": "expense", "прибыль": "profit", "рентабельность": "margin"}
    out["founders"] = {}
    bal = next((r for r in range(1, max_row + 1) for c in range(4, max_col) if _text(ws.cell(row=r, column=c).value).lower().startswith("баланс")), None)
    for r in range(1, max_row + 1):
        for c in range(4, max_col):
            raw = _text(ws.cell(row=r, column=c).value)
            t = raw.lower()
            if t in labels and labels[t] not in out["declared"]:
                v = _num(ws.cell(row=r, column=c + 1).value)
                if v is not None:
                    out["declared"][labels[t]] = v
            elif bal and bal < r <= bal + 12 and raw and t not in labels and not isinstance(ws.cell(row=r, column=c).value, (int, float)):
                # Под «Балансом» — распределение учредителям: «Агаси 64 300 000», «Ани 22 987 000»
                v = ws.cell(row=r, column=c + 1).value
                if isinstance(v, (int, float)) and v and len(raw) <= 30 and raw not in out["founders"]:
                    out["founders"][raw] = float(v)
    return out


def norm_name(name: str) -> str:
    """Ключ для сравнения названий клиентов: «Food city» = «Foodcity» = «FOOD-CITY»."""
    return re.sub(r"[^a-zа-яё0-9]", "", (name or "").lower().replace("ё", "е"))


def month_tabs(wb) -> List[Tuple[int, str]]:
    """Вкладки-месяцы: название ровно как месяц («январь», «Сентябрь »), без «ДДС январь» и т.п."""
    out = []
    for ws in wb.worksheets:
        t = ws.title.strip().lower()
        if ws.sheet_state == "visible" and t in MONTHS_RU:
            out.append((MONTHS_RU.index(t) + 1, ws.title))
    return sorted(out)


def parse_clients_tab(wb) -> Dict[str, Dict[str, Any]]:
    """Вкладка «Клиенты»: день оплаты («6 число»), PM, договор — по ключу названия."""
    ws = next((w for w in wb.worksheets if w.title.strip().lower() == "клиенты"), None)
    if ws is None:
        return {}
    head = {(_text(ws.cell(row=1, column=c).value).lower()): c for c in range(1, min(ws.max_column, 30) + 1) if ws.cell(row=1, column=c).value}
    c_name = head.get("клиент", 1)
    c_day = next((c for t, c in head.items() if "дата оплаты" in t), None)
    c_pm = next((c for t, c in head.items() if "project mana" in t or t == "pm"), None)
    c_contract = next((c for t, c in head.items() if t.startswith("договор")), None)
    c_service = next((c for t, c in head.items() if t.startswith("услуга")), None)
    out: Dict[str, Dict[str, Any]] = {}
    for r in range(2, min(ws.max_row, 400) + 1):
        name = _text(ws.cell(row=r, column=c_name).value)
        if not name:
            continue
        m = re.search(r"(\d{1,2})", _text(ws.cell(row=r, column=c_day).value)) if c_day else None
        day = int(m.group(1)) if m and 1 <= int(m.group(1)) <= 31 else None
        out[norm_name(name)] = {
            "name": name, "pay_day": day, "pm": _text(ws.cell(row=r, column=c_pm).value) if c_pm else "",
            "contract": _text(ws.cell(row=r, column=c_contract).value) if c_contract else "",
            "service": _text(ws.cell(row=r, column=c_service).value) if c_service else "",
        }
    return out


def parse_team_tab(wb) -> List[Dict[str, Any]]:
    """Вкладка со списком команды («Команда | дата»)."""
    for ws in wb.worksheets:
        if _text(ws.cell(row=1, column=1).value).lower() == "команда":
            out = []
            for r in range(2, min(ws.max_row, 200) + 1):
                name = _text(ws.cell(row=r, column=1).value)
                if name and not name.startswith("#"):
                    d = _date(ws.cell(row=r, column=2).value)
                    out.append({"name": name, "since": d.isoformat() if d else None})
            return out
    return []


def parse_subscriptions_tab(wb) -> List[Dict[str, Any]]:
    """Вкладка «Подписки»: сервис, статус, периодичность, сумма в месяц / год."""
    ws = next((w for w in wb.worksheets if w.title.strip().lower() == "подписки"), None)
    if ws is None:
        return []
    head = {(_text(ws.cell(row=1, column=c).value).lower()): c for c in range(1, min(ws.max_column, 20) + 1) if ws.cell(row=1, column=c).value}
    c_month = next((c for t, c in head.items() if "в месяц" in t), None)
    c_year = next((c for t, c in head.items() if "в год" in t), None)
    c_status = next((c for t, c in head.items() if t.startswith("статус")), None)
    c_period = next((c for t, c in head.items() if t == "оплата"), None)
    out = []
    for r in range(2, min(ws.max_row, 200) + 1):
        name = _text(ws.cell(row=r, column=1).value)
        if not name:
            continue
        period = _text(ws.cell(row=r, column=c_period).value).lower() if c_period else ""
        out.append({
            "name": name, "status": _text(ws.cell(row=r, column=c_status).value) if c_status else "",
            "yearly": "год" in period, "per_month": _num(ws.cell(row=r, column=c_month).value) if c_month else None,
            "per_year": _num(ws.cell(row=r, column=c_year).value) if c_year else None,
        })
    return out

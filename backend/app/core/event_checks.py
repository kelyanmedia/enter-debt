"""Проверки смет и учётных листов расходов (режим Events).

Арифметику считает код, а не ИИ: ИИ только раскладывает файл в единую структуру (см. event_ai.py),
поэтому результат проверок воспроизводим и не зависит от модели.
"""
from __future__ import annotations

import re
from difflib import SequenceMatcher
from typing import Any, Dict, List, Optional, Tuple

Issue = Dict[str, Any]

# Наценки, которые встречаются в учётных листах: 0 (без НДС), 5% (наличные), 6%, 12% (НДС), 15%
KNOWN_MARKUPS = (0.0, 0.05, 0.06, 0.12, 0.15)
CASH_MARKUP = 0.05

# Как в учётных листах помечают наличные. «Юсуф» — внутреннее обозначение наличной позиции.
CASH_WORDS = ("юсуф", "налич", "нал.", "наличка", "кэш", "cash")
TRANSFER_WORDS = ("перечисл", "безнал", "банк", "р/с", "п/п")


def pay_kind(method: Any) -> str:
    """cash — наличные (в т.ч. «юсуф»), transfer — перечисление, '' — не понятно."""
    m = str(method or "").strip().lower()
    if not m:
        return ""
    if m in ("нал", "н") or any(w in m for w in CASH_WORDS):
        return "cash"
    if any(w in m for w in TRANSFER_WORDS):
        return "transfer"
    return ""


def _num(v: Any) -> float:
    try:
        return float(v or 0)
    except (TypeError, ValueError):
        return 0.0


def _close(a: float, b: float) -> bool:
    """Равенство сумм с допуском на округление: 1 сум или 0.01%."""
    return abs(a - b) <= max(1.0, 0.0001 * max(abs(a), abs(b)))


def _issue(level: str, code: str, text: str, row: Optional[int] = None, **extra: Any) -> Issue:
    out: Issue = {"level": level, "code": code, "text": text}
    if row:
        out["row"] = row
    out.update({k: v for k, v in extra.items() if v is not None})
    return out


def fmt(n: float) -> str:
    return f"{n:,.0f}".replace(",", " ")


def variant_sums(variant: Dict[str, Any]) -> Dict[str, float]:
    """Суммы по строкам варианта сметы и объявленные в файле итоги."""
    lines = variant.get("lines") or []
    subtotal = sum(_num(l.get("total")) for l in lines)
    declared: Dict[str, float] = {}
    percents: Dict[str, float] = {}
    for t in variant.get("totals") or []:
        kind = t.get("kind")
        if kind in ("subtotal", "agency_fee", "vat", "total_with_fee", "grand_total") and kind not in declared:
            declared[kind] = _num(t.get("value"))
            percents[kind] = _num(t.get("percent"))
    return {
        "lines_subtotal": subtotal,
        "fact_total": sum(_num(l.get("fact_total")) for l in lines),
        "declared_subtotal": declared.get("subtotal", 0.0),
        "agency_fee": declared.get("agency_fee", 0.0),
        "agency_fee_percent": percents.get("agency_fee", 0.0),
        "vat": declared.get("vat", 0.0),
        "vat_percent": percents.get("vat", 0.0),
        "grand_total": declared.get("grand_total", 0.0),
    }


def check_estimate_variant(variant: Dict[str, Any]) -> List[Issue]:
    issues: List[Issue] = []
    lines = variant.get("lines") or []
    for l in lines:
        row = l.get("row")
        name = (l.get("name") or "").strip() or "без названия"
        price, total = _num(l.get("unit_price")), _num(l.get("total"))
        mult = 1.0
        for m in l.get("multipliers") or []:
            mult *= _num(m)
        if price > 0:
            expected = price * mult
            if not _close(expected, total):
                issues.append(_issue(
                    "error", "line_math",
                    f"«{name}»: цена {fmt(price)} × {mult:g} = {fmt(expected)}, а в файле итого {fmt(total)} "
                    f"(разница {fmt(total - expected)})",
                    row, expected=expected, actual=total,
                ))
        if mult == 0 and price > 0:
            issues.append(_issue("warning", "zero_qty", f"«{name}»: количество 0 — позиция в смете, но не считается", row))
        if price == 0 and total == 0:
            issues.append(_issue("info", "free_line", f"«{name}»: без стоимости (комплементарно?)", row))

    def sum_lines(group: str, section: Optional[str]) -> float:
        return sum(
            _num(l.get("total")) for l in lines
            if (l.get("group") or "") == group and (section is None or (l.get("section") or "") == section)
        )

    subtotal = sum(_num(l.get("total")) for l in lines)
    declared: Dict[str, Tuple[float, float, Optional[int]]] = {}
    for t in variant.get("totals") or []:
        kind, value, row = t.get("kind"), _num(t.get("value")), t.get("row")
        label = (t.get("label") or "").strip()
        group, section = t.get("group") or "", t.get("section") or ""
        if kind == "section_total":
            calc = sum_lines(group, section)
            if not _close(calc, value):
                where = f"{group} · {section}" if group else section
                issues.append(_issue(
                    "error", "section_total",
                    f"Раздел «{where}»: в шапке раздела {fmt(value)}, а сумма строк {fmt(calc)} (разница {fmt(value - calc)})",
                    row, expected=calc, actual=value,
                ))
        elif kind == "group_total":
            calc = sum_lines(group, None)
            if not _close(calc, value):
                issues.append(_issue(
                    "error", "group_total",
                    f"Итог блока «{group or label}»: в файле {fmt(value)}, а сумма строк {fmt(calc)} (разница {fmt(value - calc)})",
                    row, expected=calc, actual=value,
                ))
        elif kind in ("subtotal", "agency_fee", "vat", "total_with_fee", "grand_total") and kind not in declared:
            declared[kind] = (value, _num(t.get("percent")), row)

    if "subtotal" in declared:
        value, _, row = declared["subtotal"]
        if not _close(subtotal, value):
            issues.append(_issue(
                "error", "subtotal",
                f"Итого по смете: в файле {fmt(value)}, а сумма всех строк {fmt(subtotal)} (разница {fmt(value - subtotal)})",
                row, expected=subtotal, actual=value,
            ))
    base = declared["subtotal"][0] if "subtotal" in declared else subtotal
    fee = 0.0
    if "agency_fee" in declared:
        fee, pct, row = declared["agency_fee"]
        if pct > 0 and not _close(base * pct, fee):
            issues.append(_issue(
                "error", "agency_fee",
                f"Агентская комиссия {pct * 100:g}%: должно быть {fmt(base * pct)}, в файле {fmt(fee)}",
                row, expected=base * pct, actual=fee,
            ))
    vat = 0.0
    if "vat" in declared:
        vat, pct, row = declared["vat"]
        if pct > 0 and not (_close((base + fee) * pct, vat) or _close(base * pct, vat)):
            issues.append(_issue(
                "error", "vat",
                f"НДС {pct * 100:g}%: должно быть {fmt((base + fee) * pct)}, в файле {fmt(vat)}",
                row, expected=(base + fee) * pct, actual=vat,
            ))
    if "grand_total" in declared:
        value, _, row = declared["grand_total"]
        if not _close(base + fee + vat, value):
            issues.append(_issue(
                "error", "grand_total",
                f"Итого с АК и НДС: должно быть {fmt(base + fee + vat)}, в файле {fmt(value)}",
                row, expected=base + fee + vat, actual=value,
            ))
    return issues


def expense_sums(data: Dict[str, Any]) -> Dict[str, float]:
    rows = data.get("expenses") or []
    declared = {t.get("kind"): _num(t.get("value")) for t in (data.get("expense_totals") or [])}
    return {
        "sum_no_vat": sum(_num(r.get("sum_no_vat")) for r in rows),
        "sum_vat": sum(_num(r.get("sum_vat")) for r in rows),
        "paid": sum(_num(r.get("paid")) for r in rows),
        "remaining": sum(max(0.0, _num(r.get("sum_vat")) - _num(r.get("paid"))) for r in rows),
        "cash": sum(_num(r.get("sum_vat")) for r in rows if pay_kind(r.get("pay_method")) == "cash"),
        "transfer": sum(_num(r.get("sum_vat")) for r in rows if pay_kind(r.get("pay_method")) == "transfer"),
        # «договора» в учётном листе — сумма без НДС по всем строкам, кроме наличных
        "contracts_no_vat": sum(_num(r.get("sum_no_vat")) for r in rows if pay_kind(r.get("pay_method")) != "cash"),
        "declared_cash": declared.get("cash_total", 0.0),
        "declared_contracts": declared.get("contracts_total", 0.0),
        "declared_tax": declared.get("tax", 0.0),
        "declared_total_cost": declared.get("total_cost", 0.0),
        "declared_profit": declared.get("profit", 0.0),
        "declared_margin": declared.get("margin", 0.0),
    }


def check_expense_sheet(data: Dict[str, Any]) -> List[Issue]:
    issues: List[Issue] = []
    rows = data.get("expenses") or []
    for r in rows:
        row = r.get("row")
        who = (r.get("contractor") or r.get("subject") or "без названия").strip()
        no_vat, with_vat, paid = _num(r.get("sum_no_vat")), _num(r.get("sum_vat")), _num(r.get("paid"))
        if with_vat and no_vat and with_vat < no_vat - 1:
            issues.append(_issue("error", "vat_less", f"«{who}»: сумма с НДС {fmt(with_vat)} меньше суммы без НДС {fmt(no_vat)}", row))
        if no_vat > 0 and with_vat > 0:
            rate = with_vat / no_vat - 1
            if not any(abs(rate - k) < 0.0005 for k in KNOWN_MARKUPS):
                issues.append(_issue(
                    "warning", "odd_rate",
                    f"«{who}»: наценка между «без НДС» и «с НДС» {rate * 100:.2f}% — нестандартная ставка, проверьте",
                    row,
                ))
        if paid > with_vat + 1 and with_vat > 0:
            issues.append(_issue("error", "overpaid", f"«{who}»: оплачено {fmt(paid)} — больше суммы договора {fmt(with_vat)}", row))
        left = with_vat - paid
        if 1 < left:
            issues.append(_issue("warning", "unpaid", f"«{who}»: не оплачено {fmt(left)} из {fmt(with_vat)}", row))
        declared_left = _num(r.get("remaining"))
        if abs(declared_left - left) > 1 and with_vat > 0:
            issues.append(_issue("error", "remaining", f"«{who}»: остаток в файле {fmt(declared_left)}, а по расчёту {fmt(left)}", row))
        method = (r.get("pay_method") or "").strip()
        kind = pay_kind(method)
        if not method:
            issues.append(_issue("warning", "no_method", f"«{who}»: не указан способ оплаты (перечисление / наличные)", row))
        if kind == "cash" and no_vat > 0 and with_vat > 0 and abs(with_vat / no_vat - 1 - CASH_MARKUP) > 0.0005:
            issues.append(_issue(
                "warning", "cash_rate",
                f"«{who}»: наличная позиция ({method}), но наценка {(with_vat / no_vat - 1) * 100:.2f}% вместо 5%", row,
            ))
        if kind == "transfer" and not (r.get("contract_no") or "").strip():
            issues.append(_issue("warning", "no_contract", f"«{who}»: оплата перечислением, но нет номера договора", row))
        if not (r.get("subject") or "").strip() and not (r.get("contractor") or "").strip():
            issues.append(_issue("warning", "no_subject", "Строка без подрядчика и предмета договора", row))

    sums = expense_sums(data)
    labels = {"sum_no_vat": "Сумма без НДС", "sum_vat": "Сумма с НДС", "paid": "Оплачено"}
    for t in data.get("expense_totals") or []:
        kind, value = t.get("kind"), _num(t.get("value"))
        if kind in labels and not _close(sums[kind], value):
            issues.append(_issue(
                "error", "expense_total",
                f"Итог «{labels[kind]}»: в файле {fmt(value)}, а сумма строк {fmt(sums[kind])} (разница {fmt(value - sums[kind])})",
                t.get("row"), expected=sums[kind], actual=value,
            ))

    for key, label in (("cash", "Наличные (юсуф), с наценкой"), ("contracts_no_vat", "Договора, без НДС")):
        declared = sums["declared_cash" if key == "cash" else "declared_contracts"]
        if declared and not _close(declared, sums[key]):
            issues.append(_issue(
                "error", "cash_total" if key == "cash" else "contracts_total",
                f"Итог «{label}»: в файле {fmt(declared)}, а сумма таких строк {fmt(sums[key])} (разница {fmt(declared - sums[key])})",
            ))

    project = data.get("project") or {}
    c_vat, c_no_vat = _num(project.get("contract_sum_vat")), _num(project.get("contract_sum_no_vat"))
    if c_vat and c_no_vat and not _close(c_vat / 1.12, c_no_vat):
        issues.append(_issue(
            "warning", "contract_vat",
            f"Сумма договора без НДС {fmt(c_no_vat)} не равна сумме с НДС ÷ 1,12 = {fmt(c_vat / 1.12)}",
        ))
    cost, profit, margin = sums["declared_total_cost"], sums["declared_profit"], sums["declared_margin"]
    if c_no_vat and cost and profit and not _close(c_no_vat - cost, profit):
        issues.append(_issue(
            "error", "profit",
            f"Прибыль: договор без НДС {fmt(c_no_vat)} − расход {fmt(cost)} = {fmt(c_no_vat - cost)}, а в файле {fmt(profit)}",
        ))
    if c_no_vat and profit and margin and abs(profit / c_no_vat - margin) > 0.0005:
        issues.append(_issue(
            "error", "margin",
            f"Рентабельность: по расчёту {profit / c_no_vat * 100:.2f}%, а в файле {margin * 100:.2f}%",
        ))
    return issues


def check_document(data: Dict[str, Any]) -> List[Issue]:
    kind = data.get("kind")
    issues: List[Issue] = []
    if kind == "estimate":
        variants = data.get("variants") or []
        for v in variants:
            for it in check_estimate_variant(v):
                if len(variants) > 1:
                    it["variant"] = v.get("name") or ""
                issues.append(it)
    elif kind == "expense_sheet":
        issues = check_expense_sheet(data)
    return issues


# ---------- Сверка сметы и расходника одного проекта ----------

_STOP = {"услуги", "услуга", "по", "привлечению", "и", "в", "на", "для", "аренда", "ооо", "mchj", "yatt", "ooo"}


def _tokens(s: str) -> List[str]:
    return [w for w in re.findall(r"[a-zа-яёўқғҳ0-9]+", (s or "").lower()) if w not in _STOP and len(w) > 1]


def _similarity(a: str, b: str) -> float:
    ta, tb = _tokens(a), _tokens(b)
    if not ta or not tb:
        return 0.0
    hits = 0.0
    for x in ta:
        best = max(SequenceMatcher(None, x, y).ratio() for y in tb)
        if best >= 0.8:
            hits += best
    return hits / min(len(ta), len(tb))


def match_lines(estimate_lines: List[Dict[str, Any]], expenses: List[Dict[str, Any]]) -> List[Tuple[int, int, float]]:
    """Жадное сопоставление строк сметы и расходов по похожести названий: (индекс сметы, индекс расхода, похожесть)."""
    scored: List[Tuple[float, int, int]] = []
    for i, l in enumerate(estimate_lines):
        for j, e in enumerate(expenses):
            s = _similarity(l.get("name") or "", f"{e.get('subject') or ''} {e.get('contractor') or ''}")
            if s >= 0.6:
                scored.append((s, i, j))
    scored.sort(reverse=True)
    used_i, used_j, out = set(), set(), []
    for s, i, j in scored:
        if i in used_i or j in used_j:
            continue
        used_i.add(i)
        used_j.add(j)
        out.append((i, j, round(s, 2)))
    return out


def reconcile(
    project: Dict[str, Any],
    variant: Optional[Dict[str, Any]],
    expense_data: Optional[Dict[str, Any]],
    ai_pairs: Optional[List[Tuple[int, int]]] = None,
) -> Dict[str, Any]:
    """Сводка «смета ↔ расходник»: деньги клиента против фактических затрат, построчно и в целом."""
    out: Dict[str, Any] = {"ready": bool(variant and expense_data), "issues": [], "rows": [], "summary": {}}
    c_vat, c_no_vat = _num(project.get("contract_sum_vat")), _num(project.get("contract_sum_no_vat"))
    summary: Dict[str, Any] = {"contract_sum_vat": c_vat, "contract_sum_no_vat": c_no_vat}
    issues: List[Issue] = out["issues"]

    if variant:
        vs = variant_sums(variant)
        summary.update(
            estimate_subtotal=vs["lines_subtotal"], estimate_fee=vs["agency_fee"], estimate_vat=vs["vat"],
            estimate_total=vs["grand_total"] or vs["lines_subtotal"] + vs["agency_fee"] + vs["vat"],
        )
        if c_vat and summary["estimate_total"] and not _close(c_vat, summary["estimate_total"]):
            issues.append(_issue(
                "warning", "contract_vs_estimate",
                f"Сумма договора {fmt(c_vat)} не совпадает с итогом сметы {fmt(summary['estimate_total'])} "
                f"(разница {fmt(c_vat - summary['estimate_total'])})",
            ))
    if expense_data:
        es = expense_sums(expense_data)
        summary.update(cost_no_vat=es["sum_no_vat"], cost_vat=es["sum_vat"], paid=es["paid"], unpaid=es["remaining"])
        revenue = c_no_vat or (summary.get("estimate_total", 0) / 1.12 if summary.get("estimate_total") else 0)
        cost = es["declared_total_cost"] or es["sum_vat"]
        if revenue:
            summary.update(revenue_no_vat=revenue, total_cost=cost, profit=revenue - cost, margin=(revenue - cost) / revenue)
            if revenue - cost < 0:
                issues.append(_issue("error", "loss", f"Проект в минусе: выручка без НДС {fmt(revenue)}, расход {fmt(cost)}"))
            elif (revenue - cost) / revenue < 0.1:
                issues.append(_issue("warning", "low_margin", f"Рентабельность ниже 10%: {(revenue - cost) / revenue * 100:.1f}%"))

    if variant and expense_data:
        lines, expenses = variant.get("lines") or [], expense_data.get("expenses") or []
        if ai_pairs is not None:
            pairs = [(i, j, 1.0) for i, j in ai_pairs if 0 <= i < len(lines) and 0 <= j < len(expenses)]
        else:
            pairs = match_lines(lines, expenses)
        used_i, used_j = set(), set()
        for i, j, score in pairs:
            used_i.add(i)
            used_j.add(j)
            l, e = lines[i], expenses[j]
            price, cost = _num(l.get("total")), _num(e.get("sum_vat"))
            out["rows"].append({
                "status": "loss" if cost > price + 1 else "ok", "score": score,
                "estimate": {"row": l.get("row"), "name": l.get("name"), "total": price},
                "expense": {"row": e.get("row"), "name": e.get("subject") or e.get("contractor"), "contractor": e.get("contractor"), "sum_vat": cost},
                "diff": price - cost,
            })
            if cost > price + 1:
                issues.append(_issue(
                    "error", "cost_over_price",
                    f"«{l.get('name')}»: клиенту продано за {fmt(price)}, а подрядчику заплачено {fmt(cost)} — убыток {fmt(cost - price)}",
                ))
        for j, e in enumerate(expenses):
            if j not in used_j:
                out["rows"].append({
                    "status": "no_estimate", "estimate": None,
                    "expense": {"row": e.get("row"), "name": e.get("subject") or e.get("contractor"), "contractor": e.get("contractor"), "sum_vat": _num(e.get("sum_vat"))},
                    "diff": -_num(e.get("sum_vat")),
                })
        for i, l in enumerate(lines):
            if i not in used_i and _num(l.get("total")) > 0:
                out["rows"].append({
                    "status": "no_expense",
                    "estimate": {"row": l.get("row"), "name": l.get("name"), "total": _num(l.get("total"))},
                    "expense": None, "diff": _num(l.get("total")),
                })
        n_no_est = sum(1 for r in out["rows"] if r["status"] == "no_estimate")
        n_no_exp = sum(1 for r in out["rows"] if r["status"] == "no_expense")
        if n_no_est:
            issues.append(_issue("warning", "no_estimate", f"Расходов без строки в смете: {n_no_est} — клиенту они не выставлены или названы иначе"))
        if n_no_exp:
            issues.append(_issue("info", "no_expense", f"Позиций сметы без расхода: {n_no_exp} — расход ещё не внесён или позиция выполнена своими силами"))

    out["summary"] = summary
    return out

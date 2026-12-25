"""Режим WhiteWay: план импорта всей книги P&L.

Из файла строится план: какие месяцы и что именно предлагается записать в систему (дебиторка, ДДС, Projects Cost,
подписки, команда, P&L учредителей). Каждое предложение человек подтверждает или отклоняет; до подтверждения
в финансы ничего не пишется. Всё считается кодом — ИИ только уточняет сопоставления и пишет замечания.
"""
from __future__ import annotations

import re
from collections import Counter
from datetime import date
from typing import Any, Dict, List, Optional

from app.core import whiteway_import as wi

MONTH_LABELS = ["Январь", "Февраль", "Март", "Апрель", "Май", "Июнь", "Июль", "Август", "Сентябрь", "Октябрь", "Ноябрь", "Декабрь"]

# Предложения по месяцу: (ключ, по умолчанию принять?)
MONTH_KINDS = ["sheet", "receivable", "income", "costs", "fixed", "salary", "paid", "dev", "founders"]


def fmt(n: float) -> str:
    return f"{round(n):,}".replace(",", " ")


def month_label(month: str) -> str:
    return f"{MONTH_LABELS[int(month[5:7]) - 1]} {month[:4]}"


def detect_year(filename: str, parsed_months: List[Dict[str, Any]], today: date) -> int:
    m = re.search(r"(20\d{2})", filename or "")
    if m:
        return int(m.group(1))
    years = Counter(p["start_date"].year for pm in parsed_months for p in pm["projects"] if p.get("start_date"))
    return years.most_common(1)[0][0] if years else today.year


def _json_safe(parsed: Dict[str, Any]) -> Dict[str, Any]:
    for p in parsed["projects"]:
        if isinstance(p.get("start_date"), date):
            p["start_date"] = p["start_date"].isoformat()
    return parsed


def _person(raw: str) -> Dict[str, Any]:
    """«Аиран ( разовый)» → имя и признак разовой работы."""
    name = re.sub(r"\(.*?\)", "", raw or "").strip()
    one_off = "разов" in (raw or "").lower() or "просаб" in (raw or "").lower() or "тест" in name.lower()
    return {"name": name, "one_off": one_off}


def _month_totals(parsed: Dict[str, Any]) -> Dict[str, float]:
    pr = parsed["projects"]
    t = {
        "turnover": sum(p["contract_sum"] or 0 for p in pr),
        "file_paid": sum(p["file_paid"] or 0 for p in pr),
        "unpaid_red": sum(p["contract_sum"] or 0 for p in pr if p["file_unpaid"]),
        "costs": sum(sum(p["costs"].values()) for p in pr),
        "fixed": sum(x["amount"] or 0 for x in parsed["fixed"]),
        "salary": sum(x["amount"] or 0 for x in parsed["salary"]),
        "dev": sum(x.get("dev_amount") or 0 for x in parsed["fixed"]),
    }
    t["expense"] = t["costs"] + t["fixed"] + t["salary"]
    t["profit"] = t["turnover"] - t["expense"]
    return t


def _month_issues(month: str, parsed: Dict[str, Any], t: Dict[str, float]) -> List[Dict[str, Any]]:
    out: List[Dict[str, Any]] = []
    d = parsed.get("declared") or {}

    def add(level: str, title: str, detail: str) -> None:
        out.append({"level": level, "month": month, "title": title, "detail": detail, "source": "code"})

    ft = parsed.get("file_totals") or {}
    pr = parsed["projects"]
    formula_gap = 0.0
    if ft.get("contract") is not None and abs(ft["contract"] - t["turnover"]) > 1:
        gap = t["turnover"] - ft["contract"]
        tail, acc = [], 0.0
        for p in reversed(pr):  # чаще всего формула не дотянута до последних строк
            if abs(acc - gap) <= 1:
                break
            acc += p["contract_sum"] or 0
            tail.append(p["name"])
        names = f" Не попали: {', '.join('«' + n + '»' for n in reversed(tail))}." if abs(acc - gap) <= 1 and tail else ""
        add("error", "Итог по проектам в файле не захватывает все строки",
            f"«Total по проектам» в файле {fmt(ft['contract'])}, а сумма строк {fmt(t['turnover'])} (разница {fmt(gap)}).{names} "
            "В систему запишутся все строки, поэтому оборот и расход будут больше, чем в «Балансе» файла.")
        cost_rows = sum((p.get("file_cost_total") or 0) for p in pr)
        formula_gap = cost_rows - (ft.get("cost") or 0) if ft.get("cost") is not None else 0.0
    missed = [p for p in parsed["projects"] if sum(p["costs"].values()) > 0 and abs((p.get("file_cost_total") or 0) - sum(p["costs"].values())) > 1]
    if missed:
        add("error", "В файле расходы проекта не попали в «Итого расход»",
            "; ".join(f"«{p['name']}»: расходы {fmt(sum(p['costs'].values()))}, в «Итого расход» {fmt(p.get('file_cost_total') or 0)}" for p in missed)
            + ". В систему расходы запишутся полностью, поэтому расход будет больше, чем в «Балансе» файла.")
    if "expense" in d and abs(d["expense"] - t["expense"]) > 1:
        gap = t["expense"] - d["expense"]
        known = sum(sum(p["costs"].values()) - (p.get("file_cost_total") or 0) for p in missed)
        if abs(gap - known - formula_gap) > 1:
            add("warning", "Расход в «Балансе» не сходится со строками",
                f"В файле {fmt(d['expense'])}, сумма строк {fmt(t['expense'])} (разница {fmt(gap)}).")
    if "turnover" in d and abs(d["turnover"] - t["turnover"]) > 1 and not (ft.get("contract") is not None and abs(d["turnover"] - ft["contract"]) <= 1):
        if abs(d["turnover"] - t["file_paid"]) <= 1:
            add("info", "«Оборот» в файле считается по колонке «Оплата факт»",
                f"Оплата факт {fmt(t['file_paid'])}, а сумма договоров {fmt(t['turnover'])} (разница {fmt(t['file_paid'] - t['turnover'])}).")
        else:
            add("warning", "«Оборот» в «Балансе» не сходится", f"В файле {fmt(d['turnover'])}, договоров на {fmt(t['turnover'])}, оплата факт {fmt(t['file_paid'])}.")
    diff = [p for p in parsed["projects"] if not p["file_unpaid"] and (p["contract_sum"] or 0) > 0 and (p["file_paid"] or 0) > 0
            and abs(p["file_paid"] - p["contract_sum"]) > 1]
    if diff:
        add("warning", "Оплата факт отличается от суммы договора",
            "; ".join(f"«{p['name']}»: договор {fmt(p['contract_sum'])}, оплата {fmt(p['file_paid'])}" for p in diff))
    nopay = [p for p in parsed["projects"] if not p["file_unpaid"] and (p["contract_sum"] or 0) > 0 and not (p["file_paid"] or 0)]
    if nopay:
        add("warning", "Есть договор, но «Оплата факт» пустая", ", ".join(f"«{p['name']}» {fmt(p['contract_sum'])}" for p in nopay) + ". Останутся в дебиторке.")
    red = [p for p in parsed["projects"] if p["file_unpaid"]]
    if red:
        add("info", f"Красным в файле — оплаты не было: {len(red)}", ", ".join(f"«{p['name']}» {fmt(p['contract_sum'] or 0)}" for p in red) + ". Останутся в дебиторке.")
    loss = [p for p in parsed["projects"] if sum(p["costs"].values()) > (p["contract_sum"] or 0)]
    if loss:
        add("warning", "Проекты с расходами без договора или в минус",
            ", ".join(f"«{p['name']}» (договор {fmt(p['contract_sum'] or 0)}, расход {fmt(sum(p['costs'].values()))})" for p in loss))
    if t["turnover"] <= 0 and t["expense"] > 0:
        add("info", "В месяце нет сумм договоров", "Похоже на заготовку месяца: расходы есть, оборота нет.")
    return out


def build_plan(content: bytes, filename: str, existing: Dict[str, Any], today: date) -> Dict[str, Any]:
    """existing: {partners: [names], users: [names], subscriptions: [names], sheets: {month: status}}"""
    wb = wi.open_workbook(content)
    tabs = wi.month_tabs(wb)
    if not tabs:
        raise wi.SheetImportError("В файле нет вкладок-месяцев (Январь … Декабрь). Это точно книга P&L по месяцам?")
    raw = []
    for num, tab in tabs:
        try:
            raw.append((num, tab, wi.parse_month_sheet(content, tab, wb=wb), None))
        except wi.SheetImportError as e:
            raw.append((num, tab, None, str(e)))
    year = detect_year(filename, [p for _, _, p, _ in raw if p], today)
    clients_tab = wi.parse_clients_tab(wb)
    team_tab = wi.parse_team_tab(wb)
    subs_tab = wi.parse_subscriptions_tab(wb)
    this_month = f"{today.year:04d}-{today.month:02d}"

    months: List[Dict[str, Any]] = []
    findings: List[Dict[str, Any]] = []
    for num, tab, parsed, err in raw:
        month = f"{year:04d}-{num:02d}"
        if err or parsed is None:
            findings.append({"level": "error", "month": month, "title": f"Вкладка «{tab.strip()}» не разобрана", "detail": err or "", "source": "code"})
            continue
        if not parsed["projects"] and not parsed["fixed"] and not parsed["salary"]:
            continue
        t = _month_totals(parsed)
        findings += _month_issues(month, parsed, t)
        months.append({
            "month": month, "label": month_label(month), "tab": tab.strip(), "parsed": _json_safe(parsed), "totals": t,
            "declared": parsed.get("declared") or {}, "founders": parsed.get("founders") or {},
            "existing": existing.get("sheets", {}).get(month), "future": month > this_month,
        })

    # --- Клиенты: одно название в разных написаниях, доп. проекты, уже существующие партнёры ---
    by_key: Dict[str, Dict[str, Any]] = {}
    for m in months:
        for p in m["parsed"]["projects"]:
            k = wi.norm_name(p["name"])
            if not k:
                continue
            c = by_key.setdefault(k, {"key": k, "spellings": Counter(), "months": [], "total": 0.0, "pms": Counter()})
            c["spellings"][p["name"].strip()] += 1
            c["months"].append(m["month"])
            c["total"] += p["contract_sum"] or 0
            if p.get("pm"):
                c["pms"][p["pm"].strip()] += 1
    partner_by_key = {wi.norm_name(n): n for n in existing.get("partners", [])}
    clients: List[Dict[str, Any]] = []
    for k, c in by_key.items():
        name = c["spellings"].most_common(1)[0][0]
        base = next((b for b in by_key if b != k and len(b) >= 3 and ((k.startswith(b) and k[len(b):].startswith("доп")) or k == "ugc" + b)), None)
        base_name = by_key[base]["spellings"].most_common(1)[0][0] if base else None
        target_key = base or k
        tab_info = clients_tab.get(target_key) or clients_tab.get(k) or {}
        existing_name = partner_by_key.get(target_key)
        clients.append({
            "key": k, "name": name, "spellings": sorted(c["spellings"]), "months": len(set(c["months"])),
            "first_month": min(c["months"]), "last_month": max(c["months"]), "total": c["total"],
            "pm": c["pms"].most_common(1)[0][0] if c["pms"] else (tab_info.get("pm") or ""),
            "pay_day": tab_info.get("pay_day"), "sub_project_of": base_name,
            "partner": existing_name or base_name or name, "existing": bool(existing_name),
            "reason": "доп. проект клиента" if base else "",
        })
    clients.sort(key=lambda x: -x["total"])

    # --- Команда: PM, сотрудники из ЗП, вкладка «Команда» ---
    users_by_key = {wi.norm_name(n.split(" ")[0]): n for n in existing.get("users", [])}
    team: Dict[str, Dict[str, Any]] = {}

    def member(raw_name: str, role: str, month: Optional[str], job: str = "", amount: float = 0.0) -> None:
        pinfo = _person(raw_name)
        name = pinfo["name"]
        k = wi.norm_name(name)
        if not k or len(k) < 2 or k in ("директор",):
            return
        t = team.setdefault(k, {"key": k, "name": name, "role": role, "jobs": Counter(), "months": set(), "total": 0.0, "one_off": True, "since": None})
        if role == "manager":
            t["role"] = "manager"
        if job:
            t["jobs"][job] += 1
        if month:
            t["months"].add(month)
        t["total"] += amount
        t["one_off"] = t["one_off"] and pinfo["one_off"]

    for m in months:
        for p in m["parsed"]["projects"]:
            if p.get("pm"):
                member(p["pm"], "manager", m["month"], "PM")
        for srow in m["parsed"]["salary"]:
            if srow.get("employee"):
                member(srow["employee"], "employee", m["month"], srow.get("name") or "", srow.get("amount") or 0)
    for tm in team_tab:
        member(tm["name"], "employee", None)
        k = wi.norm_name(_person(tm["name"])["name"])
        if k in team:
            team[k]["since"] = tm.get("since")
            team[k]["one_off"] = False
    team_list = []
    for k, t in team.items():
        existing_user = users_by_key.get(k)
        n_months = len(t["months"])
        team_list.append({
            "key": k, "name": t["name"], "role": t["role"], "job": ", ".join(j for j, _ in t["jobs"].most_common(2)),
            "months": n_months, "total": t["total"], "since": t["since"], "existing": existing_user,
            "create": not existing_user and not (t["one_off"] and n_months <= 1) and (t["role"] == "manager" or n_months >= 2 or bool(t["since"])),
        })
    team_list.sort(key=lambda x: (x["role"] != "manager", -x["months"], x["name"]))

    # --- Подписки ---
    subs: Dict[str, Dict[str, Any]] = {}
    for m in months:
        for srow in m["parsed"]["subscriptions"]:
            k = wi.norm_name(srow["name"])
            if k:
                subs[k] = {"key": k, "name": srow["name"].strip(), "amount_usd": srow.get("amount_usd") or (subs.get(k) or {}).get("amount_usd"), "yearly": False, "source": "месяцы"}
    for srow in subs_tab:
        k = wi.norm_name(srow["name"])
        if k and k not in subs:
            subs[k] = {"key": k, "name": srow["name"].strip(), "amount_usd": srow.get("per_month"), "yearly": bool(srow.get("yearly")), "source": "вкладка «Подписки»"}
    existing_subs = {wi.norm_name(n) for n in existing.get("subscriptions", [])}
    subs_list = [{**v, "existing": k in existing_subs} for k, v in subs.items()]

    plan: Dict[str, Any] = {
        "year": year, "filename": filename, "months": months, "clients": clients, "team": team_list, "subscriptions": subs_list,
        "findings": findings, "ai": {"used": False, "model": None, "summary": None, "error": None},
        "tabs_other": [ws.title.strip() for ws in wb.worksheets if ws.title.strip().lower() not in wi.MONTHS_RU],
    }
    plan["proposals"] = build_proposals(plan, today)
    return plan


def build_proposals(plan: Dict[str, Any], today: date) -> List[Dict[str, Any]]:
    """Список предложений с решением по умолчанию. Вызывается заново после правок ИИ, решения человека сохраняются снаружи."""
    out: List[Dict[str, Any]] = []

    def add(pid: str, scope: str, kind: str, title: str, detail: str, default: bool, amount: Optional[float] = None,
            count: Optional[int] = None, section: str = "", locked: Optional[str] = None) -> None:
        out.append({"id": pid, "scope": scope, "kind": kind, "title": title, "detail": detail, "default": default and not locked,
                    "decision": default and not locked, "amount": amount, "count": count, "section": section, "locked": locked})

    new_clients = [c for c in plan["clients"] if not c["existing"] and not c["sub_project_of"]]
    linked = [c for c in plan["clients"] if c["existing"]]
    subp = [c for c in plan["clients"] if c["sub_project_of"]]
    add("y:clients", "year", "clients", f"Клиенты: {len(new_clients)} новых, {len(linked)} уже есть в системе",
        "Новые клиенты создаются в «Партнёрах» с проектом, существующие находятся по названию (без учёта регистра и пробелов)."
        + (f" Доп. проекты ({len(subp)}) ведутся отдельным проектом у своего клиента." if subp else ""),
        True, count=len(plan["clients"]), section="Партнёры · Проекты")
    new_subs = [s for s in plan["subscriptions"] if not s["existing"]]
    if plan["subscriptions"]:
        add("y:subscriptions", "year", "subscriptions", f"Подписки: добавить {len(new_subs)} сервисов",
            "Сервисы из блока «подписки» и вкладки «Подписки» попадут в раздел «Подписки». В расход они идут одной строкой «Подписка» постоянных расходов.",
            bool(new_subs), count=len(new_subs), section="Подписки")
    to_create = [t for t in plan["team"] if t["create"]]
    if plan["team"]:
        add("y:team", "year", "team", f"Команда: создать {len(to_create)} сотрудников",
            "PM станут менеджерами (и будут привязаны к своим клиентам), исполнители из блока ЗП — сотрудниками. Учётные записи создаются без входа на сайт; доступ можно выдать позже в «Пользователях».",
            False, count=len(to_create), section="Пользователи · Команда")

    for m in plan["months"]:
        mo, t, ml = m["month"], m["totals"], m["label"]
        locked = "Лист за этот месяц уже проведён. Чтобы загрузить заново — сначала откатите его." if m["existing"] == "posted" else None
        last_day_passed = not m["future"] and mo < f"{today.year:04d}-{today.month:02d}"
        pr = m["parsed"]["projects"]
        n_contract = sum(1 for p in pr if (p["contract_sum"] or 0) > 0)
        payable = [p for p in pr if not p["file_unpaid"] and (p["contract_sum"] or 0) > 0 and (p["file_paid"] or 0) > 0]
        add(f"m:{mo}:sheet", mo, "sheet", f"Создать лист за {ml.lower()}",
            f"Проектов {len(pr)}, постоянных расходов {len(m['parsed']['fixed'])}, строк ЗП {len(m['parsed']['salary'])}."
            + (" Существующий черновик будет заменён." if m["existing"] == "draft" else ""),
            True, section="Лист месяца", locked=locked)
        if n_contract:
            add(f"m:{mo}:receivable", mo, "receivable", f"Дебиторка: ожидать оплату от {n_contract} клиентов",
                "Строки графика оплат за месяц со сроком по дню оплаты клиента (из вкладки «Клиенты») или последним днём месяца.",
                True, amount=t["turnover"], count=n_contract, section="Дебиторка · Проекты", locked=locked)
        if payable:
            add(f"m:{mo}:income", mo, "income", f"Отметить полученными {len(payable)} оплат",
                "Все строки, которые в файле не красные, — на сумму «Оплата факт». Дата поступления: день оплаты клиента, иначе последний день месяца "
                "(точных дат в файле нет — при необходимости поправьте в листе месяца)."
                + (f" Красные ({fmt(t['unpaid_red'])}) остаются в дебиторке." if t["unpaid_red"] else ""),
                not m["future"], amount=sum(p["file_paid"] for p in payable), count=len(payable), section="Оплаты · ДДС приход", locked=locked)
        if t["costs"] > 0:
            add(f"m:{mo}:costs", mo, "costs", "Расходы по проектам", "SMM, дизайнер, сторисмейкер, оператор, модели — в ДДС с привязкой к проекту (себестоимость в Projects Cost).",
                True, amount=t["costs"], section="ДДС · Projects Cost", locked=locked)
        if t["fixed"] > 0:
            add(f"m:{mo}:fixed", mo, "fixed", "Постоянные расходы", "Офис, подписки, бухгалтерия, налог и прочее — в ДДС по статьям.",
                True, amount=t["fixed"], section="ДДС", locked=locked)
        if t["salary"] > 0:
            add(f"m:{mo}:salary", mo, "salary", "Зарплата", "Строки блока ЗП — в ДДС по статье «Зарплата» с именем сотрудника.",
                True, amount=t["salary"], section="ДДС", locked=locked)
        if t["expense"] > 0:
            add(f"m:{mo}:paid", mo, "paid", "Считать расходы месяца выплаченными",
                "Дата выплаты — последний день месяца. Без этого расходы будут начислены, но останутся в списке «не выплачено».",
                last_day_passed, amount=t["expense"], section="ДДС · даты выплат", locked=locked)
        if t["dev"] > 0:
            add(f"m:{mo}:dev", mo, "dev", "Траты из колонки «Развитие»",
                "В вашей таблице они не входят в «Расход» месяца. Если принять — запишутся в ДДС по статье «Бюджет на развитие», и расход в системе станет больше, чем в «Балансе» файла.",
                False, amount=t["dev"], section="ДДС · бюджет на развитие", locked=locked)
        if m["founders"]:
            add(f"m:{mo}:founders", mo, "founders", "Распределение учредителям",
                ", ".join(f"{k} {fmt(v)}" for k, v in m["founders"].items()) + " — в ручные строки P&L учредителей («Ани Д», «Агаси Д»). Деньги в ДДС при этом не двигаются.",
                False, amount=sum(m["founders"].values()), section="P&L · учредители", locked=locked)
    return out


# ---------- ИИ: уточнения к плану ----------

AI_SYSTEM = """Ты финансовый аналитик диджитал-агентства. Тебе дают сводку годовой книги P&L: клиенты, постоянные расходы и итоги по месяцам.
Суммы уже посчитаны кодом — не пересчитывай их и не придумывай цифр. Твоя задача — три вещи:
1. client_aliases: найти строки, которые являются одним и тем же клиентом в разном написании или доп. работой существующего клиента
   (например «SAT X» и «SAT», «Тур» и «Тур доп»). Только уверенные случаи. name и same_as — ровно как в списке клиентов.
2. fixed_categories: для постоянных расходов с категорией other подобрать статью ДДС из списка допустимых.
3. notes: короткие замечания финансиста по месяцам — что выглядит странно или рискованно (резкий рост расходов, падение рентабельности,
   клиенты, которые перестали платить, месяцы с убытком). Не больше 8, по делу, с цифрами из сводки. month — YYYY-MM или пусто.
summary — 2–3 предложения: общая картина года. Пиши по-русски, простыми словами."""

AI_CATEGORIES = ["salary", "taxes", "office", "subscriptions", "accounting", "it_infra", "marketing", "contractor", "travel", "lunch", "printing", "recruiting", "fund_development", "other"]


def ai_review(plan: Dict[str, Any], api_key: str, model: str) -> None:
    """Дополняет план предложениями ИИ. Ошибка ИИ не ломает импорт — план остаётся рабочим."""
    from app.core import event_ai as ai

    lines = [f"Год {plan['year']}. Клиенты (название | месяцев | сумма договоров | PM | уже сопоставлен с):"]
    for c in plan["clients"]:
        lines.append(f"- {c['name']} | {c['months']} | {fmt(c['total'])} | {c['pm'] or '—'} | {c['sub_project_of'] or '—'}")
    fixed: Dict[str, str] = {}
    for m in plan["months"]:
        for x in m["parsed"]["fixed"]:
            fixed.setdefault(x["name"].strip(), x.get("category") or "other")
    lines.append("\nПостоянные расходы (название | категория сейчас):")
    lines += [f"- {n} | {cat}" for n, cat in fixed.items()]
    lines.append(f"\nДопустимые категории: {', '.join(AI_CATEGORIES)}")
    lines.append("\nМесяцы (оборот | получено по файлу | не оплачено красным | расход | прибыль):")
    for m in plan["months"]:
        t = m["totals"]
        lines.append(f"- {m['month']}: {fmt(t['turnover'])} | {fmt(t['file_paid'])} | {fmt(t['unpaid_red'])} | {fmt(t['expense'])} | {fmt(t['profit'])}")
    lines.append("\nКрасные (неоплаченные) строки: " + "; ".join(
        f"{m['month']} {p['name']} {fmt(p['contract_sum'] or 0)}" for m in plan["months"] for p in m["parsed"]["projects"] if p["file_unpaid"]) or "нет")
    schema = ai._obj({
        "summary": ai._s("Общая картина года, 2–3 предложения"),
        "client_aliases": ai._arr(ai._obj({"name": ai._s("Название строки"), "same_as": ai._s("Клиент, к которому отнести"), "reason": ai._s("Почему")})),
        "fixed_categories": ai._arr(ai._obj({"name": ai._s("Название расхода"), "category": ai._s("Категория из списка")})),
        "notes": ai._arr(ai._obj({"month": ai._s("YYYY-MM или пусто"), "level": ai._s("info | warning | error"), "title": ai._s("Коротко"), "detail": ai._s("Пояснение с цифрами")})),
    })
    try:
        data, _tin, _tout, served = ai._call(api_key, model, AI_SYSTEM, "\n".join(lines), schema, "medium", "whiteway_import")
    except Exception as e:  # noqa: BLE001 — любой сбой ИИ не должен мешать импорту
        plan["ai"] = {"used": False, "model": model, "summary": None, "error": str(e)[:400]}
        return
    by_name = {wi.norm_name(c["name"]): c for c in plan["clients"]}
    aliases = []
    for a in data.get("client_aliases") or []:
        src, dst = by_name.get(wi.norm_name(a.get("name", ""))), by_name.get(wi.norm_name(a.get("same_as", "")))
        if src and dst and src is not dst and not src["sub_project_of"] and not src["existing"]:
            aliases.append({"key": src["key"], "name": src["name"], "same_as": dst["partner"], "reason": (a.get("reason") or "")[:300]})
    changed = []
    cats = {wi.norm_name(x.get("name", "")): x.get("category") for x in data.get("fixed_categories") or [] if x.get("category") in AI_CATEGORIES}
    for m in plan["months"]:
        for x in m["parsed"]["fixed"]:
            new = cats.get(wi.norm_name(x["name"]))
            if new and new != "other" and (x.get("category") or "other") == "other":
                x["category"] = new
                if x["name"] not in changed:
                    changed.append(x["name"])
    for n in (data.get("notes") or [])[:8]:
        month = n.get("month") if re.fullmatch(r"\d{4}-\d{2}", n.get("month") or "") else None
        plan["findings"].append({"level": n.get("level") if n.get("level") in ("info", "warning", "error") else "info", "month": month,
                                 "title": (n.get("title") or "")[:200], "detail": (n.get("detail") or "")[:600], "source": "ai"})
    plan["ai"] = {"used": True, "model": served, "summary": (data.get("summary") or "")[:1200], "error": None,
                  "aliases": aliases, "categories_set": changed}
    for a in aliases:
        plan["proposals"].append({
            "id": f"a:{a['key']}", "scope": "year", "kind": "alias", "title": f"ИИ: «{a['name']}» — это клиент «{a['same_as']}»",
            "detail": (a["reason"] or "Похоже на одного клиента.") + " Если принять — строки запишутся отдельным проектом у этого клиента, новый партнёр не создаётся.",
            "default": False, "decision": False, "amount": None, "count": None, "section": "Партнёры · Проекты", "locked": None,
        })

/** Типы раздела «Лист месяца» (режим WhiteWay). */

export type PayStatus = 'none' | 'unpaid' | 'partial' | 'paid'

export interface Fact { id: number; amount: number; paid_on: string; method: string; note: string | null; created_by: string | null }

export interface PayState {
  amount: number; paid: number; left: number; status: PayStatus; last_paid_on: string | null; facts: Fact[]
}

export interface CostColumn { key: string; label: string; flow_category: string; cost_category: string }

export interface ProjectRow {
  id: number; block: 'project'; name: string; note: string | null; source_row: number | null
  start_date: string | null; pm: string | null; contract_sum: number
  file_paid: number | null; file_unpaid: boolean
  income: PayState; costs: Record<string, PayState>; cost_total: number; profit: number
}

export interface ExpenseRow {
  id: number; block: 'fixed' | 'salary'; name: string; note: string | null; source_row: number | null
  amount: number; category: string | null; employee: string | null; pay: PayState
  dev_amount?: number | null
}

export interface SubscriptionRow {
  id: number; block: 'subscription'; name: string; note: string | null; amount: number | null; amount_usd: number | null
}

export interface Totals {
  turnover: number; received: number; receivable: number
  project_costs: number; fixed: number; salary: number; expense: number; expense_paid: number; expense_left: number
  profit: number; margin: number | null; cash_profit: number; subscriptions_usd: number
}

export interface Sheet {
  exists: true
  id: number; month: string; month_label: string; status: 'draft' | 'posted'; source: string; filename: string | null
  cost_columns: CostColumn[]
  created_by: string | null; created_at: string | null; posted_by: string | null; posted_at: string | null
  rows: { project: ProjectRow[]; fixed: ExpenseRow[]; salary: ExpenseRow[]; subscription: SubscriptionRow[] }
  totals: Totals
  checks: { label: string; file: number; system: number; ok: boolean; percent?: boolean }[]
  import_report: {
    sheet: string; filename: string; by: string; at: string
    counts: Record<string, number>; cost_columns: string[]; unpaid_in_file: string[]
  } | null
  marked?: number
  reverted?: number
  import_id?: number | null
}

export interface NoSheet { exists: false; month: string; month_label: string; prev_month: string | null }

export interface JournalRow {
  id: number; batch: number; row_id: number | null; row_name: string; block: string
  target: string; target_id: number; action: 'created' | 'linked' | 'updated'
  section: string; label: string; amount: number | null
  created_by: string | null; created_at: string | null; reverted: boolean
}

export interface Meta { categories: { slug: string; label: string }[]; months: { month: string; status: string }[]; can_money: boolean }

export const PAY: Record<PayStatus, { label: string; fg: string; bg: string; border: string }> = {
  none: { label: '—', fg: '#94a3b8', bg: 'transparent', border: 'transparent' },
  unpaid: { label: 'Не оплачено', fg: '#b91c1c', bg: '#fef0f0', border: '#ef4444' },
  partial: { label: 'Частично', fg: '#b45309', bg: '#fff3dc', border: '#f59e0b' },
  paid: { label: 'Оплачено', fg: '#1a6b3c', bg: '#e3f4ea', border: '#22a05a' },
}

export const METHODS: Record<string, string> = { transfer: 'Перечисление', cash: 'Наличные', card: 'Карта' }

export function shiftMonth(month: string, delta: number): string {
  const [y, m] = month.split('-').map(Number)
  const d = new Date(y, m - 1 + delta, 1)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}

export function currentMonth(): string {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}

export function today(): string {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

export function shortDate(iso?: string | null): string {
  if (!iso) return ''
  const [y, m, d] = iso.slice(0, 10).split('-')
  return `${d}.${m}.${y.slice(2)}`
}

export function parseMoney(raw: string): number | null {
  const s = raw.replace(/\s/g, '').replace(',', '.')
  if (!s) return null
  const n = Number(s)
  return Number.isFinite(n) ? n : NaN
}

// ---------- Импорт всей книги P&L ----------

export type ImportStatus = 'analyzing' | 'review' | 'applying' | 'applied' | 'reverting' | 'reverted' | 'rejected' | 'error'

export interface ImportBrief {
  id: number; filename: string | null; year: number | null; status: ImportStatus; stage: string | null; error: string | null
  model: string | null; created_by: string | null; created_at: string | null; applied_by: string | null; applied_at: string | null
}

export interface Proposal {
  id: string; scope: string; kind: string; title: string; detail: string; default: boolean; decision: boolean
  amount: number | null; count: number | null; section: string; locked: string | null
}

export interface Finding { level: 'info' | 'warning' | 'error'; month: string | null; title: string; detail: string; source: 'code' | 'ai' }

export interface PlanProject {
  name: string; pm: string; contract_sum: number | null; file_paid: number | null; file_unpaid: boolean; costs: Record<string, number>
}

export interface PlanMonth {
  month: string; label: string; tab: string; existing: string | null; future: boolean
  totals: { turnover: number; file_paid: number; unpaid_red: number; costs: number; fixed: number; salary: number; dev: number; expense: number; profit: number }
  declared: { turnover?: number; expense?: number; profit?: number; margin?: number }
  founders: Record<string, number>
  parsed: {
    projects: PlanProject[]
    fixed: { name: string; amount: number | null; dev_amount: number | null; category: string }[]
    salary: { name: string; employee: string; amount: number | null; note: string }[]
    cost_columns: CostColumn[]
  }
}

export interface PlanClient {
  key: string; name: string; months: number; first_month: string; last_month: string; total: number; pm: string
  pay_day: number | null; sub_project_of: string | null; partner: string; existing: boolean
}

export interface PlanMember { key: string; name: string; role: string; job: string; months: number; total: number; since: string | null; existing: string | null; create: boolean }

export interface ImportPlan {
  year: number; filename: string; months: PlanMonth[]; clients: PlanClient[]; team: PlanMember[]
  subscriptions: { key: string; name: string; amount_usd: number | null; yearly: boolean; source: string; existing: boolean }[]
  findings: Finding[]; proposals: Proposal[]; tabs_other: string[]
  ai: { used: boolean; model: string | null; summary: string | null; error: string | null; categories_set?: string[] }
}

export interface JournalTotal { section: string; action: string; count: number; amount: number }

export interface ImportResult {
  months: { month: string; label: string; sheet_id: number; status: string; income_marked: number }[]
  team_created: number; subscriptions_created: number; notes: string[]; reverted?: number
  journal: { by_month: Record<string, JournalTotal[]>; totals: JournalTotal[] }
}

export interface ImportDetail extends ImportBrief { plan: ImportPlan | null; result: ImportResult | null }

export const IMPORT_STATUS: Record<ImportStatus, { label: string; fg: string; bg: string }> = {
  analyzing: { label: 'Анализ…', fg: '#1f5fa8', bg: '#e8f1fb' },
  review: { label: 'Ждёт решения', fg: '#b45309', bg: '#fef3c7' },
  applying: { label: 'Записывается…', fg: '#1f5fa8', bg: '#e8f1fb' },
  applied: { label: 'Применено', fg: '#166534', bg: '#dcfce7' },
  reverting: { label: 'Откат…', fg: '#1f5fa8', bg: '#e8f1fb' },
  reverted: { label: 'Откачено', fg: '#475569', bg: '#f1f5f9' },
  rejected: { label: 'Отклонено', fg: '#475569', bg: '#f1f5f9' },
  error: { label: 'Ошибка', fg: '#b91c1c', bg: '#fee2e2' },
}

/** Общие типы и форматирование разделов режима Events: «Введение» и «Сметы и расходы». */

export type IssueLevel = 'error' | 'warning' | 'info'

export interface EventIssue {
  level: IssueLevel
  code: string
  text: string
  row?: number
  variant?: string
  source?: string
}

export interface IssueCounts { error: number; warning: number; info: number }

export interface ReportStep {
  title: string
  detail?: string
  link?: string
  link_label?: string
  level?: 'ok' | 'warning' | 'error'
}

export type PayStatus = 'unpaid' | 'partial' | 'paid' | 'free'

export interface LinePay {
  status: PayStatus
  paid_amount: number | null
  payee: string | null
  note: string | null
  updated_by: string | null
  updated_at: string | null
  /** true — статус поставлен вручную, false — посчитан из файла */
  manual: boolean
}

export interface PaySummary {
  unpaid: { count: number; amount: number }
  partial: { count: number; amount: number }
  paid: { count: number; amount: number }
  free: { count: number; amount: number }
  total: number
  paid_money: number
  left_money: number
}

export interface LineLog {
  id: number; document_id: number | null; filename: string | null; variant: string | null; row: number | null
  line_name: string | null; old_status: PayStatus | null; new_status: PayStatus | null; paid_amount: number | null
  payee: string | null; note: string | null; created_by: string | null; created_at: string | null
}

export interface EstimateLine {
  row: number; group: string; section: string; name: string; unit: string
  multipliers: number[]; unit_price: number; total: number; fact_total: number; comment: string
  pay?: LinePay
}

export interface ExpenseLine {
  row: number; contractor: string; subject: string; contract_no: string; contract_date: string
  sum_no_vat: number; sum_vat: number; paid: number; remaining: number; pay_method: string
  pay?: LinePay
  /** cash — наличные (в файлах помечаются «юсуф»), transfer — перечисление */
  pay_kind?: 'cash' | 'transfer' | ''
}

export interface EventDoc {
  id: number
  project_id: number | null
  project_name?: string | null
  kind: 'estimate' | 'expense_sheet' | 'other' | null
  kind_label: string
  filename: string
  /** review — ИИ разобрал, ждёт подтверждения (в систему ничего не добавлено); rejected — отклонён */
  status: 'processing' | 'review' | 'done' | 'rejected' | 'error'
  stage: string | null
  error: string | null
  model: string | null
  summary: string | null
  issue_counts: IssueCounts
  created_by: string | null
  created_at: string | null
  tokens_in: number | null
  tokens_out: number | null
  is_current?: boolean
  marked?: number
  report?: ReportStep[]
  proposal?: DraftProposal | null
  options?: DraftOptions
  system?: SystemLinks | null
  applied?: { partner_created?: number | null; payment_created?: number | null; project_created?: boolean; by?: string; at?: string } | null
  issues?: EventIssue[]
  data?: {
    variants: { name: string; lines: EstimateLine[] }[]
    expenses: ExpenseLine[]
  } | null
}

export const LEVEL_STYLE: Record<IssueLevel, { bg: string; fg: string; border: string; label: string; icon: string }> = {
  error: { bg: '#fef0f0', fg: '#b91c1c', border: '#f5c2c2', label: 'Ошибка', icon: '✕' },
  warning: { bg: '#fff7e6', fg: '#b45309', border: '#f5dfae', label: 'Проверить', icon: '!' },
  info: { bg: '#f1f5f9', fg: '#475569', border: '#e2e8f0', label: 'Заметка', icon: 'i' },
}

export function money(n?: number | null): string {
  if (n === null || n === undefined || Number.isNaN(n)) return '—'
  return Math.round(n).toLocaleString('ru-RU').replace(/,/g, ' ')
}

export function percent(n?: number | null): string {
  if (n === null || n === undefined || Number.isNaN(n)) return '—'
  return `${(n * 100).toFixed(1).replace('.', ',')}%`
}

export function dateTime(iso?: string | null): string {
  if (!iso) return '—'
  return new Date(iso).toLocaleString('ru-RU', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })
}

export function apiError(e: unknown, fallback: string): string {
  const d = (e as { response?: { data?: { detail?: unknown } } })?.response?.data?.detail
  return typeof d === 'string' ? d : fallback
}

/** Предложение ИИ «что добавить в систему» — пользователь правит и подтверждает. */
export interface DraftProposal {
  project: {
    mode: 'new' | 'existing'; id: number | null; name: string; client: string; brand: string; event_date: string
    manager: string; contract_no: string; contract_sum_vat: number | null; contract_sum_no_vat: number | null; main_variant: string | null
  }
  partner: { mode: 'new' | 'existing' | 'skip'; id: number | null; name: string }
  system: { mode: 'new' | 'skip' | 'linked'; payment_id: number | null; description: string; amount: number; vat: boolean }
  edited?: boolean
}

export interface DraftOptions {
  projects?: { id: number; name: string; client: string | null; event_date: string | null; partner_id: number | null; linked: boolean }[]
  partners: { id: number; name: string }[]
  variants?: { name: string; lines_subtotal: number; grand_total: number; vat: number; amount: number }[]
  suggest?: { amount: number; vat: boolean; variant: string | null }
}

export interface SystemLinks {
  project_id: number; project_name: string; client: string
  partner: { id: number; name: string } | null
  payment: { id: number; description: string; amount: number | null } | null
  suggest_partner: { id: number; name: string } | null
}

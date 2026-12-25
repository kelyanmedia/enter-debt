import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import Link from 'next/link'
import DatePicker from '@/components/DatePicker'
import { useRouter } from 'next/router'
import Layout from '@/components/Layout'
import { PageHeader, Card, Th, Td, Empty, formatMoneyNumber, BtnOutline, BtnPrimary, MoneyInput, Input, Field, Modal, ConfirmModal } from '@/components/ui'
import { useAuth } from '@/context/AuthContext'
import api from '@/lib/api'
import { canAccessFinanceSection } from '@/lib/roles'

interface ScheduleMonth {
  month_id: number
  month: string
  amount: string
  status: string
  due_date?: string | null
  paid_at?: string | null
  description?: string | null
}

type CostFieldApi = 'cost_design_uzs' | 'cost_dev_uzs' | 'cost_other_uzs' | 'cost_seo_uzs'

interface ProjectsCostFieldUiRow {
  field_key: CostFieldApi
  label: string
}

interface ProjectsCostUi {
  fields: ProjectsCostFieldUiRow[]
}

interface FounderIncomeSettings {
  default_percent: string
}

interface ProjectCostRow {
  payment_id: number
  partner_id: number
  partner_name: string
  project_name: string
  project_category?: string | null
  payment_type: string
  is_recurring_billing: boolean
  amount_basis: string
  contract_total?: string | null
  billing_unit_amount: string
  sum_paid_actual: string
  paid_percent?: string | null
  pm_name?: string | null
  project_start: string
  schedule_months: ScheduleMonth[]
  /** Итого: ручной ввод + из задач «Команда» */
  cost_design_uzs: string
  cost_dev_uzs: string
  cost_other_uzs: string
  cost_seo_uzs: string
  cost_design_manual_uzs?: string
  cost_dev_manual_uzs?: string
  cost_other_manual_uzs?: string
  cost_seo_manual_uzs?: string
  tasks_cost_design_uzs?: string
  tasks_cost_dev_uzs?: string
  tasks_cost_other_uzs?: string
  tasks_cost_seo_uzs?: string
  internal_cost_sum: string
  profit_actual: string
  /** % менеджера из «Комиссия», если строка привязана к этому payment_id */
  manager_commission_percent?: string | null
  manager_commission_reserved_uzs?: string | null
  profit_after_manager_uzs: string
  /** Эффективный % учредителей: индивидуальный или настройка компании. */
  founder_income_percent?: string
  /** null означает «по умолчанию компании». */
  founder_income_percent_override?: string | null
  /** Часть положительной чистой прибыли, доступная к выводу учредителям. */
  founder_income_uzs?: string
  lending_active_uzs?: string
  lending_items?: ProjectCostLendingItem[]
}

interface ProjectCostLendingItem {
  id: number
  lending_category: 'external' | 'internal'
  principal_uzs: string
  entity_name: string
  issued_on: string
}

const COST_MANUAL_FIELD: Record<CostFieldApi, keyof ProjectCostRow> = {
  cost_design_uzs: 'cost_design_manual_uzs',
  cost_dev_uzs: 'cost_dev_manual_uzs',
  cost_other_uzs: 'cost_other_manual_uzs',
  cost_seo_uzs: 'cost_seo_manual_uzs',
}

const COST_TASKS_FIELD: Record<CostFieldApi, keyof ProjectCostRow> = {
  cost_design_uzs: 'tasks_cost_design_uzs',
  cost_dev_uzs: 'tasks_cost_dev_uzs',
  cost_other_uzs: 'tasks_cost_other_uzs',
  cost_seo_uzs: 'tasks_cost_seo_uzs',
}

const DEFAULT_COST_FIELD_LABELS: Record<CostFieldApi, string> = {
  cost_design_uzs: 'Дизайн',
  cost_dev_uzs: 'Разраб.',
  cost_other_uzs: 'Прочее',
  cost_seo_uzs: 'SEO',
}

const COL_COUNT = 18

const footerMoneyTd: CSSProperties = {
  borderTop: '2px solid #94a3b8',
  whiteSpace: 'nowrap',
  fontSize: 12,
  fontVariantNumeric: 'tabular-nums',
  padding: '10px 12px',
  lineHeight: 1.2,
}

function todayYmd() {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function formatApiError(e: unknown): string {
  const err = e as { response?: { data?: { detail?: unknown } }; message?: string }
  const d = err.response?.data?.detail
  if (typeof d === 'string') return d
  if (Array.isArray(d)) return JSON.stringify(d)
  return err.message || 'Ошибка'
}

const MONTHS_RU = [
  'Янв.', 'Февр.', 'Март', 'Апр.', 'Май', 'Июнь',
  'Июль', 'Авг.', 'Сент.', 'Окт.', 'Нояб.', 'Дек.',
]

function ymLabel(ym: string) {
  const [y, m] = ym.split('-')
  const mi = parseInt(m, 10) - 1
  if (mi < 0 || mi > 11) return ym
  return `${MONTHS_RU[mi]} ${y}`
}

function currentYM() {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}

function shiftYM(ym: string, delta: number) {
  const [y, m] = ym.split('-').map(Number)
  const dt = new Date(y, m - 1 + delta, 1)
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}`
}

type PeriodPreset = 'this' | 'last' | 'all' | 'custom'

/** Раздел таблицы: услуги = всё, кроме хостинга/домена; хостинг отдельно. */
type ProjectsCostSegment = 'services' | 'hosting' | 'founder_income'

function formatStart(iso: string) {
  const d = new Date(iso.includes('T') ? iso : `${iso}T12:00:00`)
  return d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short', year: 'numeric' })
}

const CAT_BG: Record<string, string> = {
  smm: '#f3e8ff',
  target: '#fff7ed',
  personal_brand: '#ccfbf1',
  content: '#ffedd5',
  web: '#fff4e6',
  ppc: '#e8f4fc',
  seo: '#f3e8ff',
  mobile_app: '#ecfdf5',
  tech_support: '#f1f5f9',
  events: '#fce7f3',
  hosting_domain: '#fef3c7',
  influence: '#fce7f3',
  ugc: '#f3e8ff',
  media_pr: '#eff4ff',
  outdoor: '#fff8ee',
}

function categoryLabel(cat?: string | null) {
  if (!cat) return '—'
  const m: Record<string, string> = {
    smm: 'SMM',
    target: 'Таргет',
    personal_brand: 'Личный бренд',
    content: 'Контент',
    web: 'WEB',
    ppc: 'PPC',
    seo: 'SEO',
    mobile_app: 'App',
    tech_support: 'Поддержка',
    events: 'Ивенты',
    hosting_domain: 'Хостинг / домен',
    influence: 'Influence',
    ugc: 'UGC',
    media_pr: 'СМИ',
    outdoor: 'Наружная реклама',
  }
  return m[cat] || cat.toUpperCase()
}

function paymentTypeRu(t: string) {
  const m: Record<string, string> = {
    recurring: 'Рекуррент',
    regular: 'Рекуррент',
    one_time: 'Разовый',
    service_expiry: 'Сервис',
  }
  return m[t] || t
}

/** В колонке «Стоимость» всегда показываем только числовую сумму. */
function costDisplay(_isRec: boolean, billingUnit: string) {
  return formatMoneyNumber(Number(billingUnit))
}

function moneyCellString(v: string | undefined) {
  return String(Number(v) || 0)
}

function parseMoneyInput(v: string): number {
  const normalized = String(v || '').replace(/\s/g, '').replace(',', '.')
  const n = Number(normalized)
  return Number.isFinite(n) ? n : 0
}

function profitBasisAmount(row: ProjectCostRow): number {
  if (row.is_recurring_billing) return Number(row.sum_paid_actual) || 0
  return Number(row.billing_unit_amount) || 0
}

const breakdownBtnStyle: CSSProperties = {
  border: 'none',
  background: 'transparent',
  padding: '2px 0',
  margin: 0,
  font: 'inherit',
  fontSize: 12,
  cursor: 'pointer',
  color: '#334155',
  textDecoration: 'underline dotted',
  textUnderlineOffset: 3,
  maxWidth: 120,
  textAlign: 'left',
}

export default function FinanceProjectsCostPage() {
  const { user, loading } = useAuth()
  const router = useRouter()
  const [rows, setRows] = useState<ProjectCostRow[]>([])
  const [fetching, setFetching] = useState(false)
  const [periodPreset, setPeriodPreset] = useState<PeriodPreset>('this')
  const [customFrom, setCustomFrom] = useState(currentYM)
  const [customTo, setCustomTo] = useState(currentYM)
  const [expanded, setExpanded] = useState<Set<number>>(() => new Set())
  const [costEdit, setCostEdit] = useState<{ paymentId: number; field: CostFieldApi } | null>(null)
  const [costDraft, setCostDraft] = useState('')
  const [costSaving, setCostSaving] = useState(false)
  const costDraftRef = useRef('')
  const [profitEdit, setProfitEdit] = useState<number | null>(null)
  const [profitDraft, setProfitDraft] = useState('')
  const [profitSaving, setProfitSaving] = useState(false)
  const profitDraftRef = useRef('')
  const [segmentTab, setSegmentTab] = useState<ProjectsCostSegment>('services')
  const [founderDefaultPercent, setFounderDefaultPercent] = useState('0')
  const [founderSettingsOpen, setFounderSettingsOpen] = useState(false)
  const [founderDefaultDraft, setFounderDefaultDraft] = useState('0')
  const [founderSaving, setFounderSaving] = useState(false)
  const [founderPercentEdit, setFounderPercentEdit] = useState<number | null>(null)
  const [founderPercentDraft, setFounderPercentDraft] = useState('')
  const founderPercentDraftRef = useRef('')
  const [tableSearch, setTableSearch] = useState('')
  const [costFieldLabels, setCostFieldLabels] = useState<Record<CostFieldApi, string>>(DEFAULT_COST_FIELD_LABELS)
  const [labelEditField, setLabelEditField] = useState<CostFieldApi | null>(null)
  const [labelDraft, setLabelDraft] = useState('')
  const [labelSaving, setLabelSaving] = useState(false)
  const [confirmingScheduleKey, setConfirmingScheduleKey] = useState<string | null>(null)
  const [lendingModalRow, setLendingModalRow] = useState<ProjectCostRow | null>(null)
  const [lendingForm, setLendingForm] = useState({
    lending_category: 'internal' as 'external' | 'internal',
    principal_uzs: '',
    issued_on: todayYmd(),
    monthly_rate_percent: '5',
    record_type: 'interest_loan' as 'interest_loan' | 'interest_free',
    note: '',
  })
  const [lendingSaving, setLendingSaving] = useState(false)
  const [lendingDeleting, setLendingDeleting] = useState(false)
  const [lendingArchiveTarget, setLendingArchiveTarget] = useState<{ row: ProjectCostRow; items: ProjectCostLendingItem[]; summary: string } | null>(null)

  const canManageLending = user ? canAccessFinanceSection(user, 'lending') : false

  const canEditCostLabels =
    user?.role === 'admin' || user?.role === 'accountant' || user?.role === 'financier'

  useEffect(() => {
    if (!loading && user && !canAccessFinanceSection(user, 'projects_cost')) router.replace('/')
  }, [loading, user, router])

  const monthRange = useMemo(() => {
    if (periodPreset === 'all') return null
    const cur = currentYM()
    if (periodPreset === 'this') return { from: cur, to: cur }
    if (periodPreset === 'last') {
      const p = shiftYM(cur, -1)
      return { from: p, to: p }
    }
    const f = (customFrom || '').trim() || cur
    const t = (customTo || '').trim() || f
    return f <= t ? { from: f, to: t } : { from: t, to: f }
  }, [periodPreset, customFrom, customTo])

  const periodHint = useMemo(() => {
    if (periodPreset === 'all') return 'Весь период — все активные проекты.'
    if (periodPreset === 'this') return `Период: ${ymLabel(currentYM())} (текущий месяц).`
    if (periodPreset === 'last') return `Период: ${ymLabel(shiftYM(currentYM(), -1))} (прошлый месяц).`
    return `Период: ${ymLabel(monthRange!.from)} — ${ymLabel(monthRange!.to)}.`
  }, [periodPreset, monthRange])

  const load = useCallback(async () => {
    if (!user || !canAccessFinanceSection(user, 'projects_cost')) return
    setFetching(true)
    try {
      const params = new URLSearchParams()
      if (monthRange) {
        params.set('month_from', monthRange.from)
        params.set('month_to', monthRange.to)
      }
      const qs = params.toString()
      const url = qs ? `finance/projects-cost?${qs}` : 'finance/projects-cost'
      const r = await api.get<ProjectCostRow[]>(url)
      setRows(r.data || [])
    } catch {
      setRows([])
    } finally {
      setFetching(false)
    }
  }, [user, monthRange])

  useEffect(() => {
    void load()
  }, [load])

  const loadCostFieldUi = useCallback(async () => {
    try {
      const r = await api.get<ProjectsCostUi>('company-ui/projects-cost')
      const next = { ...DEFAULT_COST_FIELD_LABELS }
      for (const row of r.data.fields || []) {
        next[row.field_key] = row.label || DEFAULT_COST_FIELD_LABELS[row.field_key]
      }
      setCostFieldLabels(next)
    } catch {
      setCostFieldLabels(DEFAULT_COST_FIELD_LABELS)
    }
  }, [])

  const loadFounderIncomeSettings = useCallback(async () => {
    try {
      const r = await api.get<FounderIncomeSettings>('finance/projects-cost/founder-income-settings')
      const next = moneyCellString(r.data.default_percent)
      setFounderDefaultPercent(next)
      setFounderDefaultDraft(next)
    } catch {
      setFounderDefaultPercent('0')
    }
  }, [])

  useEffect(() => {
    if (!loading && user && canAccessFinanceSection(user, 'projects_cost')) {
      void loadCostFieldUi()
      void loadFounderIncomeSettings()
    }
  }, [loadCostFieldUi, loadFounderIncomeSettings, loading, user])

  const segmentRows = useMemo(() => {
    if (segmentTab === 'founder_income') return rows
    if (segmentTab === 'hosting') {
      return rows.filter((r) => r.project_category === 'hosting_domain')
    }
    return rows.filter((r) => r.project_category !== 'hosting_domain')
  }, [rows, segmentTab])

  const tableRows = useMemo(() => {
    const raw = tableSearch.trim().toLowerCase()
    if (!raw) return segmentRows
    const tokens = raw.split(/\s+/).filter(Boolean)
    return segmentRows.filter((r) => {
      const cat = categoryLabel(r.project_category)
      const hay = [
        r.partner_name,
        r.project_name,
        r.pm_name,
        r.project_category,
        cat,
        String(r.payment_id),
        String(r.partner_id),
      ]
        .map((x) => String(x || '').toLowerCase())
        .join(' ')
      return tokens.every((t) => hay.includes(t))
    })
  }, [segmentRows, tableSearch])

  const toggle = (id: number) => {
    setExpanded((prev) => {
      const n = new Set(prev)
      if (n.has(id)) n.delete(id)
      else n.add(id)
      return n
    })
  }

  const confirmScheduleMonth = useCallback(
    async (row: ProjectCostRow, m: ScheduleMonth) => {
      if (m.status === 'paid') return
      const mid = m.month_id
      if (mid == null || Number.isNaN(Number(mid))) {
        alert('Нет id периода графика — обновите страницу после обновления сервера.')
        return
      }
      if (
        !window.confirm(
          `Отметить «${ymLabel(m.month)}» как оплату прошла (${formatMoneyNumber(Number(m.amount))} UZS)? Учёт выручки и P&L обновятся по правилам оплаченных строк графика.`,
        )
      ) {
        return
      }
      const key = `${row.payment_id}-${mid}`
      setConfirmingScheduleKey(key)
      try {
        await api.post(`payments/${row.payment_id}/months/${mid}/confirm`, {
          received_payment_method: 'transfer',
        })
        await load()
      } catch (e) {
        alert(formatApiError(e))
      } finally {
        setConfirmingScheduleKey(null)
      }
    },
    [load],
  )

  const openLendingModal = useCallback((row: ProjectCostRow) => {
    setLendingModalRow(row)
    setLendingForm({
      lending_category: 'internal',
      principal_uzs: '',
      issued_on: todayYmd(),
      monthly_rate_percent: '5',
      record_type: 'interest_loan',
      note: '',
    })
  }, [])

  const closeLendingModal = useCallback(() => {
    if (lendingSaving) return
    setLendingModalRow(null)
  }, [lendingSaving])

  const saveLendingFromProject = useCallback(async () => {
    if (!lendingModalRow) return
    const principal = Number(lendingForm.principal_uzs.replace(/\s/g, '').replace(',', '.'))
    if (!Number.isFinite(principal) || principal <= 0) {
      alert('Укажите сумму кредитования')
      return
    }
    if (
      lendingForm.lending_category === 'external' &&
      lendingForm.record_type === 'interest_loan' &&
      !lendingForm.monthly_rate_percent.trim()
    ) {
      alert('Для внешнего кредита укажите % в месяц')
      return
    }
    setLendingSaving(true)
    try {
      await api.post('finance/lending', {
        entity_name: lendingModalRow.project_name || lendingModalRow.partner_name,
        payment_id: lendingModalRow.payment_id,
        lending_category: lendingForm.lending_category,
        record_type: lendingForm.lending_category === 'internal' ? 'interest_free' : lendingForm.record_type,
        issued_on: lendingForm.issued_on,
        principal_uzs: String(principal),
        monthly_rate_percent:
          lendingForm.lending_category === 'internal' || lendingForm.record_type === 'interest_free'
            ? null
            : lendingForm.monthly_rate_percent || '0',
        note: lendingForm.note.trim() || null,
      })
      setLendingModalRow(null)
      await load()
    } catch (e) {
      alert(formatApiError(e))
    } finally {
      setLendingSaving(false)
    }
  }, [lendingForm, lendingModalRow, load])

  const removeLendingFromProject = useCallback(
    (row: ProjectCostRow) => {
      const items = row.lending_items || []
      if (items.length === 0) return
      const summary = items
        .map((i) => `${i.lending_category === 'internal' ? 'Внутр.' : 'Внеш.'}: ${formatMoneyNumber(Number(i.principal_uzs))}`)
        .join(', ')
      setLendingArchiveTarget({ row, items, summary })
    },
    [],
  )

  const archiveLendingFromProject = useCallback(
    async () => {
      const target = lendingArchiveTarget
      if (!target) return
      setLendingDeleting(true)
      try {
        for (const item of target.items) {
          await api.delete(`finance/lending/${item.id}`)
        }
        await load()
      } catch (e) {
        alert(formatApiError(e))
      } finally {
        setLendingDeleting(false)
      }
    },
    [lendingArchiveTarget, load],
  )

  const cancelCostEdit = useCallback(() => {
    setCostEdit(null)
    setCostDraft('')
    costDraftRef.current = ''
  }, [])

  const startCostEdit = useCallback((row: ProjectCostRow, field: CostFieldApi) => {
    const manKey = COST_MANUAL_FIELD[field]
    const manualRaw = row[manKey]
    const v = moneyCellString(
      manualRaw !== undefined && manualRaw !== null ? String(manualRaw) : String(row[field] ?? '0'),
    )
    setCostEdit({ paymentId: row.payment_id, field })
    setCostDraft(v)
    costDraftRef.current = v
  }, [])

  const cancelProfitEdit = useCallback(() => {
    setProfitEdit(null)
    setProfitDraft('')
    profitDraftRef.current = ''
  }, [])

  const startProfitEdit = useCallback((row: ProjectCostRow) => {
    const v = moneyCellString(String(row.profit_actual ?? '0'))
    setProfitEdit(row.payment_id)
    setProfitDraft(v)
    profitDraftRef.current = v
  }, [])

  const commitProfitEdit = useCallback(
    async (row: ProjectCostRow) => {
      if (profitSaving) return
      setProfitSaving(true)
      try {
        const v = profitDraftRef.current.trim() || '0'
        const res = await api.put<ProjectCostRow>(`finance/projects-cost/${row.payment_id}/profit`, {
          profit_uzs: v,
        })
        setRows((prev) => prev.map((x) => (x.payment_id === row.payment_id ? res.data : x)))
        cancelProfitEdit()
      } catch (e) {
        alert(formatApiError(e))
      } finally {
        setProfitSaving(false)
      }
    },
    [profitSaving, cancelProfitEdit],
  )

  const startFounderPercentEdit = useCallback((row: ProjectCostRow) => {
    const value = moneyCellString(row.founder_income_percent ?? founderDefaultPercent)
    setFounderPercentEdit(row.payment_id)
    setFounderPercentDraft(value)
    founderPercentDraftRef.current = value
  }, [founderDefaultPercent])

  const cancelFounderPercentEdit = useCallback(() => {
    setFounderPercentEdit(null)
    setFounderPercentDraft('')
    founderPercentDraftRef.current = ''
  }, [])

  const commitFounderPercent = useCallback(async (row: ProjectCostRow) => {
    if (founderSaving) return
    const value = parseMoneyInput(founderPercentDraftRef.current)
    if (value < 0 || value > 100) {
      alert('Процент учредителей должен быть от 0 до 100')
      return
    }
    setFounderSaving(true)
    try {
      const res = await api.put<ProjectCostRow>(`finance/projects-cost/${row.payment_id}/founder-income-percent`, {
        percent: String(value),
      })
      setRows((prev) => prev.map((x) => (x.payment_id === row.payment_id ? res.data : x)))
      cancelFounderPercentEdit()
    } catch (e) {
      alert(formatApiError(e))
    } finally {
      setFounderSaving(false)
    }
  }, [cancelFounderPercentEdit, founderSaving])

  const resetFounderPercent = useCallback(async (row: ProjectCostRow) => {
    if (founderSaving) return
    setFounderSaving(true)
    try {
      const res = await api.put<ProjectCostRow>(`finance/projects-cost/${row.payment_id}/founder-income-percent`, {
        percent: null,
      })
      setRows((prev) => prev.map((x) => (x.payment_id === row.payment_id ? res.data : x)))
      cancelFounderPercentEdit()
    } catch (e) {
      alert(formatApiError(e))
    } finally {
      setFounderSaving(false)
    }
  }, [cancelFounderPercentEdit, founderSaving])

  const saveFounderSettings = useCallback(async () => {
    if (founderSaving) return
    const value = parseMoneyInput(founderDefaultDraft)
    if (value < 0 || value > 100) {
      alert('Процент по умолчанию должен быть от 0 до 100')
      return
    }
    setFounderSaving(true)
    try {
      const r = await api.put<FounderIncomeSettings>('finance/projects-cost/founder-income-settings', {
        default_percent: String(value),
      })
      const next = moneyCellString(r.data.default_percent)
      setFounderDefaultPercent(next)
      setFounderDefaultDraft(next)
      setFounderSettingsOpen(false)
      await load()
    } catch (e) {
      alert(formatApiError(e))
    } finally {
      setFounderSaving(false)
    }
  }, [founderDefaultDraft, founderSaving, load])

  const commitCostEdit = useCallback(
    async (row: ProjectCostRow, field: CostFieldApi) => {
      if (costSaving) return
      setCostSaving(true)
      try {
        const v = costDraftRef.current.trim() || '0'
        const body = {
          cost_design_uzs:
            field === 'cost_design_uzs'
              ? v
              : moneyCellString(
                  row.cost_design_manual_uzs !== undefined && row.cost_design_manual_uzs !== null
                    ? String(row.cost_design_manual_uzs)
                    : '0',
                ),
          cost_dev_uzs:
            field === 'cost_dev_uzs'
              ? v
              : moneyCellString(
                  row.cost_dev_manual_uzs !== undefined && row.cost_dev_manual_uzs !== null
                    ? String(row.cost_dev_manual_uzs)
                    : '0',
                ),
          cost_other_uzs:
            field === 'cost_other_uzs'
              ? v
              : moneyCellString(
                  row.cost_other_manual_uzs !== undefined && row.cost_other_manual_uzs !== null
                    ? String(row.cost_other_manual_uzs)
                    : '0',
                ),
          cost_seo_uzs:
            field === 'cost_seo_uzs'
              ? v
              : moneyCellString(
                  row.cost_seo_manual_uzs !== undefined && row.cost_seo_manual_uzs !== null
                    ? String(row.cost_seo_manual_uzs)
                    : '0',
                ),
        }
        const res = await api.put<ProjectCostRow>(
          `finance/projects-cost/${row.payment_id}/cost-breakdown`,
          body,
        )
        setRows((prev) => prev.map((x) => (x.payment_id === row.payment_id ? res.data : x)))
        cancelCostEdit()
      } catch {
        /* остаёмся в режиме редактирования */
      } finally {
        setCostSaving(false)
      }
    },
    [costSaving, cancelCostEdit],
  )

  const renderBreakdownCell = (row: ProjectCostRow, field: CostFieldApi) => {
    const open = costEdit?.paymentId === row.payment_id && costEdit.field === field
    const total = Number(row[field]) || 0
    const manual = Number(row[COST_MANUAL_FIELD[field]] ?? 0) || 0
    const fromTasks = Number(row[COST_TASKS_FIELD[field]] ?? 0) || 0
    const titleParts = [
      `Итого: ${formatMoneyNumber(total)}`,
      `в т.ч. ручной ввод: ${formatMoneyNumber(manual)}`,
    ]
    if (fromTasks > 0) titleParts.push(`из задач «Команда»: ${formatMoneyNumber(fromTasks)}`)
    const title = titleParts.join(' · ')
    if (open) {
      return (
        <MoneyInput
          value={costDraft}
          onChange={(v) => {
            setCostDraft(v)
            costDraftRef.current = v
          }}
          autoFocus
          disabled={costSaving}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              void commitCostEdit(row, field)
            }
            if (e.key === 'Escape') {
              e.preventDefault()
              cancelCostEdit()
            }
          }}
          onBlur={() => void commitCostEdit(row, field)}
          style={{ minWidth: 88, fontSize: 12, padding: '4px 6px' }}
        />
      )
    }
    return (
      <button
        type="button"
        disabled={costSaving}
        onClick={() => startCostEdit(row, field)}
        title={`${title}. Нажмите, чтобы изменить только ручную часть (без задач).`}
        style={{
          ...breakdownBtnStyle,
          cursor: costSaving ? 'wait' : 'pointer',
          opacity: total > 0 ? 1 : 0.75,
        }}
      >
        {total > 0 ? formatMoneyNumber(total) : '—'}
      </button>
    )
  }

  const renderLendingCell = (row: ProjectCostRow) => {
    const total = Number(row.lending_active_uzs) || 0
    const items = row.lending_items || []
    const hasLending = total > 0 && items.length > 0
    const title =
      items.length > 0
        ? items
            .map((i) => `${i.lending_category === 'internal' ? 'Внутр.' : 'Внеш.'}: ${formatMoneyNumber(Number(i.principal_uzs))}`)
            .join(' · ')
        : 'Кредитование по проекту (не в P&L)'
    const handleLendingAction = () => {
      if (!canManageLending || lendingDeleting) return
      if (hasLending) void removeLendingFromProject(row)
      else openLendingModal(row)
    }
    return (
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <button
          type="button"
          onClick={handleLendingAction}
          disabled={!canManageLending || lendingDeleting}
          title={
            hasLending
              ? `Перенести кредитование в архив: ${title}`
              : 'Добавить запись кредитования по проекту'
          }
          style={{
            fontSize: 12,
            fontWeight: total > 0 ? 700 : 500,
            color: total > 0 ? '#0369a1' : '#94a3b8',
            background: 'transparent',
            border: 'none',
            padding: 0,
            cursor: canManageLending && !lendingDeleting ? 'pointer' : 'default',
            fontFamily: 'inherit',
            textAlign: 'left',
          }}
        >
          {total > 0 ? formatMoneyNumber(total) : '—'}
        </button>
        {canManageLending ? (
          <button
            type="button"
            onClick={handleLendingAction}
            disabled={lendingDeleting}
            title={
              hasLending
                ? `Перенести кредитование в архив: ${title}`
                : 'Добавить запись кредитования по проекту'
            }
            style={{
              width: 22,
              height: 22,
              borderRadius: 6,
              border: hasLending ? '1px solid #fecaca' : '1px solid #bae6fd',
              background: hasLending ? '#fef2f2' : '#f0f9ff',
              color: hasLending ? '#b91c1c' : '#0369a1',
              fontSize: hasLending ? 18 : 16,
              lineHeight: 1,
              fontWeight: 700,
              cursor: lendingDeleting ? 'wait' : 'pointer',
              fontFamily: 'inherit',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              padding: 0,
              opacity: lendingDeleting ? 0.6 : 1,
            }}
          >
            {hasLending ? '×' : '+'}
          </button>
        ) : null}
      </div>
    )
  }

  const openLabelEdit = useCallback((field: CostFieldApi) => {
    setLabelEditField(field)
    setLabelDraft(costFieldLabels[field] || DEFAULT_COST_FIELD_LABELS[field])
  }, [costFieldLabels])

  const saveLabelEdit = useCallback(async () => {
    if (!labelEditField || labelSaving) return
    setLabelSaving(true)
    try {
      const nextLabel = labelDraft.trim() || DEFAULT_COST_FIELD_LABELS[labelEditField]
      const body: ProjectsCostUi = {
        fields: (Object.keys(DEFAULT_COST_FIELD_LABELS) as CostFieldApi[]).map((field_key) => ({
          field_key,
          label: field_key === labelEditField ? nextLabel : costFieldLabels[field_key] || DEFAULT_COST_FIELD_LABELS[field_key],
        })),
      }
      const r = await api.put<ProjectsCostUi>('company-ui/projects-cost', body)
      const next = { ...DEFAULT_COST_FIELD_LABELS }
      for (const row of r.data.fields || []) next[row.field_key] = row.label || DEFAULT_COST_FIELD_LABELS[row.field_key]
      setCostFieldLabels(next)
      setLabelEditField(null)
      setLabelDraft('')
    } finally {
      setLabelSaving(false)
    }
  }, [costFieldLabels, labelDraft, labelEditField, labelSaving])

  const renderCostHeader = useCallback((field: CostFieldApi) => {
    const label = costFieldLabels[field] || DEFAULT_COST_FIELD_LABELS[field]
    return (
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
        <span>{label}</span>
        {canEditCostLabels ? (
          <button
            type="button"
            onClick={() => openLabelEdit(field)}
            title="Изменить подпись колонки для текущей компании"
            style={{
              border: 'none',
              background: 'transparent',
              padding: 0,
              margin: 0,
              cursor: 'pointer',
              color: '#64748b',
              fontSize: 12,
              lineHeight: 1,
              fontFamily: 'inherit',
            }}
          >
            ✎
          </button>
        ) : null}
      </div>
    )
  }, [canEditCostLabels, costFieldLabels, openLabelEdit])

  const totals = useMemo(() => {
    let cost = 0
    let internal = 0
    let profit = 0
    let paid = 0
    let design = 0
    let dev = 0
    let other = 0
    let seo = 0
    let lending = 0
    let founderIncome = 0
    for (const r of tableRows) {
      cost += Number(r.billing_unit_amount) || 0
      internal += Number(r.internal_cost_sum) || 0
      profit += Number(r.profit_after_manager_uzs ?? r.profit_actual) || 0
      paid += Number(r.sum_paid_actual) || 0
      design += Number(r.cost_design_uzs) || 0
      dev += Number(r.cost_dev_uzs) || 0
      other += Number(r.cost_other_uzs) || 0
      seo += Number(r.cost_seo_uzs) || 0
      lending += Number(r.lending_active_uzs) || 0
      founderIncome += Number(r.founder_income_uzs) || 0
    }
    return { cost, internal, profit, paid, design, dev, other, seo, lending, founderIncome }
  }, [tableRows])

  if (loading || !user || !canAccessFinanceSection(user, 'projects_cost')) return null

  return (
    <Layout>
      <PageHeader
        title="Projects Cost"
        subtitle="Проекты из «Проекты» и график оплат. Можно ввести маржу в колонке «Прибыль» — тогда «Себест.» и первая статья расходника (дизайн) посчитаются как стоимость минус маржа. Либо вручную правьте статьи себестоимости в «Показать всё». Для разового договора база — сумма договора; для рекуррента — оплаты по графику. Из маржи вычитается резерв % менеджера из «Комиссия», если строка привязана. Режим Founder Income считает доступные дивиденды из зафиксированной чистой прибыли проекта."
      />
      <div style={{ padding: '22px 24px', display: 'flex', flexDirection: 'column', gap: 14, minHeight: 0 }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10 }}>
          <Link href="/payments" style={{ fontSize: 13, fontWeight: 600, color: '#1a6b3c' }}>
            Открыть проекты →
          </Link>
          <BtnOutline type="button" onClick={() => void load()} style={{ fontSize: 12, padding: '6px 12px' }}>
            Обновить
          </BtnOutline>
          <span style={{ width: 1, height: 20, background: '#e2e8f0', margin: '0 4px' }} aria-hidden />
          <span style={{ fontSize: 11, fontWeight: 700, color: '#64748b', marginRight: 2 }}>РАЗДЕЛ</span>
          {(['services', 'hosting', 'founder_income'] as const).map((key) => {
            const labels: Record<typeof key, string> = {
              services: 'Услуги',
              hosting: 'Хостинг / домен',
              founder_income: 'Founder Income',
            }
            const active = segmentTab === key
            return (
              <BtnOutline
                key={key}
                type="button"
                onClick={() => {
                  setSegmentTab(key)
                  setTableSearch('')
                }}
                style={{
                  fontSize: 12,
                  padding: '6px 12px',
                  ...(active
                    ? { background: '#1a6b3c', color: '#fff', borderColor: '#1a6b3c' }
                    : {}),
                }}
              >
                {labels[key]}
              </BtnOutline>
            )
          })}
          {segmentTab === 'founder_income' && (
            <BtnOutline
              type="button"
              onClick={() => {
                setFounderDefaultDraft(founderDefaultPercent)
                setFounderSettingsOpen(true)
              }}
              style={{ fontSize: 12, padding: '6px 12px' }}
            >
              Настройки режима · {formatMoneyNumber(Number(founderDefaultPercent))} %
            </BtnOutline>
          )}
          {fetching && <span style={{ fontSize: 12, color: '#94a3b8' }}>Загрузка…</span>}
        </div>
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            gap: 8,
            padding: '10px 12px',
            background: '#f8fafc',
            borderRadius: 10,
            border: '1px solid #e8e9ef',
          }}
        >
          <span style={{ fontSize: 11, fontWeight: 700, color: '#64748b', marginRight: 4 }}>ПЕРИОД</span>
          {(['this', 'last', 'all', 'custom'] as const).map((key) => {
            const labels: Record<typeof key, string> = {
              this: 'Этот месяц',
              last: 'Прошлый месяц',
              all: 'Весь период',
              custom: 'Настройка дат',
            }
            const active = periodPreset === key
            return (
              <BtnOutline
                key={key}
                type="button"
                onClick={() => {
                  setPeriodPreset(key)
                  if (key === 'custom') {
                    const c = currentYM()
                    setCustomFrom((f) => f || c)
                    setCustomTo((t) => t || c)
                  }
                }}
                style={{
                  fontSize: 12,
                  padding: '6px 12px',
                  ...(active
                    ? { background: '#1a6b3c', color: '#fff', borderColor: '#1a6b3c' }
                    : {}),
                }}
              >
                {labels[key]}
              </BtnOutline>
            )
          })}
          {periodPreset === 'custom' && (
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-end', gap: 12, width: '100%', marginTop: 4 }}>
              <Field label="С месяца">
                <Input type="month" value={customFrom} onChange={(e) => setCustomFrom(e.target.value)} style={{ maxWidth: 160 }} />
              </Field>
              <Field label="По месяц">
                <Input type="month" value={customTo} onChange={(e) => setCustomTo(e.target.value)} style={{ maxWidth: 160 }} />
              </Field>
            </div>
          )}
        </div>
        <div style={{ fontSize: 12, color: '#64748b', lineHeight: 1.45 }}>{periodHint}</div>

        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            gap: 10,
            padding: '10px 12px',
            background: '#f8fafc',
            borderRadius: 10,
            border: '1px solid #e8e9ef',
          }}
        >
          <span style={{ fontSize: 11, fontWeight: 700, color: '#64748b' }}>ПОИСК</span>
          <Input
            value={tableSearch}
            onChange={(e) => setTableSearch(e.target.value)}
            placeholder="Партнёр, проект, категория, ПМ, id…"
            autoComplete="off"
            style={{ flex: '1 1 220px', maxWidth: 400, minWidth: 160 }}
          />
          {tableSearch.trim() !== '' && (
            <button
              type="button"
              onClick={() => setTableSearch('')}
              style={{
                fontSize: 12,
                fontWeight: 600,
                color: '#64748b',
                background: '#fff',
                border: '1px solid #e2e8f0',
                borderRadius: 8,
                padding: '6px 10px',
                cursor: 'pointer',
                fontFamily: 'inherit',
              }}
            >
              Сбросить
            </button>
          )}
        </div>

        <Card style={{ padding: 0, overflow: 'hidden', display: 'flex', flexDirection: 'column', minHeight: 0 }}>
          {rows.length === 0 && !fetching ? (
            <div style={{ padding: 40 }}>
              <Empty
                text={
                  periodPreset === 'all'
                    ? 'Нет активных проектов. Добавьте их в разделе «Проекты».'
                    : 'В выбранном периоде нет проектов, у которых работа пересекает эти месяцы (см. дедлайн и график). Выберите другой период или «Весь период».'
                }
              />
            </div>
          ) : rows.length > 0 && !fetching && segmentRows.length === 0 ? (
            <div style={{ padding: 40 }}>
              <Empty
                text={
                  segmentTab === 'services'
                    ? 'В разделе «Услуги» нет строк: все проекты в периоде относятся к «Хостинг/домен». Переключитесь на соответствующий раздел.'
                    : segmentTab === 'hosting'
                      ? 'В разделе «Хостинг/домен» нет проектов за выбранный период. Переключитесь на «Услуги» или смените период.'
                      : 'Нет проектов для расчёта Founder Income за выбранный период.'
                }
              />
            </div>
          ) : rows.length > 0 && !fetching && tableRows.length === 0 ? (
            <div style={{ padding: 40 }}>
              <Empty text="Ничего не найдено по поиску. Измените запрос или нажмите «Сбросить»." />
            </div>
          ) : segmentTab === 'founder_income' ? (
            <div
              role="region"
              aria-label="Founder Income по проектам"
              tabIndex={0}
              style={{ maxHeight: 'min(72vh, calc(100vh - 200px))', overflow: 'auto', paddingBottom: 52, outline: 'none' }}
            >
              <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 920 }}>
                <thead style={{ position: 'sticky', top: 0, zIndex: 3, boxShadow: '0 1px 0 #e2e8f0' }}>
                  <tr style={{ background: '#f8fafc' }}>
                    <Th style={{ width: 36 }}>№</Th>
                    <Th>Проект</Th>
                    <Th>Партнёр</Th>
                    <Th>Категория</Th>
                    <Th style={{ minWidth: 130 }} title="Зафиксированная прибыль после резерва комиссии ПМ">Чистая прибыль</Th>
                    <Th style={{ minWidth: 150 }} title="Нажмите, чтобы задать индивидуальный процент для проекта">% учредителей</Th>
                    <Th style={{ minWidth: 180 }} title="Чистая прибыль × процент учредителей">К выводу учредителям</Th>
                  </tr>
                </thead>
                <tbody>
                  {tableRows.map((r, idx) => {
                    const cat = r.project_category || ''
                    const editing = founderPercentEdit === r.payment_id
                    const overridden = r.founder_income_percent_override != null && r.founder_income_percent_override !== ''
                    return (
                      <tr key={r.payment_id} style={{ borderBottom: '1px solid #eef2f7', background: CAT_BG[cat] || '#fff' }}>
                        <Td style={{ fontWeight: 600 }}>{idx + 1}</Td>
                        <Td style={{ fontWeight: 600, maxWidth: 260 }}>
                          <Link href="/payments" style={{ color: '#1a1d23', textDecoration: 'none' }} title="Открыть проект">
                            {r.project_name || '—'}
                          </Link>
                        </Td>
                        <Td style={{ color: '#475569', fontSize: 13 }}>{r.partner_name}</Td>
                        <Td>
                          <span style={{ fontWeight: 700, fontSize: 12 }}>{categoryLabel(cat)}</span>
                          <div style={{ fontSize: 10, color: '#64748b', marginTop: 2 }}>{paymentTypeRu(r.payment_type)}</div>
                        </Td>
                        <Td style={{ fontWeight: 700, color: '#1e3a5f', whiteSpace: 'nowrap' }}>
                          {formatMoneyNumber(Number(r.profit_after_manager_uzs ?? r.profit_actual))}
                        </Td>
                        <Td style={{ verticalAlign: 'middle', minWidth: 150 }}>
                          {editing ? (
                            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                              <MoneyInput
                                value={founderPercentDraft}
                                onChange={(v) => {
                                  setFounderPercentDraft(v)
                                  founderPercentDraftRef.current = v
                                }}
                                autoFocus
                                disabled={founderSaving}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') {
                                    e.preventDefault()
                                    void commitFounderPercent(r)
                                  }
                                  if (e.key === 'Escape') {
                                    e.preventDefault()
                                    cancelFounderPercentEdit()
                                  }
                                }}
                                style={{ width: 74, minWidth: 74, fontSize: 12, padding: '4px 6px' }}
                              />
                              <span style={{ color: '#64748b', fontSize: 12 }}>%</span>
                              <button type="button" onClick={() => void commitFounderPercent(r)} disabled={founderSaving} style={{ border: 'none', background: '#1a6b3c', color: '#fff', borderRadius: 6, padding: '5px 7px', cursor: 'pointer', fontWeight: 700 }} title="Сохранить">✓</button>
                              <button type="button" onClick={cancelFounderPercentEdit} disabled={founderSaving} style={{ border: 'none', background: '#eef2f7', color: '#64748b', borderRadius: 6, padding: '5px 7px', cursor: 'pointer' }} title="Отмена">✕</button>
                            </div>
                          ) : (
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                              <button
                                type="button"
                                onClick={() => startFounderPercentEdit(r)}
                                disabled={founderSaving}
                                style={{ border: 'none', background: 'transparent', padding: 0, color: '#1e3a5f', fontWeight: 700, cursor: founderSaving ? 'wait' : 'pointer', textDecoration: 'underline dotted', textUnderlineOffset: 3 }}
                                title="Изменить процент учредителей для этого проекта"
                              >
                                {formatMoneyNumber(Number(r.founder_income_percent ?? founderDefaultPercent))} %
                              </button>
                              {overridden ? (
                                <button type="button" onClick={() => void resetFounderPercent(r)} disabled={founderSaving} style={{ border: 'none', background: '#fff', borderRadius: 6, padding: '3px 6px', color: '#64748b', cursor: 'pointer', fontSize: 11 }} title={`Вернуть общий процент ${formatMoneyNumber(Number(founderDefaultPercent))} %`}>
                                  По умолчанию
                                </button>
                              ) : (
                                <span style={{ fontSize: 10, color: '#64748b' }}>общий</span>
                              )}
                            </div>
                          )}
                        </Td>
                        <Td style={{ fontWeight: 800, color: '#166534', whiteSpace: 'nowrap' }}>
                          {formatMoneyNumber(Number(r.founder_income_uzs))}
                        </Td>
                      </tr>
                    )
                  })}
                </tbody>
                <tfoot style={{ position: 'sticky', bottom: 0, zIndex: 2 }}>
                  <tr style={{ background: '#e2e8f0', fontWeight: 700, boxShadow: '0 -1px 0 #cbd5e1' }}>
                    <Td colSpan={4} style={{ ...footerMoneyTd, color: '#334155' }}>Итого{tableSearch.trim() ? ' (по фильтру)' : ''}</Td>
                    <Td style={{ ...footerMoneyTd, color: '#1e3a5f' }}>{formatMoneyNumber(totals.profit)}</Td>
                    <Td style={{ borderTop: '2px solid #94a3b8', color: '#64748b', padding: '10px 12px' }}>—</Td>
                    <Td style={{ ...footerMoneyTd, color: '#166534' }}>{formatMoneyNumber(totals.founderIncome)}</Td>
                  </tr>
                </tfoot>
              </table>
            </div>
          ) : (
            <div
              role="region"
              aria-label="Таблица Projects Cost"
              tabIndex={0}
              onWheel={(e) => e.stopPropagation()}
              onKeyDown={(e) => {
                const el = e.currentTarget
                const step = 48
                if (e.key === 'ArrowDown' || e.key === 'PageDown') {
                  el.scrollTop += e.key === 'PageDown' ? el.clientHeight * 0.9 : step
                  e.preventDefault()
                }
                if (e.key === 'ArrowUp' || e.key === 'PageUp') {
                  el.scrollTop -= e.key === 'PageUp' ? el.clientHeight * 0.9 : step
                  e.preventDefault()
                }
              }}
              style={{
                maxHeight: 'min(72vh, calc(100vh - 200px))',
                overflow: 'auto',
                overflowX: 'auto',
                overflowY: 'auto',
                overscrollBehavior: 'contain',
                WebkitOverflowScrolling: 'touch',
                outline: 'none',
                /* место под «липкую» строку итогов — последняя строка tbody не перекрывается tfoot */
                paddingBottom: 52,
              }}
            >
              <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 1280 }}>
                <thead style={{ position: 'sticky', top: 0, zIndex: 3, boxShadow: '0 1px 0 #e2e8f0' }}>
                  <tr style={{ background: '#f8fafc' }}>
                    <Th style={{ width: 36 }}>№</Th>
                    <Th>Проект</Th>
                    <Th>Партнёр</Th>
                    <Th>Категория</Th>
                    <Th style={{ minWidth: 108 }}>Стоимость</Th>
                    <Th style={{ minWidth: 108 }}>Себест.</Th>
                    <Th style={{ minWidth: 108 }} title="Разовый договор: стоимость договора − себестоимость; рекуррент: оплата факт − себестоимость. Далее − резерв % менеджера из «Комиссия»">Прибыль</Th>
                    <Th style={{ minWidth: 118 }}>Оплата факт</Th>
                    <Th>Оплата %</Th>
                    <Th title="% менеджера из учёта комиссий (при привязке к проекту)">% комиссии</Th>
                    <Th title="Итого по статье: ручной ввод в таблице + суммы из задач «Команда», привязанных к проекту">
                      {renderCostHeader('cost_design_uzs')}
                    </Th>
                    <Th title="Итого по статье: ручной ввод в таблице + суммы из задач «Команда», привязанных к проекту">
                      {renderCostHeader('cost_dev_uzs')}
                    </Th>
                    <Th title="Итого по статье: ручной ввод в таблице + суммы из задач «Команда», привязанных к проекту">
                      {renderCostHeader('cost_other_uzs')}
                    </Th>
                    <Th title="Итого по статье: ручной ввод в таблице + суммы из задач «Команда», привязанных к проекту">
                      {renderCostHeader('cost_seo_uzs')}
                    </Th>
                    <Th title="Активное кредитование по проекту (не в P&L). Снимается при оплате клиента.">
                      Кредитование
                    </Th>
                    <Th>Начало</Th>
                    <Th style={{ minWidth: 120 }}>График</Th>
                    <Th>ПМ</Th>
                  </tr>
                </thead>
                <tbody>
                  {tableRows.map((r, idx) => {
                    const cat = r.project_category || ''
                    const bg = CAT_BG[cat] || '#fff'
                    const isRec = r.is_recurring_billing
                    const pct =
                      r.paid_percent != null && r.paid_percent !== ''
                        ? `${formatMoneyNumber(Number(r.paid_percent))} %`
                        : '—'
                    const open = expanded.has(r.payment_id)
                    const basisAmount = profitBasisAmount(r)
                    const editingProfit = profitEdit === r.payment_id
                    const previewInternal = editingProfit
                      ? Math.max(0, basisAmount - parseMoneyInput(profitDraft))
                      : Number(r.internal_cost_sum) || 0
                    const previewDesign = editingProfit
                      ? Math.max(
                          0,
                          previewInternal -
                            (Number(r.tasks_cost_design_uzs) || 0) -
                            (Number(r.tasks_cost_dev_uzs) || 0) -
                            (Number(r.tasks_cost_other_uzs) || 0) -
                            (Number(r.tasks_cost_seo_uzs) || 0),
                        )
                      : Number(r.cost_design_uzs) || 0
                    return (
                      <Fragment key={r.payment_id}>
                        <tr
                          style={{
                            borderBottom: '1px solid #eef2f7',
                            background: bg,
                          }}
                        >
                          <Td style={{ fontWeight: 600 }}>{idx + 1}</Td>
                          <Td style={{ fontWeight: 600, maxWidth: 200 }}>
                            <Link href="/payments" style={{ color: '#1a1d23', textDecoration: 'none' }} title="Редактировать в «Проекты»">
                              {r.project_name || '—'}
                            </Link>
                          </Td>
                          <Td style={{ color: '#475569', fontSize: 13 }}>{r.partner_name}</Td>
                          <Td>
                            <span style={{ fontWeight: 700, fontSize: 12 }}>{categoryLabel(cat)}</span>
                            <div style={{ fontSize: 10, color: '#64748b', marginTop: 2 }}>{paymentTypeRu(r.payment_type)}</div>
                          </Td>
                          <Td style={{ fontWeight: 600, fontSize: 13, whiteSpace: 'nowrap' }}>{costDisplay(isRec, r.billing_unit_amount)}</Td>
                          <Td style={{ fontSize: 13, fontWeight: 600, color: '#334155', whiteSpace: 'nowrap' }}>
                            {formatMoneyNumber(previewInternal)}
                          </Td>
                          <Td style={{ fontWeight: 700, color: '#1e3a5f', whiteSpace: 'nowrap', lineHeight: 1.35 }}>
                            {profitEdit === r.payment_id ? (
                              <MoneyInput
                                value={profitDraft}
                                onChange={(v) => {
                                  setProfitDraft(v)
                                  profitDraftRef.current = v
                                }}
                                autoFocus
                                disabled={profitSaving}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') {
                                    e.preventDefault()
                                    void commitProfitEdit(r)
                                  }
                                  if (e.key === 'Escape') {
                                    e.preventDefault()
                                    cancelProfitEdit()
                                  }
                                }}
                                onBlur={() => void commitProfitEdit(r)}
                                style={{ minWidth: 110, fontSize: 12, padding: '4px 6px' }}
                              />
                            ) : (
                              <div
                                title={
                                  Number(r.manager_commission_reserved_uzs) > 0
                                    ? `Маржа: ${formatMoneyNumber(Number(r.profit_actual))}, резерв под комиссию: ${formatMoneyNumber(Number(r.manager_commission_reserved_uzs))}. Нажмите, чтобы изменить маржу — себестоимость пересчитается автоматически.`
                                    : 'Нажмите, чтобы ввести маржу: себестоимость = стоимость − маржа'
                                }
                              >
                                <button
                                  type="button"
                                  disabled={profitSaving || costSaving}
                                  onClick={() => startProfitEdit(r)}
                                  style={{
                                    border: 'none',
                                    background: 'transparent',
                                    padding: 0,
                                    margin: 0,
                                    font: 'inherit',
                                    fontWeight: 700,
                                    color: '#1e3a5f',
                                    cursor: profitSaving ? 'wait' : 'pointer',
                                    textAlign: 'left',
                                    textDecoration: 'underline dotted',
                                    textUnderlineOffset: 3,
                                  }}
                                >
                                  {formatMoneyNumber(Number(r.profit_after_manager_uzs ?? r.profit_actual))}
                                </button>
                                {Number(r.manager_commission_reserved_uzs) > 0 && (
                                  <div style={{ fontSize: 10, color: '#64748b', fontWeight: 500 }}>
                                    маржа {formatMoneyNumber(Number(r.profit_actual))}
                                  </div>
                                )}
                              </div>
                            )}
                          </Td>
                          <Td style={{ fontWeight: 700, color: '#166534', whiteSpace: 'nowrap' }}>
                            {formatMoneyNumber(Number(r.sum_paid_actual))}
                          </Td>
                          <Td style={{ fontSize: 13 }}>{isRec ? <span style={{ color: '#94a3b8' }}>n/a</span> : pct}</Td>
                          <Td style={{ fontSize: 13, textAlign: 'center', whiteSpace: 'nowrap', fontWeight: 700, color: '#2563eb' }}>
                            {r.manager_commission_percent != null && r.manager_commission_percent !== ''
                              ? `${formatMoneyNumber(Number(r.manager_commission_percent))} %`
                              : '—'}
                          </Td>
                          {open ? (
                            <>
                              <Td style={{ fontSize: 12, verticalAlign: 'middle' }}>
                                {editingProfit ? formatMoneyNumber(previewDesign) : renderBreakdownCell(r, 'cost_design_uzs')}
                              </Td>
                              <Td style={{ fontSize: 12, verticalAlign: 'middle' }}>{renderBreakdownCell(r, 'cost_dev_uzs')}</Td>
                              <Td style={{ fontSize: 12, verticalAlign: 'middle' }}>{renderBreakdownCell(r, 'cost_other_uzs')}</Td>
                              <Td style={{ fontSize: 12, verticalAlign: 'middle' }}>{renderBreakdownCell(r, 'cost_seo_uzs')}</Td>
                              <Td style={{ fontSize: 12, verticalAlign: 'middle', whiteSpace: 'nowrap' }}>
                                {renderLendingCell(r)}
                              </Td>
                            </>
                          ) : (
                            <>
                              <Td colSpan={4} style={{ verticalAlign: 'middle', padding: '8px 10px' }}>
                                <div style={{ display: 'flex', alignItems: 'center', gap: 10, whiteSpace: 'nowrap' }}>
                                  <span
                                    title="Итого по скрытым статьям: дизайн + разработка + прочее + SEO"
                                    style={{ fontSize: 13, fontWeight: 700, color: '#334155' }}
                                  >
                                    {formatMoneyNumber(previewInternal)}
                                  </span>
                                  <button
                                    type="button"
                                    onClick={() => toggle(r.payment_id)}
                                    title="Открыть статьи себестоимости (4 кликабельные суммы) и порядок оплат по месяцам"
                                    style={{
                                      fontSize: 11,
                                      fontWeight: 600,
                                      color: '#1a6b3c',
                                      background: '#fff',
                                      border: '1px solid #c3e6d0',
                                      borderRadius: 6,
                                      padding: '5px 10px',
                                      cursor: 'pointer',
                                      fontFamily: 'inherit',
                                      display: 'inline-flex',
                                      alignItems: 'center',
                                      gap: 6,
                                    }}
                                  >
                                    Показать всё
                                    <span style={{ fontWeight: 500, color: '#64748b' }}>({r.schedule_months.length})</span>
                                  </button>
                                </div>
                              </Td>
                              <Td style={{ fontSize: 12, verticalAlign: 'middle', whiteSpace: 'nowrap' }}>
                                {renderLendingCell(r)}
                              </Td>
                            </>
                          )}
                          <Td style={{ fontSize: 13 }}>{formatStart(r.project_start)}</Td>
                          <Td>
                            {open ? (
                              <button
                                type="button"
                                onClick={() => toggle(r.payment_id)}
                                style={{
                                  fontSize: 11,
                                  fontWeight: 600,
                                  color: '#1a6b3c',
                                  background: '#fff',
                                  border: '1px solid #c3e6d0',
                                  borderRadius: 6,
                                  padding: '4px 8px',
                                  cursor: 'pointer',
                                  fontFamily: 'inherit',
                                }}
                              >
                                Скрыть ({r.schedule_months.length})
                              </button>
                            ) : (
                              <span style={{ fontSize: 12, color: '#94a3b8' }}>—</span>
                            )}
                          </Td>
                          <Td style={{ fontSize: 13 }}>{r.pm_name?.trim() || '—'}</Td>
                        </tr>
                        {open && r.schedule_months.length > 0 && (
                          <tr style={{ background: '#fafbfc' }}>
                            <Td colSpan={COL_COUNT} style={{ padding: '10px 16px 14px', verticalAlign: 'top' }}>
                              <div style={{ fontSize: 11, fontWeight: 700, color: '#64748b', marginBottom: 8 }}>
                                Порядок оплат по месяцам (как в графике проекта)
                              </div>
                              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                                {r.schedule_months.map((m) => {
                                  const ck = `${r.payment_id}-${m.month_id}`
                                  const busy = confirmingScheduleKey === ck
                                  const isPaid = m.status === 'paid'
                                  const chip = (
                                    <>
                                      <strong>{ymLabel(m.month)}</strong>
                                      {' · '}
                                      {formatMoneyNumber(Number(m.amount))}
                                      {isPaid ? ' ✓' : ' · ожидается'}
                                    </>
                                  )
                                  if (isPaid) {
                                    return (
                                      <div
                                        key={ck}
                                        style={{
                                          padding: '6px 10px',
                                          borderRadius: 8,
                                          fontSize: 12,
                                          border: '1px solid #bbf7d0',
                                          background: '#ecfdf5',
                                          color: '#166534',
                                        }}
                                        title={m.description?.trim() || undefined}
                                      >
                                        {chip}
                                      </div>
                                    )
                                  }
                                  return (
                                    <button
                                      key={ck}
                                      type="button"
                                      disabled={busy || m.month_id == null}
                                      onClick={() => void confirmScheduleMonth(r, m)}
                                      title={
                                        (m.description?.trim() || 'Нажмите, чтобы отметить оплату прошла (как в «Проекты»).') +
                                        (m.month_id == null ? ' Обновите страницу.' : '')
                                      }
                                      style={{
                                        padding: '6px 10px',
                                        borderRadius: 8,
                                        fontSize: 12,
                                        border: '1px solid #e2e8f0',
                                        background: '#fff',
                                        color: '#64748b',
                                        cursor: busy ? 'wait' : 'pointer',
                                        fontFamily: 'inherit',
                                        textAlign: 'left',
                                        opacity: busy ? 0.75 : 1,
                                      }}
                                    >
                                      {busy ? '…' : chip}
                                    </button>
                                  )
                                })}
                              </div>
                            </Td>
                          </tr>
                        )}
                      </Fragment>
                    )
                  })}
                </tbody>
                {tableRows.length > 0 && (
                  <tfoot style={{ position: 'sticky', bottom: 0, zIndex: 2 }}>
                    <tr style={{ background: '#e2e8f0', fontWeight: 700, boxShadow: '0 -1px 0 #cbd5e1' }}>
                      <Td
                        colSpan={4}
                        style={{
                          borderTop: '2px solid #94a3b8',
                          color: '#334155',
                          padding: '10px 12px',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        Итого{tableSearch.trim() ? ' (по фильтру)' : ''}
                      </Td>
                      <Td style={{ ...footerMoneyTd }}>{formatMoneyNumber(totals.cost)}</Td>
                      <Td style={{ ...footerMoneyTd, color: '#334155' }}>{formatMoneyNumber(totals.internal)}</Td>
                      <Td style={{ ...footerMoneyTd, color: '#1e3a5f' }}>{formatMoneyNumber(totals.profit)}</Td>
                      <Td style={{ ...footerMoneyTd, color: '#166534' }}>{formatMoneyNumber(totals.paid)}</Td>
                      <Td style={{ borderTop: '2px solid #94a3b8', color: '#64748b', padding: '10px 12px' }}>—</Td>
                      <Td style={{ borderTop: '2px solid #94a3b8', color: '#64748b', padding: '10px 12px' }}>—</Td>
                      <Td style={{ ...footerMoneyTd }}>{formatMoneyNumber(totals.design)}</Td>
                      <Td style={{ ...footerMoneyTd }}>{formatMoneyNumber(totals.dev)}</Td>
                      <Td style={{ ...footerMoneyTd }}>{formatMoneyNumber(totals.other)}</Td>
                      <Td style={{ ...footerMoneyTd }}>{formatMoneyNumber(totals.seo)}</Td>
                      <Td style={{ ...footerMoneyTd, color: '#0369a1' }}>{formatMoneyNumber(totals.lending)}</Td>
                      <Td colSpan={3} style={{ borderTop: '2px solid #94a3b8', padding: '10px 12px' }} />
                    </tr>
                  </tfoot>
                )}
              </table>
            </div>
          )}
        </Card>

        <div style={{ fontSize: 12, color: '#64748b', lineHeight: 1.55, maxWidth: 900 }}>
          {segmentTab === 'founder_income' ? (
            <>
              Founder Income берёт только положительную чистую прибыль проекта: это зафиксированная маржа после резерва
              комиссии ПМ. «К выводу учредителям» = чистая прибыль × процент учредителей. В настройках режима задаётся общий
              процент для текущей компании; по клику на процент в строке можно установить индивидуальное правило или вернуть
              наследование общего процента. Изменение процента не меняет себестоимость, P&L и факт оплаты.
            </>
          ) : (
            <>
              Себестоимость по проекту = сумма четырёх колонок (ручной ввод + задачи «Команда»). Клик по «Прибыль» задаёт маржу:
              себестоимость = стоимость − маржа, сумма уходит в первую статью (дизайн). Редактирование ячеек статей меняет только
              ручную часть. Для USD-задач в сводку попадают суммы по курсу месяца даты задачи из «Доступные средства».
              Строка «Итого» относится только к текущему разделу («Услуги» или «Хостинг/домен»); при поиске суммируются видимые
              строки. В свёрнутой строке колонки статей скрыты; «Показать всё» раскрывает их и график. Фиксация «оплата прошла»
              по периоду здесь совпадает с действием в карточке проекта; отдельный учёт выплат сотрудникам по задачам — в
              «Команда» и связанных отчётах. Колонка «Кредитование» — учёт замороженных средств до оплаты клиентом (не в P&L);
              при оплате запись закрывается автоматически.
            </>
          )}
        </div>
      </div>
      <Modal
        open={lendingModalRow !== null}
        onClose={closeLendingModal}
        title={lendingModalRow ? `Кредитование · ${lendingModalRow.project_name || lendingModalRow.partner_name}` : 'Кредитование'}
        width={520}
        footer={
          <>
            <BtnOutline type="button" onClick={closeLendingModal} disabled={lendingSaving}>
              Отмена
            </BtnOutline>
            <BtnPrimary type="button" onClick={() => void saveLendingFromProject()} disabled={lendingSaving}>
              {lendingSaving ? 'Сохранение…' : 'Добавить'}
            </BtnPrimary>
          </>
        }
      >
        <div style={{ fontSize: 13, color: '#64748b', lineHeight: 1.45, marginBottom: 12 }}>
          Проект #{lendingModalRow?.payment_id}. После оплаты клиента кредитование снимается. Не учитывается в P&L.
        </div>
        <Field label="Категория">
          <select
            value={lendingForm.lending_category}
            onChange={(e) =>
              setLendingForm((f) => ({
                ...f,
                lending_category: e.target.value as 'external' | 'internal',
                record_type: e.target.value === 'internal' ? 'interest_free' : f.record_type,
              }))
            }
            style={{
              width: '100%',
              border: '1px solid #e8e9ef',
              borderRadius: 9,
              padding: '9px 12px',
              fontSize: 13.5,
              fontFamily: 'inherit',
            }}
          >
            <option value="internal">Внутреннее (свои деньги, без %)</option>
            <option value="external">Внешнее (кредит со стороны)</option>
          </select>
        </Field>
        {lendingForm.lending_category === 'external' ? (
          <Field label="Тип внешнего кредита">
            <select
              value={lendingForm.record_type}
              onChange={(e) => setLendingForm((f) => ({ ...f, record_type: e.target.value as 'interest_loan' | 'interest_free' }))}
              style={{
                width: '100%',
                border: '1px solid #e8e9ef',
                borderRadius: 9,
                padding: '9px 12px',
                fontSize: 13.5,
                fontFamily: 'inherit',
              }}
            >
              <option value="interest_loan">Кредит под %</option>
              <option value="interest_free">Безвозмездно</option>
            </select>
          </Field>
        ) : null}
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
          <Field label="Сумма">
            <MoneyInput
              value={lendingForm.principal_uzs}
              onChange={(v) => setLendingForm((f) => ({ ...f, principal_uzs: v }))}
              placeholder="0"
              autoFocus
            />
          </Field>
          <Field label="Дата выдачи">
            <DatePicker value={lendingForm.issued_on} onChange={(v) => setLendingForm((f) => ({ ...f, issued_on: v }))} />
          </Field>
        </div>
        {lendingForm.lending_category === 'external' && lendingForm.record_type === 'interest_loan' ? (
          <Field label="% в месяц">
            <MoneyInput
              value={lendingForm.monthly_rate_percent}
              onChange={(v) => setLendingForm((f) => ({ ...f, monthly_rate_percent: v }))}
              placeholder="5"
            />
          </Field>
        ) : null}
        <Field label="Комментарий">
          <Input
            value={lendingForm.note}
            onChange={(e) => setLendingForm((f) => ({ ...f, note: e.target.value }))}
            placeholder="Необязательно"
          />
        </Field>
      </Modal>
      <ConfirmModal
        open={lendingArchiveTarget !== null}
        onClose={() => setLendingArchiveTarget(null)}
        title="Перенести кредитование в архив?"
        confirmLabel="Перенести в архив"
        danger={false}
        message={
          <>
            {lendingArchiveTarget?.items.length === 1 ? 'Запись' : 'Все записи'} ({lendingArchiveTarget?.summary}) по проекту
            «<strong>{lendingArchiveTarget?.row.project_name || lendingArchiveTarget?.row.partner_name}</strong>» останутся в
            архиве со всей сохранённой историей. <strong>Enter</strong> — подтвердить.
          </>
        }
        onConfirm={archiveLendingFromProject}
      />
      <Modal
        open={labelEditField !== null}
        onClose={() => {
          if (labelSaving) return
          setLabelEditField(null)
          setLabelDraft('')
        }}
        title="Подпись колонки себестоимости"
        width={460}
        footer={
          <>
            <BtnOutline
              type="button"
              onClick={() => {
                setLabelEditField(null)
                setLabelDraft('')
              }}
              disabled={labelSaving}
            >
              Отмена
            </BtnOutline>
            <BtnPrimary type="button" onClick={() => void saveLabelEdit()} disabled={labelSaving}>
              {labelSaving ? 'Сохранение…' : 'Сохранить'}
            </BtnPrimary>
          </>
        }
      >
        <div style={{ fontSize: 13, color: '#64748b', lineHeight: 1.45, marginBottom: 12 }}>
          Подпись меняется только для текущей компании. Сами поля себестоимости и расчёты остаются теми же.
        </div>
        <Field label="Название колонки">
          <Input
            value={labelDraft}
            onChange={(e) => setLabelDraft(e.target.value)}
            placeholder="Например: Дизайн / Продакшн / PM / Маркетинг"
            autoFocus
          />
        </Field>
      </Modal>
      <Modal
        open={founderSettingsOpen}
        onClose={() => {
          if (founderSaving) return
          setFounderSettingsOpen(false)
          setFounderDefaultDraft(founderDefaultPercent)
        }}
        title="Founder Income · настройки"
        width={480}
        footer={
          <>
            <BtnOutline
              type="button"
              onClick={() => {
                setFounderSettingsOpen(false)
                setFounderDefaultDraft(founderDefaultPercent)
              }}
              disabled={founderSaving}
            >
              Отмена
            </BtnOutline>
            <BtnPrimary type="button" onClick={() => void saveFounderSettings()} disabled={founderSaving}>
              {founderSaving ? 'Сохранение…' : 'Сохранить'}
            </BtnPrimary>
          </>
        }
      >
        <div style={{ fontSize: 13, color: '#64748b', lineHeight: 1.5, marginBottom: 14 }}>
          Общий процент применяется к новым и не переопределённым проектам текущей компании. Индивидуальный процент в строке
          проекта всегда имеет приоритет.
        </div>
        <Field label="Процент учредителей по умолчанию">
          <MoneyInput
            value={founderDefaultDraft}
            onChange={setFounderDefaultDraft}
            placeholder="Например: 20"
            autoFocus
          />
        </Field>
        <div style={{ fontSize: 12, color: '#64748b', marginTop: -6 }}>
          Допустимое значение — от 0 до 100 %. Дивиденды рассчитываются только из положительной чистой прибыли.
        </div>
      </Modal>
    </Layout>
  )
}

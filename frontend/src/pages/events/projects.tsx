import { useCallback, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/router'
import Layout from '@/components/Layout'
import { PageHeader, Card, BtnPrimary, BtnOutline, ConfirmModal, Empty } from '@/components/ui'
import { useAuth } from '@/context/AuthContext'
import api from '@/lib/api'
import {
  apiError, dateTime, EstimateLine, EventDoc, EventIssue, ExpenseLine, IssueCounts, LEVEL_STYLE, LineLog, LinePay, money, PayStatus, PaySummary, percent,
} from '@/lib/eventControl'
import { BulkBar, PAY_STYLE, PayBar, PayEditor, PayHistory, PayPill, PaySave } from '@/components/EventLinePay'

interface Summary {
  contract_sum_vat?: number; contract_sum_no_vat?: number
  estimate_subtotal?: number; estimate_fee?: number; estimate_vat?: number; estimate_total?: number
  cost_no_vat?: number; cost_vat?: number; paid?: number; unpaid?: number
  revenue_no_vat?: number; total_cost?: number; profit?: number; margin?: number
}

interface ProjectRow {
  id: number; name: string; client: string | null; brand: string | null; event_date: string | null
  manager: string | null; contract_no: string | null
  has_estimate: boolean; has_expenses: boolean; issue_counts: IssueCounts; summary: Summary
}

interface ReconRow {
  status: 'ok' | 'loss' | 'no_estimate' | 'no_expense'
  estimate: { row: number; name: string; total: number } | null
  expense: { row: number; name: string; contractor: string; sum_vat: number } | null
  diff: number
}

interface ProjectFull extends ProjectRow {
  documents: EventDoc[]
  variants: { name: string; sums: { lines_subtotal: number; agency_fee: number; vat: number; grand_total: number }; lines: EstimateLine[]; pay?: PaySummary }[]
  active_variant: string | null
  expenses: ExpenseLine[]
  expense_sums: { sum_no_vat: number; sum_vat: number; paid: number; remaining: number; declared_tax: number; declared_total_cost: number; cash?: number; transfer?: number } | null
  expense_pay?: PaySummary | null
  issues: EventIssue[]
  rows: ReconRow[]
  recon_ready: boolean
  matched_by: 'ai' | 'names'
  ai_review: { summary: string; findings: { level: EventIssue['level']; title: string; detail: string }[]; model: string; stale?: boolean } | null
  ai_review_at: string | null
  ai_review_status: 'running' | 'error' | null
  ai_review_error: string | null
}

const TABS = [
  { id: 'check', label: 'Сверка' },
  { id: 'estimate', label: 'Смета' },
  { id: 'expenses', label: 'Расходы' },
  { id: 'files', label: 'Файлы' },
] as const
type TabId = typeof TABS[number]['id']

const th: React.CSSProperties = { textAlign: 'left', fontSize: 10, fontWeight: 700, color: '#8a8fa8', textTransform: 'uppercase', letterSpacing: '.05em', padding: '10px 12px', borderBottom: '1px solid #e8e9ef', whiteSpace: 'nowrap', background: '#fafbfc' }
const thR: React.CSSProperties = { ...th, textAlign: 'right' }
const td: React.CSSProperties = { fontSize: 13, padding: '9px 12px', borderBottom: '1px solid #f1f2f6', color: '#1a1d23', verticalAlign: 'top' }
const tdR: React.CSSProperties = { ...td, textAlign: 'right', whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }

function Chips({ c }: { c: IssueCounts }) {
  if (!c.error && !c.warning) return <span style={{ fontSize: 12, color: '#1a6b3c', fontWeight: 600 }}>✓ чисто</span>
  return (
    <span style={{ display: 'inline-flex', gap: 6 }}>
      {(['error', 'warning'] as const).filter((l) => c[l] > 0).map((l) => (
        <span key={l} style={{ fontSize: 11, fontWeight: 700, padding: '3px 8px', borderRadius: 20, background: LEVEL_STYLE[l].bg, color: LEVEL_STYLE[l].fg, whiteSpace: 'nowrap' }}>
          {l === 'error' ? 'ошибок' : 'проверить'}: {c[l]}
        </span>
      ))}
    </span>
  )
}

function Stat({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: 'good' | 'bad' }) {
  return (
    <div style={{ background: '#fff', border: '1px solid #e8e9ef', borderRadius: 12, padding: '14px 16px', minWidth: 0 }}>
      <div style={{ fontSize: 11, fontWeight: 600, color: '#8a8fa8', textTransform: 'uppercase', letterSpacing: '.05em' }}>{label}</div>
      <div style={{ fontSize: 20, fontWeight: 700, marginTop: 6, color: tone === 'bad' ? '#b91c1c' : tone === 'good' ? '#1a6b3c' : '#1a1d23', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{value}</div>
      {sub && <div style={{ fontSize: 12, color: '#64748b', marginTop: 3 }}>{sub}</div>}
    </div>
  )
}

function IssueList({ issues }: { issues: EventIssue[] }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      {issues.map((it, i) => {
        const s = LEVEL_STYLE[it.level]
        return (
          <div key={i} style={{ display: 'flex', gap: 10, alignItems: 'flex-start', fontSize: 13, padding: '9px 12px', borderRadius: 8, background: s.bg, border: `1px solid ${s.border}`, lineHeight: 1.45 }}>
            <span style={{ width: 18, height: 18, borderRadius: '50%', background: s.fg, color: '#fff', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', fontSize: 11, fontWeight: 700, flexShrink: 0, marginTop: 1 }}>{s.icon}</span>
            <span style={{ flex: 1, color: '#1a1d23' }}>{it.text}</span>
            <span style={{ fontSize: 11, color: s.fg, fontWeight: 600, whiteSpace: 'nowrap' }}>
              {it.source}{it.row ? ` · строка ${it.row}` : ''}
            </span>
          </div>
        )
      })}
    </div>
  )
}

function ProjectList({ rows }: { rows: ProjectRow[] }) {
  if (rows.length === 0) {
    return (
      <Card style={{ padding: '36px 24px', textAlign: 'center' }}>
        <div style={{ fontSize: 15, fontWeight: 700, marginBottom: 6 }}>Проектов пока нет</div>
        <div style={{ fontSize: 13, color: '#64748b', marginBottom: 16 }}>Проект появляется сам, когда вы загружаете смету или расходник.</div>
        <Link href="/events/intake" style={{ fontSize: 13, fontWeight: 700, color: '#1a6b3c' }}>Перейти во «Введение» →</Link>
      </Card>
    )
  }
  return (
    <Card>
      <div style={{ overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead>
            <tr>
              <th style={th}>Проект</th><th style={th}>Файлы</th><th style={thR}>Продано клиенту</th>
              <th style={thR}>Расход</th><th style={thR}>Прибыль</th><th style={thR}>Рентаб.</th><th style={th}>Проверка</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((p) => {
              const s = p.summary
              const sold = s.contract_sum_vat || s.estimate_total
              return (
                <tr key={p.id} style={{ cursor: 'pointer' }} onClick={() => { window.location.href = `/events/projects?id=${p.id}` }}>
                  <td style={td}>
                    <div style={{ fontWeight: 700 }}>{p.name}</div>
                    <div style={{ fontSize: 12, color: '#8a8fa8', marginTop: 2 }}>{[p.client, p.event_date, p.manager].filter(Boolean).join(' · ') || '—'}</div>
                  </td>
                  <td style={{ ...td, whiteSpace: 'nowrap' }}>
                    {[['Смета', p.has_estimate], ['Расходы', p.has_expenses]].map(([label, on]) => (
                      <span key={label as string} style={{ fontSize: 11, fontWeight: 600, padding: '3px 8px', borderRadius: 20, marginRight: 6, background: on ? '#e8f5ee' : '#f1f5f9', color: on ? '#1a6b3c' : '#94a3b8' }}>
                        {on ? '✓' : '—'} {label}
                      </span>
                    ))}
                  </td>
                  <td style={tdR}>{sold ? money(sold) : '—'}</td>
                  <td style={tdR}>{s.total_cost ? money(s.total_cost) : s.cost_vat ? money(s.cost_vat) : '—'}</td>
                  <td style={{ ...tdR, fontWeight: 700, color: s.profit === undefined ? '#94a3b8' : s.profit < 0 ? '#b91c1c' : '#1a6b3c' }}>{s.profit === undefined ? '—' : money(s.profit)}</td>
                  <td style={tdR}>{s.margin === undefined ? '—' : percent(s.margin)}</td>
                  <td style={td}><Chips c={p.issue_counts} /></td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </Card>
  )
}

type MarkFn = (kind: 'estimate' | 'expense_sheet', variant: string, rows: number[], v: PaySave) => Promise<string | null>

const NO_PAY: LinePay = { status: 'unpaid', paid_amount: null, payee: null, note: null, updated_by: null, updated_at: null, manual: false }

/** Галочки, раскрытый редактор и фильтр — общее для сметы и расходника. */
function usePayTable() {
  const [filter, setFilter] = useState<PayStatus | null>(null)
  const [open, setOpen] = useState<number | null>(null)
  const [sel, setSel] = useState<Set<number>>(new Set())
  const toggle = (row: number) => setSel((x) => { const n = new Set(x); if (n.has(row)) n.delete(row); else n.add(row); return n })
  return { filter, setFilter, open, setOpen, sel, setSel, toggle }
}

const cb: React.CSSProperties = { width: 16, height: 16, cursor: 'pointer', accentColor: '#1a6b3c' }

function EstimateTab({ p, onVariant, onMark }: { p: ProjectFull; onVariant: (name: string) => void; onMark: MarkFn }) {
  const [shown, setShown] = useState(p.active_variant)
  useEffect(() => setShown(p.active_variant), [p.active_variant, p.id])
  const t = usePayTable()
  const v = p.variants.find((x) => x.name === shown) ?? p.variants[0]
  const bad = useMemo(() => {
    const m = new Map<number, EventIssue>()
    p.issues.filter((i) => i.source === 'Смета' && i.row && i.level !== 'info').forEach((i) => m.set(i.row as number, i))
    return m
  }, [p.issues])
  if (!v) return <Card><Empty text="Смета ещё не загружена. Загрузите её во «Введении»." /></Card>
  const isActive = v.name === p.active_variant
  const lines = t.filter ? v.lines.filter((l) => (l.pay ?? NO_PAY).status === t.filter) : v.lines
  const allOn = lines.length > 0 && lines.every((l) => t.sel.has(l.row))
  let last = ''
  return (
    <Card>
      <div style={{ padding: '14px 16px', borderBottom: '1px solid #e8e9ef', display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        {p.variants.length > 1 && p.variants.map((x) => (
          <button key={x.name} type="button" onClick={() => { setShown(x.name); t.setSel(new Set()); t.setOpen(null) }} style={{ padding: '6px 12px', borderRadius: 8, fontSize: 13, fontWeight: 600, cursor: 'pointer', fontFamily: 'inherit', border: x.name === v.name ? '1px solid #1a6b3c' : '1px solid #e2e8f0', background: x.name === v.name ? '#e8f5ee' : '#fff', color: x.name === v.name ? '#1a6b3c' : '#64748b' }}>
            {x.name}{x.name === p.active_variant ? ' · основной' : ''}
          </button>
        ))}
        <span style={{ flex: 1 }} />
        <span style={{ fontSize: 13, color: '#64748b' }}>
          Позиции {money(v.sums.lines_subtotal)} · АК {money(v.sums.agency_fee)} · НДС {money(v.sums.vat)} · <b style={{ color: '#1a1d23' }}>Итого {money(v.sums.grand_total)}</b>
        </span>
        {p.variants.length > 1 && !isActive && (
          <BtnOutline onClick={() => onVariant(v.name)} style={{ padding: '6px 12px', fontSize: 12 }}>Сделать основным для сверки</BtnOutline>
        )}
      </div>
      {v.pay && <PayBar s={v.pay} filter={t.filter} onFilter={t.setFilter} />}
      {!isActive && p.variants.length > 1 && (
        <div style={{ padding: '8px 16px', fontSize: 12, color: '#64748b', background: '#fafbfc', borderBottom: '1px solid #e8e9ef' }}>
          Ошибки подсвечены только для основного варианта «{p.active_variant}». Оплата отмечается отдельно для каждого варианта.
        </div>
      )}
      <BulkBar count={t.sel.size} onClear={() => t.setSel(new Set())} onApply={async (st) => {
        const e = await onMark('estimate', v.name, Array.from(t.sel), { status: st })
        if (!e) t.setSel(new Set())
      }} />
      <div style={{ overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead><tr>
            <th style={{ ...th, width: 30 }}><input type="checkbox" style={cb} checked={allOn} onChange={() => t.setSel(allOn ? new Set() : new Set(lines.map((l) => l.row)))} /></th>
            <th style={th}>Строка</th><th style={th}>Позиция</th><th style={th}>Ед.</th><th style={thR}>Множители</th><th style={thR}>Цена за ед.</th><th style={thR}>Итого</th><th style={th}>Оплата</th>
          </tr></thead>
          <tbody>
            {lines.length === 0 && <tr><td colSpan={8} style={{ ...td, color: '#8a8fa8', textAlign: 'center', padding: 20 }}>Нет строк с таким статусом</td></tr>}
            {lines.map((l) => {
              const head = [l.group, l.section].filter(Boolean).join(' · ')
              const showHead = head !== last
              last = head
              const issue = isActive ? bad.get(l.row) : undefined
              const pay = l.pay ?? NO_PAY
              const st = PAY_STYLE[pay.status]
              return [
                showHead ? <tr key={`h${l.row}`}><td colSpan={8} style={{ ...td, background: '#f8fafc', fontWeight: 700, fontSize: 12, color: '#475569' }}>{head || 'Без раздела'}</td></tr> : null,
                <tr key={l.row} style={{ background: t.sel.has(l.row) ? '#eef6ff' : st.row }}>
                  <td style={{ ...td, borderLeft: `4px solid ${st.border}` }}><input type="checkbox" style={cb} checked={t.sel.has(l.row)} onChange={() => t.toggle(l.row)} /></td>
                  <td style={{ ...td, color: '#8a8fa8' }}>R{l.row}</td>
                  <td style={td}>
                    {l.name}
                    {l.comment ? <span style={{ color: '#8a8fa8' }}> · {l.comment}</span> : null}
                    {pay.note && <div style={{ fontSize: 12, color: '#64748b', marginTop: 3 }}>💬 {pay.note}</div>}
                    {issue && <div style={{ fontSize: 12, color: LEVEL_STYLE[issue.level].fg, marginTop: 3 }}>{LEVEL_STYLE[issue.level].icon} {issue.text}</div>}
                  </td>
                  <td style={{ ...td, color: '#64748b' }}>{l.unit || '—'}</td>
                  <td style={{ ...tdR, color: '#64748b' }}>{l.multipliers.length ? l.multipliers.join(' × ') : '—'}</td>
                  <td style={tdR}>{money(l.unit_price)}</td>
                  <td style={{ ...tdR, fontWeight: 600 }}>{money(l.total)}</td>
                  <td style={td}><PayPill pay={pay} amount={l.total} active={t.open === l.row} onClick={() => t.setOpen(t.open === l.row ? null : l.row)} /></td>
                </tr>,
                t.open === l.row ? (
                  <tr key={`e${l.row}`}><td colSpan={8} style={{ ...td, background: '#f8fafc', padding: 12 }}>
                    <PayEditor pay={pay} amount={l.total} name={l.name} onClose={() => t.setOpen(null)} onSave={(x) => onMark('estimate', v.name, [l.row], x)} />
                  </td></tr>
                ) : null,
              ]
            })}
          </tbody>
        </table>
      </div>
    </Card>
  )
}

function ExpensesTab({ p, onMark }: { p: ProjectFull; onMark: MarkFn }) {
  const t = usePayTable()
  const bad = useMemo(() => {
    const m = new Map<number, EventIssue[]>()
    p.issues.filter((i) => i.source === 'Расходы' && i.row && i.level !== 'info').forEach((i) => m.set(i.row as number, [...(m.get(i.row as number) ?? []), i]))
    return m
  }, [p.issues])
  if (!p.expense_sums) return <Card><Empty text="Расходник ещё не загружен. Загрузите его во «Введении»." /></Card>
  const s = p.expense_sums
  const rows = t.filter ? p.expenses.filter((e) => (e.pay ?? NO_PAY).status === t.filter) : p.expenses
  const allOn = rows.length > 0 && rows.every((e) => t.sel.has(e.row))
  return (
    <Card>
      <div style={{ padding: '14px 16px', borderBottom: '1px solid #e8e9ef', fontSize: 13, color: '#64748b', display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        <span>Без НДС {money(s.sum_no_vat)} · с НДС <b style={{ color: '#1a1d23' }}>{money(s.sum_vat)}</b> · по файлу оплачено {money(s.paid)}</span>
        {s.declared_tax ? <span>· налог {money(s.declared_tax)}</span> : null}
        {s.cash ? <span>· 💵 наличные (юсуф) <b style={{ color: '#1a1d23' }}>{money(s.cash)}</b></span> : null}
        {s.transfer ? <span>· 🏦 перечисление <b style={{ color: '#1a1d23' }}>{money(s.transfer)}</b></span> : null}
      </div>
      {p.expense_pay && <PayBar s={p.expense_pay} filter={t.filter} onFilter={t.setFilter} />}
      <BulkBar count={t.sel.size} onClear={() => t.setSel(new Set())} onApply={async (st) => {
        const e = await onMark('expense_sheet', '', Array.from(t.sel), { status: st })
        if (!e) t.setSel(new Set())
      }} />
      <div style={{ overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead>
            <tr>
              <th style={{ ...th, width: 30 }}><input type="checkbox" style={cb} checked={allOn} onChange={() => t.setSel(allOn ? new Set() : new Set(rows.map((e) => e.row)))} /></th>
              <th style={th}>Строка</th><th style={th}>Подрядчик</th><th style={th}>За что</th><th style={th}>Договор</th>
              <th style={thR}>Без НДС</th><th style={thR}>С НДС</th><th style={thR}>Наценка</th><th style={th}>Способ</th><th style={th}>Оплата</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && <tr><td colSpan={10} style={{ ...td, color: '#8a8fa8', textAlign: 'center', padding: 20 }}>Нет строк с таким статусом</td></tr>}
            {rows.map((e) => {
              const issues = bad.get(e.row)
              const rate = e.sum_no_vat > 0 ? e.sum_vat / e.sum_no_vat - 1 : null
              const pay = e.pay ?? NO_PAY
              const st = PAY_STYLE[pay.status]
              const name = [e.contractor, e.subject].filter(Boolean).join(' · ')
              return [
                <tr key={e.row} style={{ background: t.sel.has(e.row) ? '#eef6ff' : st.row }}>
                  <td style={{ ...td, borderLeft: `4px solid ${st.border}` }}><input type="checkbox" style={cb} checked={t.sel.has(e.row)} onChange={() => t.toggle(e.row)} /></td>
                  <td style={{ ...td, color: '#8a8fa8' }}>R{e.row}</td>
                  <td style={td}>
                    {e.contractor || <span style={{ color: '#94a3b8' }}>—</span>}
                    {pay.note && <div style={{ fontSize: 12, color: '#64748b', marginTop: 3 }}>💬 {pay.note}</div>}
                    {issues?.map((i, k) => <div key={k} style={{ fontSize: 12, color: LEVEL_STYLE[i.level].fg, marginTop: 3 }}>{LEVEL_STYLE[i.level].icon} {i.text}</div>)}
                  </td>
                  <td style={{ ...td, color: '#475569' }}>{e.subject || '—'}</td>
                  <td style={{ ...td, color: '#64748b', whiteSpace: 'nowrap' }}>{e.contract_no ? `№ ${e.contract_no}` : '—'}{e.contract_date ? ` от ${e.contract_date.split('-').reverse().join('.')}` : ''}</td>
                  <td style={tdR}>{money(e.sum_no_vat)}</td>
                  <td style={{ ...tdR, fontWeight: 600 }}>{money(e.sum_vat)}</td>
                  <td style={{ ...tdR, color: '#64748b' }}>{rate === null ? '—' : `${(rate * 100).toFixed(0)}%`}</td>
                  <td style={{ ...td, whiteSpace: 'nowrap' }}>
                    {e.pay_kind === 'cash'
                      ? <span title={`В файле: «${e.pay_method}»`} style={{ padding: '2px 8px', borderRadius: 6, background: '#fef6e4', color: '#92600a', fontSize: 12, fontWeight: 700 }}>💵 Наличные</span>
                      : e.pay_kind === 'transfer'
                        ? <span style={{ padding: '2px 8px', borderRadius: 6, background: '#eef2ff', color: '#4338ca', fontSize: 12, fontWeight: 700 }}>🏦 Перечисление</span>
                        : <span style={{ color: '#94a3b8', fontSize: 12 }}>{e.pay_method || '—'}</span>}
                  </td>
                  <td style={td}><PayPill pay={pay} amount={e.sum_vat} active={t.open === e.row} onClick={() => t.setOpen(t.open === e.row ? null : e.row)} /></td>
                </tr>,
                t.open === e.row ? (
                  <tr key={`e${e.row}`}><td colSpan={10} style={{ ...td, background: '#f8fafc', padding: 12 }}>
                    <PayEditor pay={{ ...pay, payee: pay.payee ?? (e.contractor || null) }} amount={e.sum_vat} name={name} onClose={() => t.setOpen(null)} onSave={(x) => onMark('expense_sheet', '', [e.row], x)} />
                  </td></tr>
                ) : null,
              ]
            })}
          </tbody>
        </table>
      </div>
      <div style={{ padding: '10px 16px', fontSize: 12, color: '#8a8fa8' }}>
        «авто» — статус посчитан из колонок файла «с НДС» и «оплачено». Нажмите на статус, чтобы отметить вручную; «юсуф» в файле — наличная позиция.
      </div>
    </Card>
  )
}

function FilesTab({ p }: { p: ProjectFull }) {
  const [logs, setLogs] = useState<LineLog[] | null>(null)
  useEffect(() => {
    api.get<LineLog[]>(`event-control/projects/${p.id}/history`).then((r) => setLogs(r.data)).catch(() => setLogs([]))
  }, [p])
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <Card>
        {p.documents.length === 0 ? <Empty text="Файлов нет" /> : (
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead><tr><th style={th}>Файл</th><th style={th}>Тип</th><th style={th}>Загружен</th><th style={th}>В сверке</th><th style={thR}>Отметок оплаты</th></tr></thead>
            <tbody>
              {p.documents.map((d) => (
                <tr key={d.id}>
                  <td style={{ ...td, fontWeight: 600 }}>{d.filename}</td>
                  <td style={{ ...td, color: '#64748b' }}>{d.kind_label || '—'}</td>
                  <td style={{ ...td, color: '#64748b' }}>{dateTime(d.created_at)} · {d.created_by ?? ''}</td>
                  <td style={td}>
                    {d.status !== 'done' ? '—' : d.is_current
                      ? <span style={{ padding: '2px 8px', borderRadius: 6, background: '#e3f4ea', color: '#1a6b3c', fontSize: 12, fontWeight: 700 }}>текущая версия</span>
                      : d.kind === 'other' ? <span style={{ color: '#94a3b8' }}>—</span> : <span style={{ color: '#94a3b8', fontSize: 12 }}>старая версия</span>}
                  </td>
                  <td style={{ ...tdR, color: d.marked ? '#1a1d23' : '#94a3b8' }}>{d.marked ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <div style={{ padding: '12px 16px', fontSize: 12, color: '#8a8fa8' }}>
          Новая версия сметы или расходника становится текущей, а отметки об оплате переносятся в неё по названиям строк. Удалить файл можно во «Введении».
        </div>
      </Card>
      <Card>
        <div style={{ padding: '14px 16px', borderBottom: '1px solid #e8e9ef', fontSize: 15, fontWeight: 700 }}>История оплат</div>
        {logs === null ? <div style={{ padding: 16, fontSize: 13, color: '#8a8fa8' }}>Загрузка…</div> : <PayHistory logs={logs} />}
      </Card>
    </div>
  )
}

const RECON_LABEL: Record<ReconRow['status'], { text: string; bg: string; fg: string }> = {
  ok: { text: 'в плюсе', bg: '#e8f5ee', fg: '#1a6b3c' },
  loss: { text: 'убыток', bg: '#fef0f0', fg: '#b91c1c' },
  no_estimate: { text: 'нет в смете', bg: '#fff7e6', fg: '#b45309' },
  no_expense: { text: 'нет расхода', bg: '#f1f5f9', fg: '#64748b' },
}

function CheckTab({ p, onReview, reviewing, claudeReady }: { p: ProjectFull; onReview: () => void; reviewing: boolean; claudeReady: boolean }) {
  const main = p.issues.filter((i) => i.level !== 'info')
  const notes = p.issues.filter((i) => i.level === 'info')
  const [showNotes, setShowNotes] = useState(false)
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
      <Card style={{ padding: '20px 22px' }}>
        <div style={{ fontSize: 15, fontWeight: 700, marginBottom: 4 }}>Что нашла проверка</div>
        <div style={{ fontSize: 12, color: '#64748b', marginBottom: 14 }}>
          Арифметику считает программа, а не ИИ: суммы строк, разделов и итогов, комиссию, НДС, оплаты и остатки. Номер строки — как в Excel.
        </div>
        {main.length === 0
          ? <div style={{ fontSize: 14, color: '#1a6b3c', fontWeight: 600 }}>✓ Расхождений не найдено</div>
          : <IssueList issues={main} />}
        {notes.length > 0 && (
          <div style={{ marginTop: 12 }}>
            <button type="button" onClick={() => setShowNotes((x) => !x)} style={{ background: 'none', border: 'none', padding: 0, fontSize: 12, fontWeight: 600, color: '#64748b', cursor: 'pointer', fontFamily: 'inherit' }}>
              {showNotes ? '▾' : '▸'} Заметки ({notes.length})
            </button>
            {showNotes && <div style={{ marginTop: 8 }}><IssueList issues={notes} /></div>}
          </div>
        )}
      </Card>

      <Card style={{ padding: '20px 22px' }}>
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 16, flexWrap: 'wrap' }}>
          <div style={{ flex: 1, minWidth: 260 }}>
            <div style={{ fontSize: 15, fontWeight: 700, marginBottom: 4 }}>ИИ-консультант</div>
            <div style={{ fontSize: 12, color: '#64748b', lineHeight: 1.5 }}>
              Сопоставляет строки сметы и расходов по смыслу и ищет то, что формулой не найти: расходы мимо сметы, позиции ниже себестоимости, дубли подрядчиков.
            </div>
          </div>
          <BtnPrimary onClick={onReview} disabled={reviewing || !claudeReady}>
            {reviewing ? 'Анализирую, до минуты…' : p.ai_review ? 'Проверить заново' : 'Запустить проверку'}
          </BtnPrimary>
        </div>
        {!claudeReady && <div style={{ fontSize: 12, color: '#b45309', marginTop: 10 }}>Нужен ключ Claude API: «Настройки → Claude API».</div>}
        {p.ai_review_status === 'error' && (
          <div style={{ fontSize: 13, color: '#b91c1c', background: '#fef0f0', borderRadius: 8, padding: '9px 12px', marginTop: 12 }}>{p.ai_review_error}</div>
        )}
        {p.ai_review && (
          <div style={{ marginTop: 16, paddingTop: 16, borderTop: '1px solid #e8e9ef' }}>
            {p.ai_review.stale && (
              <div style={{ fontSize: 12, color: '#b45309', marginBottom: 10 }}>Вывод сделан по прежним файлам — после новой загрузки запустите проверку заново.</div>
            )}
            <div style={{ fontSize: 14, lineHeight: 1.6, color: '#1a1d23', marginBottom: 12 }}>{p.ai_review.summary}</div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {p.ai_review.findings.map((f, i) => {
                const s = LEVEL_STYLE[f.level] ?? LEVEL_STYLE.info
                return (
                  <div key={i} style={{ padding: '10px 12px', borderRadius: 8, background: s.bg, border: `1px solid ${s.border}` }}>
                    <div style={{ fontSize: 13, fontWeight: 700, color: s.fg }}>{f.title}</div>
                    <div style={{ fontSize: 13, color: '#1a1d23', marginTop: 3, lineHeight: 1.5 }}>{f.detail}</div>
                  </div>
                )
              })}
            </div>
            <div style={{ fontSize: 11, color: '#8a8fa8', marginTop: 10 }}>{dateTime(p.ai_review_at)} · {p.ai_review.model}</div>
          </div>
        )}
      </Card>

      <Card>
        <div style={{ padding: '16px 20px', borderBottom: '1px solid #e8e9ef' }}>
          <div style={{ fontSize: 15, fontWeight: 700 }}>Смета ↔ расходы построчно</div>
          <div style={{ fontSize: 12, color: '#64748b', marginTop: 4 }}>
            {p.recon_ready
              ? p.matched_by === 'ai' ? 'Строки сопоставил ИИ-консультант по смыслу.' : 'Строки сопоставлены по похожести названий — это грубо. Запустите ИИ-консультанта, чтобы сопоставить по смыслу.'
              : 'Появится, когда в проекте будут оба файла: смета и расходник.'}
          </div>
        </div>
        {!p.recon_ready ? (
          <div style={{ padding: '22px 20px', display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
            {[['Смета', p.has_estimate], ['Расходник', p.has_expenses]].map(([label, on]) => (
              <span key={label as string} style={{ fontSize: 13, fontWeight: 600, padding: '6px 12px', borderRadius: 20, background: on ? '#e8f5ee' : '#fff7e6', color: on ? '#1a6b3c' : '#b45309' }}>
                {on ? '✓' : '○'} {label}: {on ? 'загружена' : 'не хватает'}
              </span>
            ))}
            <Link href="/events/intake" style={{ fontSize: 13, fontWeight: 700, color: '#1a6b3c', marginLeft: 6 }}>Загрузить недостающий файл →</Link>
          </div>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead><tr><th style={th}>Позиция в смете</th><th style={thR}>Продано</th><th style={th}>Расход</th><th style={thR}>Заплачено</th><th style={thR}>Разница</th><th style={th}>Статус</th></tr></thead>
              <tbody>
                {p.rows.map((r, i) => {
                  const l = RECON_LABEL[r.status]
                  return (
                    <tr key={i}>
                      <td style={td}>{r.estimate ? r.estimate.name : <span style={{ color: '#94a3b8' }}>—</span>}</td>
                      <td style={tdR}>{r.estimate ? money(r.estimate.total) : '—'}</td>
                      <td style={td}>{r.expense ? <>{r.expense.name}{r.expense.contractor && r.expense.contractor !== r.expense.name ? <span style={{ color: '#8a8fa8' }}> · {r.expense.contractor}</span> : null}</> : <span style={{ color: '#94a3b8' }}>—</span>}</td>
                      <td style={tdR}>{r.expense ? money(r.expense.sum_vat) : '—'}</td>
                      <td style={{ ...tdR, fontWeight: 600, color: r.diff < 0 ? '#b91c1c' : '#1a6b3c' }}>{r.estimate && r.expense ? money(r.diff) : '—'}</td>
                      <td style={td}><span style={{ fontSize: 11, fontWeight: 700, padding: '3px 8px', borderRadius: 20, background: l.bg, color: l.fg, whiteSpace: 'nowrap' }}>{l.text}</span></td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  )
}

function ProjectDetail({ id }: { id: number }) {
  const router = useRouter()
  const { user } = useAuth()
  const [p, setP] = useState<ProjectFull | null>(null)
  const [error, setError] = useState('')
  const [reviewing, setReviewing] = useState(false)
  const [claudeReady, setClaudeReady] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const tab = (TABS.find((t) => t.id === router.query.tab)?.id ?? 'check') as TabId

  const load = useCallback(async () => {
    try {
      setP((await api.get<ProjectFull>(`event-control/projects/${id}`)).data)
    } catch (e) {
      setError(apiError(e, 'Не удалось открыть проект'))
    }
  }, [id])
  useEffect(() => { void load() }, [load])
  // ИИ-консультант работает в фоне: опрашиваем проект, пока он не закончит
  useEffect(() => {
    if (p?.ai_review_status !== 'running') return
    const t = setTimeout(() => { void load() }, 2000)
    return () => clearTimeout(t)
  }, [p, load])
  useEffect(() => { api.get('event-control/status').then((r) => setClaudeReady(!!r.data.claude_ready)).catch(() => setClaudeReady(false)) }, [])

  const mark: MarkFn = async (kind, variant, rows, v) => {
    const doc = p?.documents.find((d) => d.kind === kind && d.is_current)
    if (!doc) return 'Файл не найден — обновите страницу'
    try {
      setP((await api.put<ProjectFull>(`event-control/documents/${doc.id}/lines`, { variant, rows, ...v })).data)
      return null
    } catch (e) {
      const msg = apiError(e, 'Не удалось сохранить отметку')
      setError(msg)
      return msg
    }
  }

  if (error && !p) return <div style={{ padding: 24 }}><div style={{ background: '#fef0f0', color: '#b91c1c', borderRadius: 10, padding: '12px 14px', fontSize: 13 }}>{error}</div></div>
  if (!p) return <div style={{ padding: 24, fontSize: 13, color: '#8a8fa8' }}>Загрузка…</div>
  const s = p.summary
  const sold = s.contract_sum_vat || s.estimate_total

  return (
    <div style={{ padding: '22px 24px 28px', overflowY: 'auto', flex: 1 }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 16, flexWrap: 'wrap' }}>
          <div style={{ flex: 1, minWidth: 260 }}>
            <Link href="/events/projects" style={{ fontSize: 12, fontWeight: 600, color: '#64748b', textDecoration: 'none' }}>← Все проекты</Link>
            <div style={{ fontSize: 22, fontWeight: 700, marginTop: 6 }}>{p.name}</div>
            <div style={{ fontSize: 13, color: '#64748b', marginTop: 4 }}>
              {[p.client, p.brand && p.brand !== p.client ? p.brand : null, p.event_date, p.manager ? `менеджер ${p.manager}` : null, p.contract_no ? `договор ${p.contract_no}` : null].filter(Boolean).join(' · ') || 'Данные появятся из загруженных файлов'}
            </div>
          </div>
          <Chips c={p.issue_counts} />
          {user?.role === 'admin' && <BtnOutline onClick={() => setConfirmDelete(true)} style={{ padding: '6px 12px', fontSize: 12 }}>Удалить проект</BtnOutline>}
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 12 }}>
          <Stat label="Продано клиенту" value={sold ? money(sold) : '—'} sub={s.contract_sum_vat ? 'по договору, с НДС' : s.estimate_total ? 'по смете, с АК и НДС' : 'нет сметы и договора'} />
          <Stat label="Расход" value={s.total_cost ? money(s.total_cost) : s.cost_vat ? money(s.cost_vat) : '—'} sub={s.cost_vat ? (s.total_cost && s.total_cost !== s.cost_vat ? 'с налогом, из учётного листа' : 'подрядчики, с НДС') : 'нет расходника'} />
          <Stat label="Не оплачено подрядчикам" value={s.unpaid === undefined ? '—' : money(s.unpaid)} sub={s.paid !== undefined ? `оплачено ${money(s.paid)}` : undefined} tone={s.unpaid && s.unpaid > 1 ? 'bad' : undefined} />
          <Stat label="Прибыль" value={s.profit === undefined ? '—' : money(s.profit)} sub={s.revenue_no_vat ? `выручка без НДС ${money(s.revenue_no_vat)}` : 'нужны расходник и сумма договора'} tone={s.profit === undefined ? undefined : s.profit < 0 ? 'bad' : 'good'} />
          <Stat label="Рентабельность" value={s.margin === undefined ? '—' : percent(s.margin)} tone={s.margin === undefined ? undefined : s.margin < 0.1 ? 'bad' : 'good'} />
        </div>

        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          {TABS.map((t) => {
            const on = t.id === tab
            const n = t.id === 'check' ? p.issue_counts.error + p.issue_counts.warning : t.id === 'files' ? p.documents.length : 0
            return (
              <Link key={t.id} href={`/events/projects?id=${p.id}&tab=${t.id}`} style={{ textDecoration: 'none' }}>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, padding: '9px 16px', borderRadius: 10, fontSize: 14, fontWeight: on ? 700 : 600, border: on ? '1px solid #1a6b3c' : '1px solid #e8e9ef', background: on ? '#e8f5ee' : '#fff', color: on ? '#1a6b3c' : '#64748b' }}>
                  {t.label}
                  {n > 0 && <span style={{ fontSize: 11, fontWeight: 700, padding: '1px 7px', borderRadius: 20, background: t.id === 'check' ? '#fef0f0' : '#f1f5f9', color: t.id === 'check' ? '#b91c1c' : '#64748b' }}>{n}</span>}
                </span>
              </Link>
            )
          })}
        </div>

        {error && <div style={{ background: '#fef0f0', color: '#b91c1c', borderRadius: 10, padding: '10px 14px', fontSize: 13 }}>{error}</div>}

        {tab === 'check' && (
          <CheckTab
            p={p} reviewing={reviewing || p.ai_review_status === 'running'} claudeReady={claudeReady}
            onReview={async () => {
              setReviewing(true)
              setError('')
              try {
                setP((await api.post<ProjectFull>(`event-control/projects/${p.id}/ai-review`)).data)
              } catch (e) {
                setError(apiError(e, 'Не удалось запустить ИИ-консультанта'))
              } finally {
                setReviewing(false)
              }
            }}
          />
        )}
        {tab === 'estimate' && (
          <EstimateTab p={p} onMark={mark} onVariant={async (name) => {
            try {
              setP((await api.patch<ProjectFull>(`event-control/projects/${p.id}`, { main_variant: name })).data)
            } catch (e) {
              setError(apiError(e, 'Не удалось сохранить'))
            }
          }} />
        )}
        {tab === 'expenses' && <ExpensesTab p={p} onMark={mark} />}
        {tab === 'files' && <FilesTab p={p} />}
      </div>

      <ConfirmModal
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        title={`Удалить проект «${p.name}»?`}
        message="Проект и все его загруженные файлы будут удалены. Вернуть их нельзя — только загрузить заново."
        confirmLabel="Удалить"
        danger
        onConfirm={async () => {
          try {
            await api.delete(`event-control/projects/${p.id}`)
            void router.push('/events/projects')
          } catch (e) {
            setError(apiError(e, 'Не удалось удалить'))
          }
        }}
      />
    </div>
  )
}

export default function EventProjectsPage() {
  const router = useRouter()
  const id = Number(router.query.id) || null
  const [rows, setRows] = useState<ProjectRow[] | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    if (id || !router.isReady) return
    api.get<ProjectRow[]>('event-control/projects').then((r) => setRows(r.data)).catch((e) => setError(apiError(e, 'Не удалось загрузить проекты')))
  }, [id, router.isReady])

  return (
    <Layout>
      <PageHeader title="Сметы и расходы" subtitle="Сметы для клиентов и расходники подрядчиков по проектам: сверка, ошибки, прибыль" />
      {id ? <ProjectDetail key={id} id={id} /> : (
        <div style={{ padding: '22px 24px 28px', overflowY: 'auto', flex: 1 }}>
          {error
            ? <div style={{ background: '#fef0f0', color: '#b91c1c', borderRadius: 10, padding: '12px 14px', fontSize: 13 }}>{error}</div>
            : rows === null ? <div style={{ fontSize: 13, color: '#8a8fa8' }}>Загрузка…</div> : <ProjectList rows={rows} />}
        </div>
      )}
    </Layout>
  )
}

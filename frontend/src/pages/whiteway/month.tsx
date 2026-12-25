import { useCallback, useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/router'
import Layout from '@/components/Layout'
import { PageHeader, Card, BtnPrimary, BtnOutline, ConfirmModal, Modal } from '@/components/ui'
import api from '@/lib/api'
import { apiError, dateTime, money, percent } from '@/lib/eventControl'
import {
  CostColumn, currentMonth, ExpenseRow, JournalRow, Meta, METHODS, NoSheet, parseMoney, PAY, PayState, ProjectRow,
  Sheet, shiftMonth, shortDate, SubscriptionRow, today,
} from '@/lib/whiteway'

type Data = Sheet | NoSheet
type Mode = 'edit' | 'pay'
type Tab = 'table' | 'todo' | 'journal'
/** Что оплачиваем: приход проекта, ячейка расхода проекта или строка постоянных/ЗП */
interface PayTarget { rowId: number; kind: 'income' | 'expense'; costKey: string; title: string; state: PayState }

const th: React.CSSProperties = { textAlign: 'left', fontSize: 10, fontWeight: 700, color: '#64748b', textTransform: 'uppercase', letterSpacing: '.04em', padding: '9px 10px', borderBottom: '1px solid #dfe3ea', borderRight: '1px solid #eef0f4', whiteSpace: 'nowrap', background: '#f4f6f9' }
const thR: React.CSSProperties = { ...th, textAlign: 'right' }
const td: React.CSSProperties = { fontSize: 13, padding: '0 10px', height: 36, borderBottom: '1px solid #eef0f4', borderRight: '1px solid #f4f5f8', color: '#1a1d23', whiteSpace: 'nowrap' }
const tdR: React.CSSProperties = { ...td, textAlign: 'right', fontVariantNumeric: 'tabular-nums' }
const totalTd: React.CSSProperties = { ...tdR, fontWeight: 700, background: '#f8fafc', borderTop: '1px solid #dfe3ea' }
const blockTitle: React.CSSProperties = { padding: '12px 16px', fontSize: 14, fontWeight: 700, color: '#1f5fa8', borderBottom: '1px solid #e8e9ef', display: 'flex', alignItems: 'center', gap: 10 }
const inputBase: React.CSSProperties = { width: '100%', height: 30, border: '1px solid transparent', borderRadius: 6, background: 'transparent', fontSize: 13, fontFamily: 'inherit', color: '#1a1d23', padding: '0 6px', outline: 'none' }

/** Ячейка-инпут как в таблице: сохраняет при уходе с поля или Enter. */
function Cell({ value, onSave, numeric, placeholder, type }: {
  value: string | number | null; onSave: (v: string) => void; numeric?: boolean; placeholder?: string; type?: string
}) {
  const shown = value === null || value === undefined || value === 0 ? '' : numeric ? money(Number(value)) : String(value)
  const [v, setV] = useState(shown)
  const [focus, setFocus] = useState(false)
  useEffect(() => { if (!focus) setV(shown) }, [shown, focus])
  return (
    <input
      type={type ?? 'text'} value={v} placeholder={placeholder} inputMode={numeric ? 'decimal' : undefined}
      onChange={(e) => setV(e.target.value)}
      onFocus={(e) => { setFocus(true); if (numeric) setV(value ? String(value) : ''); requestAnimationFrame(() => e.target.select?.()) }}
      onBlur={() => { setFocus(false); if (v.trim() !== (numeric ? (value ? String(value) : '') : shown)) onSave(v.trim()) }}
      onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur() }}
      style={{ ...inputBase, textAlign: numeric ? 'right' : 'left', borderColor: focus ? '#1a6b3c' : 'transparent', background: focus ? '#fff' : 'transparent' }}
    />
  )
}

/** Ячейка оплаты: цвет по статусу, дата последней оплаты, клик открывает окно оплаты. */
function PayCell({ s, onClick, fileRed }: { s: PayState; onClick?: () => void; fileRed?: boolean }) {
  if (s.status === 'none') return <span style={{ color: '#cbd5e1' }}>—</span>
  const st = PAY[s.status]
  return (
    <button
      type="button" onClick={onClick} disabled={!onClick}
      title={`${st.label}: оплачено ${money(s.paid)} из ${money(s.amount)}${fileRed ? ' · в файле отмечено красным' : ''}`}
      style={{ display: 'inline-flex', flexDirection: 'column', alignItems: 'flex-end', gap: 0, padding: '2px 8px', borderRadius: 7, border: `1px solid ${st.border}33`, background: st.bg, color: st.fg, fontFamily: 'inherit', fontSize: 13, fontWeight: 600, cursor: onClick ? 'pointer' : 'default', lineHeight: 1.2, fontVariantNumeric: 'tabular-nums' }}
    >
      <span>{money(s.status === 'partial' ? s.paid : s.amount)}{s.status === 'partial' && <span style={{ fontWeight: 400 }}> / {money(s.amount)}</span>}</span>
      <span style={{ fontSize: 10, fontWeight: 500 }}>
        {s.status === 'unpaid' ? 'не оплачено' : s.status === 'partial' ? `частично · ${shortDate(s.last_paid_on)}` : `оплачено ${shortDate(s.last_paid_on)}`}
      </span>
    </button>
  )
}

function Stat({ label, value, sub, tone }: { label: string; value: string; sub?: React.ReactNode; tone?: 'good' | 'bad' }) {
  return (
    <div style={{ background: '#fff', border: '1px solid #e8e9ef', borderRadius: 12, padding: '14px 16px' }}>
      <div style={{ fontSize: 11, fontWeight: 700, color: '#8a8fa8', textTransform: 'uppercase', letterSpacing: '.05em' }}>{label}</div>
      <div style={{ fontSize: 21, fontWeight: 700, marginTop: 6, color: tone === 'good' ? '#1a6b3c' : tone === 'bad' ? '#b91c1c' : '#1a1d23', fontVariantNumeric: 'tabular-nums' }}>{value}</div>
      {sub && <div style={{ fontSize: 12, color: '#64748b', marginTop: 4 }}>{sub}</div>}
    </div>
  )
}

/** Окно оплаты: история фактов + новая оплата с датой. */
function PayModal({ target, canMoney, onClose, onAdd, onDelete }: {
  target: PayTarget | null; canMoney: boolean; onClose: () => void
  onAdd: (t: PayTarget, v: { amount: number; paid_on: string; method: string; note: string }) => Promise<string | null>
  onDelete: (factId: number) => Promise<string | null>
}) {
  const [amount, setAmount] = useState('')
  const [paidOn, setPaidOn] = useState(today())
  const [method, setMethod] = useState('transfer')
  const [note, setNote] = useState('')
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  const left = target?.state.left ?? 0
  useEffect(() => { setAmount(left > 0 ? String(Math.round(left)) : ''); setErr(''); setNote('') }, [target?.rowId, target?.costKey, target?.kind, left])
  if (!target) return null
  const s = target.state
  const income = target.kind === 'income'
  const fld: React.CSSProperties = { padding: '8px 10px', borderRadius: 8, border: '1px solid #dfe3ea', fontSize: 14, fontFamily: 'inherit', outline: 'none', width: '100%' }
  const submit = async () => {
    const n = parseMoney(amount)
    if (!n || Number.isNaN(n) || n <= 0) return setErr('Укажите сумму')
    if (!paidOn) return setErr('Укажите дату оплаты')
    setBusy(true)
    const e = await onAdd(target, { amount: n, paid_on: paidOn, method, note })
    setBusy(false)
    setErr(e ?? '')
    if (!e && n >= left - 0.5) onClose() // закрыто полностью — окно больше не нужно
  }
  return (
    <Modal open onClose={onClose} title={income ? 'Поступление от клиента' : 'Выплата расхода'} width={520}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <div>
          <div style={{ fontSize: 15, fontWeight: 700 }}>{target.title}</div>
          <div style={{ fontSize: 13, color: '#64748b', marginTop: 4 }}>
            {income ? 'По договору' : 'К выплате'} <b style={{ color: '#1a1d23' }}>{money(s.amount)}</b> · оплачено <b style={{ color: '#1a6b3c' }}>{money(s.paid)}</b> · осталось{' '}
            <b style={{ color: s.left > 0.5 ? '#b91c1c' : '#1a6b3c' }}>{money(s.left)}</b>
          </div>
        </div>
        {s.facts.length > 0 && (
          <div style={{ border: '1px solid #e8e9ef', borderRadius: 10, overflow: 'hidden' }}>
            {s.facts.map((f) => (
              <div key={f.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 12px', borderBottom: '1px solid #f1f2f6', fontSize: 13 }}>
                <b style={{ width: 74 }}>{shortDate(f.paid_on)}</b>
                <span style={{ flex: 1, fontVariantNumeric: 'tabular-nums' }}>{money(f.amount)} <span style={{ color: '#8a8fa8' }}>· {METHODS[f.method] ?? f.method}{f.note ? ` · ${f.note}` : ''}{f.created_by ? ` · ${f.created_by}` : ''}</span></span>
                {canMoney && <button type="button" title="Удалить оплату" onClick={async () => setErr((await onDelete(f.id)) ?? '')} style={{ border: 'none', background: 'none', color: '#b91c1c', cursor: 'pointer', fontSize: 13, fontFamily: 'inherit' }}>Удалить</button>}
              </div>
            ))}
          </div>
        )}
        {canMoney ? (
          <>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 10 }}>
              <label style={{ fontSize: 12, color: '#64748b' }}>Сумма<input value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" style={{ ...fld, marginTop: 4 }} /></label>
              <label style={{ fontSize: 12, color: '#64748b' }}>Дата оплаты<input type="date" value={paidOn} max={today()} onChange={(e) => setPaidOn(e.target.value)} style={{ ...fld, marginTop: 4 }} /></label>
              <label style={{ fontSize: 12, color: '#64748b' }}>Способ
                <select value={method} onChange={(e) => setMethod(e.target.value)} style={{ ...fld, marginTop: 4 }}>
                  {Object.entries(METHODS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                </select>
              </label>
            </div>
            <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Комментарий: аванс, № платёжки…" style={fld} />
            {err && <div style={{ fontSize: 13, color: '#b91c1c' }}>{err}</div>}
            <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
              <BtnPrimary disabled={busy} onClick={() => void submit()}>{busy ? 'Сохраняю…' : income ? 'Отметить поступление' : 'Отметить выплату'}</BtnPrimary>
              <span style={{ fontSize: 12, color: '#8a8fa8' }}>Сумма меньше остатка — запишется как частичная оплата.</span>
            </div>
          </>
        ) : <div style={{ fontSize: 13, color: '#8a8fa8' }}>Отмечать оплаты могут администратор, финансист и бухгалтер.</div>}
      </div>
    </Modal>
  )
}

const ACTION_LABEL: Record<JournalRow['action'], { text: string; fg: string; bg: string }> = {
  created: { text: 'создано', fg: '#1a6b3c', bg: '#e3f4ea' },
  linked: { text: 'найдено, не менялось', fg: '#475569', bg: '#f1f5f9' },
  updated: { text: 'изменено', fg: '#b45309', bg: '#fff3dc' },
}

function Journal({ sheetId, stamp }: { sheetId: number; stamp: string }) {
  const [rows, setRows] = useState<JournalRow[] | null>(null)
  const [all, setAll] = useState(false)
  useEffect(() => { api.get<JournalRow[]>(`whiteway/sheet/${sheetId}/journal`).then((r) => setRows(r.data)).catch(() => setRows([])) }, [sheetId, stamp])
  if (rows === null) return <Card><div style={{ padding: 18, fontSize: 13, color: '#8a8fa8' }}>Загрузка…</div></Card>
  const shown = all ? rows : rows.filter((r) => !r.reverted)
  const bySection = new Map<string, number>()
  rows.filter((r) => !r.reverted && r.action !== 'linked').forEach((r) => bySection.set(r.section, (bySection.get(r.section) ?? 0) + 1))
  return (
    <Card>
      <div style={{ padding: '14px 16px', borderBottom: '1px solid #e8e9ef', display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        <b style={{ fontSize: 14 }}>Куда записаны данные листа</b>
        {Array.from(bySection.entries()).map(([k, n]) => <span key={k} style={{ fontSize: 12, fontWeight: 600, padding: '3px 9px', borderRadius: 20, background: '#eef2ff', color: '#3730a3' }}>{k} · {n}</span>)}
        <span style={{ flex: 1 }} />
        <label style={{ fontSize: 12, color: '#64748b', display: 'flex', gap: 6, alignItems: 'center', cursor: 'pointer' }}>
          <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} /> показывать откаченное
        </label>
      </div>
      {shown.length === 0 ? (
        <div style={{ padding: '26px 16px', fontSize: 13, color: '#8a8fa8' }}>Лист ещё не проведён — в разделы системы ничего не записано. Нажмите «Провести», и здесь появится список: какая строка листа в какой раздел попала.</div>
      ) : (
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead><tr><th style={th}>Раздел системы</th><th style={th}>Что записано</th><th style={thR}>Сумма</th><th style={th}>Действие</th><th style={th}>Строка листа</th><th style={th}>Когда · кто</th></tr></thead>
            <tbody>
              {shown.map((r) => (
                <tr key={r.id} style={{ opacity: r.reverted ? 0.45 : 1 }}>
                  <td style={{ ...td, fontWeight: 600 }}>{r.section}</td>
                  <td style={{ ...td, whiteSpace: 'normal', textDecoration: r.reverted ? 'line-through' : undefined }}>{r.label}</td>
                  <td style={tdR}>{r.amount === null ? '—' : money(r.amount)}</td>
                  <td style={td}><span style={{ fontSize: 11, fontWeight: 700, padding: '2px 8px', borderRadius: 6, background: ACTION_LABEL[r.action].bg, color: ACTION_LABEL[r.action].fg }}>{r.reverted ? 'откачено' : ACTION_LABEL[r.action].text}</span></td>
                  <td style={{ ...td, color: '#64748b' }}>{r.row_name || '—'}</td>
                  <td style={{ ...td, color: '#8a8fa8', fontSize: 12 }}>{dateTime(r.created_at)} · {r.created_by}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  )
}

function TodoList({ title, tone, items, empty }: { title: string; tone: 'bad' | 'warn'; empty: string; items: { key: string; name: string; sub?: string; amount: number; onClick?: () => void; action?: string }[] }) {
  const sum = items.reduce((a, b) => a + b.amount, 0)
  const fg = tone === 'bad' ? '#b91c1c' : '#b45309'
  return (
    <Card>
      <div style={{ padding: '12px 16px', borderBottom: '1px solid #e8e9ef', display: 'flex', alignItems: 'center', gap: 10 }}>
        <b style={{ fontSize: 14 }}>{title}</b>
        <span style={{ fontSize: 12, fontWeight: 700, padding: '2px 8px', borderRadius: 20, background: items.length ? (tone === 'bad' ? '#fef0f0' : '#fff3dc') : '#e3f4ea', color: items.length ? fg : '#1a6b3c' }}>{items.length || '✓'}</span>
        <span style={{ flex: 1 }} />
        {items.length > 0 && <b style={{ color: fg, fontVariantNumeric: 'tabular-nums' }}>{money(sum)}</b>}
      </div>
      {items.length === 0 ? <div style={{ padding: '14px 16px', fontSize: 13, color: '#8a8fa8' }}>{empty}</div> : items.map((i) => (
        <div key={i.key} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '9px 16px', borderBottom: '1px solid #f1f2f6', fontSize: 13 }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <b>{i.name}</b>{i.sub && <span style={{ color: '#8a8fa8' }}> · {i.sub}</span>}
          </div>
          <b style={{ color: fg, fontVariantNumeric: 'tabular-nums' }}>{money(i.amount)}</b>
          {i.onClick && <BtnOutline onClick={i.onClick} style={{ padding: '5px 10px', fontSize: 12 }}>{i.action}</BtnOutline>}
        </div>
      ))}
    </Card>
  )
}

export default function WhitewayMonthPage() {
  const router = useRouter()
  const month = typeof router.query.month === 'string' && /^\d{4}-\d{2}$/.test(router.query.month) ? router.query.month : currentMonth()
  const [data, setData] = useState<Data | null>(null)
  const [meta, setMeta] = useState<Meta | null>(null)
  const [error, setError] = useState('')
  const [info, setInfo] = useState('')
  const [mode, setMode] = useState<Mode>('edit')
  const [tab, setTab] = useState<Tab>('table')
  const [pay, setPay] = useState<PayTarget | null>(null)
  const [confirm, setConfirm] = useState<'post' | 'rollback' | 'delete' | null>(null)
  const [bulk, setBulk] = useState<{ what: string; label: string } | null>(null)
  const [bulkDate, setBulkDate] = useState(today())
  const [bulkMethod, setBulkMethod] = useState('transfer')
  const [upload, setUpload] = useState<{ file: File; sheets: string[]; sheet: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)

  const apply = useCallback((d: Data) => {
    setData(d)
    if (d.exists && d.status === 'posted') setMode('pay')
  }, [])
  const load = useCallback(() => {
    setError('')
    api.get<Data>('whiteway/sheet', { params: { month } }).then((r) => apply(r.data)).catch((e) => setError(apiError(e, 'Не удалось открыть лист')))
    api.get<Meta>('whiteway/meta').then((r) => setMeta(r.data)).catch(() => undefined)
  }, [month, apply])
  useEffect(() => { if (router.isReady) { setData(null); setInfo(''); setTab('table'); setMode('edit'); load() } }, [router.isReady, load])

  const sheet = data?.exists ? data : null
  const none: NoSheet | null = data && !data.exists ? (data as NoSheet) : null
  const draft = sheet?.status === 'draft'
  const canMoney = !!meta?.can_money
  const editing = !!draft && mode === 'edit'
  const go = (m: string) => void router.push({ pathname: '/whiteway/month', query: { month: m } }, undefined, { shallow: true })

  /** Любой запрос, который возвращает обновлённый лист. */
  const call = async (fn: () => Promise<{ data: Data }>, fallback: string): Promise<string | null> => {
    try {
      const r = await fn()
      apply(r.data)
      setError('')
      return null
    } catch (e) {
      const msg = apiError(e, fallback)
      setError(msg)
      return msg
    }
  }
  const patch = (rowId: number, body: Record<string, unknown>) => void call(() => api.patch<Sheet>(`whiteway/rows/${rowId}`, body), 'Не удалось сохранить')
  const num = (raw: string): number | null | undefined => {
    const n = parseMoney(raw)
    if (Number.isNaN(n)) { setError('Введите число'); return undefined }
    return n
  }
  const addRow = (block: string) => sheet && void call(() => api.post<Sheet>(`whiteway/sheet/${sheet.id}/rows`, { block }), 'Не удалось добавить строку')
  const delRow = (rowId: number) => void call(() => api.delete<Sheet>(`whiteway/rows/${rowId}`), 'Не удалось удалить строку')
  const saveColumns = (cols: CostColumn[]) => sheet && void call(() => api.put<Sheet>(`whiteway/sheet/${sheet.id}/columns`, { columns: cols }), 'Не удалось сохранить колонки')

  const pickFile = async (file: File | undefined) => {
    if (!file) return
    setBusy(true)
    setError('')
    try {
      const fd = new FormData()
      fd.append('month', month)
      fd.append('file', file)
      const r = await api.post<{ sheets: string[]; suggested: string | null }>('whiteway/import/inspect', fd)
      setUpload({ file, sheets: r.data.sheets, sheet: r.data.suggested ?? r.data.sheets[0] ?? '' })
    } catch (e) {
      setError(apiError(e, 'Не удалось прочитать файл'))
    } finally {
      setBusy(false)
      if (fileRef.current) fileRef.current.value = ''
    }
  }
  const runImport = async () => {
    if (!upload) return
    setBusy(true)
    const fd = new FormData()
    fd.append('month', month)
    fd.append('sheet_name', upload.sheet)
    fd.append('file', upload.file)
    const e = await call(() => api.post<Sheet>('whiteway/import', fd), 'Не удалось загрузить файл')
    setBusy(false)
    if (!e) { setUpload(null); setInfo('Файл разобран в черновик. Проверьте строки и нажмите «Провести» — до этого в финансы ничего не попадает.') }
  }

  const stamp = sheet ? `${sheet.status}-${sheet.posted_at}-${sheet.totals.received}-${sheet.totals.expense_paid}` : ''
  const delBtn = (id: number) => editing && (
    <button type="button" title="Удалить строку" onClick={() => delRow(id)} style={{ border: 'none', background: 'none', color: '#cbd5e1', cursor: 'pointer', fontSize: 15, padding: 0 }}>×</button>
  )
  const payBtn = (rowId: number, kind: 'income' | 'expense', costKey: string, title: string, state: PayState, fileRed?: boolean) =>
    <PayCell s={state} fileRed={fileRed} onClick={() => setPay({ rowId, kind, costKey, title, state })} />

  // «Что сделать»
  const todoIncome = sheet ? sheet.rows.project.filter((r) => r.income.left > 0.5) : []
  const todoCosts = sheet ? sheet.rows.project.flatMap((r) => sheet.cost_columns.filter((c) => (r.costs[c.key]?.left ?? 0) > 0.5).map((c) => ({ r, c, s: r.costs[c.key] }))) : []
  const todoSalary = sheet ? sheet.rows.salary.filter((r) => r.pay.left > 0.5) : []
  const todoFixed = sheet ? sheet.rows.fixed.filter((r) => r.pay.left > 0.5) : []
  const todoLoss = sheet ? sheet.rows.project.filter((r) => r.profit < 0 || (r.contract_sum <= 0 && r.cost_total > 0)) : []
  const todoCount = todoIncome.length + todoCosts.length + todoSalary.length + todoFixed.length + todoLoss.length
  // Актуальное состояние открытой в окне оплаты (после сохранения факта окно не закрывается)
  const livePay: PayTarget | null = pay && sheet ? (() => {
    const p = sheet.rows.project.find((r) => r.id === pay.rowId)
    if (p) return { ...pay, state: pay.kind === 'income' ? p.income : (p.costs[pay.costKey] ?? pay.state) }
    const e = [...sheet.rows.fixed, ...sheet.rows.salary].find((r) => r.id === pay.rowId)
    return e ? { ...pay, state: e.pay } : pay
  })() : null

  const t = sheet?.totals
  const nCols = sheet ? 8 + sheet.cost_columns.length : 8

  return (
    <Layout>
      <PageHeader title="Лист месяца" subtitle="Проекты, постоянные расходы, ЗП и подписки за месяц — как в привычной таблице. После проведения данные расходятся по разделам системы." />
      <div style={{ padding: '18px 24px 32px', overflowY: 'auto', flex: 1 }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          {/* Месяц и действия */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <BtnOutline onClick={() => go(shiftMonth(month, -1))} style={{ padding: '7px 12px' }}>←</BtnOutline>
            <div style={{ fontSize: 20, fontWeight: 700, minWidth: 170, textAlign: 'center' }}>{data?.month_label ?? month}</div>
            <BtnOutline onClick={() => go(shiftMonth(month, 1))} style={{ padding: '7px 12px' }}>→</BtnOutline>
            {sheet && (
              <span style={{ fontSize: 12, fontWeight: 700, padding: '4px 10px', borderRadius: 20, background: draft ? '#fff3dc' : '#e3f4ea', color: draft ? '#b45309' : '#1a6b3c' }}>
                {draft ? 'Черновик — в финансы не записан' : `Проведён ${dateTime(sheet.posted_at)} · ${sheet.posted_by ?? ''}`}
              </span>
            )}
            <span style={{ flex: 1 }} />
            <input ref={fileRef} type="file" accept=".xlsx,.xlsm" style={{ display: 'none' }} onChange={(e) => void pickFile(e.target.files?.[0])} />
            {sheet && draft && <BtnOutline disabled={busy} onClick={() => fileRef.current?.click()}>Загрузить файл заново</BtnOutline>}
            {sheet && draft && canMoney && <BtnOutline onClick={() => setConfirm('delete')}>Удалить лист</BtnOutline>}
            {sheet && draft && canMoney && <BtnPrimary onClick={() => setConfirm('post')}>Провести в систему</BtnPrimary>}
            {sheet && !draft && canMoney && <BtnOutline onClick={() => setConfirm('rollback')}>↩ Откатить проведение</BtnOutline>}
          </div>

          {error && <div style={{ background: '#fef0f0', color: '#b91c1c', borderRadius: 10, padding: '10px 14px', fontSize: 13 }}>{error}</div>}
          {info && <div style={{ background: '#e8f5ee', color: '#1a6b3c', borderRadius: 10, padding: '10px 14px', fontSize: 13 }}>{info}</div>}
          {!data && !error && <div style={{ fontSize: 13, color: '#8a8fa8' }}>Загрузка…</div>}

          {/* Листа ещё нет */}
          {none && (
            <Card>
              <div style={{ padding: '26px 24px', display: 'flex', flexDirection: 'column', gap: 16 }}>
                <div>
                  <div style={{ fontSize: 16, fontWeight: 700 }}>Листа за {none.month_label.toLowerCase()} ещё нет</div>
                  <div style={{ fontSize: 13, color: '#64748b', marginTop: 4 }}>Выберите, с чего начать. Лист создаётся черновиком: пока вы его не проведёте, в Проекты, ДДС и Projects Cost ничего не попадёт.</div>
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(230px, 1fr))', gap: 12 }}>
                  {[
                    { icon: '📥', title: 'Загрузить таблицу', text: 'Выгрузка из Google Таблиц в .xlsx. Система сама найдёт блоки и разложит строки; красные строки отметит как неоплаченные.', run: () => fileRef.current?.click() },
                    ...(none.prev_month ? [{ icon: '📋', title: 'Скопировать с прошлого листа', text: 'Те же проекты, сотрудники и постоянные расходы с суммами. Оплаты не копируются — у каждого месяца свои.', run: () => void call(() => api.post<Sheet>('whiteway/sheet', { month, mode: 'copy' }), 'Не удалось создать лист') }] : []),
                    { icon: '✏️', title: 'Пустой лист', text: 'Заполнить вручную прямо в таблице, как в привычном файле.', run: () => void call(() => api.post<Sheet>('whiteway/sheet', { month, mode: 'empty' }), 'Не удалось создать лист') },
                  ].map((o) => (
                    <button key={o.title} type="button" disabled={busy} onClick={o.run} style={{ textAlign: 'left', padding: '16px 18px', borderRadius: 12, border: '1px solid #dfe3ea', background: '#fff', cursor: 'pointer', fontFamily: 'inherit' }}>
                      <div style={{ fontSize: 22 }}>{o.icon}</div>
                      <div style={{ fontSize: 14, fontWeight: 700, marginTop: 8 }}>{o.title}</div>
                      <div style={{ fontSize: 12, color: '#64748b', marginTop: 4, lineHeight: 1.45 }}>{o.text}</div>
                    </button>
                  ))}
                </div>
              </div>
            </Card>
          )}

          {sheet && t && (
            <>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: 12 }}>
                <Stat label="Оборот по договорам" value={money(t.turnover)} sub={`${sheet.rows.project.length} проектов`} />
                <Stat label="Получено от клиентов" value={money(t.received)} tone={t.receivable > 0.5 ? undefined : 'good'} sub={t.receivable > 0.5 ? <>не получено <b style={{ color: '#b91c1c' }}>{money(t.receivable)}</b></> : 'всё получено'} />
                <Stat label="Расход за месяц" value={money(t.expense)} sub={t.expense_left > 0.5 ? <>не выплачено <b style={{ color: '#b91c1c' }}>{money(t.expense_left)}</b></> : 'всё выплачено'} />
                <Stat label="Прибыль по плану" value={money(t.profit)} tone={t.profit < 0 ? 'bad' : 'good'} sub={t.margin === null ? undefined : `рентабельность ${percent(t.margin)}`} />
                <Stat label="По факту денег" value={money(t.cash_profit)} tone={t.cash_profit < 0 ? 'bad' : 'good'} sub="получено − выплачено" />
              </div>

              {sheet.import_id && (
                <div style={{ padding: '9px 14px', borderRadius: 10, background: '#f0f6ff', fontSize: 12.5, color: '#334155', marginBottom: 12 }}>
                  Лист загружен из книги P&L за год. <a href={`/whiteway/import?id=${sheet.import_id}`} style={{ color: '#1f5fa8', fontWeight: 600 }}>Открыть импорт</a> — там видно, что записано по всем месяцам, и можно откатить всё сразу.
                </div>
              )}
              {sheet.import_report && draft && (
                <div style={{ background: '#f1f5ff', border: '1px solid #d6e0ff', borderRadius: 12, padding: '12px 16px', fontSize: 13, color: '#1e3a8a', lineHeight: 1.55 }}>
                  <b>Из файла «{sheet.import_report.filename}», вкладка «{sheet.import_report.sheet}»:</b>{' '}
                  проектов {sheet.import_report.counts.projects}, постоянных расходов {sheet.import_report.counts.fixed}, строк ЗП {sheet.import_report.counts.salary}, подписок {sheet.import_report.counts.subscriptions}.
                  {' '}Колонки расходов: {sheet.import_report.cost_columns.join(', ') || '—'}.
                  {sheet.import_report.unpaid_in_file.length > 0 && <> Красным в файле (оплаты не было): <b>{sheet.import_report.unpaid_in_file.join(', ')}</b>.</>}
                </div>
              )}

              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                {([['table', 'Таблица', 0], ['todo', 'Что сделать', todoCount], ['journal', 'Куда записано', 0]] as [Tab, string, number][]).map(([id, label, n]) => (
                  <button key={id} type="button" onClick={() => setTab(id)} style={{ display: 'inline-flex', alignItems: 'center', gap: 8, padding: '8px 15px', borderRadius: 10, fontSize: 14, fontWeight: tab === id ? 700 : 600, fontFamily: 'inherit', cursor: 'pointer', border: tab === id ? '1px solid #1a6b3c' : '1px solid #e8e9ef', background: tab === id ? '#e8f5ee' : '#fff', color: tab === id ? '#1a6b3c' : '#64748b' }}>
                    {label}{n > 0 && <span style={{ fontSize: 11, fontWeight: 700, padding: '1px 7px', borderRadius: 20, background: '#fef0f0', color: '#b91c1c' }}>{n}</span>}
                  </button>
                ))}
                <span style={{ flex: 1 }} />
                {tab === 'table' && draft && (
                  <div style={{ display: 'inline-flex', border: '1px solid #dfe3ea', borderRadius: 10, overflow: 'hidden' }}>
                    {([['edit', '✏️ Суммы'], ['pay', '💳 Оплаты']] as [Mode, string][]).map(([m, l]) => (
                      <button key={m} type="button" onClick={() => setMode(m)} style={{ padding: '7px 14px', border: 'none', fontSize: 13, fontWeight: 600, fontFamily: 'inherit', cursor: 'pointer', background: mode === m ? '#1a1d23' : '#fff', color: mode === m ? '#fff' : '#64748b' }}>{l}</button>
                    ))}
                  </div>
                )}
                {tab === 'table' && !editing && canMoney && (
                  <select value="" onChange={(e) => { const o = e.target.selectedOptions[0]; if (e.target.value) { setBulk({ what: e.target.value, label: o.text }); setBulkDate(today()) } }} style={{ padding: '8px 10px', borderRadius: 10, border: '1px solid #dfe3ea', fontSize: 13, fontFamily: 'inherit', background: '#fff', color: '#1a1d23' }}>
                    <option value="">Отметить одной датой…</option>
                    <option value="salary">Всю ЗП как выплаченную</option>
                    <option value="fixed">Все постоянные расходы как выплаченные</option>
                    <option value="project_costs">Все расходы по проектам как выплаченные</option>
                    <option value="expenses">Все расходы листа как выплаченные</option>
                    <option value="income_file">Поступления как в файле (кроме красных)</option>
                  </select>
                )}
              </div>

              {tab === 'table' && (
                <>
                  {!draft && <div style={{ fontSize: 12, color: '#8a8fa8', marginTop: -6 }}>Лист проведён: суммы закрыты от правок. Нажмите на ячейку, чтобы отметить оплату с датой. Чтобы исправить суммы — откатите проведение.</div>}
                  {draft && mode === 'pay' && <div style={{ fontSize: 12, color: '#8a8fa8', marginTop: -6 }}>Оплаты, отмеченные в черновике, попадут в систему вместе с проведением листа.</div>}

                  {/* Расходы по проекту */}
                  <Card>
                    <div style={blockTitle}>Расходы по проекту
                      {editing && <BtnOutline onClick={() => { const label = window.prompt('Название новой колонки расходов (например, «Монтажёр»)'); if (label?.trim()) saveColumns([...sheet.cost_columns, { key: '', label: label.trim(), flow_category: 'contractor', cost_category: 'contractor' }]) }} style={{ padding: '4px 10px', fontSize: 12 }}>+ колонка расходов</BtnOutline>}
                    </div>
                    <div style={{ overflowX: 'auto' }}>
                      <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 1100 }}>
                        <thead>
                          <tr>
                            <th style={{ ...th, width: 34 }}>№</th><th style={{ ...th, minWidth: 170 }}>Наименование проекта</th><th style={th}>Дата начала</th><th style={th}>PM</th>
                            <th style={thR}>Стоим-ть по дог-ру</th><th style={thR}>Оплата факт</th>
                            {sheet.cost_columns.map((c) => (
                              <th key={c.key} style={{ ...thR, cursor: editing ? 'pointer' : undefined }} title={editing ? 'Переименовать или удалить колонку' : undefined}
                                onClick={() => {
                                  if (!editing) return
                                  const label = window.prompt('Название колонки. Оставьте пустым, чтобы удалить колонку (суммы в ней пропадут).', c.label)
                                  if (label === null) return
                                  saveColumns(label.trim() ? sheet.cost_columns.map((x) => (x.key === c.key ? { ...x, label: label.trim() } : x)) : sheet.cost_columns.filter((x) => x.key !== c.key))
                                }}>{c.label}</th>
                            ))}
                            <th style={thR}>Итого расход</th><th style={thR}>Грязная прибыль</th>
                          </tr>
                        </thead>
                        <tbody>
                          {sheet.rows.project.length === 0 && <tr><td colSpan={nCols} style={{ ...td, color: '#8a8fa8', textAlign: 'center', height: 54 }}>Проектов нет</td></tr>}
                          {sheet.rows.project.map((r: ProjectRow, i) => {
                            const rowBg = r.income.status === 'unpaid' ? '#fffafa' : r.income.status === 'paid' ? '#f7fcf9' : undefined
                            return (
                              <tr key={r.id} style={{ background: rowBg }}>
                                <td style={{ ...td, color: '#8a8fa8', borderLeft: `4px solid ${PAY[r.income.status].border}` }}>{editing ? delBtn(r.id) : i + 1}</td>
                                <td style={{ ...td, fontWeight: 600 }}>{editing ? <Cell value={r.name} placeholder="Название" onSave={(v) => patch(r.id, { name: v })} /> : r.name}</td>
                                <td style={td}>{editing ? <Cell type="date" value={r.start_date} onSave={(v) => patch(r.id, v ? { start_date: v } : { clear_start_date: true })} /> : r.start_date ? shortDate(r.start_date) : <span style={{ color: '#cbd5e1' }}>—</span>}</td>
                                <td style={td}>{editing ? <Cell value={r.pm} placeholder="PM" onSave={(v) => patch(r.id, { pm: v })} /> : r.pm || <span style={{ color: '#cbd5e1' }}>—</span>}</td>
                                <td style={{ ...tdR, fontWeight: 600, color: r.income.status === 'unpaid' ? '#b91c1c' : undefined }}>
                                  {editing ? <Cell numeric value={r.contract_sum} onSave={(v) => { const n = num(v); if (n !== undefined) patch(r.id, { contract_sum: n ?? 0 }) }} /> : r.contract_sum ? money(r.contract_sum) : <span style={{ color: '#cbd5e1' }}>—</span>}
                                </td>
                                <td style={tdR}>
                                  {r.income.status === 'none' ? <span style={{ color: '#cbd5e1' }}>—</span> : payBtn(r.id, 'income', '', r.name, r.income, r.file_unpaid)}
                                  {r.file_unpaid && r.income.status === 'unpaid' && <span title="В файле строка была красной: оплаты не было" style={{ marginLeft: 6, fontSize: 11, color: '#b91c1c' }}>● файл</span>}
                                </td>
                                {sheet.cost_columns.map((c) => {
                                  const s = r.costs[c.key]
                                  return (
                                    <td key={c.key} style={tdR}>
                                      {editing
                                        ? <Cell numeric value={s?.amount ?? 0} onSave={(v) => { const n = num(v); if (n !== undefined) patch(r.id, { costs: { [c.key]: n ?? 0 } }) }} />
                                        : s && s.status !== 'none' ? payBtn(r.id, 'expense', c.key, `${c.label} · ${r.name}`, s) : <span style={{ color: '#e2e8f0' }}>—</span>}
                                    </td>
                                  )
                                })}
                                <td style={{ ...tdR, fontWeight: 600 }}>{money(r.cost_total)}</td>
                                <td style={{ ...tdR, fontWeight: 700, color: r.profit < 0 ? '#b91c1c' : '#1a6b3c' }}>{money(r.profit)}</td>
                              </tr>
                            )
                          })}
                          <tr>
                            <td style={{ ...totalTd, textAlign: 'left' }} colSpan={4}>Total по проектам</td>
                            <td style={totalTd}>{money(t.turnover)}</td>
                            <td style={{ ...totalTd, color: t.receivable > 0.5 ? '#b45309' : '#1a6b3c' }}>{money(t.received)}</td>
                            {sheet.cost_columns.map((c) => <td key={c.key} style={totalTd}>{money(sheet.rows.project.reduce((a, r) => a + (r.costs[c.key]?.amount ?? 0), 0))}</td>)}
                            <td style={totalTd}>{money(t.project_costs)}</td>
                            <td style={{ ...totalTd, color: t.turnover - t.project_costs < 0 ? '#b91c1c' : '#1a6b3c' }}>{money(t.turnover - t.project_costs)}</td>
                          </tr>
                        </tbody>
                      </table>
                    </div>
                    {editing && <div style={{ padding: '10px 16px' }}><BtnOutline onClick={() => addRow('project')} style={{ padding: '6px 12px', fontSize: 12 }}>+ проект</BtnOutline></div>}
                  </Card>

                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(420px, 1fr))', gap: 16, alignItems: 'start' }}>
                    {/* Постоянные расходы */}
                    <Card>
                      <div style={blockTitle}>Постоянные расходы</div>
                      <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                        <thead><tr><th style={{ ...th, width: 34 }}>№</th><th style={th}>Наименование</th><th style={th}>Статья ДДС</th><th style={thR}>{editing ? 'Стоимость' : 'Стоимость · оплата'}</th></tr></thead>
                        <tbody>
                          {sheet.rows.fixed.map((r: ExpenseRow, i) => (
                            <tr key={r.id}>
                              <td style={{ ...td, color: '#8a8fa8', borderLeft: `4px solid ${PAY[r.pay.status].border}` }}>{editing ? delBtn(r.id) : i + 1}</td>
                              <td style={td}>{editing ? <Cell value={r.name} placeholder="Название" onSave={(v) => patch(r.id, { name: v })} /> : r.name}</td>
                              <td style={td}>
                                {editing ? (
                                  <select value={r.category ?? 'other'} onChange={(e) => patch(r.id, { category: e.target.value })} style={{ ...inputBase, padding: 0, cursor: 'pointer' }}>
                                    {(meta?.categories ?? []).map((c) => <option key={c.slug} value={c.slug}>{c.label}</option>)}
                                  </select>
                                ) : <span style={{ color: '#64748b' }}>{meta?.categories.find((c) => c.slug === r.category)?.label ?? r.category ?? '—'}</span>}
                              </td>
                              <td style={tdR}>{editing ? <Cell numeric value={r.amount} onSave={(v) => { const n = num(v); if (n !== undefined) patch(r.id, { amount: n ?? 0 }) }} /> : payBtn(r.id, 'expense', '', r.name, r.pay)}</td>
                            </tr>
                          ))}
                          <tr><td style={{ ...totalTd, textAlign: 'left' }} colSpan={3}>Total</td><td style={totalTd}>{money(t.fixed)}</td></tr>
                          {sheet.rows.fixed.some((r) => r.dev_amount) && (
                            <tr><td style={{ ...td, whiteSpace: 'normal', height: 'auto', padding: '8px 10px', fontSize: 12, color: '#64748b' }} colSpan={4}>
                              <b>Колонка «Развитие»</b> (в расход месяца не входит): {sheet.rows.fixed.filter((r) => r.dev_amount).map((r) => `${r.name} ${money(r.dev_amount)}`).join(' · ')}
                            </td></tr>
                          )}
                        </tbody>
                      </table>
                      {editing && <div style={{ padding: '10px 16px' }}><BtnOutline onClick={() => addRow('fixed')} style={{ padding: '6px 12px', fontSize: 12 }}>+ расход</BtnOutline></div>}
                    </Card>

                    {/* Баланс */}
                    <Card>
                      <div style={{ ...blockTitle, color: '#d92d20' }}>Баланс</div>
                      <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                        <tbody>
                          {([['Оборот', money(t.turnover)], ['Расход', money(t.expense)], ['Прибыль', money(t.profit)], ['Рентабельность', t.margin === null ? '—' : percent(t.margin)]] as [string, string][]).map(([l, v]) => {
                            const chk = sheet.checks.find((c) => c.label === l)
                            return (
                              <tr key={l}>
                                <td style={td}>{l}</td>
                                <td style={{ ...tdR, fontWeight: 700 }}>{v}</td>
                                <td style={{ ...td, fontSize: 12, color: chk ? (chk.ok ? '#1a6b3c' : '#b91c1c') : '#cbd5e1' }}>
                                  {chk ? (chk.ok ? '✓ как в файле' : `✕ в файле ${chk.percent ? percent(chk.file) : money(chk.file)}`) : ''}
                                </td>
                              </tr>
                            )
                          })}
                          <tr><td style={{ ...td, color: '#64748b' }}>в т.ч. проекты</td><td style={tdR}>{money(t.project_costs)}</td><td style={td} /></tr>
                          <tr><td style={{ ...td, color: '#64748b' }}>в т.ч. постоянные</td><td style={tdR}>{money(t.fixed)}</td><td style={td} /></tr>
                          <tr><td style={{ ...td, color: '#64748b' }}>в т.ч. ЗП</td><td style={tdR}>{money(t.salary)}</td><td style={td} /></tr>
                        </tbody>
                      </table>
                      {sheet.checks.some((c) => !c.ok) && <div style={{ padding: '10px 16px', fontSize: 12, color: '#b91c1c' }}>Итоги в файле не совпадают с суммой строк — проверьте формулы в таблице или пропущенные строки.</div>}
                    </Card>
                  </div>

                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(420px, 1fr))', gap: 16, alignItems: 'start' }}>
                    {/* ЗП */}
                    <Card>
                      <div style={blockTitle}>ЗП</div>
                      <div style={{ overflowX: 'auto' }}>
                        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                          <thead><tr><th style={{ ...th, width: 34 }}>№</th><th style={th}>Наименование</th><th style={th}>Сотрудник</th><th style={thR}>{editing ? 'Сумма' : 'Сумма · оплата'}</th><th style={th}>Примечание</th></tr></thead>
                          <tbody>
                            {sheet.rows.salary.map((r: ExpenseRow, i) => (
                              <tr key={r.id}>
                                <td style={{ ...td, color: '#8a8fa8', borderLeft: `4px solid ${PAY[r.pay.status].border}` }}>{editing ? delBtn(r.id) : i + 1}</td>
                                <td style={td}>{editing ? <Cell value={r.name} placeholder="Роль" onSave={(v) => patch(r.id, { name: v })} /> : r.name || <span style={{ color: '#cbd5e1' }}>—</span>}</td>
                                <td style={{ ...td, fontWeight: 600 }}>{editing ? <Cell value={r.employee} placeholder="Сотрудник" onSave={(v) => patch(r.id, { employee: v })} /> : r.employee}</td>
                                <td style={tdR}>{editing ? <Cell numeric value={r.amount} onSave={(v) => { const n = num(v); if (n !== undefined) patch(r.id, { amount: n ?? 0 }) }} /> : payBtn(r.id, 'expense', '', `ЗП · ${[r.name, r.employee].filter(Boolean).join(' · ')}`, r.pay)}</td>
                                <td style={{ ...td, color: '#64748b' }}>{editing ? <Cell value={r.note} onSave={(v) => patch(r.id, { note: v })} /> : r.note}</td>
                              </tr>
                            ))}
                            <tr><td style={{ ...totalTd, textAlign: 'left' }} colSpan={3}>Total</td><td style={totalTd}>{money(t.salary)}</td><td style={totalTd} /></tr>
                          </tbody>
                        </table>
                      </div>
                      {editing && <div style={{ padding: '10px 16px' }}><BtnOutline onClick={() => addRow('salary')} style={{ padding: '6px 12px', fontSize: 12 }}>+ сотрудник</BtnOutline></div>}
                    </Card>

                    {/* Подписки */}
                    <Card>
                      <div style={blockTitle}>Подписки</div>
                      <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                        <thead><tr><th style={{ ...th, width: 34 }}>№</th><th style={th}>Наименование</th><th style={thR}>Сумма, $</th></tr></thead>
                        <tbody>
                          {sheet.rows.subscription.map((r: SubscriptionRow, i) => (
                            <tr key={r.id}>
                              <td style={{ ...td, color: '#8a8fa8' }}>{editing ? delBtn(r.id) : i + 1}</td>
                              <td style={td}>{editing ? <Cell value={r.name} placeholder="Сервис" onSave={(v) => patch(r.id, { name: v })} /> : r.name}</td>
                              <td style={tdR}>{editing ? <Cell numeric value={r.amount_usd} onSave={(v) => { const n = num(v); if (n !== undefined) patch(r.id, { amount_usd: n }) }} /> : r.amount_usd ? `$${r.amount_usd.toFixed(2)}` : <span style={{ color: '#cbd5e1' }}>—</span>}</td>
                            </tr>
                          ))}
                          <tr><td style={{ ...totalTd, textAlign: 'left' }} colSpan={2}>Total</td><td style={totalTd}>${t.subscriptions_usd.toFixed(2)}</td></tr>
                        </tbody>
                      </table>
                      {editing && <div style={{ padding: '10px 16px' }}><BtnOutline onClick={() => addRow('subscription')} style={{ padding: '6px 12px', fontSize: 12 }}>+ подписка</BtnOutline></div>}
                      <div style={{ padding: '10px 16px', fontSize: 12, color: '#8a8fa8', lineHeight: 1.45 }}>Это расшифровка: при проведении сервисы попадают в раздел «Подписки». В расход месяца деньги идут одной строкой «Подписка» в постоянных расходах — так сумма не задваивается.</div>
                    </Card>
                  </div>
                </>
              )}

              {tab === 'todo' && (
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(440px, 1fr))', gap: 16, alignItems: 'start' }}>
                  <TodoList title="Клиенты не оплатили" tone="bad" empty="Все поступления по проектам отмечены." items={todoIncome.map((r) => ({ key: `i${r.id}`, name: r.name, sub: [r.pm ? `PM ${r.pm}` : '', r.income.status === 'partial' ? `получено ${money(r.income.paid)}` : '', r.file_unpaid ? 'в файле красным' : ''].filter(Boolean).join(' · '), amount: r.income.left, action: 'Отметить поступление', onClick: canMoney ? () => setPay({ rowId: r.id, kind: 'income', costKey: '', title: r.name, state: r.income }) : undefined }))} />
                  <TodoList title="Не выплачено по проектам" tone="warn" empty="Расходы по проектам выплачены." items={todoCosts.map(({ r, c, s }) => ({ key: `c${r.id}${c.key}`, name: `${c.label} · ${r.name}`, sub: s.status === 'partial' ? `выплачено ${money(s.paid)}` : undefined, amount: s.left, action: 'Отметить выплату', onClick: canMoney ? () => setPay({ rowId: r.id, kind: 'expense', costKey: c.key, title: `${c.label} · ${r.name}`, state: s }) : undefined }))} />
                  <TodoList title="ЗП не выплачена" tone="warn" empty="Вся ЗП выплачена." items={todoSalary.map((r) => ({ key: `s${r.id}`, name: r.employee || r.name, sub: r.name && r.employee ? r.name : undefined, amount: r.pay.left, action: 'Отметить выплату', onClick: canMoney ? () => setPay({ rowId: r.id, kind: 'expense', costKey: '', title: `ЗП · ${[r.name, r.employee].filter(Boolean).join(' · ')}`, state: r.pay }) : undefined }))} />
                  <TodoList title="Постоянные расходы не оплачены" tone="warn" empty="Постоянные расходы оплачены." items={todoFixed.map((r) => ({ key: `f${r.id}`, name: r.name, amount: r.pay.left, action: 'Отметить выплату', onClick: canMoney ? () => setPay({ rowId: r.id, kind: 'expense', costKey: '', title: r.name, state: r.pay }) : undefined }))} />
                  <TodoList title="Проекты в минус или без суммы договора" tone="bad" empty="Убыточных проектов нет." items={todoLoss.map((r) => ({ key: `l${r.id}`, name: r.name, sub: r.contract_sum <= 0 ? `нет суммы договора, расход ${money(r.cost_total)}` : `договор ${money(r.contract_sum)}, расход ${money(r.cost_total)}`, amount: Math.abs(r.profit) }))} />
                </div>
              )}

              {tab === 'journal' && <Journal sheetId={sheet.id} stamp={stamp} />}
            </>
          )}
        </div>
      </div>

      <PayModal
        target={livePay} canMoney={canMoney} onClose={() => setPay(null)}
        onAdd={(tg, v) => call(() => api.post<Sheet>(`whiteway/rows/${tg.rowId}/facts`, { kind: tg.kind, cost_key: tg.costKey, ...v }), 'Не удалось отметить оплату')}
        onDelete={(id) => call(() => api.delete<Sheet>(`whiteway/facts/${id}`), 'Не удалось удалить оплату')}
      />

      <Modal open={!!upload} onClose={() => setUpload(null)} title="Какую вкладку файла загрузить" width={460}
        footer={<><BtnOutline onClick={() => setUpload(null)}>Отмена</BtnOutline><BtnPrimary disabled={busy || !upload?.sheet} onClick={() => void runImport()}>{busy ? 'Разбираю…' : 'Загрузить в черновик'}</BtnPrimary></>}>
        {upload && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ fontSize: 13, color: '#64748b' }}>Файл <b style={{ color: '#1a1d23' }}>{upload.file.name}</b> → лист за <b style={{ color: '#1a1d23' }}>{data?.month_label}</b>.{sheet ? ' Текущий черновик этого месяца будет заменён.' : ''}</div>
            <select value={upload.sheet} onChange={(e) => setUpload({ ...upload, sheet: e.target.value })} style={{ padding: '9px 10px', borderRadius: 8, border: '1px solid #dfe3ea', fontSize: 14, fontFamily: 'inherit' }}>
              {upload.sheets.map((s) => <option key={s} value={s}>{s}</option>)}
            </select>
            <div style={{ fontSize: 12, color: '#8a8fa8' }}>Данные попадут только в черновик. В Проекты, ДДС и Projects Cost — после кнопки «Провести».</div>
          </div>
        )}
      </Modal>

      <Modal open={!!bulk} onClose={() => setBulk(null)} title={bulk?.label ?? ''} width={440}
        footer={<><BtnOutline onClick={() => setBulk(null)}>Отмена</BtnOutline><BtnPrimary onClick={async () => {
          if (!sheet || !bulk) return
          const e = await call(() => api.post<Sheet>(`whiteway/sheet/${sheet.id}/facts/bulk`, { what: bulk.what, paid_on: bulkDate, method: bulkMethod }), 'Не удалось отметить')
          if (!e) setBulk(null)
        }}>Отметить</BtnPrimary></>}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ fontSize: 13, color: '#64748b' }}>
            {bulk?.what === 'income_file'
              ? 'Проекты, которые в файле не красные, будут отмечены как оплаченные клиентом на сумму «Оплата факт» из файла. Красные останутся неоплаченными.'
              : 'Все ещё не выплаченные суммы будут отмечены выплаченными этой датой. Отдельные оплаты потом можно удалить в ячейке.'}
          </div>
          <label style={{ fontSize: 12, color: '#64748b' }}>Дата оплаты
            <input type="date" value={bulkDate} max={today()} onChange={(e) => setBulkDate(e.target.value)} style={{ display: 'block', marginTop: 4, padding: '8px 10px', borderRadius: 8, border: '1px solid #dfe3ea', fontSize: 14, fontFamily: 'inherit', width: '100%' }} />
          </label>
          <label style={{ fontSize: 12, color: '#64748b' }}>Способ
            <select value={bulkMethod} onChange={(e) => setBulkMethod(e.target.value)} style={{ display: 'block', marginTop: 4, padding: '8px 10px', borderRadius: 8, border: '1px solid #dfe3ea', fontSize: 14, fontFamily: 'inherit', width: '100%' }}>
              {Object.entries(METHODS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </label>
        </div>
      </Modal>

      <ConfirmModal
        open={confirm === 'post'} onClose={() => setConfirm(null)} danger={false} confirmLabel="Провести"
        title={`Провести лист за ${sheet?.month_label.toLowerCase() ?? ''}?`}
        message={sheet ? (
          <div style={{ fontSize: 13, lineHeight: 1.6 }}>
            Будет записано в систему:
            <ul style={{ margin: '6px 0 6px 18px', padding: 0 }}>
              <li><b>Партнёры и Проекты</b> — {sheet.rows.project.length} проектов (существующие находятся по названию, новые создаются), ожидаемая оплата за месяц.</li>
              <li><b>ДДС и Projects Cost</b> — расходы по проектам {money(sheet.totals.project_costs)}.</li>
              <li><b>ДДС</b> — постоянные расходы {money(sheet.totals.fixed)} и ЗП {money(sheet.totals.salary)}.</li>
              <li><b>Подписки</b> — {sheet.rows.subscription.length} сервисов.</li>
            </ul>
            Поступления от клиентов считаются полученными только по отмеченным оплатам с датой. Проведение можно откатить.
          </div>
        ) : ''}
        onConfirm={async () => {
          if (!sheet) return
          const e = await call(() => api.post<Sheet>(`whiteway/sheet/${sheet.id}/post`), 'Не удалось провести лист')
          if (e) throw new Error(e)
          setInfo('Лист проведён. Что и куда записано — во вкладке «Куда записано».')
          setTab('journal')
        }}
      />
      <ConfirmModal
        open={confirm === 'rollback'} onClose={() => setConfirm(null)} confirmLabel="Откатить"
        title="Откатить проведение листа?"
        message="Всё, что этот лист создал в системе (проекты, строки графика, расходы в ДДС, подписки, поступления), будет удалено, а изменённое — возвращено как было. Записи, которые существовали до листа, не затрагиваются. Сам лист и отмеченные оплаты останутся в черновике — их можно исправить и провести снова."
        onConfirm={async () => {
          if (!sheet) return
          const e = await call(() => api.post<Sheet>(`whiteway/sheet/${sheet.id}/rollback`), 'Не удалось откатить')
          if (e) throw new Error(e)
          setInfo('Проведение откатано: лист снова черновик, в финансах его данных нет.')
          setMode('edit')
        }}
      />
      <ConfirmModal
        open={confirm === 'delete'} onClose={() => setConfirm(null)} confirmLabel="Удалить"
        title="Удалить черновик листа?"
        message="Строки и отмеченные в черновике оплаты будут удалены. В финансы этот лист не записан, там ничего не изменится."
        onConfirm={async () => {
          if (!sheet) return
          try {
            await api.delete(`whiteway/sheet/${sheet.id}`)
            setInfo('')
            load()
          } catch (e) {
            setError(apiError(e, 'Не удалось удалить'))
            throw e
          }
        }}
      />
    </Layout>
  )
}

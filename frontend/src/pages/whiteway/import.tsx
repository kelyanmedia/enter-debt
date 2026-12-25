import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/router'
import Layout from '@/components/Layout'
import { PageHeader, Card, BtnPrimary, BtnOutline, ConfirmModal } from '@/components/ui'
import api from '@/lib/api'
import { apiError, dateTime, money, percent } from '@/lib/eventControl'
import {
  Finding, IMPORT_STATUS, ImportBrief, ImportDetail, ImportPlan, ImportResult, PlanMonth, Proposal,
} from '@/lib/whiteway'

const BUSY = ['analyzing', 'applying', 'reverting']
const LEVEL: Record<Finding['level'], { label: string; fg: string; bg: string; dot: string }> = {
  error: { label: 'Ошибка в файле', fg: '#b91c1c', bg: '#fef2f2', dot: '#dc2626' },
  warning: { label: 'Проверьте', fg: '#92400e', bg: '#fffbeb', dot: '#f59e0b' },
  info: { label: 'К сведению', fg: '#475569', bg: '#f8fafc', dot: '#94a3b8' },
}
const KIND_ICON: Record<string, string> = {
  sheet: '🗓️', receivable: '📄', income: '💰', costs: '🧩', fixed: '🏢', salary: '👥', paid: '✅', dev: '🚀', founders: '👤',
  clients: '🤝', subscriptions: '🔁', team: '🧑‍💼', alias: '✨',
}
const th: React.CSSProperties = { textAlign: 'left', fontSize: 10, fontWeight: 700, color: '#64748b', textTransform: 'uppercase', letterSpacing: '.04em', padding: '8px 10px', borderBottom: '1px solid #dfe3ea', whiteSpace: 'nowrap' }
const td: React.CSSProperties = { fontSize: 13, padding: '7px 10px', borderBottom: '1px solid #eef0f4', color: '#1a1d23' }
const num: React.CSSProperties = { ...td, textAlign: 'right', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }

function Pill({ fg, bg, children }: { fg: string; bg: string; children: React.ReactNode }) {
  return <span style={{ display: 'inline-flex', alignItems: 'center', padding: '2px 9px', borderRadius: 999, fontSize: 11, fontWeight: 700, color: fg, background: bg, whiteSpace: 'nowrap' }}>{children}</span>
}

function Stat({ label, value, hint, tone }: { label: string; value: string; hint?: string; tone?: 'red' | 'green' }) {
  return (
    <div style={{ flex: '1 1 150px', minWidth: 150, padding: '12px 14px', border: '1px solid #e8e9ef', borderRadius: 12, background: '#fff' }}>
      <div style={{ fontSize: 11, color: '#64748b', fontWeight: 600 }}>{label}</div>
      <div style={{ fontSize: 19, fontWeight: 700, marginTop: 3, color: tone === 'red' ? '#b91c1c' : tone === 'green' ? '#166534' : '#1a1d23', fontVariantNumeric: 'tabular-nums' }}>{value}</div>
      {hint && <div style={{ fontSize: 11, color: '#94a3b8', marginTop: 2 }}>{hint}</div>}
    </div>
  )
}

/** Переключатель решения: принять / отклонить. */
function Decide({ on, disabled, onChange }: { on: boolean; disabled?: boolean; onChange: (v: boolean) => void }) {
  const btn = (active: boolean, color: string, bg: string): React.CSSProperties => ({
    padding: '5px 11px', fontSize: 12, fontWeight: 700, border: 'none', fontFamily: 'inherit', cursor: disabled ? 'not-allowed' : 'pointer',
    background: active ? bg : 'transparent', color: active ? color : '#94a3b8',
  })
  return (
    <div style={{ display: 'inline-flex', border: '1px solid #dfe3ea', borderRadius: 8, overflow: 'hidden', opacity: disabled ? .45 : 1, flexShrink: 0 }}>
      <button type="button" disabled={disabled} onClick={() => onChange(true)} style={btn(on, '#166534', '#dcfce7')}>✓ Принять</button>
      <button type="button" disabled={disabled} onClick={() => onChange(false)} style={{ ...btn(!on, '#b91c1c', '#fee2e2'), borderLeft: '1px solid #dfe3ea' }}>✕ Отклонить</button>
    </div>
  )
}

function ProposalRow({ p, on, disabled, why, onChange, children }: {
  p: Proposal; on: boolean; disabled?: boolean; why?: string; onChange: (v: boolean) => void; children?: React.ReactNode
}) {
  const off = !on || disabled
  return (
    <div style={{ padding: '11px 16px', borderTop: '1px solid #eef0f4', background: p.locked ? '#f8fafc' : '#fff' }}>
      <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start' }}>
        <div style={{ fontSize: 17, lineHeight: '22px', width: 22, textAlign: 'center', opacity: off ? .4 : 1 }}>{KIND_ICON[p.kind] ?? '•'}</div>
        <div style={{ flex: 1, minWidth: 0, opacity: off ? .55 : 1 }}>
          <div style={{ display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' }}>
            <span style={{ fontSize: 13.5, fontWeight: 650, color: '#1a1d23', textDecoration: !on && !p.locked ? 'line-through' : 'none' }}>{p.title}</span>
            {p.amount !== null && <span style={{ fontSize: 13, fontWeight: 700, color: '#1f5fa8', fontVariantNumeric: 'tabular-nums' }}>{money(p.amount)}</span>}
            {p.section && <span style={{ fontSize: 11, color: '#64748b' }}>→ {p.section}</span>}
          </div>
          <div style={{ fontSize: 12, color: '#64748b', marginTop: 2, lineHeight: 1.45 }}>{p.locked ?? why ?? p.detail}</div>
        </div>
        <Decide on={on && !disabled} disabled={!!p.locked || disabled} onChange={onChange} />
      </div>
      {children}
    </div>
  )
}

function Findings({ items }: { items: Finding[] }) {
  if (!items.length) return null
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      {items.map((f, i) => {
        const l = LEVEL[f.level]
        return (
          <div key={i} style={{ display: 'flex', gap: 9, padding: '8px 12px', borderRadius: 9, background: l.bg, alignItems: 'flex-start' }}>
            <span style={{ width: 8, height: 8, borderRadius: 4, background: l.dot, marginTop: 5, flexShrink: 0 }} />
            <div style={{ fontSize: 12.5, lineHeight: 1.45, color: '#334155' }}>
              <b style={{ color: l.fg }}>{f.title}</b>{f.source === 'ai' && <span style={{ marginLeft: 6, fontSize: 10, fontWeight: 700, color: '#7c3aed' }}>ИИ</span>}
              {f.detail && <div>{f.detail}</div>}
            </div>
          </div>
        )
      })}
    </div>
  )
}

/** Таблица проектов месяца — что именно прочитано из вкладки. */
function MonthPreview({ m }: { m: PlanMonth }) {
  const cols = m.parsed.cost_columns
  return (
    <div style={{ overflowX: 'auto', borderTop: '1px solid #eef0f4' }}>
      <table style={{ borderCollapse: 'collapse', width: '100%', minWidth: 760 }}>
        <thead><tr>
          <th style={th}>Проект</th><th style={th}>PM</th><th style={{ ...th, textAlign: 'right' }}>Договор</th><th style={{ ...th, textAlign: 'right' }}>Оплата факт</th>
          {cols.map((c) => <th key={c.key} style={{ ...th, textAlign: 'right' }}>{c.label}</th>)}
        </tr></thead>
        <tbody>
          {m.parsed.projects.map((p, i) => (
            <tr key={i} style={{ background: p.file_unpaid ? '#fef2f2' : undefined }}>
              <td style={{ ...td, fontWeight: 600, color: p.file_unpaid ? '#b91c1c' : '#1a1d23' }}>{p.name}{p.file_unpaid && <span style={{ fontSize: 11, fontWeight: 500 }}> · не оплачено</span>}</td>
              <td style={{ ...td, color: '#64748b' }}>{p.pm || '—'}</td>
              <td style={num}>{p.contract_sum ? money(p.contract_sum) : '—'}</td>
              <td style={{ ...num, color: p.file_unpaid ? '#b91c1c' : undefined }}>{p.file_unpaid ? '—' : p.file_paid ? money(p.file_paid) : '—'}</td>
              {cols.map((c) => <td key={c.key} style={{ ...num, color: '#475569' }}>{p.costs[c.key] ? money(p.costs[c.key]) : ''}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
      <div style={{ display: 'flex', gap: 24, flexWrap: 'wrap', padding: '10px 16px', fontSize: 12, color: '#475569', background: '#f8fafc' }}>
        <span><b>Постоянные:</b> {m.parsed.fixed.filter((x) => x.amount).map((x) => `${x.name} ${money(x.amount)}`).join(' · ') || '—'}</span>
        <span><b>ЗП:</b> {m.parsed.salary.filter((x) => x.amount).length} строк на {money(m.totals.salary)}</span>
      </div>
    </div>
  )
}

function MonthCard({ m, proposals, dec, findings, canEdit, onSet }: {
  m: PlanMonth; proposals: Proposal[]; dec: Record<string, boolean>; findings: Finding[]; canEdit: boolean
  onSet: (patch: Record<string, boolean>) => void
}) {
  const [open, setOpen] = useState(false)
  const [preview, setPreview] = useState(false)
  const id = (k: string) => `m:${m.month}:${k}`
  const sheetOn = !!dec[id('sheet')]
  const locked = proposals.find((p) => p.kind === 'sheet')?.locked
  const accepted = proposals.filter((p) => dec[p.id] && !p.locked).length
  const bad = findings.filter((f) => f.level !== 'info')
  const why = (p: Proposal): { disabled: boolean; why?: string } => {
    if (p.kind === 'sheet') return { disabled: false }
    if (!sheetOn) return { disabled: true, why: 'Лист месяца отклонён — месяц не загружается.' }
    if (p.kind === 'income' && !dec[id('receivable')]) return { disabled: true, why: 'Сначала примите «Дебиторку» — поступление отмечается на строке графика оплат.' }
    if (p.kind === 'paid' && !['costs', 'fixed', 'salary'].some((k) => dec[id(k)])) return { disabled: true, why: 'Не принят ни один блок расходов.' }
    return { disabled: false }
  }
  const margin = m.totals.turnover ? m.totals.profit / m.totals.turnover : null
  return (
    <Card style={{ padding: 0, overflow: 'hidden', opacity: sheetOn || locked ? 1 : .8 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '12px 16px', cursor: 'pointer', flexWrap: 'wrap' }} onClick={() => setOpen((v) => !v)}>
        <span style={{ fontSize: 12, color: '#94a3b8', width: 12 }}>{open ? '▾' : '▸'}</span>
        <div style={{ minWidth: 130 }}>
          <div style={{ fontSize: 15, fontWeight: 700, color: '#1a1d23' }}>{m.label}</div>
          <div style={{ fontSize: 11, color: '#94a3b8' }}>вкладка «{m.tab}»</div>
        </div>
        <div style={{ display: 'flex', gap: '4px 20px', flex: 1, flexWrap: 'wrap', fontSize: 11, color: '#64748b' }}>
          {[
            { l: 'Оборот', v: money(m.totals.turnover), c: '#1a1d23' },
            { l: 'Расход', v: money(m.totals.expense), c: '#1a1d23' },
            { l: `Прибыль${margin !== null ? ` · ${percent(margin)}` : ''}`, v: money(m.totals.profit), c: m.totals.profit < 0 ? '#b91c1c' : '#166534' },
            ...(m.totals.unpaid_red > 0 ? [{ l: 'Не оплачено', v: money(m.totals.unpaid_red), c: '#b91c1c' }] : []),
          ].map((x) => (
            <div key={x.l} style={{ whiteSpace: 'nowrap' }}>
              <div>{x.l}</div>
              <div style={{ fontSize: 13.5, fontWeight: 700, color: x.c, fontVariantNumeric: 'tabular-nums' }}>{x.v}</div>
            </div>
          ))}
        </div>
        {bad.length > 0 && <Pill fg="#92400e" bg="#fef3c7">⚠ {bad.length}</Pill>}
        {locked ? <Pill fg="#475569" bg="#f1f5f9">уже проведён</Pill>
          : sheetOn ? <Pill fg="#166534" bg="#dcfce7">принято {accepted} из {proposals.length}</Pill>
          : <Pill fg="#b91c1c" bg="#fee2e2">месяц отклонён</Pill>}
      </div>
      {open && (
        <>
          {canEdit && !locked && (
            <div style={{ display: 'flex', gap: 6, padding: '0 16px 10px', flexWrap: 'wrap' }}>
              <BtnOutline style={{ padding: '5px 10px', fontSize: 12 }} onClick={() => onSet(Object.fromEntries(proposals.map((p) => [p.id, true])))}>Принять всё</BtnOutline>
              <BtnOutline style={{ padding: '5px 10px', fontSize: 12 }} onClick={() => onSet(Object.fromEntries(proposals.map((p) => [p.id, p.default])))}>Как предложено</BtnOutline>
              <BtnOutline style={{ padding: '5px 10px', fontSize: 12 }} onClick={() => onSet(Object.fromEntries(proposals.map((p) => [p.id, false])))}>Отклонить месяц</BtnOutline>
            </div>
          )}
          {findings.length > 0 && <div style={{ padding: '4px 16px 12px' }}><Findings items={findings} /></div>}
          {proposals.map((p) => {
            const w = why(p)
            return <ProposalRow key={p.id} p={p} on={!!dec[p.id]} disabled={!canEdit || w.disabled} why={w.why} onChange={(v) => onSet({ [p.id]: v })} />
          })}
          <div style={{ padding: '8px 16px', borderTop: '1px solid #eef0f4' }}>
            <button type="button" onClick={() => setPreview((v) => !v)} style={{ border: 'none', background: 'none', color: '#1f5fa8', fontSize: 12, fontWeight: 600, cursor: 'pointer', fontFamily: 'inherit', padding: 0 }}>
              {preview ? 'Скрыть строки из файла' : `Показать строки из файла (${m.parsed.projects.length} проектов)`}
            </button>
          </div>
          {preview && <MonthPreview m={m} />}
        </>
      )}
    </Card>
  )
}

function Review({ imp, plan, claudeReady, canApply, onChanged }: {
  imp: ImportDetail; plan: ImportPlan; claudeReady: boolean; canApply: boolean; onChanged: () => void
}) {
  const [dec, setDec] = useState<Record<string, boolean>>(() => Object.fromEntries(plan.proposals.map((p) => [p.id, p.decision])))
  const [team, setTeam] = useState<Record<string, boolean>>(() => Object.fromEntries(plan.team.map((t) => [t.key, t.create])))
  const [openYear, setOpenYear] = useState<string | null>(null)
  const [confirm, setConfirm] = useState<'apply' | 'reject' | null>(null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [showInfo, setShowInfo] = useState(false)

  const save = useCallback((body: { decisions?: Record<string, boolean>; team?: Record<string, boolean> }) => {
    api.put(`whiteway/imports/${imp.id}/decisions`, body).catch((e) => setErr(apiError(e, 'Не удалось сохранить решение')))
  }, [imp.id])
  const set = (patch: Record<string, boolean>) => { setDec((d) => ({ ...d, ...patch })); save({ decisions: patch }) }
  const setMember = (patch: Record<string, boolean>) => { setTeam((t) => ({ ...t, ...patch })); save({ team: patch }) }

  const year = plan.proposals.filter((p) => p.scope === 'year')
  const byMonth = useMemo(() => {
    const out: Record<string, Proposal[]> = {}
    plan.proposals.forEach((p) => { if (p.scope !== 'year') (out[p.scope] ||= []).push(p) })
    return out
  }, [plan.proposals])
  const on = (m: PlanMonth, k: string) => !!dec[`m:${m.month}:sheet`] && !!dec[`m:${m.month}:${k}`]
  const sum = (f: (m: PlanMonth) => number) => plan.months.reduce((a, m) => a + f(m), 0)
  const months = plan.months.filter((m) => dec[`m:${m.month}:sheet`] && !byMonth[m.month]?.find((p) => p.kind === 'sheet')?.locked)
  const toReceivable = sum((m) => (on(m, 'receivable') ? m.totals.turnover : 0))
  const toIncome = sum((m) => (on(m, 'receivable') && on(m, 'income') ? (byMonth[m.month]?.find((p) => p.kind === 'income')?.amount ?? 0) : 0))
  const toExpense = sum((m) => (on(m, 'costs') ? m.totals.costs : 0) + (on(m, 'fixed') ? m.totals.fixed : 0) + (on(m, 'salary') ? m.totals.salary : 0) + (on(m, 'dev') ? m.totals.dev : 0))
  const yearFindings = plan.findings.filter((f) => !f.month)
  const problems = plan.findings.filter((f) => f.level !== 'info').length
  const teamOn = plan.team.filter((t) => team[t.key] && !t.existing).length

  const apply = async () => {
    setBusy(true); setErr('')
    try {
      await api.put(`whiteway/imports/${imp.id}/decisions`, { decisions: dec, team })
      await api.post(`whiteway/imports/${imp.id}/apply`)
      onChanged()
    } catch (e) { setErr(apiError(e, 'Не удалось применить план')) } finally { setBusy(false); setConfirm(null) }
  }
  const reject = async () => {
    setBusy(true)
    try { await api.post(`whiteway/imports/${imp.id}/reject`); onChanged() } catch (e) { setErr(apiError(e, 'Не удалось отклонить')) } finally { setBusy(false); setConfirm(null) }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {(imp.error || err) && <div style={{ padding: '10px 14px', borderRadius: 10, background: '#fef2f2', color: '#b91c1c', fontSize: 13 }}>{err || imp.error}</div>}
      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
        <Stat label="Месяцев к загрузке" value={`${months.length} из ${plan.months.length}`} hint={`${plan.year} год · ${plan.clients.length} клиентов`} />
        <Stat label="В дебиторку (ожидается)" value={money(toReceivable)} hint="строки графика оплат" />
        <Stat label="Отметить полученным" value={money(toIncome)} hint={`останется долгом ${money(Math.max(0, toReceivable - toIncome))}`} tone="green" />
        <Stat label="Расходы в ДДС" value={money(toExpense)} hint="проекты, постоянные, ЗП" />
        <Stat label="Замечаний к файлу" value={String(problems)} hint="ошибки формул и расхождения" tone={problems ? 'red' : undefined} />
      </div>

      <Card style={{ padding: '14px 16px' }}>
        <div style={{ display: 'flex', gap: 10, alignItems: 'center', marginBottom: 8, flexWrap: 'wrap' }}>
          <span style={{ fontSize: 14, fontWeight: 700 }}>{plan.ai.used ? '✨ Разбор ИИ' : '🧮 Разбор по правилам'}</span>
          {plan.ai.used && plan.ai.model && <Pill fg="#7c3aed" bg="#f3e8ff">{plan.ai.model}</Pill>}
        </div>
        <div style={{ fontSize: 13, color: '#334155', lineHeight: 1.55 }}>
          {plan.ai.used ? plan.ai.summary : (
            <>Все суммы посчитаны кодом по вашей таблице — ИИ на них не влияет. {plan.ai.error
              ? <span style={{ color: '#b91c1c' }}>ИИ не ответил: {plan.ai.error}</span>
              : claudeReady ? 'ИИ не участвовал в этом разборе.' : <>Чтобы ИИ дополнительно проверил названия клиентов, статьи расходов и дал замечания финансиста, добавьте ключ Claude в <Link href="/settings/claude" style={{ color: '#1f5fa8', fontWeight: 600 }}>Настройки → Claude API</Link> и загрузите файл ещё раз.</>}</>
          )}
          {plan.ai.categories_set && plan.ai.categories_set.length > 0 && <div style={{ marginTop: 6, color: '#64748b' }}>ИИ подобрал статьи ДДС для: {plan.ai.categories_set.join(', ')}.</div>}
        </div>
        {yearFindings.length > 0 && <div style={{ marginTop: 10 }}><Findings items={yearFindings} /></div>}
        {plan.findings.some((f) => f.month) && (
          <div style={{ marginTop: 10 }}>
            <div style={{ display: 'flex', gap: 10, alignItems: 'center', marginBottom: 8 }}>
              <span style={{ fontSize: 12, fontWeight: 700, color: '#475569' }}>Замечания по месяцам</span>
              <button type="button" onClick={() => setShowInfo((v) => !v)} style={{ border: 'none', background: 'none', color: '#1f5fa8', fontSize: 12, cursor: 'pointer', fontFamily: 'inherit', padding: 0 }}>
                {showInfo ? 'только важные' : 'показать все'}
              </button>
            </div>
            <Findings items={plan.findings.filter((f) => f.month && (showInfo || f.level !== 'info')).map((f) => ({ ...f, title: `${plan.months.find((m) => m.month === f.month)?.label ?? f.month}: ${f.title}` }))} />
          </div>
        )}
      </Card>

      <Card style={{ padding: 0, overflow: 'hidden' }}>
        <div style={{ padding: '12px 16px', fontSize: 14, fontWeight: 700, color: '#1f5fa8' }}>На весь год</div>
        {year.map((p) => {
          const required = p.kind === 'clients'
          const expandable = ['clients', 'team', 'subscriptions'].includes(p.kind)
          const title = p.kind === 'team' ? `Команда: создать ${teamOn} сотрудников` : p.title
          return (
            <ProposalRow key={p.id} p={{ ...p, title, locked: required ? 'Нужно для проектов: без клиента нельзя записать ни дебиторку, ни расходы по проекту.' : p.locked }}
              on={required || !!dec[p.id]} disabled={!canApply} onChange={(v) => set({ [p.id]: v })}>
              {expandable && (
                <div style={{ marginLeft: 34, marginTop: 6 }}>
                  <button type="button" onClick={() => setOpenYear(openYear === p.id ? null : p.id)} style={{ border: 'none', background: 'none', color: '#1f5fa8', fontSize: 12, fontWeight: 600, cursor: 'pointer', fontFamily: 'inherit', padding: 0 }}>
                    {openYear === p.id ? 'Свернуть список' : 'Показать список'}
                  </button>
                  {openYear === p.id && p.kind === 'clients' && (
                    <div style={{ overflowX: 'auto', marginTop: 8, border: '1px solid #eef0f4', borderRadius: 10 }}>
                      <table style={{ borderCollapse: 'collapse', width: '100%', minWidth: 640 }}>
                        <thead><tr><th style={th}>Строка в файле</th><th style={th}>Что сделаем</th><th style={th}>PM</th><th style={th}>День оплаты</th><th style={{ ...th, textAlign: 'right' }}>Месяцев</th><th style={{ ...th, textAlign: 'right' }}>Договоров на</th></tr></thead>
                        <tbody>{plan.clients.map((c) => (
                          <tr key={c.key}>
                            <td style={{ ...td, fontWeight: 600 }}>{c.name}</td>
                            <td style={td}>{c.sub_project_of ? <Pill fg="#1f5fa8" bg="#e8f1fb">доп. проект клиента «{c.partner}»</Pill> : c.existing ? <Pill fg="#475569" bg="#f1f5f9">найден: {c.partner}</Pill> : <Pill fg="#166534" bg="#dcfce7">новый клиент</Pill>}</td>
                            <td style={{ ...td, color: '#64748b' }}>{c.pm || '—'}</td>
                            <td style={{ ...td, color: '#64748b' }}>{c.pay_day ? `${c.pay_day} числа` : 'конец месяца'}</td>
                            <td style={num}>{c.months}</td><td style={num}>{money(c.total)}</td>
                          </tr>
                        ))}</tbody>
                      </table>
                    </div>
                  )}
                  {openYear === p.id && p.kind === 'team' && (
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))', gap: 6, marginTop: 8 }}>
                      {plan.team.map((t) => (
                        <label key={t.key} style={{ display: 'flex', gap: 8, alignItems: 'flex-start', padding: '7px 10px', border: '1px solid #eef0f4', borderRadius: 9, fontSize: 12.5, cursor: t.existing ? 'default' : 'pointer', background: team[t.key] && !t.existing ? '#f0fdf4' : '#fff' }}>
                          <input type="checkbox" checked={!!team[t.key] && !t.existing} disabled={!!t.existing || !canApply} onChange={(e) => setMember({ [t.key]: e.target.checked })} style={{ marginTop: 2 }} />
                          <span style={{ minWidth: 0 }}>
                            <b>{t.name}</b> <span style={{ color: '#64748b' }}>· {t.role === 'manager' ? 'менеджер' : 'сотрудник'}</span>
                            <div style={{ color: '#94a3b8', fontSize: 11.5 }}>{t.existing ? `уже есть: ${t.existing}` : [t.job, t.months ? `${t.months} мес.` : '', t.total ? money(t.total) : ''].filter(Boolean).join(' · ') || 'из вкладки «Команда»'}</div>
                          </span>
                        </label>
                      ))}
                    </div>
                  )}
                  {openYear === p.id && p.kind === 'subscriptions' && (
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 8 }}>
                      {plan.subscriptions.map((s) => (
                        <span key={s.key} style={{ padding: '4px 10px', borderRadius: 8, border: '1px solid #eef0f4', fontSize: 12, color: s.existing ? '#94a3b8' : '#1a1d23' }}>
                          {s.name}{s.amount_usd ? ` · $${s.amount_usd}` : ''}{s.existing ? ' · уже есть' : ''}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </ProposalRow>
          )
        })}
      </Card>

      {plan.months.map((m) => (
        <MonthCard key={m.month} m={m} proposals={byMonth[m.month] ?? []} dec={dec} canEdit={canApply}
          findings={plan.findings.filter((f) => f.month === m.month)} onSet={set} />
      ))}

      {canApply && (
        <div style={{ position: 'sticky', bottom: 14, zIndex: 50, pointerEvents: 'none', display: 'flex', justifyContent: 'center' }}>
          <div style={{ pointerEvents: 'auto', display: 'flex', gap: 14, alignItems: 'center', padding: '12px 16px', background: '#fff', border: '1px solid #dfe3ea', borderRadius: 14, boxShadow: '0 10px 30px rgba(15,23,42,.16)', flexWrap: 'wrap', maxWidth: '100%' }}>
            <div style={{ fontSize: 13, color: '#334155' }}>
              <b>Выбрано {months.length} мес.</b> · пока не нажали «Применить», в системе ничего не меняется
            </div>
            <BtnOutline disabled={busy} onClick={() => setConfirm('reject')}>Отклонить всё</BtnOutline>
            <BtnPrimary disabled={busy || months.length === 0} onClick={() => setConfirm('apply')}>Применить выбранное</BtnPrimary>
          </div>
        </div>
      )}

      <ConfirmModal
        open={confirm === 'apply'} onClose={() => setConfirm(null)} danger={false} confirmLabel="Применить"
        title={`Записать в систему ${months.length} мес. за ${plan.year} год?`}
        message={(
          <div style={{ fontSize: 13, lineHeight: 1.6 }}>
            <ul style={{ margin: '0 0 8px 18px', padding: 0 }}>
              <li><b>Партнёры и Проекты</b> — {plan.clients.filter((c) => !c.existing && !c.sub_project_of).length} новых клиентов.</li>
              <li><b>Дебиторка</b> — ожидаемые оплаты на {money(toReceivable)}, из них отмечено полученными {money(toIncome)}.</li>
              <li><b>ДДС и Projects Cost</b> — расходы на {money(toExpense)}.</li>
              {!!dec['y:team'] && teamOn > 0 && <li><b>Команда</b> — {teamOn} сотрудников без входа на сайт.</li>}
            </ul>
            Запись идёт одной операцией: либо всё, либо ничего. Каждая запись попадает в журнал — импорт можно откатить целиком одной кнопкой. Telegram-уведомления не отправляются.
          </div>
        )}
        onConfirm={() => void apply()}
      />
      <ConfirmModal
        open={confirm === 'reject'} onClose={() => setConfirm(null)} confirmLabel="Отклонить"
        title="Отклонить весь план?" message="В систему ничего не будет записано. Файл можно загрузить заново в любой момент."
        onConfirm={() => void reject()}
      />
    </div>
  )
}

function Applied({ imp, plan, result, canApply, onChanged }: { imp: ImportDetail; plan: ImportPlan | null; result: ImportResult; canApply: boolean; onChanged: () => void }) {
  const [confirm, setConfirm] = useState(false)
  const [err, setErr] = useState('')
  const totals = result.journal?.totals ?? []
  const act = (t: { section: string; action: string }) => (
    t.action === 'created' ? 'создано'
      : t.section.startsWith('ДДС') ? 'проставлена дата выплаты'
      : t.section.startsWith('Оплаты') ? 'отмечено полученным'
      : t.section.startsWith('Проекты · график') ? 'оставлен остаток к оплате' : 'изменено'
  )
  const noSum = (sec: string) => ['Партнёры', 'Подписки', 'Проекты', 'Команда'].includes(sec)
  const revert = async () => {
    try { await api.post(`whiteway/imports/${imp.id}/revert`); onChanged() } catch (e) { setErr(apiError(e, 'Не удалось откатить')) } finally { setConfirm(false) }
  }
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {(imp.error || err) && <div style={{ padding: '10px 14px', borderRadius: 10, background: '#fef2f2', color: '#b91c1c', fontSize: 13 }}>{err || imp.error}</div>}
      <Card style={{ padding: '14px 16px', display: 'flex', gap: 14, alignItems: 'center', flexWrap: 'wrap' }}>
        <div style={{ fontSize: 26 }}>✅</div>
        <div style={{ flex: 1, minWidth: 240 }}>
          <div style={{ fontSize: 15, fontWeight: 700 }}>Книга за {imp.year} год записана в систему</div>
          <div style={{ fontSize: 12.5, color: '#64748b' }}>
            {result.months.length} мес. · применил(а) {imp.applied_by} · {dateTime(imp.applied_at)}
            {result.team_created > 0 && ` · создано сотрудников: ${result.team_created}`}
          </div>
        </div>
        {canApply && <BtnOutline onClick={() => setConfirm(true)} style={{ color: '#b91c1c', borderColor: '#fecaca' }}>Откатить весь импорт</BtnOutline>}
      </Card>
      {result.notes?.length > 0 && <Findings items={result.notes.map((n) => ({ level: 'warning' as const, month: null, title: n, detail: '', source: 'code' as const }))} />}

      <Card style={{ padding: 0, overflow: 'hidden' }}>
        <div style={{ padding: '12px 16px', fontSize: 14, fontWeight: 700, color: '#1f5fa8' }}>Куда записано</div>
        <table style={{ borderCollapse: 'collapse', width: '100%' }}>
          <thead><tr><th style={th}>Раздел системы</th><th style={th}>Действие</th><th style={{ ...th, textAlign: 'right' }}>Записей</th><th style={{ ...th, textAlign: 'right' }}>Сумма</th></tr></thead>
          <tbody>{totals.map((t, i) => (
            <tr key={i}><td style={{ ...td, fontWeight: 600 }}>{t.section}</td><td style={{ ...td, color: '#64748b' }}>{act(t)}</td><td style={num}>{t.count}</td><td style={num}>{t.amount && !noSum(t.section) ? money(t.amount) : '—'}</td></tr>
          ))}</tbody>
        </table>
      </Card>

      <Card style={{ padding: 0, overflow: 'hidden' }}>
        <div style={{ padding: '12px 16px', fontSize: 14, fontWeight: 700, color: '#1f5fa8' }}>Месяцы</div>
        <table style={{ borderCollapse: 'collapse', width: '100%' }}>
          <thead><tr><th style={th}>Месяц</th><th style={{ ...th, textAlign: 'right' }}>Оборот</th><th style={{ ...th, textAlign: 'right' }}>Расход</th><th style={{ ...th, textAlign: 'right' }}>Не оплачено в файле</th><th style={{ ...th, textAlign: 'right' }}>Отмечено оплат</th><th style={th} /></tr></thead>
          <tbody>{result.months.map((m) => {
            const pm = plan?.months.find((x) => x.month === m.month)
            return (
              <tr key={m.month}>
                <td style={{ ...td, fontWeight: 600 }}>{m.label}</td>
                <td style={num}>{pm ? money(pm.totals.turnover) : '—'}</td><td style={num}>{pm ? money(pm.totals.expense) : '—'}</td>
                <td style={{ ...num, color: pm?.totals.unpaid_red ? '#b91c1c' : '#94a3b8' }}>{pm?.totals.unpaid_red ? money(pm.totals.unpaid_red) : '—'}</td>
                <td style={num}>{m.income_marked}</td>
                <td style={{ ...td, textAlign: 'right' }}><Link href={`/whiteway/month?month=${m.month}`} style={{ color: '#1f5fa8', fontWeight: 600, fontSize: 12.5 }}>Открыть лист →</Link></td>
              </tr>
            )
          })}</tbody>
        </table>
      </Card>
      <div style={{ fontSize: 12.5, color: '#64748b' }}>
        Дальше смотрите в привычных разделах: <Link href="/payments" style={{ color: '#1f5fa8' }}>Проекты</Link> · <Link href="/finance/pl" style={{ color: '#1f5fa8' }}>P&L</Link> · <Link href="/debitor" style={{ color: '#1f5fa8' }}>Дебиторка</Link> · <Link href="/finance/cashflow" style={{ color: '#1f5fa8' }}>ДДС</Link> · <Link href="/finance/projects-cost" style={{ color: '#1f5fa8' }}>Projects Cost</Link>
      </div>
      <ConfirmModal
        open={confirm} onClose={() => setConfirm(false)} confirmLabel="Откатить"
        title="Откатить весь импорт?"
        message="Всё, что создал этот импорт (клиенты, проекты, строки графика, расходы в ДДС, подписки, сотрудники), будет удалено, а изменённое — возвращено как было. Оплаты, которые вы отметили в листах месяцев позже, тоже снимутся. Листы месяцев останутся черновиками."
        onConfirm={() => void revert()}
      />
    </div>
  )
}

export default function WhitewayImportPage() {
  const router = useRouter()
  const [list, setList] = useState<ImportBrief[]>([])
  const [claudeReady, setClaudeReady] = useState(false)
  const [canApply, setCanApply] = useState(false)
  const [detail, setDetail] = useState<ImportDetail | null>(null)
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState('')
  const [uploading, setUploading] = useState(false)
  const [drag, setDrag] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)
  const wanted = router.query.id ? Number(router.query.id) : null

  const load = useCallback(async (keepDetail = false) => {
    try {
      const { data } = await api.get<{ imports: ImportBrief[]; claude_ready: boolean; can_apply: boolean }>('whiteway/imports')
      setList(data.imports); setClaudeReady(data.claude_ready); setCanApply(data.can_apply)
      const cur = data.imports.find((i) => i.id === wanted) ?? data.imports.find((i) => !['rejected', 'reverted'].includes(i.status)) ?? data.imports[0]
      if (!cur) { setDetail(null); return }
      if (BUSY.includes(cur.status)) { setDetail((d) => ({ ...(d && d.id === cur.id ? d : { plan: null, result: null }), ...cur })); return }
      if (keepDetail) return
      const res = await api.get<ImportDetail>(`whiteway/imports/${cur.id}`)
      setDetail(res.data)
    } catch (e) { setErr(apiError(e, 'Не удалось загрузить раздел')) } finally { setLoading(false) }
  }, [wanted])

  useEffect(() => { if (router.isReady) void load() }, [router.isReady, load])
  const busy = !!detail && BUSY.includes(detail.status)
  useEffect(() => {
    if (!busy) return
    const t = setInterval(() => void load(), 1500)
    return () => clearInterval(t)
  }, [busy, load])

  const upload = async (file?: File | null) => {
    if (!file) return
    setUploading(true); setErr('')
    try {
      const fd = new FormData(); fd.append('file', file)
      const { data } = await api.post<ImportBrief>('whiteway/imports', fd)
      await router.replace({ pathname: router.pathname, query: { id: data.id } }, undefined, { shallow: true })
      setDetail({ ...data, plan: null, result: null })
    } catch (e) { setErr(apiError(e, 'Не удалось загрузить файл')) } finally { setUploading(false); if (fileRef.current) fileRef.current.value = '' }
  }

  const st = detail ? IMPORT_STATUS[detail.status] : null
  const showDrop = !loading && (!detail || ['rejected', 'reverted', 'error'].includes(detail.status))

  return (
    <Layout>
      <PageHeader
        title="Импорт P&L"
        subtitle="Загрузите книгу за год — система разложит каждый месяц по дебиторке, ДДС и Projects Cost. Вы видите предложения и решаете, что принять."
        action={(
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <input ref={fileRef} type="file" accept=".xlsx,.xlsm" style={{ display: 'none' }} onChange={(e) => void upload(e.target.files?.[0])} />
            {canApply && !showDrop && <BtnOutline disabled={uploading || busy} onClick={() => fileRef.current?.click()}>Загрузить новый файл</BtnOutline>}
          </div>
        )}
      />
      {err && <div style={{ padding: '10px 14px', borderRadius: 10, background: '#fef2f2', color: '#b91c1c', fontSize: 13, marginBottom: 12 }}>{err}</div>}

      {detail && st && (
        <div style={{ display: 'flex', gap: 10, alignItems: 'center', marginBottom: 12, flexWrap: 'wrap', fontSize: 13, color: '#475569' }}>
          <Pill fg={st.fg} bg={st.bg}>{st.label}</Pill>
          <b style={{ color: '#1a1d23' }}>{detail.filename}</b>
          <span>загрузил(а) {detail.created_by} · {dateTime(detail.created_at)}</span>
        </div>
      )}

      {busy && detail && (
        <Card style={{ padding: '34px 20px', textAlign: 'center' }}>
          <div style={{ width: 34, height: 34, margin: '0 auto 14px', border: '3px solid #e2e8f0', borderTopColor: '#1f7a46', borderRadius: '50%', animation: 'wwspin 0.9s linear infinite' }} />
          <style>{'@keyframes wwspin{to{transform:rotate(360deg)}}'}</style>
          <div style={{ fontSize: 15, fontWeight: 700 }}>
            {detail.status === 'analyzing' ? 'Разбираю книгу…' : detail.status === 'applying' ? 'Записываю в систему…' : 'Откатываю импорт…'}
          </div>
          <div style={{ fontSize: 13, color: '#64748b', marginTop: 4 }}>{detail.stage ?? (detail.status === 'analyzing' ? 'Читаю вкладки месяцев, клиентов и команду' : 'Это займёт несколько секунд')}</div>
        </Card>
      )}

      {!busy && detail?.status === 'error' && (
        <Card style={{ padding: '14px 16px', marginBottom: 12, borderColor: '#fecaca' }}>
          <b style={{ color: '#b91c1c' }}>Файл не удалось разобрать.</b> <span style={{ fontSize: 13 }}>{detail.error}</span>
        </Card>
      )}
      {!busy && detail && ['rejected', 'reverted'].includes(detail.status) && (
        <Card style={{ padding: '12px 16px', marginBottom: 12, fontSize: 13, color: '#475569' }}>
          {detail.status === 'rejected' ? 'План отклонён — в систему ничего не записано.' : 'Импорт откачен — всё, что он создал, удалено. Листы месяцев остались черновиками.'}
        </Card>
      )}

      {showDrop && (
        <Card style={{ padding: 0, overflow: 'hidden' }}>
          <div
            onDragOver={(e) => { e.preventDefault(); setDrag(true) }} onDragLeave={() => setDrag(false)}
            onDrop={(e) => { e.preventDefault(); setDrag(false); if (canApply) void upload(e.dataTransfer.files?.[0]) }}
            style={{ margin: 16, padding: '34px 20px', border: `2px dashed ${drag ? '#1f7a46' : '#cbd5e1'}`, borderRadius: 14, textAlign: 'center', background: drag ? '#f0fdf4' : '#f8fafc' }}
          >
            <div style={{ fontSize: 34 }}>📥</div>
            <div style={{ fontSize: 16, fontWeight: 700, marginTop: 6 }}>Перетащите сюда книгу «P&L и показатели» (.xlsx)</div>
            <div style={{ fontSize: 13, color: '#64748b', margin: '6px auto 14px', maxWidth: 560, lineHeight: 1.5 }}>
              В Google Таблицах: Файл → Скачать → Microsoft Excel. Нужны вкладки месяцев (Январь … Декабрь) в привычном виде: проекты, постоянные расходы, ЗП, подписки.
            </div>
            {canApply ? <BtnPrimary disabled={uploading} onClick={() => fileRef.current?.click()}>{uploading ? 'Загружаю…' : 'Выбрать файл'}</BtnPrimary>
              : <div style={{ fontSize: 13, color: '#b45309' }}>Загружать книгу могут администратор, финансист и бухгалтер.</div>}
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 0, borderTop: '1px solid #eef0f4' }}>
            {[
              { n: '1', t: 'Разбор', d: 'Система читает все месяцы, находит клиентов, расходы, ЗП, красные (неоплаченные) строки и ошибки в формулах файла.' },
              { n: '2', t: 'Предложения', d: 'По каждому месяцу — что записать в дебиторку, ДДС и Projects Cost. Каждое можно принять или отклонить.' },
              { n: '3', t: 'Запись и откат', d: 'Принятое записывается одной операцией. Видно, куда что попало, и весь импорт можно откатить.' },
            ].map((s) => (
              <div key={s.n} style={{ padding: '14px 18px', borderRight: '1px solid #eef0f4' }}>
                <div style={{ fontSize: 12, fontWeight: 700, color: '#1f7a46' }}>ШАГ {s.n}</div>
                <div style={{ fontSize: 14, fontWeight: 700, margin: '2px 0 4px' }}>{s.t}</div>
                <div style={{ fontSize: 12.5, color: '#64748b', lineHeight: 1.5 }}>{s.d}</div>
              </div>
            ))}
          </div>
        </Card>
      )}

      {!busy && detail?.status === 'review' && detail.plan && (
        <Review key={detail.id} imp={detail} plan={detail.plan} claudeReady={claudeReady} canApply={canApply} onChanged={() => void load()} />
      )}
      {!busy && detail?.status === 'applied' && detail.result && (
        <Applied imp={detail} plan={detail.plan} result={detail.result} canApply={canApply} onChanged={() => void load()} />
      )}

      {list.length > 1 && (
        <Card style={{ padding: 0, overflow: 'hidden', marginTop: 16 }}>
          <div style={{ padding: '12px 16px', fontSize: 14, fontWeight: 700, color: '#1f5fa8' }}>История загрузок</div>
          <table style={{ borderCollapse: 'collapse', width: '100%' }}>
            <tbody>{list.map((i) => (
              <tr key={i.id} style={{ background: i.id === detail?.id ? '#f8fafc' : undefined }}>
                <td style={{ ...td, width: 130 }}><Pill fg={IMPORT_STATUS[i.status].fg} bg={IMPORT_STATUS[i.status].bg}>{IMPORT_STATUS[i.status].label}</Pill></td>
                <td style={{ ...td, fontWeight: 600 }}>{i.filename}</td>
                <td style={{ ...td, color: '#64748b' }}>{i.created_by} · {dateTime(i.created_at)}</td>
                <td style={{ ...td, textAlign: 'right' }}>{i.id !== detail?.id && <Link href={`/whiteway/import?id=${i.id}`} style={{ color: '#1f5fa8', fontWeight: 600, fontSize: 12.5 }}>Открыть</Link>}</td>
              </tr>
            ))}</tbody>
          </table>
        </Card>
      )}
    </Layout>
  )
}

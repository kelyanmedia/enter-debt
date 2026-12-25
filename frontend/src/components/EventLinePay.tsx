/** Статусы оплаты по строкам сметы и расходника (режим Events): цвета, редактор, итоги, история. */
import { useState } from 'react'
import { dateTime, LineLog, LinePay, money, PayStatus, PaySummary } from '@/lib/eventControl'

export const PAY_STYLE: Record<PayStatus, { label: string; short: string; icon: string; fg: string; bg: string; row: string; border: string }> = {
  unpaid: { label: 'Не оплачено', short: 'Не оплачено', icon: '○', fg: '#b91c1c', bg: '#fef0f0', row: '#fff8f8', border: '#ef4444' },
  partial: { label: 'Частично оплачено', short: 'Частично', icon: '◐', fg: '#b45309', bg: '#fff3dc', row: '#fffaf0', border: '#f59e0b' },
  paid: { label: 'Оплачено', short: 'Оплачено', icon: '●', fg: '#1a6b3c', bg: '#e3f4ea', row: '#f3fbf6', border: '#22a05a' },
  free: { label: 'Не требуется', short: 'Не требуется', icon: '–', fg: '#64748b', bg: '#f1f5f9', row: '#fafbfc', border: '#cbd5e1' },
}
export const PAY_ORDER: PayStatus[] = ['unpaid', 'partial', 'paid', 'free']

export interface PaySave { status: PayStatus; paid_amount?: number | null; payee?: string; note?: string }

export function PayPill({ pay, amount, onClick, active }: { pay: LinePay; amount: number; onClick?: () => void; active?: boolean }) {
  const st = PAY_STYLE[pay.status]
  const sub = pay.status === 'partial' && pay.paid_amount ? `${money(pay.paid_amount)} из ${money(amount)}` : null
  return (
    <button
      type="button" onClick={onClick}
      title={pay.manual ? `${st.label} · ${pay.updated_by ?? ''} ${dateTime(pay.updated_at)}` : `${st.label} · по данным файла, отметок ещё не было`}
      style={{
        display: 'inline-flex', flexDirection: 'column', alignItems: 'flex-start', gap: 1, padding: '4px 10px', borderRadius: 8,
        border: `1px solid ${active ? st.fg : 'transparent'}`, background: st.bg, color: st.fg, cursor: onClick ? 'pointer' : 'default',
        fontFamily: 'inherit', fontSize: 12, fontWeight: 700, whiteSpace: 'nowrap', textAlign: 'left',
      }}
    >
      <span>{st.icon} {st.short}{!pay.manual && <span style={{ fontWeight: 500, opacity: 0.7 }}> · авто</span>}</span>
      {sub && <span style={{ fontWeight: 500, fontSize: 11 }}>{sub}</span>}
      {pay.payee && <span style={{ fontWeight: 500, fontSize: 11, color: '#475569' }}>→ {pay.payee}</span>}
    </button>
  )
}

const inp: React.CSSProperties = { padding: '7px 10px', borderRadius: 8, border: '1px solid #e2e8f0', fontSize: 13, fontFamily: 'inherit', outline: 'none', background: '#fff' }

/** Раскрывающаяся строка под позицией: выбрать статус, сумму, кому и комментарий. */
export function PayEditor({ pay, amount, name, onSave, onClose }: {
  pay: LinePay; amount: number; name: string
  onSave: (v: PaySave) => Promise<string | null>; onClose: () => void
}) {
  const [status, setStatus] = useState<PayStatus>(pay.status)
  const [paid, setPaid] = useState(pay.paid_amount && pay.status === 'partial' ? String(Math.round(pay.paid_amount)) : '')
  const [payee, setPayee] = useState(pay.payee ?? '')
  const [note, setNote] = useState(pay.note ?? '')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const paidNum = Number(paid.replace(/\s/g, '').replace(',', '.'))

  const save = async () => {
    if (status === 'partial' && !(paidNum > 0)) return setErr('Укажите, сколько оплачено')
    if (status === 'partial' && amount > 0 && paidNum >= amount) return setErr('Сумма не меньше полной — выберите «Оплачено»')
    setBusy(true)
    setErr('')
    const e = await onSave({ status, paid_amount: status === 'partial' ? paidNum : null, payee, note })
    setBusy(false)
    if (e) setErr(e)
    else onClose()
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10, padding: '12px 14px', background: '#fff', border: '1px solid #e2e8f0', borderRadius: 10, boxShadow: '0 4px 14px rgba(15,23,42,.06)' }}>
      <div style={{ fontSize: 12, color: '#64748b' }}>Оплата: <b style={{ color: '#1a1d23' }}>{name || 'позиция'}</b> · {money(amount)}</div>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        {PAY_ORDER.map((k) => {
          const st = PAY_STYLE[k]
          const on = k === status
          return (
            <button key={k} type="button" onClick={() => setStatus(k)} style={{ padding: '7px 12px', borderRadius: 8, fontSize: 13, fontWeight: 700, fontFamily: 'inherit', cursor: 'pointer', border: `1.5px solid ${on ? st.fg : '#e2e8f0'}`, background: on ? st.bg : '#fff', color: on ? st.fg : '#64748b' }}>
              {st.icon} {st.label}
            </button>
          )
        })}
      </div>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        {status === 'partial' && (
          <input autoFocus value={paid} onChange={(e) => setPaid(e.target.value)} placeholder="Оплачено, сум" inputMode="decimal" style={{ ...inp, width: 150 }} />
        )}
        <input value={payee} onChange={(e) => setPayee(e.target.value)} placeholder="Кому оплатили" style={{ ...inp, width: 200 }} />
        <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Комментарий: аванс, № п/п, наличными…" style={{ ...inp, flex: 1, minWidth: 220 }} />
      </div>
      {err && <div style={{ fontSize: 12, color: '#b91c1c' }}>{err}</div>}
      <div style={{ display: 'flex', gap: 8 }}>
        <button type="button" disabled={busy} onClick={save} style={{ padding: '7px 16px', borderRadius: 8, border: 'none', background: '#1a6b3c', color: '#fff', fontWeight: 700, fontSize: 13, cursor: 'pointer', fontFamily: 'inherit', opacity: busy ? 0.6 : 1 }}>
          {busy ? 'Сохраняю…' : 'Сохранить'}
        </button>
        <button type="button" onClick={onClose} style={{ padding: '7px 14px', borderRadius: 8, border: '1px solid #e2e8f0', background: '#fff', color: '#64748b', fontWeight: 600, fontSize: 13, cursor: 'pointer', fontFamily: 'inherit' }}>Отмена</button>
      </div>
    </div>
  )
}

/** Полоска «оплачено / осталось» + чипы-фильтры по статусам. */
export function PayBar({ s, filter, onFilter }: { s: PaySummary; filter: PayStatus | null; onFilter: (f: PayStatus | null) => void }) {
  const pct = s.total > 0 ? Math.min(100, (s.paid_money / s.total) * 100) : 0
  return (
    <div style={{ padding: '12px 16px', borderBottom: '1px solid #e8e9ef', display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
        <div style={{ fontSize: 13, color: '#64748b' }}>
          Оплачено <b style={{ color: '#1a6b3c' }}>{money(s.paid_money)}</b> из {money(s.total)} · осталось{' '}
          <b style={{ color: s.left_money > 1 ? '#b91c1c' : '#1a6b3c' }}>{money(s.left_money)}</b>
        </div>
        <div style={{ flex: 1, minWidth: 160, height: 8, borderRadius: 8, background: '#fde8e8', overflow: 'hidden' }}>
          <div style={{ width: `${pct}%`, height: '100%', background: '#22a05a', transition: 'width .3s' }} />
        </div>
        <b style={{ fontSize: 13, color: '#1a1d23' }}>{pct.toFixed(0)}%</b>
      </div>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        <button type="button" onClick={() => onFilter(null)} style={chip(filter === null, '#1a1d23', '#f1f5f9')}>Все</button>
        {PAY_ORDER.map((k) => {
          const st = PAY_STYLE[k]
          const c = s[k]
          if (!c.count && filter !== k) return null
          return (
            <button key={k} type="button" onClick={() => onFilter(filter === k ? null : k)} style={chip(filter === k, st.fg, st.bg)}>
              {st.icon} {st.short} · {c.count}{k !== 'free' && c.amount ? ` · ${money(c.amount)}` : ''}
            </button>
          )
        })}
      </div>
    </div>
  )
}

function chip(on: boolean, fg: string, bg: string): React.CSSProperties {
  return { padding: '5px 11px', borderRadius: 20, fontSize: 12, fontWeight: 700, fontFamily: 'inherit', cursor: 'pointer', border: `1.5px solid ${on ? fg : 'transparent'}`, background: bg, color: fg }
}

/** Панель массовой отметки, когда выбраны строки галочками. */
export function BulkBar({ count, onApply, onClear }: { count: number; onApply: (s: PayStatus) => void; onClear: () => void }) {
  if (!count) return null
  return (
    <div style={{ position: 'sticky', top: 0, zIndex: 2, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', padding: '10px 16px', background: '#1a1d23', color: '#fff', fontSize: 13 }}>
      <b>Выбрано: {count}</b>
      <span style={{ opacity: 0.7 }}>отметить как</span>
      {(['paid', 'unpaid', 'free'] as PayStatus[]).map((k) => (
        <button key={k} type="button" onClick={() => onApply(k)} style={{ padding: '5px 12px', borderRadius: 8, border: 'none', background: PAY_STYLE[k].bg, color: PAY_STYLE[k].fg, fontWeight: 700, fontSize: 12, cursor: 'pointer', fontFamily: 'inherit' }}>
          {PAY_STYLE[k].icon} {PAY_STYLE[k].short}
        </button>
      ))}
      <span style={{ flex: 1 }} />
      <button type="button" onClick={onClear} style={{ padding: '5px 10px', borderRadius: 8, border: '1px solid rgba(255,255,255,.3)', background: 'transparent', color: '#fff', fontSize: 12, cursor: 'pointer', fontFamily: 'inherit' }}>Снять выбор</button>
    </div>
  )
}

export function StatusTag({ s }: { s: PayStatus | null }) {
  if (!s) return <span style={{ color: '#94a3b8' }}>—</span>
  const st = PAY_STYLE[s]
  return <span style={{ display: 'inline-block', padding: '2px 8px', borderRadius: 6, background: st.bg, color: st.fg, fontSize: 12, fontWeight: 700, whiteSpace: 'nowrap' }}>{st.icon} {st.short}</span>
}

/** Журнал: кто, когда, какую строку и в какой статус перевёл. */
export function PayHistory({ logs }: { logs: LineLog[] }) {
  if (!logs.length) {
    return <div style={{ padding: '18px 16px', fontSize: 13, color: '#8a8fa8' }}>Отметок об оплате ещё не было. Отметьте строку во вкладке «Смета» или «Расходы» — изменение появится здесь.</div>
  }
  return (
    <div style={{ display: 'flex', flexDirection: 'column' }}>
      {logs.map((l) => (
        <div key={l.id} style={{ display: 'flex', gap: 12, padding: '10px 16px', borderBottom: '1px solid #f1f2f6', alignItems: 'flex-start' }}>
          <div style={{ fontSize: 12, color: '#8a8fa8', width: 110, flexShrink: 0, paddingTop: 2 }}>{dateTime(l.created_at)}</div>
          <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 4 }}>
            {l.new_status ? (
              <>
                <div style={{ fontSize: 13 }}>
                  <b>{l.line_name || 'Строка'}</b>
                  <span style={{ color: '#8a8fa8' }}> · R{l.row}{l.variant ? ` · ${l.variant}` : ''}</span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', fontSize: 12, color: '#64748b' }}>
                  <StatusTag s={l.old_status} /> → <StatusTag s={l.new_status} />
                  {l.new_status === 'partial' && l.paid_amount ? <span>оплачено {money(l.paid_amount)}</span> : null}
                  {l.payee ? <span>· кому: <b style={{ color: '#1a1d23' }}>{l.payee}</b></span> : null}
                  {l.note ? <span>· {l.note}</span> : null}
                </div>
              </>
            ) : <div style={{ fontSize: 13, color: '#475569' }}>{l.note}</div>}
            <div style={{ fontSize: 11, color: '#94a3b8' }}>{l.filename}{l.created_by ? ` · ${l.created_by}` : ''}</div>
          </div>
        </div>
      ))}
    </div>
  )
}

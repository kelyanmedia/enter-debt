import { useCallback, useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/router'
import { BtnOutline, BtnPrimary, Card, ConfirmModal, Input, Select } from '@/components/ui'
import { F, NumCell, Seg } from '@/components/EventDraftReview'
import api from '@/lib/api'
import { apiError, dateTime, money } from '@/lib/eventControl'
import { useAuth } from '@/context/AuthContext'

type Party = { name: string; inn: string; signer: string; address: string; phone: string; email: string; bank: string }
type Row = { month: string; amount: number; description: string; note: string; due_date: string }
type Proposal = {
  client_side: 'customer' | 'executor'
  partner: { mode: 'new' | 'existing'; id: number | null; name: string; contact_person: string; phone: string; email: string; comment: string }
  project: {
    description: string; category: string; payment_type: 'recurring' | 'one_time'; amount: number; vat_rate: number; vat_included: boolean
    contract_months: number | null; day_of_month: number | null; deadline_date: string; notes: string
  }
  schedule: Row[]
  create_schedule: boolean
}
type Hint = { level: 'ok' | 'info' | 'warning' | 'error'; text: string }
type Doc = {
  id: number; filename: string; status: 'processing' | 'review' | 'done' | 'rejected' | 'error'; stage: string | null; error: string | null
  model: string | null; created_by: string | null; created_at: string | null; partner_name?: string | null; project_name?: string | null; amount?: number | null
  data?: { summary: string; contract: { number: string; date: string; title: string }; executor: Party; customer: Party; money: { currency: string; payment_terms: string } } | null
  proposal?: Proposal | null
  hints?: Hint[]
  options?: { partners: { id: number; name: string }[]; categories: { id: string; label: string }[] }
  result?: { partner_id: number; partner_created: boolean; payment_id: number; months: number; payment_exists: boolean; amount: number | null; category_label: string }
  applied?: { by?: string; at?: string } | null
}
type Status = { has_key: boolean; model: string; extensions: string[] }

const ACCEPT = '.pdf,.docx,.jpg,.jpeg,.png'
const STAGES: Record<string, string> = { received: 'Файл получен', reading: 'Читаю файл', ai: 'ИИ читает договор: стороны, услуга, суммы, порядок оплаты', saving: 'Готовлю предложение' }
const HINT: Record<Hint['level'], { bg: string; fg: string; border: string; icon: string }> = {
  ok: { bg: '#e8f5ee', fg: '#1a6b3c', border: '#bfe3cd', icon: '✓' },
  info: { bg: '#eef4ff', fg: '#1e40af', border: '#c9dafc', icon: 'i' },
  warning: { bg: '#fff7e6', fg: '#92400e', border: '#f5dfae', icon: '!' },
  error: { bg: '#fef0f0', fg: '#b91c1c', border: '#f5c2c2', icon: '✕' },
}
const box: React.CSSProperties = { border: '1px solid #e8e9ef', borderRadius: 14, padding: '18px 20px', background: '#fff', minWidth: 0 }
const boxTitle: React.CSSProperties = { fontSize: 15, fontWeight: 700, color: '#1a1d23' }
const boxHint: React.CSSProperties = { fontSize: 12.5, color: '#64748b', margin: '3px 0 14px', lineHeight: 1.45 }
const area: React.CSSProperties = { width: '100%', minHeight: 84, border: '1px solid #e8e9ef', borderRadius: 9, padding: '9px 12px', fontSize: 13.5, fontFamily: 'inherit', color: '#1a1d23', resize: 'vertical', lineHeight: 1.45, boxSizing: 'border-box', outline: 'none' }
const th: React.CSSProperties = { textAlign: 'left', fontSize: 10.5, fontWeight: 700, color: '#8a8fa8', textTransform: 'uppercase', letterSpacing: '.05em', padding: '9px 8px', borderBottom: '1px solid #e8e9ef', whiteSpace: 'nowrap' }
const cell: React.CSSProperties = { width: '100%', border: '1px solid #e8e9ef', borderRadius: 8, padding: '7px 9px', fontSize: 13.5, fontFamily: 'inherit', color: '#1a1d23', background: '#fff', boxSizing: 'border-box' }

function useElapsed(iso: string | null | undefined, on: boolean) {
  const [, tick] = useState(0)
  useEffect(() => {
    if (!on) return
    const t = setInterval(() => tick((n) => n + 1), 1000)
    return () => clearInterval(t)
  }, [on])
  const s = iso ? Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000)) : 0
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

function Chip({ doc }: { doc: Doc }) {
  const map: Record<Doc['status'], [string, string, string]> = {
    processing: ['● читаю…', '#1a6b3c', '#e8f5ee'], review: ['● ждёт подтверждения', '#92400e', '#fff1d6'], done: ['✓ добавлен', '#1a6b3c', '#e8f5ee'],
    rejected: ['отклонён', '#475569', '#f1f5f9'], error: ['✕ не разобран', '#b91c1c', '#fef0f0'],
  }
  const [t, fg, bg] = map[doc.status]
  return <span style={{ fontSize: 13, fontWeight: 600, color: fg, background: bg, borderRadius: 20, padding: '4px 10px', whiteSpace: 'nowrap' }}>{t}</span>
}

function PartyCard({ title, p, picked, onPick }: { title: string; p: Party; picked: boolean; onPick: () => void }) {
  const rows: [string, string][] = [['ИНН / ПИНФЛ', p.inn], ['Подписывает', p.signer], ['Телефон', p.phone], ['Email', p.email], ['Адрес', p.address]]
  return (
    <button type="button" onClick={onPick} style={{ textAlign: 'left', fontFamily: 'inherit', cursor: 'pointer', borderRadius: 12, padding: '14px 16px', background: picked ? '#f3faf6' : '#fafbfc', border: picked ? '2px solid #1a6b3c' : '1px solid #e8e9ef', minWidth: 0 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
        <span style={{ fontSize: 11, fontWeight: 700, color: '#8a8fa8', textTransform: 'uppercase', letterSpacing: '.05em' }}>{title}</span>
        {picked && <span style={{ fontSize: 11.5, fontWeight: 700, color: '#fff', background: '#1a6b3c', borderRadius: 20, padding: '2px 9px' }}>наш клиент → партнёр</span>}
      </div>
      <div style={{ fontSize: 15, fontWeight: 700, color: '#1a1d23', marginBottom: 8, overflowWrap: 'anywhere' }}>{p.name || 'не указан'}</div>
      {rows.map(([k, v]) => (
        <div key={k} style={{ display: 'flex', gap: 8, fontSize: 12.5, lineHeight: 1.6 }}>
          <span style={{ color: '#8a8fa8', width: 96, flexShrink: 0 }}>{k}</span>
          <span style={{ color: v ? '#334155' : '#b6bcc9', overflowWrap: 'anywhere' }}>{v || 'нет в договоре'}</span>
        </div>
      ))}
    </button>
  )
}

function Review({ doc, onDoc, onError }: { doc: Doc; onDoc: (d: Doc) => void; onError: (m: string) => void }) {
  const [prop, setProp] = useState<Proposal>(doc.proposal as Proposal)
  const [dirty, setDirty] = useState(false)
  const [busy, setBusy] = useState<'' | 'save' | 'confirm' | 'reject' | 'side'>('')
  const [askReject, setAskReject] = useState(false)
  useEffect(() => { setProp(doc.proposal as Proposal); setDirty(false) }, [doc.id, doc.proposal])

  const data = doc.data
  const upd = (part: Partial<Proposal>) => { setProp((p) => ({ ...p, ...part })); setDirty(true) }
  const setPartner = (f: Partial<Proposal['partner']>) => upd({ partner: { ...prop.partner, ...f } })
  const setProject = (f: Partial<Proposal['project']>) => upd({ project: { ...prop.project, ...f } })
  const setRow = (i: number, f: Partial<Row>) => upd({ schedule: prop.schedule.map((r, k) => (k === i ? { ...r, ...f } : r)) })
  const recurring = prop.project.payment_type === 'recurring'
  const sum = prop.schedule.reduce((s, r) => s + (Number(r.amount) || 0), 0)
  const diff = prop.project.amount - sum
  const vatTop = prop.project.vat_rate > 0 && !prop.project.vat_included
  const total = vatTop ? Math.round(prop.project.amount * (1 + prop.project.vat_rate / 100)) : prop.project.amount

  const run = async (kind: 'save' | 'confirm' | 'reject' | 'side', side?: 'customer' | 'executor') => {
    setBusy(kind)
    onError('')
    try {
      const r = kind === 'reject' ? await api.post<Doc>(`contract-intake/${doc.id}/reject`)
        : kind === 'confirm' ? await api.post<Doc>(`contract-intake/${doc.id}/confirm`, { proposal: prop })
        : await api.put<Doc>(`contract-intake/${doc.id}/draft`, { proposal: prop, ...(side ? { client_side: side } : {}) })
      onDoc(r.data)
    } catch (e) {
      onError(apiError(e, kind === 'confirm' ? 'Не удалось добавить в систему' : kind === 'reject' ? 'Не удалось отклонить' : 'Не удалось сохранить правки'))
    } finally {
      setBusy('')
    }
  }

  const addRow = () => {
    const last = prop.schedule[prop.schedule.length - 1]
    let month = last?.month || new Date().toISOString().slice(0, 7)
    if (last?.month) { const [y, m] = last.month.split('-').map(Number); month = `${y + (m === 12 ? 1 : 0)}-${String((m % 12) + 1).padStart(2, '0')}` }
    upd({ schedule: [...prop.schedule, { month, amount: Math.max(0, Math.round(diff)), description: '', note: '', due_date: '' }], create_schedule: true })
  }
  const spread = () => {
    const n = Math.max(1, prop.project.contract_months || prop.schedule.length || 1)
    const start = prop.schedule[0]?.month || (data?.contract.date || new Date().toISOString()).slice(0, 7)
    const [y0, m0] = start.split('-').map(Number)
    const each = Math.floor(prop.project.amount / n)
    const names = ['Январь', 'Февраль', 'Март', 'Апрель', 'Май', 'Июнь', 'Июль', 'Август', 'Сентябрь', 'Октябрь', 'Ноябрь', 'Декабрь']
    upd({
      create_schedule: true,
      schedule: Array.from({ length: n }, (_, i) => {
        const idx = m0 - 1 + i
        const y = y0 + Math.floor(idx / 12), m = (idx % 12) + 1
        return { month: `${y}-${String(m).padStart(2, '0')}`, amount: i === n - 1 ? prop.project.amount - each * (n - 1) : each, description: `${names[m - 1]} ${y}`, note: '', due_date: '' }
      }),
    })
  }

  const will = [
    prop.partner.mode === 'new' ? `новый партнёр «${prop.partner.name || '…'}»` : `партнёр «${prop.partner.name}» (уже есть)`,
    `проект «${prop.project.description || '…'}» на ${money(total)}`,
    prop.create_schedule && prop.schedule.length ? `график: ${prop.schedule.length} платеж.` : 'без графика оплат',
  ]

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      <div style={{ background: '#fff7e6', border: '1px solid #f5dfae', borderRadius: 12, padding: '13px 16px', fontSize: 14, color: '#92400e', lineHeight: 1.5 }}>
        <b>ИИ прочитал договор — проверьте и подтвердите.</b> Пока в систему ничего не добавлено. Любое поле можно исправить, лишний платёж — удалить, договор целиком — отклонить.
      </div>
      {data?.summary && <div style={{ fontSize: 14.5, color: '#334155', lineHeight: 1.55 }}>{data.summary}</div>}
      {(doc.hints ?? []).length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {(doc.hints ?? []).map((h, i) => (
            <div key={i} style={{ display: 'flex', gap: 10, fontSize: 13.5, padding: '9px 13px', borderRadius: 9, background: HINT[h.level].bg, color: HINT[h.level].fg, border: `1px solid ${HINT[h.level].border}`, lineHeight: 1.45 }}>
              <b style={{ width: 14, textAlign: 'center', flexShrink: 0 }}>{HINT[h.level].icon}</b><span>{h.text}</span>
            </div>
          ))}
          {dirty && <div style={{ fontSize: 12.5, color: '#8a8fa8' }}>Подсказки обновятся после «Сохранить правки».</div>}
        </div>
      )}

      {data && (
        <div style={box}>
          <div style={boxTitle}>1. Стороны договора</div>
          <div style={boxHint}>Партнёром в системе становится наш клиент. Обычно это заказчик; если мы в этом договоре заказчик — нажмите на исполнителя.</div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: 12, opacity: busy === 'side' ? 0.6 : 1 }}>
            <PartyCard title="Заказчик (платит)" p={data.customer} picked={prop.client_side === 'customer'} onPick={() => prop.client_side !== 'customer' && void run('side', 'customer')} />
            <PartyCard title="Исполнитель (получает оплату)" p={data.executor} picked={prop.client_side === 'executor'} onPick={() => prop.client_side !== 'executor' && void run('side', 'executor')} />
          </div>
        </div>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(360px, 1fr))', gap: 16, alignItems: 'start' }}>
        <div style={box}>
          <div style={boxTitle}>2. Партнёр</div>
          <div style={boxHint}>{prop.partner.mode === 'existing' ? 'Такой партнёр уже есть в системе — проект добавится к нему.' : 'В «Партнёрах» такого нет — создам нового. Чего нет в договоре, оставил пустым.'}</div>
          <Seg
            value={prop.partner.mode}
            options={[{ id: 'new', label: 'Создать нового' }, { id: 'existing', label: 'Выбрать из списка', disabled: !doc.options?.partners.length }]}
            onChange={(m) => {
              if (m === 'existing') { const p = doc.options?.partners[0]; if (p) setPartner({ mode: 'existing', id: p.id, name: p.name }) }
              else setPartner({ mode: 'new', id: null, name: (doc.proposal?.partner.mode === 'new' && doc.proposal.partner.name) || '' })
            }}
          />
          {prop.partner.mode === 'existing' ? (
            <F title="Партнёр">
              <Select value={prop.partner.id ?? ''} onChange={(e) => { const p = doc.options?.partners.find((x) => x.id === Number(e.target.value)); if (p) setPartner({ id: p.id, name: p.name }) }}>
                {(doc.options?.partners ?? []).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </Select>
            </F>
          ) : (
            <>
              <F title="Название"><Input value={prop.partner.name} onChange={(e) => setPartner({ name: e.target.value })} placeholder="Компания-клиент" /></F>
              <F title="Контактное лицо"><Input value={prop.partner.contact_person} onChange={(e) => setPartner({ contact_person: e.target.value })} placeholder="нет в договоре" /></F>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                <F title="Телефон"><Input value={prop.partner.phone} onChange={(e) => setPartner({ phone: e.target.value })} placeholder="нет в договоре" /></F>
                <F title="Email"><Input value={prop.partner.email} onChange={(e) => setPartner({ email: e.target.value })} placeholder="нет в договоре" /></F>
              </div>
              <F title="Юр. лицо и реквизиты (в комментарий партнёра)"><textarea style={area} value={prop.partner.comment} onChange={(e) => setPartner({ comment: e.target.value })} /></F>
            </>
          )}
        </div>

        <div style={box}>
          <div style={boxTitle}>3. Проект</div>
          <div style={boxHint}>Запись в разделе «Проекты» — по ней идут дебиторка, оплаты и P&L.</div>
          <F title="Название проекта"><Input value={prop.project.description} onChange={(e) => setProject({ description: e.target.value })} /></F>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <F title="Направление услуги">
              <Select value={prop.project.category} onChange={(e) => setProject({ category: e.target.value })}>
                <option value="">— выберите —</option>
                {(doc.options?.categories ?? []).map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
              </Select>
            </F>
            <F title="Тип оплаты">
              <Select value={prop.project.payment_type} onChange={(e) => setProject({ payment_type: e.target.value as 'recurring' | 'one_time' })}>
                <option value="recurring">Регулярный (ежемесячно)</option>
                <option value="one_time">Разовый (в т.ч. этапами)</option>
              </Select>
            </F>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1.3fr 1fr', gap: 10 }}>
            <F title={`Сумма договора${data?.money.currency ? `, ${data.money.currency}` : ''}`}>
              <div style={{ border: '1px solid #e2e8f0', borderRadius: 9 }}><NumCell bold value={prop.project.amount} onChange={(n) => setProject({ amount: n })} /></div>
            </F>
            <F title="НДС">
              <Select value={prop.project.vat_rate} onChange={(e) => setProject({ vat_rate: Number(e.target.value) })}>
                <option value={0}>Без НДС</option><option value={6}>6%</option><option value={12}>12%</option>
              </Select>
            </F>
          </div>
          {prop.project.vat_rate > 0 && (
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13.5, cursor: 'pointer', marginBottom: 12 }}>
              <input type="checkbox" checked={prop.project.vat_included} onChange={(e) => setProject({ vat_included: e.target.checked })} />
              НДС уже в сумме{vatTop ? <span style={{ color: '#92400e' }}> — добавлю сверху, в системе будет {money(total)}</span> : null}
            </label>
          )}
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            {recurring
              ? <F title="Срок, месяцев"><Input type="number" min={1} max={120} value={prop.project.contract_months ?? ''} onChange={(e) => setProject({ contract_months: Number(e.target.value) || null })} /></F>
              : <F title="Срок сдачи"><Input type="date" value={prop.project.deadline_date} onChange={(e) => setProject({ deadline_date: e.target.value })} /></F>}
            <F title="День оплаты в месяце"><Input type="number" min={1} max={31} value={prop.project.day_of_month ?? ''} onChange={(e) => setProject({ day_of_month: Number(e.target.value) || null })} placeholder="не задан" /></F>
          </div>
          <F title="Заметки к проекту (договор, порядок оплаты, состав работ)"><textarea style={area} value={prop.project.notes} onChange={(e) => setProject({ notes: e.target.value })} /></F>
        </div>
      </div>

      <div style={{ ...box, padding: 0, overflow: 'hidden' }}>
        <div style={{ padding: '16px 20px 12px', display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <div style={{ flex: 1, minWidth: 240 }}>
            <div style={boxTitle}>4. График оплат</div>
            <div style={{ fontSize: 12.5, color: '#64748b', marginTop: 3 }}>Каждая строка — ожидаемый платёж в дебиторке. Факт оплаты отмечается потом вручную, с датой.</div>
          </div>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13.5, fontWeight: 600, cursor: 'pointer' }}>
            <input type="checkbox" checked={prop.create_schedule} onChange={(e) => upd({ create_schedule: e.target.checked })} />
            Создать график
          </label>
          <BtnOutline onClick={spread} style={{ padding: '6px 12px', fontSize: 13 }}>Разложить поровну</BtnOutline>
          <BtnOutline onClick={addRow} style={{ padding: '6px 12px', fontSize: 13 }}>+ Платёж</BtnOutline>
        </div>
        {prop.schedule.length > 0 && (
          <div style={{ overflowX: 'auto', borderTop: '1px solid #e8e9ef', opacity: prop.create_schedule ? 1 : 0.45 }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 860 }}>
              <thead><tr><th style={{ ...th, paddingLeft: 20 }}>Месяц</th><th style={{ ...th, textAlign: 'right' }}>Сумма</th><th style={th}>За что</th><th style={th}>Условие из договора</th><th style={th}>Срок оплаты</th><th style={th} /></tr></thead>
              <tbody>
                {prop.schedule.map((r, i) => (
                  <tr key={i} style={{ borderBottom: '1px solid #f1f2f6' }}>
                    <td style={{ padding: '5px 6px 5px 20px', width: 150 }}><input type="month" value={r.month} onChange={(e) => setRow(i, { month: e.target.value })} style={{ ...cell, borderColor: r.month ? '#e8e9ef' : '#f5c2c2' }} /></td>
                    <td style={{ padding: '5px 6px', width: 160 }}><div style={{ border: '1px solid #e8e9ef', borderRadius: 8 }}><NumCell bold value={r.amount} onChange={(n) => setRow(i, { amount: n })} /></div></td>
                    <td style={{ padding: '5px 6px' }}><input value={r.description} onChange={(e) => setRow(i, { description: e.target.value })} style={cell} /></td>
                    <td style={{ padding: '5px 6px' }}><input value={r.note} onChange={(e) => setRow(i, { note: e.target.value })} style={{ ...cell, color: '#64748b' }} placeholder="—" /></td>
                    <td style={{ padding: '5px 6px', width: 160 }}><input type="date" value={r.due_date} onChange={(e) => setRow(i, { due_date: e.target.value })} style={cell} title="Пусто — конец месяца или день оплаты из проекта" /></td>
                    <td style={{ padding: '5px 14px 5px 4px', width: 34 }}>
                      <button type="button" title="Удалить платёж" onClick={() => upd({ schedule: prop.schedule.filter((_, k) => k !== i) })} style={{ border: 'none', background: 'none', color: '#b91c1c', cursor: 'pointer', fontSize: 15, padding: 4 }}>✕</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <div style={{ padding: '12px 20px', borderTop: '1px solid #e8e9ef', fontSize: 13.5, display: 'flex', gap: 18, flexWrap: 'wrap', fontVariantNumeric: 'tabular-nums' }}>
          <span>Платежей: <b>{prop.schedule.length}</b></span>
          <span>По графику: <b>{money(sum)}</b></span>
          <span>Сумма договора: <b>{money(prop.project.amount)}</b></span>
          {prop.schedule.length > 0 && Math.abs(diff) > 0.5 && (
            <b style={{ color: diff < 0 ? '#b91c1c' : '#b45309' }}>{diff < 0 ? `график больше договора на ${money(-diff)}` : `не разнесено ${money(diff)}`}</b>
          )}
          {prop.schedule.length > 0 && Math.abs(diff) <= 0.5 && <b style={{ color: '#1a6b3c' }}>✓ сходится</b>}
        </div>
      </div>

      <div style={{ position: 'sticky', bottom: 0, background: '#fff', borderTop: '1px solid #e8e9ef', margin: '0 -26px -24px', padding: '14px 26px', borderRadius: '0 0 14px 14px', display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', zIndex: 2 }}>
        <div style={{ flex: 1, minWidth: 260, fontSize: 13.5, color: '#475569', lineHeight: 1.45 }}><b style={{ color: '#1a1d23' }}>Будет добавлено:</b> {will.join(' · ')}</div>
        <BtnOutline disabled={!!busy} onClick={() => setAskReject(true)} style={{ color: '#b91c1c' }}>Отклонить</BtnOutline>
        {dirty && <BtnOutline disabled={!!busy} onClick={() => void run('save')}>{busy === 'save' ? 'Сохраняю…' : 'Сохранить правки'}</BtnOutline>}
        <BtnPrimary disabled={!!busy} onClick={() => void run('confirm')} style={{ padding: '11px 20px', fontSize: 14.5 }}>{busy === 'confirm' ? 'Добавляю…' : '✓ Подтвердить и добавить'}</BtnPrimary>
      </div>
      <ConfirmModal
        open={askReject}
        onClose={() => setAskReject(false)}
        title="Отклонить договор?"
        message="В систему ничего не попадёт. Договор останется в списке со статусом «отклонён» — его можно вернуть на проверку или удалить."
        confirmLabel="Отклонить"
        danger
        onConfirm={async () => { setAskReject(false); await run('reject') }}
      />
    </div>
  )
}

/** Загрузка договора: ИИ читает файл и предлагает партнёра, проект и график оплат; в систему попадает только подтверждённое. */
export default function ContractIntake() {
  const router = useRouter()
  const { user } = useAuth()
  const [status, setStatus] = useState<Status | null>(null)
  const [docs, setDocs] = useState<Doc[]>([])
  const [active, setActive] = useState<Doc | null>(null)
  const [queue, setQueue] = useState<File[]>([])
  const [uploading, setUploading] = useState(false)
  const [drag, setDrag] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [undoId, setUndoId] = useState<number | null>(null)
  const [deleteId, setDeleteId] = useState<number | null>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const elapsed = useElapsed(active?.created_at, active?.status === 'processing')

  const loadDocs = useCallback(async () => {
    try { setDocs((await api.get<Doc[]>('contract-intake')).data) } catch { /* список не критичен */ }
  }, [])
  const open = useCallback(async (id: number) => {
    try { setActive((await api.get<Doc>(`contract-intake/${id}`)).data) } catch (e) { setError(apiError(e, 'Не удалось открыть договор')) }
  }, [])

  useEffect(() => {
    api.get<Status>('contract-intake/status').then((r) => setStatus(r.data)).catch(() => setStatus({ has_key: false, model: '', extensions: [] }))
    void loadDocs()
  }, [loadDocs])
  useEffect(() => {
    const id = Number(router.query.doc)
    if (id) void open(id)
  }, [router.query.doc, open])

  // Пока что-то разбирается — обновляем список и открытый договор
  const anyProcessing = docs.some((d) => d.status === 'processing') || active?.status === 'processing'
  useEffect(() => {
    if (!anyProcessing) return
    const t = setInterval(() => {
      void loadDocs()
      if (active?.status === 'processing') void open(active.id)
    }, 2500)
    return () => clearInterval(t)
  }, [anyProcessing, active?.id, active?.status, loadDocs, open])

  // Очередь: по одному файлу
  useEffect(() => {
    if (uploading || queue.length === 0) return
    const [file, ...rest] = queue
    setQueue(rest)
    setUploading(true)
    setError('')
    setNotice('')
    const fd = new FormData()
    fd.append('file', file)
    api.post<Doc>('contract-intake/upload', fd)
      .then((r) => { setActive(r.data); void loadDocs() })
      .catch((e) => setError(apiError(e, `Не удалось загрузить «${file.name}»`)))
      .finally(() => setUploading(false))
  }, [queue, uploading, loadDocs])

  const act = async (id: number, what: 'reopen' | 'undo' | 'retry') => {
    setError('')
    setNotice('')
    try {
      const r = (await api.post<Doc & { kept?: string[] }>(`contract-intake/${id}/${what}`)).data
      if (what === 'retry') await open(id); else setActive(r)
      if (what === 'undo') setNotice(r.kept?.length ? `Добавление отменено. Осталось: ${r.kept.join('; ')}.` : 'Добавление отменено: проект, график и созданный партнёр убраны. Договор снова ждёт подтверждения.')
      void loadDocs()
    } catch (e) {
      setError(apiError(e, 'Не удалось выполнить действие'))
    }
  }
  const remove = async (id: number) => {
    try {
      await api.delete(`contract-intake/${id}`)
      if (active?.id === id) setActive(null)
      void loadDocs()
    } catch (e) {
      setError(apiError(e, 'Не удалось удалить'))
    }
  }
  const addFiles = (list: FileList | null) => { if (list?.length) setQueue((q) => [...q, ...Array.from(list)]) }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
      <style>{'@keyframes ciSpin { to { transform: rotate(360deg) } } @keyframes ciFlow { 0% { background-position: 0 0 } 100% { background-position: 48px 0 } }'}</style>
      {status && !status.has_key && (
        <div style={{ background: '#fff7e6', border: '1px solid #f5dfae', color: '#92400e', borderRadius: 12, padding: '12px 16px', fontSize: 13.5, lineHeight: 1.5 }}>
          <b>Не задан ключ Claude API</b> — без него ИИ не сможет прочитать договор.{' '}
          {user?.role === 'admin' ? <Link href="/settings/claude" style={{ color: 'inherit', fontWeight: 700 }}>Добавить в «Настройки → Claude API»</Link> : 'Попросите администратора добавить его в настройках.'}
        </div>
      )}
      {error && <div style={{ background: '#fef0f0', color: '#b91c1c', borderRadius: 10, padding: '12px 16px', fontSize: 14 }}>{error}</div>}
      {notice && <div style={{ background: '#e8f5ee', color: '#1a6b3c', borderRadius: 10, padding: '12px 16px', fontSize: 14 }}>{notice}</div>}

      <div
        onClick={() => fileInput.current?.click()}
        onDragOver={(e) => { e.preventDefault(); setDrag(true) }}
        onDragLeave={() => setDrag(false)}
        onDrop={(e) => { e.preventDefault(); setDrag(false); addFiles(e.dataTransfer.files) }}
        style={{ border: `2px dashed ${drag ? '#1a6b3c' : '#cbd5e1'}`, background: drag ? '#f3faf6' : '#fff', borderRadius: 16, padding: '34px 24px', textAlign: 'center', cursor: 'pointer', transition: 'border-color .15s, background .15s' }}
      >
        <input ref={fileInput} type="file" accept={ACCEPT} multiple hidden onChange={(e) => { addFiles(e.target.files); e.target.value = '' }} />
        <div style={{ fontSize: 36, lineHeight: 1, marginBottom: 10 }} aria-hidden>📄</div>
        <div style={{ fontSize: 19, fontWeight: 700, color: '#1a1d23' }}>{uploading ? 'Загружаю…' : 'Перетащите договор сюда или нажмите, чтобы выбрать'}</div>
        <div style={{ fontSize: 14, color: '#64748b', marginTop: 8, lineHeight: 1.5 }}>
          PDF, Word (.docx) или фото скана. ИИ прочитает стороны, услугу, сумму и порядок оплаты и предложит партнёра, проект и график —<br />в систему попадёт только то, что вы подтвердите.
        </div>
        {queue.length > 0 && <div style={{ fontSize: 13, color: '#1a6b3c', fontWeight: 600, marginTop: 12 }}>В очереди ещё файлов: {queue.length}</div>}
      </div>

      {active && (
        <Card style={{ padding: '22px 26px 24px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 18, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 26 }} aria-hidden>📄</span>
            <div style={{ flex: 1, minWidth: 220 }}>
              <div style={{ fontSize: 18, fontWeight: 700, overflowWrap: 'anywhere' }}>{active.filename}</div>
              <div style={{ fontSize: 13, color: '#8a8fa8', marginTop: 2 }}>
                {dateTime(active.created_at)}{active.created_by ? ` · загрузил(а) ${active.created_by}` : ''}{active.model ? ` · ${active.model}` : ''}
                {active.status === 'done' && active.applied?.by ? ` · подтвердил(а) ${active.applied.by}` : ''}
              </div>
            </div>
            <Chip doc={active} />
            {active.status === 'done' && <BtnOutline onClick={() => setUndoId(active.id)} style={{ padding: '6px 12px', fontSize: 13 }}>Отменить добавление</BtnOutline>}
            {active.status !== 'processing' && <BtnOutline onClick={() => setActive(null)} style={{ padding: '6px 12px', fontSize: 13 }}>Свернуть</BtnOutline>}
          </div>

          {active.status === 'processing' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                <span style={{ width: 22, height: 22, borderRadius: '50%', border: '3px solid #d7eadf', borderTopColor: '#1a6b3c', animation: 'ciSpin .9s linear infinite', flexShrink: 0 }} />
                <div style={{ flex: 1, fontSize: 16, fontWeight: 600 }}>{STAGES[active.stage ?? 'received'] ?? 'Обрабатываю'}</div>
                <div style={{ fontSize: 15, fontWeight: 600, color: '#64748b', fontVariantNumeric: 'tabular-nums' }}>{elapsed}</div>
              </div>
              <div style={{ height: 8, borderRadius: 8, background: 'repeating-linear-gradient(-45deg, #1a6b3c 0 12px, #2f8a55 12px 24px)', backgroundSize: '48px 8px', animation: 'ciFlow 1s linear infinite' }} />
              <div style={{ fontSize: 13, color: '#64748b' }}>Обычно это 20–60 секунд. Страницу можно не закрывать — статус обновится сам.</div>
            </div>
          )}
          {active.status === 'error' && (
            <div style={{ background: '#fef0f0', borderRadius: 10, padding: '14px 16px', display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
              <div style={{ flex: 1, minWidth: 240, color: '#b91c1c', fontSize: 14, lineHeight: 1.5 }}><b>Договор не разобран.</b> {active.error}</div>
              <BtnOutline onClick={() => void act(active.id, 'retry')} style={{ background: '#fff' }}>Разобрать заново</BtnOutline>
              <BtnOutline onClick={() => setDeleteId(active.id)} style={{ background: '#fff', color: '#b91c1c' }}>Удалить</BtnOutline>
            </div>
          )}
          {active.status === 'review' && active.proposal && <Review doc={active} onDoc={(d) => { setActive(d); void loadDocs() }} onError={setError} />}
          {active.status === 'rejected' && (
            <div style={{ background: '#f1f5f9', borderRadius: 10, padding: '14px 16px', fontSize: 14, display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
              <div style={{ flex: 1, minWidth: 240, color: '#475569' }}><b>Договор отклонён.</b> В систему из него ничего не добавлено.</div>
              <BtnOutline onClick={() => void act(active.id, 'reopen')} style={{ background: '#fff' }}>Вернуть на проверку</BtnOutline>
              <BtnOutline onClick={() => setDeleteId(active.id)} style={{ background: '#fff', color: '#b91c1c' }}>Удалить</BtnOutline>
            </div>
          )}
          {active.status === 'done' && active.proposal && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div style={{ background: '#e8f5ee', border: '1px solid #bfe3cd', borderRadius: 12, padding: '14px 16px', fontSize: 14.5, color: '#1a6b3c', lineHeight: 1.5 }}>
                <b>✓ Договор добавлен в систему.</b>{active.result && !active.result.payment_exists ? ' Проект позже был удалён вручную.' : ''}
              </div>
              {[
                { t: `Партнёр «${active.proposal.partner.name}» — ${active.result?.partner_created ? 'создан новый' : 'использован существующий'}`, d: [active.proposal.partner.contact_person, active.proposal.partner.phone, active.proposal.partner.email].filter(Boolean).join(' · ') || 'Контактов в договоре нет — можно дополнить в карточке партнёра', href: '/partners', l: 'Партнёры' },
                { t: `Проект «${active.proposal.project.description}» — создан`, d: `${money(active.result?.amount ?? active.proposal.project.amount)} · ${active.proposal.project.payment_type === 'recurring' ? 'регулярный' : 'разовый'} · ${active.result?.category_label || active.proposal.project.category}`, href: '/payments', l: 'Проекты' },
                { t: active.result?.months ? `График оплат: ${active.result.months} платеж.` : 'График оплат не создавался', d: active.result?.months ? 'Ожидаемые платежи появились в дебиторке; факт оплаты отмечается вручную с датой' : 'Платежи можно добавить в карточке проекта', href: '/debitor', l: 'Дебиторка' },
              ].map((s, i) => (
                <div key={i} style={{ display: 'flex', gap: 14, alignItems: 'center', border: '1px solid #e8e9ef', borderRadius: 12, padding: '13px 16px' }}>
                  <span style={{ width: 28, height: 28, borderRadius: '50%', background: '#e8f5ee', color: '#1a6b3c', fontWeight: 700, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>{i + 1}</span>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 15, fontWeight: 600 }}>{s.t}</div>
                    <div style={{ fontSize: 13, color: '#64748b', marginTop: 2 }}>{s.d}</div>
                  </div>
                  <Link href={s.href} style={{ fontSize: 13.5, fontWeight: 600, color: '#1a6b3c', whiteSpace: 'nowrap' }}>{s.l} →</Link>
                </div>
              ))}
            </div>
          )}
        </Card>
      )}

      <Card style={{ padding: 0, overflow: 'hidden' }}>
        <div style={{ padding: '16px 22px', fontSize: 16, fontWeight: 700 }}>Загруженные договоры <span style={{ fontWeight: 500, color: '#8a8fa8', fontSize: 13.5 }}>{docs.length ? `· ${docs.length}` : ''}</span></div>
        {docs.length === 0 ? (
          <div style={{ padding: '4px 22px 22px', fontSize: 14, color: '#8a8fa8' }}>Пока ни одного. Загрузите первый договор — он появится здесь.</div>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 760 }}>
              <thead><tr><th style={{ ...th, paddingLeft: 22 }}>Файл</th><th style={th}>Партнёр</th><th style={th}>Проект</th><th style={{ ...th, textAlign: 'right' }}>Сумма</th><th style={th}>Статус</th><th style={th}>Загружен</th><th style={th} /></tr></thead>
              <tbody>
                {docs.map((d) => (
                  <tr key={d.id} onClick={() => void open(d.id)} style={{ borderTop: '1px solid #f1f2f6', cursor: 'pointer', background: active?.id === d.id ? '#f3faf6' : undefined }}>
                    <td style={{ padding: '12px 8px 12px 22px', fontSize: 14, fontWeight: 600, maxWidth: 280, overflowWrap: 'anywhere' }}>{d.filename}</td>
                    <td style={{ padding: '12px 8px', fontSize: 14 }}>{d.partner_name || '—'}</td>
                    <td style={{ padding: '12px 8px', fontSize: 14, color: '#475569' }}>{d.project_name || '—'}</td>
                    <td style={{ padding: '12px 8px', fontSize: 14, textAlign: 'right', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>{d.amount ? money(d.amount) : '—'}</td>
                    <td style={{ padding: '12px 8px' }}><Chip doc={d} /></td>
                    <td style={{ padding: '12px 8px', fontSize: 13, color: '#8a8fa8', whiteSpace: 'nowrap' }}>{dateTime(d.created_at)}</td>
                    <td style={{ padding: '12px 16px 12px 4px', textAlign: 'right' }}>
                      {d.status !== 'processing' && <button type="button" title="Убрать из списка" onClick={(e) => { e.stopPropagation(); setDeleteId(d.id) }} style={{ border: 'none', background: 'none', color: '#94a3b8', cursor: 'pointer', fontSize: 15 }}>✕</button>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <ConfirmModal
        open={undoId !== null}
        onClose={() => setUndoId(null)}
        title="Отменить добавление?"
        message="Проект и его график оплат будут удалены. Партнёр удалится, только если его создал этот договор и у него нет других проектов. Договор вернётся в состояние «ждёт подтверждения»."
        confirmLabel="Отменить добавление"
        danger
        onConfirm={async () => { const id = undoId; setUndoId(null); if (id !== null) await act(id, 'undo') }}
      />
      <ConfirmModal
        open={deleteId !== null}
        onClose={() => setDeleteId(null)}
        title="Убрать договор из списка?"
        message="Удалится только запись о загрузке и сам файл. Партнёр и проект, уже созданные по этому договору, останутся — чтобы убрать и их, сначала нажмите «Отменить добавление»."
        confirmLabel="Убрать"
        danger
        onConfirm={async () => { const id = deleteId; setDeleteId(null); if (id !== null) await remove(id) }}
      />
    </div>
  )
}

import { useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { BtnOutline, BtnPrimary, ConfirmModal, Input, Select } from '@/components/ui'
import api from '@/lib/api'
import { apiError, DraftProposal, EstimateLine, EventDoc, ExpenseLine, LEVEL_STYLE, money, SystemLinks } from '@/lib/eventControl'

const label: React.CSSProperties = { fontSize: 11, fontWeight: 600, color: '#8a8fa8', textTransform: 'uppercase', letterSpacing: '.05em', marginBottom: 5, display: 'block' }
const box: React.CSSProperties = { border: '1px solid #e8e9ef', borderRadius: 14, padding: '18px 20px', background: '#fff', minWidth: 0 }
const boxTitle: React.CSSProperties = { fontSize: 15, fontWeight: 700, color: '#1a1d23' }
const boxHint: React.CSSProperties = { fontSize: 12.5, color: '#64748b', margin: '3px 0 14px', lineHeight: 1.45 }
const cellInput: React.CSSProperties = { width: '100%', border: '1px solid transparent', borderRadius: 7, padding: '6px 8px', fontSize: 13.5, fontFamily: 'inherit', background: 'transparent', color: '#1a1d23', boxSizing: 'border-box' }
const th: React.CSSProperties = { textAlign: 'left', fontSize: 10.5, fontWeight: 700, color: '#8a8fa8', textTransform: 'uppercase', letterSpacing: '.05em', padding: '9px 8px', borderBottom: '1px solid #e8e9ef', whiteSpace: 'nowrap', position: 'sticky', top: 0, background: '#fafbfc', zIndex: 1 }

/** Переключатель из 2–3 вариантов. */
export function Seg<T extends string>({ value, options, onChange }: { value: T; options: { id: T; label: string; disabled?: boolean }[]; onChange: (v: T) => void }) {
  return (
    <div style={{ display: 'inline-flex', background: '#f1f3f7', borderRadius: 10, padding: 3, gap: 2, marginBottom: 14, flexWrap: 'wrap' }}>
      {options.map((o) => {
        const on = o.id === value
        return (
          <button
            key={o.id}
            type="button"
            disabled={o.disabled}
            onClick={() => onChange(o.id)}
            style={{
              border: 'none', borderRadius: 8, padding: '7px 13px', fontSize: 13, fontWeight: on ? 700 : 500, fontFamily: 'inherit',
              background: on ? '#fff' : 'transparent', color: o.disabled ? '#b6bcc9' : on ? '#1a6b3c' : '#475569',
              boxShadow: on ? '0 1px 3px rgba(15,23,42,.12)' : 'none', cursor: o.disabled ? 'not-allowed' : 'pointer', transition: 'background .15s',
            }}
          >
            {o.label}
          </button>
        )
      })}
    </div>
  )
}

export function F({ title, children }: { title: string; children: React.ReactNode }) {
  return <div style={{ marginBottom: 12 }}><span style={label}>{title}</span>{children}</div>
}

export function NumCell({ value, onChange, bold }: { value: number; onChange: (n: number) => void; bold?: boolean }) {
  const [text, setText] = useState<string | null>(null)
  return (
    <input
      className="ec-cell"
      inputMode="decimal"
      value={text ?? (value ? money(value) : '')}
      placeholder="0"
      onFocus={() => setText(value ? String(value) : '')}
      onChange={(e) => setText(e.target.value)}
      onBlur={() => {
        if (text !== null) {
          const n = Number(text.replace(/\s/g, '').replace(',', '.'))
          if (Number.isFinite(n) && n !== value) onChange(n)
        }
        setText(null)
      }}
      style={{ ...cellInput, textAlign: 'right', fontVariantNumeric: 'tabular-nums', fontWeight: bold ? 600 : 400 }}
    />
  )
}

function TextCell({ value, onChange, muted }: { value: string; onChange: (v: string) => void; muted?: boolean }) {
  return <input className="ec-cell" value={value ?? ''} onChange={(e) => onChange(e.target.value)} style={{ ...cellInput, color: muted ? '#64748b' : '#1a1d23' }} />
}

type Variant = { name: string; lines: EstimateLine[] }

/**
 * Проверка перед добавлением: ИИ разобрал файл и предлагает, что создать. Пользователь правит проект, партнёра,
 * проект в системе и сами строки, затем подтверждает или отклоняет. До подтверждения в системе ничего нет.
 */
export function DraftReview({ doc, onDoc, onError }: { doc: EventDoc; onDoc: (d: EventDoc) => void; onError: (m: string) => void }) {
  const [prop, setProp] = useState<DraftProposal>(doc.proposal as DraftProposal)
  const [variants, setVariants] = useState<Variant[]>(() => (doc.data?.variants ?? []).map((v) => ({ name: v.name, lines: v.lines })))
  const [expenses, setExpenses] = useState<ExpenseLine[]>(() => doc.data?.expenses ?? [])
  const [tab, setTab] = useState(0)
  const [dirtyP, setDirtyP] = useState(false)
  const [dirtyD, setDirtyD] = useState(false)
  const [amountTouched, setAmountTouched] = useState(false)
  const [busy, setBusy] = useState<'' | 'save' | 'confirm' | 'reject'>('')
  const [askReject, setAskReject] = useState(false)
  const [showAll, setShowAll] = useState(false)

  // Сервер вернул обновлённый черновик (после сохранения) — берём его как новую основу
  useEffect(() => {
    setProp(doc.proposal as DraftProposal)
    setVariants((doc.data?.variants ?? []).map((v) => ({ name: v.name, lines: v.lines })))
    setExpenses(doc.data?.expenses ?? [])
    setDirtyP(false)
    setDirtyD(false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc.id, doc.proposal, doc.data])

  const opts = doc.options
  const isEstimate = doc.kind === 'estimate'
  const origCount = isEstimate ? (doc.data?.variants ?? []).reduce((n, v) => n + v.lines.length, 0) : (doc.data?.expenses ?? []).length
  const nowCount = isEstimate ? variants.reduce((n, v) => n + v.lines.length, 0) : expenses.length
  const chosenProject = prop.project.mode === 'existing' ? opts?.projects?.find((p) => p.id === prop.project.id) : undefined
  const projectLinked = !!chosenProject?.linked
  const issues = (doc.issues ?? []).filter((i) => i.level !== 'info')

  const patch = (part: Partial<DraftProposal>) => { setProp((p) => ({ ...p, ...part })); setDirtyP(true) }
  const setProject = (f: Partial<DraftProposal['project']>) => patch({ project: { ...prop.project, ...f } })
  const setPartner = (f: Partial<DraftProposal['partner']>) => patch({ partner: { ...prop.partner, ...f } })
  const setSystem = (f: Partial<DraftProposal['system']>) => patch({ system: { ...prop.system, ...f } })

  // Сумма проекта в системе идёт за выбранным вариантом и правками строк, пока её не поменяли руками
  const variantAmount = useMemo(() => {
    if (!isEstimate) return null
    const v = variants.find((x) => x.name === prop.project.main_variant) ?? variants[0]
    const o = opts?.variants?.find((x) => x.name === v?.name)
    if (!v || !o) return null
    const lines = v.lines.reduce((s, l) => s + (Number(l.total) || 0), 0)
    // Строки не меняли — берём итог файла с АК и НДС; меняли — пересчитываем в той же пропорции
    return Math.abs(lines - o.lines_subtotal) < 1 ? o.amount : o.lines_subtotal > 0 ? Math.round((o.amount * lines) / o.lines_subtotal) : lines
  }, [isEstimate, variants, prop.project.main_variant, opts?.variants])
  useEffect(() => {
    if (variantAmount == null || amountTouched || prop.system.mode === 'linked') return
    if (Math.abs(variantAmount - prop.system.amount) >= 1) setProp((p) => ({ ...p, system: { ...p.system, amount: variantAmount } }))
  }, [variantAmount, amountTouched, prop.system.mode, prop.system.amount])

  const body = () => ({
    proposal: { ...prop, system: projectLinked && prop.system.mode === 'new' ? { ...prop.system, mode: 'skip' } : prop.system },
    ...(dirtyD ? { data: isEstimate ? { variants: variants.map((v) => ({ name: v.name, lines: v.lines })) } : { expenses } } : {}),
  })

  const run = async (kind: 'save' | 'confirm' | 'reject') => {
    setBusy(kind)
    onError('')
    try {
      const r = kind === 'save' ? await api.put<EventDoc>(`event-control/documents/${doc.id}/draft`, body())
        : kind === 'confirm' ? await api.post<EventDoc>(`event-control/documents/${doc.id}/confirm`, body())
        : await api.post<EventDoc>(`event-control/documents/${doc.id}/reject`)
      onDoc(r.data)
    } catch (e) {
      onError(apiError(e, kind === 'confirm' ? 'Не удалось добавить в систему' : kind === 'save' ? 'Не удалось сохранить правки' : 'Не удалось отклонить'))
    } finally {
      setBusy('')
    }
  }

  const editLine = (vi: number, row: number, f: Partial<EstimateLine>) => {
    setVariants((vs) => vs.map((v, i) => (i === vi ? { ...v, lines: v.lines.map((l) => (l.row === row ? { ...l, ...f } : l)) } : v)))
    setDirtyD(true)
  }
  const dropLine = (vi: number, row: number) => {
    setVariants((vs) => vs.map((v, i) => (i === vi ? { ...v, lines: v.lines.filter((l) => l.row !== row) } : v)))
    setDirtyD(true)
  }
  const editExp = (row: number, f: Partial<ExpenseLine>) => { setExpenses((es) => es.map((e) => (e.row === row ? { ...e, ...f } : e))); setDirtyD(true) }
  const dropExp = (row: number) => { setExpenses((es) => es.filter((e) => e.row !== row)); setDirtyD(true) }
  const resetLines = () => {
    setVariants((doc.data?.variants ?? []).map((v) => ({ name: v.name, lines: v.lines })))
    setExpenses(doc.data?.expenses ?? [])
    setDirtyD(false)
  }

  const cur = variants[Math.min(tab, Math.max(0, variants.length - 1))]
  const curSum = isEstimate ? (cur?.lines ?? []).reduce((s, l) => s + (Number(l.total) || 0), 0) : expenses.reduce((s, e) => s + (Number(e.sum_vat) || 0), 0)
  const LIMIT = 40
  const rowsShown = <T,>(rows: T[]) => (showAll ? rows : rows.slice(0, LIMIT))

  const willCreate: string[] = []
  willCreate.push(prop.project.mode === 'new' ? `проект мероприятия «${prop.project.name}»` : `файл в проект «${chosenProject?.name ?? prop.project.name}»`)
  if (prop.partner.mode === 'new') willCreate.push(`партнёр «${prop.partner.name}»`)
  if (prop.system.mode === 'new' && !projectLinked) willCreate.push(`проект в системе на ${money(prop.system.amount)}`)

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      <style>{'.ec-cell:hover{border-color:#e2e8f0!important;background:#fff!important}.ec-cell:focus{outline:none;border-color:#1a6b3c!important;background:#fff!important;box-shadow:0 0 0 3px rgba(26,107,60,.12)}.ec-row:hover .ec-del{opacity:1}'}</style>
      <div style={{ background: '#fff7e6', border: '1px solid #f5dfae', borderRadius: 12, padding: '13px 16px', display: 'flex', gap: 12, alignItems: 'flex-start' }}>
        <span style={{ fontSize: 20, lineHeight: 1.1 }} aria-hidden>🔎</span>
        <div style={{ fontSize: 14, color: '#92400e', lineHeight: 1.5 }}>
          <b>ИИ разобрал файл — проверьте и подтвердите.</b> Пока в систему ничего не добавлено. Всё ниже можно поправить: проект, партнёра, суммы и
          сами строки. Лишнее — удалить, файл целиком — отклонить.
        </div>
      </div>
      {doc.summary && <div style={{ fontSize: 14, color: '#334155', lineHeight: 1.55 }}><b>{doc.kind_label}.</b> {doc.summary}</div>}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: 16, alignItems: 'start' }}>
        <div style={box}>
          <div style={boxTitle}>1. Проект мероприятия</div>
          <div style={boxHint}>Куда положить файл в разделе «Сметы и расходы».</div>
          <Seg
            value={prop.project.mode}
            options={[{ id: 'new', label: 'Создать новый' }, { id: 'existing', label: 'В существующий', disabled: !opts?.projects?.length }]}
            onChange={(m) => {
              if (m === 'existing') {
                const p = opts?.projects?.[0]
                if (p) setProject({ mode: 'existing', id: p.id, name: p.name, client: p.client ?? prop.project.client, event_date: p.event_date ?? prop.project.event_date })
              } else setProject({ mode: 'new', id: null })
            }}
          />
          {prop.project.mode === 'existing' ? (
            <F title="Проект">
              <Select
                value={prop.project.id ?? ''}
                onChange={(e) => {
                  const p = opts?.projects?.find((x) => x.id === Number(e.target.value))
                  if (p) setProject({ id: p.id, name: p.name, client: p.client ?? '', event_date: p.event_date ?? '' })
                }}
              >
                {(opts?.projects ?? []).map((p) => <option key={p.id} value={p.id}>{p.name}{p.client ? ` · ${p.client}` : ''}</option>)}
              </Select>
            </F>
          ) : (
            <F title="Название"><Input value={prop.project.name} onChange={(e) => setProject({ name: e.target.value })} /></F>
          )}
          <F title="Клиент"><Input value={prop.project.client} onChange={(e) => setProject({ client: e.target.value })} placeholder="не указан в файле" /></F>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <F title="Дата мероприятия"><Input value={prop.project.event_date} onChange={(e) => setProject({ event_date: e.target.value })} placeholder="—" /></F>
            <F title="Менеджер"><Input value={prop.project.manager} onChange={(e) => setProject({ manager: e.target.value })} placeholder="—" /></F>
          </div>
          {isEstimate && variants.length > 1 && (
            <F title="Основной вариант сметы">
              <Select value={prop.project.main_variant ?? ''} onChange={(e) => setProject({ main_variant: e.target.value })}>
                {variants.map((v) => {
                  const o = opts?.variants?.find((x) => x.name === v.name)
                  return <option key={v.name} value={v.name}>{v.name}{o ? ` · ${money(o.amount)}` : ''}</option>
                })}
              </Select>
            </F>
          )}
        </div>

        <div style={box}>
          <div style={boxTitle}>2. Партнёр в системе</div>
          <div style={boxHint}>
            {prop.partner.mode === 'new' ? 'Такого партнёра в разделе «Партнёры» нет — предлагаю создать.' : prop.partner.mode === 'existing' ? 'Нашёл партнёра в системе — привяжу мероприятие к нему.' : 'Мероприятие останется без партнёра в основной системе.'}
          </div>
          <Seg
            value={prop.partner.mode}
            options={[{ id: 'new', label: 'Создать' }, { id: 'existing', label: 'Выбрать из списка', disabled: !opts?.partners.length }, { id: 'skip', label: 'Не привязывать' }]}
            onChange={(m) => {
              if (m === 'existing') { const p = opts?.partners[0]; if (p) setPartner({ mode: m, id: p.id, name: p.name }) }
              else if (m === 'new') setPartner({ mode: m, id: null, name: prop.partner.mode === 'existing' ? prop.project.client : prop.partner.name || prop.project.client })
              else patch({ partner: { ...prop.partner, mode: 'skip', id: null }, system: prop.system.mode === 'new' ? { ...prop.system, mode: 'skip' } : prop.system })
            }}
          />
          {prop.partner.mode === 'new' && <F title="Название партнёра"><Input value={prop.partner.name} onChange={(e) => setPartner({ name: e.target.value })} placeholder="Компания-заказчик" /></F>}
          {prop.partner.mode === 'existing' && (
            <F title="Партнёр">
              <Select value={prop.partner.id ?? ''} onChange={(e) => { const p = opts?.partners.find((x) => x.id === Number(e.target.value)); if (p) setPartner({ id: p.id, name: p.name }) }}>
                {(opts?.partners ?? []).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </Select>
            </F>
          )}
        </div>

        <div style={box}>
          <div style={boxTitle}>3. Проект в системе</div>
          <div style={boxHint}>Запись в разделе «Проекты» — по ней идут дебиторка, оплаты и P&L.</div>
          {prop.system.mode === 'linked' || projectLinked ? (
            <div style={{ fontSize: 13.5, color: '#1a6b3c', background: '#e8f5ee', borderRadius: 10, padding: '11px 13px', lineHeight: 1.45 }}>
              ✓ У этого мероприятия уже есть проект в системе{prop.system.mode === 'linked' ? <>: «{prop.system.description}», {money(prop.system.amount)}</> : null}. Второй не создаю.
            </div>
          ) : (
            <>
              <Seg
                value={prop.system.mode === 'new' ? 'new' : 'skip'}
                options={[{ id: 'new', label: 'Создать', disabled: prop.partner.mode === 'skip' }, { id: 'skip', label: 'Не создавать' }]}
                onChange={(m) => setSystem({ mode: m })}
              />
              {prop.partner.mode === 'skip' && <div style={{ fontSize: 12.5, color: '#b45309', marginBottom: 10 }}>Проект в системе создаётся только у партнёра — выберите или создайте его в блоке 2.</div>}
              {prop.system.mode === 'new' && (
                <>
                  <F title="Название проекта"><Input value={prop.system.description} onChange={(e) => setSystem({ description: e.target.value })} /></F>
                  <F title="Сумма договора">
                    <div style={{ border: '1px solid #e2e8f0', borderRadius: 9, background: '#fff' }}>
                      <NumCell value={prop.system.amount} bold onChange={(n) => { setAmountTouched(true); setSystem({ amount: n }) }} />
                    </div>
                  </F>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13.5, cursor: 'pointer' }}>
                    <input type="checkbox" checked={prop.system.vat} onChange={(e) => setSystem({ vat: e.target.checked })} />
                    Сумма уже включает НДС 12%
                  </label>
                </>
              )}
            </>
          )}
        </div>
      </div>

      <div style={{ ...box, padding: 0, overflow: 'hidden' }}>
        <div style={{ padding: '16px 20px 12px', display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <div style={{ flex: 1, minWidth: 220 }}>
            <div style={boxTitle}>4. Строки файла</div>
            <div style={{ fontSize: 12.5, color: '#64748b', marginTop: 3 }}>
              Нажмите на ячейку, чтобы изменить. Крестик справа убирает строку.
              {nowCount < origCount ? <b style={{ color: '#b45309' }}> Убрано строк: {origCount - nowCount}.</b> : null}
            </div>
          </div>
          <div style={{ fontSize: 14, fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>{isEstimate ? 'Сумма позиций' : 'Сумма с НДС'}: {money(curSum)}</div>
          {dirtyD && <BtnOutline onClick={resetLines} style={{ padding: '6px 12px', fontSize: 13 }}>Вернуть как было</BtnOutline>}
        </div>
        {isEstimate && variants.length > 1 && (
          <div style={{ display: 'flex', gap: 6, padding: '0 20px 12px', flexWrap: 'wrap' }}>
            {variants.map((v, i) => (
              <button key={v.name} type="button" onClick={() => { setTab(i); setShowAll(false) }}
                style={{ border: i === tab ? '1px solid #1a6b3c' : '1px solid #e8e9ef', background: i === tab ? '#e8f5ee' : '#fafbfc', color: i === tab ? '#1a6b3c' : '#64748b', borderRadius: 9, padding: '7px 13px', fontSize: 13, fontWeight: i === tab ? 700 : 600, cursor: 'pointer', fontFamily: 'inherit' }}>
                {v.name} · {v.lines.length}
              </button>
            ))}
          </div>
        )}
        <div style={{ overflow: 'auto', maxHeight: 520, borderTop: '1px solid #e8e9ef' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 760 }}>
            {isEstimate ? (
              <>
                <thead><tr><th style={{ ...th, paddingLeft: 20 }}>Строка</th><th style={th}>Раздел</th><th style={th}>Позиция</th><th style={{ ...th, textAlign: 'right' }}>Цена за ед.</th><th style={{ ...th, textAlign: 'right' }}>Итого</th><th style={th} /></tr></thead>
                <tbody>
                  {rowsShown(cur?.lines ?? []).map((l) => (
                    <tr key={l.row} className="ec-row" style={{ borderBottom: '1px solid #f1f2f6' }}>
                      <td style={{ padding: '4px 8px 4px 20px', fontSize: 12.5, color: '#8a8fa8', whiteSpace: 'nowrap' }}>R{l.row}</td>
                      <td style={{ padding: '4px 2px', width: '20%' }}><TextCell muted value={l.section} onChange={(v) => editLine(tab, l.row, { section: v })} /></td>
                      <td style={{ padding: '4px 2px' }}><TextCell value={l.name} onChange={(v) => editLine(tab, l.row, { name: v })} /></td>
                      <td style={{ padding: '4px 2px', width: 150 }}><NumCell value={l.unit_price} onChange={(n) => editLine(tab, l.row, { unit_price: n })} /></td>
                      <td style={{ padding: '4px 2px', width: 160 }}><NumCell bold value={l.total} onChange={(n) => editLine(tab, l.row, { total: n })} /></td>
                      <td style={{ padding: '4px 14px 4px 4px', width: 34 }}>
                        <button type="button" className="ec-del" title="Убрать строку" onClick={() => dropLine(tab, l.row)} style={{ opacity: 0.35, border: 'none', background: 'none', color: '#b91c1c', cursor: 'pointer', fontSize: 15, padding: 4, transition: 'opacity .15s' }}>✕</button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </>
            ) : (
              <>
                <thead><tr><th style={{ ...th, paddingLeft: 20 }}>Строка</th><th style={th}>Подрядчик</th><th style={th}>За что</th><th style={{ ...th, textAlign: 'right' }}>С НДС</th><th style={{ ...th, textAlign: 'right' }}>Оплачено</th><th style={th} /></tr></thead>
                <tbody>
                  {rowsShown(expenses).map((e) => (
                    <tr key={e.row} className="ec-row" style={{ borderBottom: '1px solid #f1f2f6' }}>
                      <td style={{ padding: '4px 8px 4px 20px', fontSize: 12.5, color: '#8a8fa8', whiteSpace: 'nowrap' }}>R{e.row}</td>
                      <td style={{ padding: '4px 2px', width: '24%' }}><TextCell value={e.contractor} onChange={(v) => editExp(e.row, { contractor: v })} /></td>
                      <td style={{ padding: '4px 2px' }}><TextCell muted value={e.subject} onChange={(v) => editExp(e.row, { subject: v })} /></td>
                      <td style={{ padding: '4px 2px', width: 160 }}><NumCell bold value={e.sum_vat} onChange={(n) => editExp(e.row, { sum_vat: n })} /></td>
                      <td style={{ padding: '4px 2px', width: 160 }}><NumCell value={e.paid} onChange={(n) => editExp(e.row, { paid: n })} /></td>
                      <td style={{ padding: '4px 14px 4px 4px', width: 34 }}>
                        <button type="button" className="ec-del" title="Убрать строку" onClick={() => dropExp(e.row)} style={{ opacity: 0.35, border: 'none', background: 'none', color: '#b91c1c', cursor: 'pointer', fontSize: 15, padding: 4, transition: 'opacity .15s' }}>✕</button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </>
            )}
          </table>
        </div>
        {(isEstimate ? cur?.lines.length ?? 0 : expenses.length) > LIMIT && (
          <div style={{ padding: '10px 20px', borderTop: '1px solid #e8e9ef' }}>
            <BtnOutline onClick={() => setShowAll((v) => !v)} style={{ padding: '6px 12px', fontSize: 13 }}>
              {showAll ? 'Свернуть' : `Показать все строки (${isEstimate ? cur?.lines.length : expenses.length})`}
            </BtnOutline>
          </div>
        )}
      </div>

      {issues.length > 0 && (
        <div>
          <div style={{ fontSize: 14, fontWeight: 700, marginBottom: 8 }}>
            Что нашла проверка арифметики: {issues.length}
            {dirtyD && <span style={{ fontWeight: 500, color: '#8a8fa8' }}> · пересчитается после сохранения правок</span>}
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {issues.slice(0, 5).map((it, i) => (
              <div key={i} style={{ fontSize: 13.5, padding: '9px 13px', borderRadius: 9, background: LEVEL_STYLE[it.level].bg, color: LEVEL_STYLE[it.level].fg, border: `1px solid ${LEVEL_STYLE[it.level].border}`, lineHeight: 1.45 }}>
                {it.variant ? <b>{it.variant} · </b> : null}{it.row ? <b>строка {it.row}: </b> : null}{it.text}
              </div>
            ))}
            {issues.length > 5 && <div style={{ fontSize: 12.5, color: '#8a8fa8' }}>…и ещё {issues.length - 5} — после добавления все будут на вкладке «Сверка» проекта.</div>}
          </div>
        </div>
      )}

      <div style={{ position: 'sticky', bottom: 0, background: '#fff', borderTop: '1px solid #e8e9ef', margin: '0 -26px -24px', padding: '14px 26px', borderRadius: '0 0 14px 14px', display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', zIndex: 2 }}>
        <div style={{ flex: 1, minWidth: 260, fontSize: 13.5, color: '#475569', lineHeight: 1.45 }}>
          <b style={{ color: '#1a1d23' }}>Будет добавлено:</b> {willCreate.join(' · ')}
        </div>
        <BtnOutline disabled={!!busy} onClick={() => setAskReject(true)} style={{ color: '#b91c1c' }}>Отклонить</BtnOutline>
        {(dirtyP || dirtyD) && <BtnOutline disabled={!!busy} onClick={() => void run('save')}>{busy === 'save' ? 'Сохраняю…' : 'Сохранить правки'}</BtnOutline>}
        <BtnPrimary disabled={!!busy} onClick={() => void run('confirm')} style={{ padding: '11px 20px', fontSize: 14.5 }}>
          {busy === 'confirm' ? 'Добавляю…' : '✓ Подтвердить и добавить'}
        </BtnPrimary>
      </div>

      <ConfirmModal
        open={askReject}
        onClose={() => setAskReject(false)}
        title="Отклонить файл?"
        message="В систему ничего не попадёт. Файл останется в списке со статусом «отклонён» — его можно вернуть на проверку или удалить."
        confirmLabel="Отклонить"
        danger
        onConfirm={async () => { setAskReject(false); await run('reject') }}
      />
    </div>
  )
}

/** Блок для уже добавленного файла: что есть в основной системе и кнопки «создать партнёра / проект». */
export function SystemLinkBox({ doc, onDoc, onError }: { doc: EventDoc; onDoc: (d: EventDoc) => void; onError: (m: string) => void }) {
  const links = doc.system as SystemLinks | null | undefined
  const partners = doc.options?.partners ?? []
  const suggest = doc.options?.suggest
  const [mode, setMode] = useState<'new' | 'existing'>(links?.suggest_partner ? 'existing' : 'new')
  const [partnerId, setPartnerId] = useState<number | null>(links?.suggest_partner?.id ?? partners[0]?.id ?? null)
  const [name, setName] = useState(links?.client ?? '')
  const [makeProject, setMakeProject] = useState(true)
  const [amount, setAmount] = useState(suggest?.amount ?? 0)
  const [vat, setVat] = useState(!!suggest?.vat)
  const [busy, setBusy] = useState(false)
  if (!links) return null
  if (links.partner && links.payment) {
    return (
      <div style={{ fontSize: 13.5, color: '#1a6b3c', background: '#e8f5ee', borderRadius: 10, padding: '11px 14px', lineHeight: 1.5 }}>
        ✓ В системе: партнёр <Link href="/partners" style={{ color: 'inherit', fontWeight: 700 }}>«{links.partner.name}»</Link> и проект{' '}
        <Link href="/payments" style={{ color: 'inherit', fontWeight: 700 }}>«{links.payment.description}»</Link>
        {links.payment.amount ? ` на ${money(links.payment.amount)}` : ''}.
      </div>
    )
  }
  const submit = async () => {
    setBusy(true)
    onError('')
    try {
      await api.post(`event-control/projects/${links.project_id}/link-system`, {
        partner: links.partner ? { mode: 'existing', id: links.partner.id } : mode === 'new' ? { mode: 'new', name } : { mode: 'existing', id: partnerId },
        system: makeProject ? { mode: 'new', description: links.project_name, amount, vat } : { mode: 'skip' },
      })
      onDoc((await api.get<EventDoc>(`event-control/documents/${doc.id}`)).data)
    } catch (e) {
      onError(apiError(e, 'Не удалось создать в системе'))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div style={{ border: '1px solid #f5dfae', background: '#fffaf0', borderRadius: 12, padding: '16px 18px' }}>
      <div style={{ fontSize: 15, fontWeight: 700, color: '#92400e' }}>
        {links.partner ? `У мероприятия нет проекта в системе` : 'У мероприятия нет партнёра и проекта в системе'}
      </div>
      <div style={{ fontSize: 13, color: '#92400e', margin: '4px 0 14px', lineHeight: 1.45 }}>
        Без них мероприятие не видно в разделах «Партнёры», «Проекты», дебиторке и P&L. Могу создать сейчас.
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 16 }}>
        {!links.partner && (
          <div>
            <Seg value={mode} options={[{ id: 'new', label: 'Создать партнёра' }, { id: 'existing', label: 'Выбрать из списка', disabled: !partners.length }]} onChange={(m) => setMode(m as 'new' | 'existing')} />
            {mode === 'new'
              ? <F title="Название партнёра"><Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Компания-заказчик" /></F>
              : <F title="Партнёр"><Select value={partnerId ?? ''} onChange={(e) => setPartnerId(Number(e.target.value))}>{partners.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</Select></F>}
          </div>
        )}
        <div>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13.5, fontWeight: 600, cursor: 'pointer', marginBottom: 12, minHeight: 36 }}>
            <input type="checkbox" checked={makeProject} onChange={(e) => setMakeProject(e.target.checked)} />
            Создать проект «{links.project_name}» в разделе «Проекты»
          </label>
          {makeProject && (
            <>
              <F title="Сумма договора"><div style={{ border: '1px solid #e2e8f0', borderRadius: 9, background: '#fff' }}><NumCell bold value={amount} onChange={setAmount} /></div></F>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13.5, cursor: 'pointer' }}>
                <input type="checkbox" checked={vat} onChange={(e) => setVat(e.target.checked)} />
                Сумма уже включает НДС 12%
              </label>
            </>
          )}
        </div>
      </div>
      <div style={{ marginTop: 14 }}>
        <BtnPrimary disabled={busy || (!links.partner && !makeProject && mode === 'new' && !name.trim())} onClick={() => void submit()}>
          {busy ? 'Создаю…' : 'Создать в системе'}
        </BtnPrimary>
      </div>
    </div>
  )
}

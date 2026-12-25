import { useCallback, useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/router'
import Layout from '@/components/Layout'
import { PageHeader, Card, BtnOutline, ConfirmModal, Empty } from '@/components/ui'
import { useAuth } from '@/context/AuthContext'
import api from '@/lib/api'
import { apiError, dateTime, EventDoc, LEVEL_STYLE, money } from '@/lib/eventControl'
import { DraftReview, SystemLinkBox } from '@/components/EventDraftReview'

const STAGES: { id: string; label: string; hint: string }[] = [
  { id: 'received', label: 'Файл получен', hint: 'Файл сохранён на сервере и поставлен в разбор.' },
  { id: 'reading', label: 'Читаю листы', hint: 'Открываю книгу Excel: листы, строки, формулы и суммы.' },
  { id: 'ai', label: 'ИИ изучает файл', hint: 'Claude определяет, смета это или расходник, и раскладывает строки по структуре. Обычно до минуты, на больших файлах — до трёх.' },
  { id: 'checking', label: 'Проверяю арифметику', hint: 'Пересчитываю итоги программой и ищу расхождения с тем, что написано в файле.' },
  { id: 'saving', label: 'Готовлю предложение', hint: 'Ищу подходящий проект и партнёра в системе и собираю, что предлагаю добавить.' },
]
const stageIndex = (stage: string | null) => Math.max(0, STAGES.findIndex((s) => s.id === stage))
const mmss = (sec: number) => `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`

/** Сколько секунд идёт разбор: от загрузки, а после «Разобрать заново» — от момента, когда страница увидела файл. */
function useElapsed(doc: EventDoc | null): number {
  const [now, setNow] = useState(() => Date.now())
  const seenAt = useRef<{ id: number; at: number } | null>(null)
  const processing = doc?.status === 'processing'
  useEffect(() => {
    if (!processing) return
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [processing])
  if (!doc || !processing) return 0
  if (seenAt.current?.id !== doc.id) seenAt.current = { id: doc.id, at: Date.now() }
  const created = doc.created_at ? new Date(doc.created_at).getTime() : NaN
  const fresh = Number.isFinite(created) && Date.now() - created < 15 * 60 * 1000 && created <= Date.now()
  return Math.max(0, Math.round((now - (fresh ? created : seenAt.current.at)) / 1000))
}

function IssueChips({ doc }: { doc: EventDoc }) {
  const c = doc.issue_counts
  if (doc.status !== 'done') return null
  if (!c.error && !c.warning) return <span style={{ fontSize: 12, color: '#1a6b3c', fontWeight: 600 }}>✓ без расхождений</span>
  return (
    <span style={{ display: 'inline-flex', gap: 6 }}>
      {(['error', 'warning'] as const).filter((l) => c[l] > 0).map((l) => (
        <span key={l} style={{ fontSize: 11, fontWeight: 700, padding: '3px 8px', borderRadius: 20, background: LEVEL_STYLE[l].bg, color: LEVEL_STYLE[l].fg }}>
          {l === 'error' ? 'ошибок' : 'проверить'}: {c[l]}
        </span>
      ))}
    </span>
  )
}

function Spinner({ size = 16 }: { size?: number }) {
  return (
    <span
      aria-hidden
      style={{
        width: size, height: size, borderRadius: '50%', border: '2px solid #cfe5d8', borderTopColor: '#1a6b3c',
        display: 'inline-block', flexShrink: 0, animation: 'ecSpin .8s linear infinite', boxSizing: 'border-box',
      }}
    />
  )
}

function Progress({ doc }: { doc: EventDoc }) {
  const idx = stageIndex(doc.stage)
  const elapsed = useElapsed(doc)
  const cur = STAGES[idx]
  // Полоса: пройденные шаги целиком + половина текущего — чтобы было видно движение, а не «0% → 100%»
  const pct = Math.round(((idx + 0.5) / STAGES.length) * 100)
  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap', marginBottom: 14 }}>
        <Spinner size={22} />
        <div style={{ flex: 1, minWidth: 220 }}>
          <div style={{ fontSize: 17, fontWeight: 700, color: '#1a1d23' }}>
            {cur.label}…{cur.id === 'ai' && doc.model ? <span style={{ fontWeight: 500, color: '#8a8fa8' }}> · {doc.model}</span> : null}
          </div>
          <div style={{ fontSize: 13, color: '#64748b', marginTop: 3, lineHeight: 1.45 }}>{cur.hint}</div>
        </div>
        <div style={{ textAlign: 'right' }}>
          <div style={{ fontSize: 22, fontWeight: 700, fontVariantNumeric: 'tabular-nums', color: '#1a1d23' }}>{mmss(elapsed)}</div>
          <div style={{ fontSize: 12, color: '#8a8fa8' }}>шаг {idx + 1} из {STAGES.length}</div>
        </div>
      </div>
      <div style={{ height: 8, borderRadius: 4, background: '#eef0f4', overflow: 'hidden' }}>
        <div style={{ height: '100%', width: `${pct}%`, borderRadius: 4, background: 'linear-gradient(90deg,#1a6b3c,#3fa36b,#1a6b3c)', backgroundSize: '200% 100%', animation: 'ecFlow 1.6s linear infinite', transition: 'width .6s ease' }} />
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: `repeat(${STAGES.length}, minmax(0, 1fr))`, gap: 8, marginTop: 14 }}>
        {STAGES.map((s, i) => {
          const done = i < idx
          const now = i === idx
          return (
            <div key={s.id} style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, opacity: i > idx ? 0.45 : 1 }}>
              <span
                style={{
                  width: 24, height: 24, borderRadius: '50%', display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                  fontSize: 12, fontWeight: 700, flexShrink: 0, boxSizing: 'border-box',
                  background: done ? '#1a6b3c' : now ? '#e8f5ee' : '#f1f5f9', color: done ? '#fff' : now ? '#1a6b3c' : '#64748b',
                  border: now ? '2px solid #1a6b3c' : '2px solid transparent',
                  animation: now ? 'ecPulse 1.2s ease-in-out infinite' : undefined,
                }}
              >
                {done ? '✓' : i + 1}
              </span>
              <span style={{ fontSize: 13, fontWeight: now ? 700 : 500, color: '#1a1d23', lineHeight: 1.25 }}>{s.label}</span>
            </div>
          )
        })}
      </div>
      {elapsed > 300 && (
        <div style={{ marginTop: 14, fontSize: 13, color: '#92400e', background: '#fff7e6', border: '1px solid #f5dfae', borderRadius: 10, padding: '10px 14px', lineHeight: 1.45 }}>
          Разбор идёт дольше обычного. Страницу можно закрыть — файл доразберётся сам. Если статус не изменится ещё несколько минут, обновите страницу.
        </div>
      )}
    </div>
  )
}

/** Статус файла в списке: для обрабатываемого — текущий шаг и мини-полоса. */
function RowStatus({ doc }: { doc: EventDoc }) {
  if (doc.status === 'done') {
    return <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, fontWeight: 600, color: '#1a6b3c', background: '#e8f5ee', borderRadius: 20, padding: '4px 10px' }}>✓ {doc.kind_label}</span>
  }
  if (doc.status === 'error') {
    return <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, fontWeight: 600, color: '#b91c1c', background: '#fef0f0', borderRadius: 20, padding: '4px 10px' }}>✕ не разобран</span>
  }
  if (doc.status === 'review') {
    return <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, fontWeight: 700, color: '#92400e', background: '#fff1d6', borderRadius: 20, padding: '4px 10px' }}>● ждёт подтверждения</span>
  }
  if (doc.status === 'rejected') {
    return <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, fontWeight: 600, color: '#475569', background: '#f1f5f9', borderRadius: 20, padding: '4px 10px' }}>отклонён</span>
  }
  const idx = stageIndex(doc.stage)
  return (
    <div style={{ minWidth: 190 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, fontWeight: 600, color: '#1a1d23' }}>
        <Spinner size={14} />
        {STAGES[idx].label}… <span style={{ fontWeight: 500, color: '#8a8fa8' }}>{idx + 1}/{STAGES.length}</span>
      </div>
      <div style={{ height: 4, borderRadius: 2, background: '#eef0f4', marginTop: 6, overflow: 'hidden' }}>
        <div style={{ height: '100%', width: `${((idx + 0.5) / STAGES.length) * 100}%`, background: '#1a6b3c', borderRadius: 2, transition: 'width .6s ease' }} />
      </div>
    </div>
  )
}

function Preview({ doc }: { doc: EventDoc }) {
  const data = doc.data
  if (!data) return null
  const th: React.CSSProperties = { textAlign: 'left', fontSize: 10, fontWeight: 700, color: '#8a8fa8', textTransform: 'uppercase', letterSpacing: '.05em', padding: '8px 10px', borderBottom: '1px solid #e8e9ef', whiteSpace: 'nowrap' }
  const td: React.CSSProperties = { fontSize: 13, padding: '8px 10px', borderBottom: '1px solid #f1f2f6', color: '#1a1d23' }
  const num: React.CSSProperties = { ...td, textAlign: 'right', whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }
  const LIMIT = 8
  if (doc.kind === 'estimate') {
    const v = data.variants[0]
    if (!v) return null
    return (
      <div>
        <div style={{ fontSize: 12, color: '#64748b', marginBottom: 6 }}>
          Что попало в смету{data.variants.length > 1 ? ` (вариант «${v.name}», всего вариантов: ${data.variants.length})` : ''} — первые {Math.min(LIMIT, v.lines.length)} из {v.lines.length} позиций
        </div>
        <div style={{ border: '1px solid #e8e9ef', borderRadius: 10, overflow: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead><tr><th style={th}>Строка</th><th style={th}>Раздел</th><th style={th}>Позиция</th><th style={{ ...th, textAlign: 'right' }}>Цена за ед.</th><th style={{ ...th, textAlign: 'right' }}>Итого</th></tr></thead>
            <tbody>
              {v.lines.slice(0, LIMIT).map((l) => (
                <tr key={l.row}>
                  <td style={{ ...td, color: '#8a8fa8' }}>R{l.row}</td>
                  <td style={{ ...td, color: '#64748b' }}>{[l.group, l.section].filter(Boolean).join(' · ')}</td>
                  <td style={td}>{l.name}</td>
                  <td style={num}>{money(l.unit_price)}</td>
                  <td style={{ ...num, fontWeight: 600 }}>{money(l.total)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    )
  }
  const rows = data.expenses
  return (
    <div>
      <div style={{ fontSize: 12, color: '#64748b', marginBottom: 6 }}>Что попало в расходы — первые {Math.min(LIMIT, rows.length)} из {rows.length} строк</div>
      <div style={{ border: '1px solid #e8e9ef', borderRadius: 10, overflow: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead><tr><th style={th}>Строка</th><th style={th}>Подрядчик</th><th style={th}>За что</th><th style={{ ...th, textAlign: 'right' }}>С НДС</th><th style={{ ...th, textAlign: 'right' }}>Оплачено</th></tr></thead>
          <tbody>
            {rows.slice(0, LIMIT).map((r) => (
              <tr key={r.row}>
                <td style={{ ...td, color: '#8a8fa8' }}>R{r.row}</td>
                <td style={td}>{r.contractor || '—'}</td>
                <td style={{ ...td, color: '#64748b' }}>{r.subject || '—'}</td>
                <td style={{ ...num, fontWeight: 600 }}>{money(r.sum_vat)}</td>
                <td style={num}>{money(r.paid)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

function Report({ doc }: { doc: EventDoc }) {
  const issues = (doc.issues ?? []).filter((i) => i.level !== 'info')
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        {(doc.report ?? []).map((s, i) => {
          const bad = s.level === 'error' || s.level === 'warning'
          const color = s.level === 'error' ? '#b91c1c' : s.level === 'warning' ? '#b45309' : '#1a6b3c'
          return (
            <div key={i} style={{ display: 'flex', gap: 12, alignItems: 'flex-start' }}>
              <span style={{ width: 22, height: 22, borderRadius: '50%', background: bad ? (s.level === 'error' ? '#fef0f0' : '#fff7e6') : '#e8f5ee', color, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', fontSize: 12, fontWeight: 700, flexShrink: 0, marginTop: 1 }}>
                {bad ? '!' : '✓'}
              </span>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 14, fontWeight: 600, color: '#1a1d23' }}>{s.title}</div>
                {s.detail && <div style={{ fontSize: 13, color: '#64748b', marginTop: 2, lineHeight: 1.5 }}>{s.detail}</div>}
              </div>
              {s.link && (
                <Link href={s.link} style={{ fontSize: 12, fontWeight: 600, color: '#1a6b3c', whiteSpace: 'nowrap', textDecoration: 'none', padding: '4px 10px', border: '1px solid #cfe5d8', borderRadius: 8, background: '#f0faf4' }}>
                  {s.link_label} →
                </Link>
              )}
            </div>
          )
        })}
      </div>
      {issues.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {issues.slice(0, 6).map((it, i) => (
            <div key={i} style={{ fontSize: 13, padding: '8px 12px', borderRadius: 8, background: LEVEL_STYLE[it.level].bg, color: LEVEL_STYLE[it.level].fg, border: `1px solid ${LEVEL_STYLE[it.level].border}`, lineHeight: 1.45 }}>
              {it.variant ? <b>{it.variant} · </b> : null}{it.row ? <b>строка {it.row}: </b> : null}{it.text}
            </div>
          ))}
          {issues.length > 6 && <div style={{ fontSize: 12, color: '#8a8fa8' }}>…и ещё {issues.length - 6} — все на вкладке «Сверка» проекта.</div>}
        </div>
      )}
      <Preview doc={doc} />
    </div>
  )
}

export default function EventIntakePage() {
  const { user } = useAuth()
  const router = useRouter()
  const [status, setStatus] = useState<{ enabled: boolean; claude_ready: boolean; model: string | null; key_status?: string | null; key_error?: string | null } | null>(null)
  const [docs, setDocs] = useState<EventDoc[]>([])
  const [active, setActive] = useState<EventDoc | null>(null)
  const [queue, setQueue] = useState<File[]>([])
  const [error, setError] = useState('')
  const [drag, setDrag] = useState(false)
  const [deleteId, setDeleteId] = useState<number | null>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const busy = active?.status === 'processing'

  const loadDocs = useCallback(async () => {
    try {
      setDocs((await api.get<EventDoc[]>('event-control/documents')).data)
    } catch { /* список не критичен: ошибку доступа покажет status */ }
  }, [])

  useEffect(() => {
    api.get('event-control/status').then((r) => setStatus(r.data)).catch(() => setStatus({ enabled: false, claude_ready: false, model: null }))
    void loadDocs()
  }, [loadDocs])

  // Пока хоть один файл в разборе — обновляем список, чтобы шаг был виден и в таблице
  const anyProcessing = docs.some((d) => d.status === 'processing')
  useEffect(() => {
    if (!anyProcessing) return
    const t = setInterval(() => void loadDocs(), 2500)
    return () => clearInterval(t)
  }, [anyProcessing, loadDocs])

  const open = useCallback(async (id: number) => {
    try {
      setActive((await api.get<EventDoc>(`event-control/documents/${id}`)).data)
    } catch (e) {
      setError(apiError(e, 'Не удалось открыть файл'))
    }
  }, [])

  // После обновления страницы сам открываем файл, который ещё разбирается, — чтобы был виден ход работы
  const autoOpened = useRef(false)
  useEffect(() => {
    if (autoOpened.current || active) return
    const p = docs.find((d) => d.status === 'processing')
    if (p) { autoOpened.current = true; void open(p.id) }
  }, [docs, active, open])

  const [undoId, setUndoId] = useState<number | null>(null)
  const [notice, setNotice] = useState('')
  const act = async (id: number, what: 'reopen' | 'undo') => {
    setError('')
    setNotice('')
    try {
      const r = (await api.post<EventDoc & { kept?: string[] }>(`event-control/documents/${id}/${what}`)).data
      setActive(r)
      if (what === 'undo') {
        setNotice(r.kept?.length
          ? `Добавление отменено. Не тронуто: ${r.kept.join('; ')}.`
          : 'Добавление отменено: всё, что создал этот файл, убрано. Файл снова ждёт подтверждения.')
      }
      void loadDocs()
    } catch (e) {
      setError(apiError(e, what === 'undo' ? 'Не удалось отменить добавление' : 'Не удалось вернуть на проверку'))
    }
  }

  const [retrying, setRetrying] = useState(false)
  const retry = async (id: number) => {
    setRetrying(true)
    setError('')
    try {
      setActive((await api.post<EventDoc>(`event-control/documents/${id}/retry`)).data)
      void loadDocs()
    } catch (e) {
      setError(apiError(e, 'Не удалось запустить разбор заново'))
    } finally {
      setRetrying(false)
    }
  }

  // Опрос, пока файл обрабатывается
  useEffect(() => {
    if (!active || active.status !== 'processing') return
    const t = setTimeout(async () => {
      try {
        const next = (await api.get<EventDoc>(`event-control/documents/${active.id}`)).data
        setActive(next)
        if (next.status !== 'processing') void loadDocs()
      } catch { /* повторим на следующем тике */ }
    }, 1500)
    return () => clearTimeout(t)
  }, [active, loadDocs])

  // Очередь: файлы уходят в разбор по одному
  useEffect(() => {
    if (busy || queue.length === 0) return
    const [file, ...rest] = queue
    setQueue(rest)
    setError('')
    const fd = new FormData()
    fd.append('file', file)
    api.post<EventDoc>('event-control/upload', fd)
      .then((r) => { setActive(r.data); void loadDocs() })
      .catch((e) => setError(`${file.name}: ${apiError(e, 'не удалось загрузить')}`))
  }, [queue, busy, loadDocs])

  const addFiles = (list: FileList | null) => {
    if (!list || list.length === 0) return
    const files = Array.from(list)
    // Договор (PDF, Word, скан) разбирается в «Новом договоре»: там партнёр, проект и график оплат
    const contract = files.find((f) => /\.(pdf|docx|jpe?g|png)$/i.test(f.name))
    if (contract) {
      const fd = new FormData()
      fd.append('file', contract)
      setError('')
      api.post<{ id: number }>('contract-intake/upload', fd)
        .then((r) => void router.push(`/new-contract?doc=${r.data.id}`))
        .catch((e) => setError(apiError(e, `Не удалось загрузить договор «${contract.name}»`)))
    }
    const sheets = files.filter((f) => f !== contract)
    if (sheets.length) setQueue((q) => [...q, ...sheets])
  }

  if (status && !status.enabled) {
    return <Layout><PageHeader title="Введение" /><div style={{ padding: 24 }}><Empty text="Раздел доступен только в режиме Events" /></div></Layout>
  }

  return (
    <Layout>
      <style>{'@keyframes ecPulse { 0%,100% { box-shadow: 0 0 0 0 rgba(26,107,60,.35) } 50% { box-shadow: 0 0 0 6px rgba(26,107,60,0) } } @keyframes ecSpin { to { transform: rotate(360deg) } } @keyframes ecFlow { to { background-position: -200% 0 } } @keyframes ecIn { from { opacity: 0; transform: translateY(6px) } to { opacity: 1; transform: none } }'}</style>
      <PageHeader title="Введение" subtitle="Загрузите смету или расходник — ИИ изучит файл и предложит, что добавить. В систему попадает только то, что вы подтвердили" />
      <div style={{ padding: '22px 24px 28px', overflowY: 'auto', flex: 1 }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
          {status?.claude_ready && (status.key_status === 'invalid' || status.key_status === 'network' || status.key_status === 'no_model') && (
            <div style={{ background: status.key_status === 'invalid' ? '#fef0f0' : '#fff7e6', border: `1px solid ${status.key_status === 'invalid' ? '#f5c2c2' : '#f5dfae'}`, color: status.key_status === 'invalid' ? '#991b1b' : '#92400e', borderRadius: 12, padding: '12px 16px', fontSize: 13, lineHeight: 1.5 }}>
              <b>{status.key_status === 'invalid' ? 'Ключ Claude API не принят' : 'Проверьте ключ Claude API'}</b> — {status.key_error}{' '}
              {user?.role === 'admin' && <Link href="/settings/claude" style={{ color: 'inherit', fontWeight: 700 }}>Открыть настройки</Link>}
            </div>
          )}
          {status?.claude_ready && status.key_status === 'ok' && (
            <div style={{ display: 'inline-flex', alignSelf: 'flex-start', alignItems: 'center', gap: 8, fontSize: 13, color: '#1a6b3c', fontWeight: 600, background: '#e8f5ee', borderRadius: 20, padding: '6px 14px' }}>
              <span style={{ width: 8, height: 8, borderRadius: '50%', background: '#1a6b3c' }} />
              Claude API подключён · модель {status.model}
            </div>
          )}
          {status && !status.claude_ready && (
            <div style={{ background: '#fff7e6', border: '1px solid #f5dfae', color: '#92400e', borderRadius: 12, padding: '12px 16px', fontSize: 13, lineHeight: 1.5 }}>
              <b>Ключ Claude API не задан</b> — без него файлы не разбираются.{' '}
              {user?.role === 'admin'
                ? <Link href="/settings/claude" style={{ color: '#92400e', fontWeight: 700 }}>Добавить ключ в «Настройки → Claude API»</Link>
                : 'Попросите администратора добавить ключ в «Настройки → Claude API».'}
            </div>
          )}

          <div
            onDragOver={(e) => { e.preventDefault(); setDrag(true) }}
            onDragLeave={() => setDrag(false)}
            onDrop={(e) => { e.preventDefault(); setDrag(false); addFiles(e.dataTransfer.files) }}
            onClick={() => fileInput.current?.click()}
            style={{
              border: `2px dashed ${drag ? '#1a6b3c' : '#cbd5e1'}`, background: drag ? '#f0faf4' : '#fff', borderRadius: 14,
              padding: '38px 24px', textAlign: 'center', cursor: 'pointer', transition: 'background .15s, border-color .15s',
            }}
          >
            <input ref={fileInput} type="file" accept=".xlsx,.xlsm,.pdf,.docx,.jpg,.jpeg,.png" multiple hidden onChange={(e) => { addFiles(e.target.files); e.target.value = '' }} />
            <div style={{ fontSize: 38, lineHeight: 1, marginBottom: 12 }} aria-hidden>📥</div>
            <div style={{ fontSize: 19, fontWeight: 700, color: '#1a1d23' }}>Перетащите файлы сюда или нажмите, чтобы выбрать</div>
            <div style={{ fontSize: 14, color: '#64748b', marginTop: 8 }}>
              Excel (.xlsx): смета для клиента или учётный лист расходов — можно несколько сразу. Договор (PDF, Word, скан) тоже можно: открою его в «Новом договоре» с партнёром, проектом и графиком оплат.
            </div>
            {queue.length > 0 && <div style={{ fontSize: 13, color: '#1a6b3c', fontWeight: 600, marginTop: 12 }}>В очереди ещё файлов: {queue.length} — пойдут в разбор по одному</div>}
          </div>

          {error && <div style={{ background: '#fef0f0', color: '#b91c1c', borderRadius: 10, padding: '12px 16px', fontSize: 14 }}>{error}</div>}
          {notice && <div style={{ background: '#e8f5ee', color: '#1a6b3c', borderRadius: 10, padding: '12px 16px', fontSize: 14 }}>{notice}</div>}

          {active && (
            <Card style={{ padding: '24px 26px', animation: 'ecIn .25s ease', border: active.status === 'processing' ? '1px solid #cfe5d8' : undefined }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', marginBottom: 18 }}>
                <span style={{ fontSize: 22, lineHeight: 1 }} aria-hidden>📄</span>
                <div style={{ flex: 1, minWidth: 220 }}>
                  <div style={{ fontSize: 17, fontWeight: 700, wordBreak: 'break-word' }}>{active.filename}</div>
                  <div style={{ fontSize: 13, color: '#8a8fa8', marginTop: 2 }}>
                    {active.status === 'processing' ? 'Идёт разбор — страницу можно не закрывать, статус обновляется сам' : `${dateTime(active.created_at)}${active.model ? ` · ${active.model}` : ''}${active.status === 'done' && active.applied?.by ? ` · подтвердил(а) ${active.applied.by}` : ''}`}
                  </div>
                </div>
                {active.status === 'done' && <BtnOutline onClick={() => setUndoId(active.id)} style={{ padding: '6px 12px', fontSize: 13 }}>Отменить добавление</BtnOutline>}
                {active.status !== 'processing' && <BtnOutline onClick={() => setActive(null)} style={{ padding: '6px 12px', fontSize: 13 }}>Свернуть</BtnOutline>}
              </div>
              {active.status === 'processing' && <Progress doc={active} />}
              {active.status === 'error' && (
                <div style={{ background: '#fef0f0', color: '#b91c1c', borderRadius: 10, padding: '14px 16px', fontSize: 14, lineHeight: 1.5, display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap' }}>
                  <div style={{ flex: 1, minWidth: 240 }}><b>Файл не разобран.</b> {active.error}</div>
                  <BtnOutline disabled={retrying} onClick={() => void retry(active.id)} style={{ background: '#fff' }}>
                    {retrying ? 'Запускаю…' : 'Разобрать заново'}
                  </BtnOutline>
                </div>
              )}
              {active.status === 'review' && active.proposal && (
                <DraftReview doc={active} onDoc={(d) => { setActive(d); void loadDocs() }} onError={setError} />
              )}
              {active.status === 'rejected' && (
                <div style={{ background: '#f1f5f9', borderRadius: 10, padding: '14px 16px', fontSize: 14, lineHeight: 1.5, display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
                  <div style={{ flex: 1, minWidth: 240, color: '#475569' }}><b>Файл отклонён.</b> В систему из него ничего не добавлено.</div>
                  <BtnOutline onClick={() => void act(active.id, 'reopen')} style={{ background: '#fff' }}>Вернуть на проверку</BtnOutline>
                  <BtnOutline onClick={() => setDeleteId(active.id)} style={{ background: '#fff', color: '#b91c1c' }}>Удалить</BtnOutline>
                </div>
              )}
              {active.status === 'done' && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
                  <SystemLinkBox key={active.id} doc={active} onDoc={setActive} onError={setError} />
                  <Report doc={active} />
                </div>
              )}
            </Card>
          )}

          <Card>
            <div style={{ padding: '18px 22px', borderBottom: '1px solid #e8e9ef', display: 'flex', alignItems: 'baseline', gap: 10 }}>
              <span style={{ fontSize: 16, fontWeight: 700 }}>Загруженные файлы</span>
              {docs.length > 0 && <span style={{ fontSize: 13, color: '#8a8fa8' }}>{docs.length} · нажмите на строку, чтобы открыть отчёт</span>}
            </div>
            {docs.length === 0 ? <Empty text="Файлов пока нет" /> : (
              <div style={{ overflowX: 'auto' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                  <thead>
                    <tr>
                      {['Файл', 'Статус', 'Проект', 'Проверка', 'Загружен', ''].map((h) => (
                        <th key={h} style={{ textAlign: 'left', padding: '10px 12px', fontSize: 11, fontWeight: 600, color: '#8a8fa8', textTransform: 'uppercase', letterSpacing: '.05em', borderBottom: '1px solid #e8e9ef', whiteSpace: 'nowrap', paddingLeft: h === 'Файл' ? 22 : 12 }}>{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {docs.map((d) => (
                      <tr key={d.id} onClick={() => void open(d.id)} style={{ borderBottom: '1px solid #f1f2f6', cursor: 'pointer', background: active?.id === d.id ? '#f0faf4' : undefined }}>
                        <td style={{ padding: '15px 12px 15px 22px', fontSize: 14, fontWeight: 600, minWidth: 260, maxWidth: 460, overflowWrap: 'anywhere' }}>{d.filename}</td>
                        <td style={{ padding: '15px 12px', whiteSpace: 'nowrap' }}><RowStatus doc={d} /></td>
                        <td style={{ padding: '15px 12px', fontSize: 14 }}>{d.project_name ?? '—'}</td>
                        <td style={{ padding: '15px 12px' }}><IssueChips doc={d} /></td>
                        <td style={{ padding: '15px 12px', fontSize: 13, color: '#8a8fa8', whiteSpace: 'nowrap' }}>{dateTime(d.created_at)}{d.created_by ? ` · ${d.created_by}` : ''}</td>
                        <td style={{ padding: '15px 22px 15px 12px', textAlign: 'right', whiteSpace: 'nowrap' }} onClick={(e) => e.stopPropagation()}>
                          {d.status === 'error' && (
                            <BtnOutline disabled={retrying} onClick={() => void retry(d.id)} style={{ padding: '5px 12px', fontSize: 13, marginRight: 8 }}>Разобрать заново</BtnOutline>
                          )}
                          {d.status !== 'processing' && (
                            <BtnOutline onClick={() => setDeleteId(d.id)} style={{ padding: '5px 12px', fontSize: 13 }}>Удалить</BtnOutline>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </div>
      </div>

      <ConfirmModal
        open={undoId !== null}
        onClose={() => setUndoId(null)}
        title="Отменить добавление?"
        message="Файл вернётся в состояние «ждёт подтверждения». Будет убрано то, что создал именно он: проект мероприятия (если в нём нет других файлов), партнёр и проект в системе (если по ним ещё нет оплат). Отметки оплат по строкам этого файла тоже удалятся."
        confirmLabel="Отменить добавление"
        danger
        onConfirm={async () => { const id = undoId; setUndoId(null); if (id !== null) await act(id, 'undo') }}
      />

      <ConfirmModal
        open={deleteId !== null}
        onClose={() => setDeleteId(null)}
        title="Удалить файл?"
        message="Файл и всё, что из него разобрано, исчезнет из проекта. Сам проект мероприятия, партнёр и проект в системе останутся — чтобы убрать и их, сначала нажмите «Отменить добавление»."
        confirmLabel="Удалить"
        danger
        onConfirm={async () => {
          const id = deleteId
          setDeleteId(null)
          if (id === null) return
          try {
            await api.delete(`event-control/documents/${id}`)
            if (active?.id === id) setActive(null)
            await loadDocs()
          } catch (e) {
            setError(apiError(e, 'Не удалось удалить'))
          }
        }}
      />
    </Layout>
  )
}

import { useCallback, useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import Layout from '@/components/Layout'
import { PageHeader, Card, BtnOutline, ConfirmModal, Empty } from '@/components/ui'
import { useAuth } from '@/context/AuthContext'
import api from '@/lib/api'
import { apiError, dateTime, EventDoc, LEVEL_STYLE, money } from '@/lib/eventControl'

const STAGES: { id: string; label: string }[] = [
  { id: 'received', label: 'Файл получен' },
  { id: 'reading', label: 'Читаю листы и ячейки' },
  { id: 'ai', label: 'ИИ изучает файл' },
  { id: 'checking', label: 'Проверяю арифметику' },
  { id: 'saving', label: 'Раскладываю по проекту' },
]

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

function Progress({ doc }: { doc: EventDoc }) {
  const idx = Math.max(0, STAGES.findIndex((s) => s.id === doc.stage))
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      {STAGES.map((s, i) => {
        const done = i < idx
        const now = i === idx
        return (
          <div key={s.id} style={{ display: 'flex', alignItems: 'center', gap: 10, opacity: i > idx ? 0.4 : 1 }}>
            <span
              style={{
                width: 22, height: 22, borderRadius: '50%', display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                fontSize: 12, fontWeight: 700, flexShrink: 0,
                background: done ? '#1a6b3c' : now ? '#e8f5ee' : '#f1f5f9', color: done ? '#fff' : '#1a6b3c',
                border: now ? '2px solid #1a6b3c' : '2px solid transparent', boxSizing: 'border-box',
                animation: now ? 'ecPulse 1.2s ease-in-out infinite' : undefined,
              }}
            >
              {done ? '✓' : i + 1}
            </span>
            <span style={{ fontSize: 14, fontWeight: now ? 700 : 500, color: '#1a1d23' }}>
              {s.label}
              {now && s.id === 'ai' && doc.model ? <span style={{ color: '#8a8fa8', fontWeight: 500 }}> · {doc.model}, обычно до минуты</span> : null}
              {now ? '…' : ''}
            </span>
          </div>
        )
      })}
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

  const open = useCallback(async (id: number) => {
    try {
      setActive((await api.get<EventDoc>(`event-control/documents/${id}`)).data)
    } catch (e) {
      setError(apiError(e, 'Не удалось открыть файл'))
    }
  }, [])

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
    setQueue((q) => [...q, ...Array.from(list)])
  }

  if (status && !status.enabled) {
    return <Layout><PageHeader title="Введение" /><div style={{ padding: 24 }}><Empty text="Раздел доступен только в режиме Events" /></div></Layout>
  }

  return (
    <Layout>
      <style>{'@keyframes ecPulse { 0%,100% { box-shadow: 0 0 0 0 rgba(26,107,60,.35) } 50% { box-shadow: 0 0 0 6px rgba(26,107,60,0) } }'}</style>
      <PageHeader title="Введение" subtitle="Загрузите смету или расходник — ИИ изучит файл, разложит его по проекту и покажет, что куда попало" />
      <div style={{ padding: '22px 24px 28px', overflowY: 'auto', flex: 1 }}>
        <div style={{ maxWidth: 1120, display: 'flex', flexDirection: 'column', gap: 20 }}>
          {status?.claude_ready && (status.key_status === 'invalid' || status.key_status === 'network' || status.key_status === 'no_model') && (
            <div style={{ background: status.key_status === 'invalid' ? '#fef0f0' : '#fff7e6', border: `1px solid ${status.key_status === 'invalid' ? '#f5c2c2' : '#f5dfae'}`, color: status.key_status === 'invalid' ? '#991b1b' : '#92400e', borderRadius: 12, padding: '12px 16px', fontSize: 13, lineHeight: 1.5 }}>
              <b>{status.key_status === 'invalid' ? 'Ключ Claude API не принят' : 'Проверьте ключ Claude API'}</b> — {status.key_error}{' '}
              {user?.role === 'admin' && <Link href="/settings/claude" style={{ color: 'inherit', fontWeight: 700 }}>Открыть настройки</Link>}
            </div>
          )}
          {status?.claude_ready && status.key_status === 'ok' && (
            <div style={{ fontSize: 12, color: '#1a6b3c', fontWeight: 600 }}>✓ Claude API подключён · модель {status.model}</div>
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
              padding: '30px 24px', textAlign: 'center', cursor: 'pointer', transition: 'background .15s, border-color .15s',
            }}
          >
            <input ref={fileInput} type="file" accept=".xlsx,.xlsm" multiple hidden onChange={(e) => { addFiles(e.target.files); e.target.value = '' }} />
            <div style={{ fontSize: 30, lineHeight: 1, marginBottom: 10 }} aria-hidden>📥</div>
            <div style={{ fontSize: 16, fontWeight: 700, color: '#1a1d23' }}>Перетащите файлы сюда или нажмите, чтобы выбрать</div>
            <div style={{ fontSize: 13, color: '#64748b', marginTop: 6 }}>
              Excel (.xlsx): смета для клиента или учётный лист расходов. Можно несколько файлов сразу — разберу по очереди.
            </div>
            {queue.length > 0 && <div style={{ fontSize: 12, color: '#1a6b3c', fontWeight: 600, marginTop: 10 }}>В очереди: {queue.length}</div>}
          </div>

          {error && <div style={{ background: '#fef0f0', color: '#b91c1c', borderRadius: 10, padding: '10px 14px', fontSize: 13 }}>{error}</div>}

          {active && (
            <Card style={{ padding: '22px 24px' }}>
              <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap', marginBottom: 16 }}>
                <span style={{ fontSize: 15, fontWeight: 700 }}>{active.filename}</span>
                <span style={{ fontSize: 12, color: '#8a8fa8' }}>
                  {active.status === 'processing' ? 'обрабатывается' : `${dateTime(active.created_at)} · ${active.model ?? ''}`}
                </span>
              </div>
              {active.status === 'processing' && <Progress doc={active} />}
              {active.status === 'error' && (
                <div style={{ background: '#fef0f0', color: '#b91c1c', borderRadius: 10, padding: '12px 14px', fontSize: 13, lineHeight: 1.5 }}>
                  <b>Файл не разобран.</b> {active.error}
                </div>
              )}
              {active.status === 'done' && <Report doc={active} />}
            </Card>
          )}

          <Card>
            <div style={{ padding: '16px 20px', borderBottom: '1px solid #e8e9ef', fontSize: 14, fontWeight: 700 }}>Загруженные файлы</div>
            {docs.length === 0 ? <Empty text="Файлов пока нет" /> : (
              <div style={{ overflowX: 'auto' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                  <tbody>
                    {docs.map((d) => (
                      <tr key={d.id} onClick={() => void open(d.id)} style={{ borderBottom: '1px solid #f1f2f6', cursor: 'pointer', background: active?.id === d.id ? '#f8fafc' : undefined }}>
                        <td style={{ padding: '12px 20px', fontSize: 13, fontWeight: 600, maxWidth: 320 }}>{d.filename}</td>
                        <td style={{ padding: '12px 10px', fontSize: 13, color: '#64748b', whiteSpace: 'nowrap' }}>{d.status === 'done' ? d.kind_label : d.status === 'error' ? <span style={{ color: '#b91c1c' }}>не разобран</span> : 'обрабатывается…'}</td>
                        <td style={{ padding: '12px 10px', fontSize: 13 }}>{d.project_name ?? '—'}</td>
                        <td style={{ padding: '12px 10px' }}><IssueChips doc={d} /></td>
                        <td style={{ padding: '12px 10px', fontSize: 12, color: '#8a8fa8', whiteSpace: 'nowrap' }}>{dateTime(d.created_at)} · {d.created_by ?? ''}</td>
                        <td style={{ padding: '12px 20px 12px 10px', textAlign: 'right' }} onClick={(e) => e.stopPropagation()}>
                          {d.status !== 'processing' && (
                            <BtnOutline onClick={() => setDeleteId(d.id)} style={{ padding: '4px 10px', fontSize: 12 }}>Удалить</BtnOutline>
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
        open={deleteId !== null}
        onClose={() => setDeleteId(null)}
        title="Удалить файл?"
        message="Файл и всё, что из него разобрано, исчезнет из проекта. Сам проект останется."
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

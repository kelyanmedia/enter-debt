import { useCallback, useEffect, useState } from 'react'
import { useRouter } from 'next/router'
import Layout from '@/components/Layout'
import { PageHeader, Card, BtnPrimary, BtnOutline, Field, Input } from '@/components/ui'
import { useAuth, type CompanySettings } from '@/context/AuthContext'
import api from '@/lib/api'

type Counts = { requests: number; errors: number; input_tokens: number; output_tokens: number }
type Usage = {
  month: string
  today: string
  first_month: string | null
  total: Counts
  today_requests: number | null
  days: ({ date: string } & Counts)[]
  by_company: ({ slug: string; label: string } & Counts)[]
  by_feature: ({ id: string; label: string } & Counts)[]
  recent: {
    id: number; at: string | null; date: string; company: string; feature: string; model: string | null
    ok: boolean; error: string | null; input_tokens: number; output_tokens: number; duration_ms: number
  }[]
}

const GREEN = '#1a6b3c'
const MONTHS = ['Январь', 'Февраль', 'Март', 'Апрель', 'Май', 'Июнь', 'Июль', 'Август', 'Сентябрь', 'Октябрь', 'Ноябрь', 'Декабрь']
const nf = (n: number) => n.toLocaleString('ru-RU')
const monthTitle = (ym: string) => `${MONTHS[Number(ym.slice(5, 7)) - 1]} ${ym.slice(0, 4)}`
const shiftMonth = (ym: string, d: number) => {
  const dt = new Date(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)) - 1 + d, 1)
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}`
}
const apiError = (e: unknown, fallback: string) => {
  const d = (e as { response?: { data?: { detail?: unknown } } })?.response?.data?.detail
  return typeof d === 'string' ? d : fallback
}

const KEY_STATUS: Record<string, { bg: string; fg: string; title: string }> = {
  ok: { bg: '#e8f5ee', fg: '#1a6b3c', title: '✓ Ключ работает, модель доступна' },
  no_model: { bg: '#fff7e6', fg: '#b45309', title: '! Ключ работает, но есть замечание' },
  invalid: { bg: '#fef0f0', fg: '#b91c1c', title: '✕ Ключ не принят' },
  network: { bg: '#fff7e6', fg: '#b45309', title: '! Не удалось проверить ключ' },
}

function KeyStatus({ s, checking, onCheck }: { s: CompanySettings; checking: boolean; onCheck: () => void }) {
  if (!s.claude_key_set) {
    return (
      <div style={{ background: '#fff7e6', borderRadius: 10, padding: '12px 14px', marginBottom: 14, fontSize: 13, color: '#92400e' }}>
        <b>Ключ не задан.</b> ИИ-функции не работают ни в одной компании, пока ключ не добавлен.
      </div>
    )
  }
  const st = KEY_STATUS[s.claude_key_status ?? ''] ?? { bg: '#f1f5f9', fg: '#475569', title: 'Ключ задан, ещё не проверен' }
  return (
    <div style={{ background: st.bg, borderRadius: 10, padding: '12px 14px', marginBottom: 14, display: 'flex', alignItems: 'flex-start', gap: 12, flexWrap: 'wrap' }}>
      <div style={{ flex: 1, minWidth: 220 }}>
        <div style={{ fontSize: 14, fontWeight: 700, color: st.fg }}>{st.title}</div>
        <div style={{ fontSize: 12, color: '#475569', marginTop: 4, lineHeight: 1.5 }}>
          Ключ {s.claude_key_hint}
          {s.claude_key_error ? <> · {s.claude_key_error}</> : null}
          {s.claude_key_checked_at ? <> · проверено {new Date(s.claude_key_checked_at).toLocaleString('ru-RU', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })}</> : null}
        </div>
      </div>
      <BtnOutline onClick={onCheck} disabled={checking} style={{ padding: '6px 12px', fontSize: 12, background: '#fff' }}>
        {checking ? 'Проверяю…' : 'Проверить ещё раз'}
      </BtnOutline>
    </div>
  )
}

function Tile({ label, value, hint, warn }: { label: string; value: string; hint?: string; warn?: boolean }) {
  return (
    <div style={{ border: '1px solid #e8e9ef', borderRadius: 12, padding: '14px 16px', background: '#fff', minWidth: 0 }}>
      <div style={{ fontSize: 11, fontWeight: 600, color: '#8a8fa8', letterSpacing: '.05em', textTransform: 'uppercase' }}>{label}</div>
      <div style={{ fontSize: 26, fontWeight: 700, color: warn ? '#b91c1c' : '#1a1d23', marginTop: 4, lineHeight: 1.15 }}>{value}</div>
      {hint && <div style={{ fontSize: 12, color: '#64748b', marginTop: 4 }}>{hint}</div>}
    </div>
  )
}

/** Столбики «запросов в день». Один ряд данных — один цвет; подробности по дню в подсказке при наведении. */
function DayBars({ u }: { u: Usage }) {
  const [hover, setHover] = useState<number | null>(null)
  const max = Math.max(1, ...u.days.map((d) => d.requests))
  const top = max <= 4 ? 4 : Math.ceil(max / 4) * 4
  const H = 170
  const h = hover != null ? u.days[hover] : null
  return (
    <div style={{ position: 'relative', paddingLeft: 34 }}>
      {[1, 0.5, 0].map((f) => (
        <div key={f} style={{ position: 'absolute', left: 0, right: 0, top: H * (1 - f), display: 'flex', alignItems: 'center', gap: 6, pointerEvents: 'none' }}>
          <span style={{ width: 28, textAlign: 'right', fontSize: 11, color: '#8a8fa8', transform: 'translateY(-50%)' }}>{nf(Math.round(top * f))}</span>
          <span style={{ flex: 1, height: 1, background: f === 0 ? '#cbd5e1' : '#eef0f4' }} />
        </div>
      ))}
      <div style={{ display: 'flex', alignItems: 'flex-end', height: H, position: 'relative' }} onMouseLeave={() => setHover(null)}>
        {u.days.map((d, i) => (
          <div
            key={d.date}
            onMouseEnter={() => setHover(i)}
            style={{ flex: 1, minWidth: 0, height: '100%', display: 'flex', alignItems: 'flex-end', justifyContent: 'center', padding: '0 2px', background: hover === i ? '#f5f6fa' : 'transparent' }}
          >
            {d.requests > 0 && (
              <div style={{ width: '100%', maxWidth: 26, height: Math.max(3, (d.requests / top) * H), background: GREEN, opacity: hover == null || hover === i ? 1 : 0.55, borderRadius: '4px 4px 0 0' }} />
            )}
          </div>
        ))}
        {h && hover != null && (
          <div
            style={{
              position: 'absolute', bottom: Math.min(H - 70, (h.requests / top) * H + 8), zIndex: 2, pointerEvents: 'none',
              left: `${((hover + 0.5) / u.days.length) * 100}%`, transform: `translateX(${hover > u.days.length * 0.7 ? '-100%' : hover < u.days.length * 0.3 ? '0' : '-50%'})`,
              background: '#1a1d23', color: '#fff', borderRadius: 8, padding: '8px 10px', fontSize: 12, lineHeight: 1.5, whiteSpace: 'nowrap',
            }}
          >
            <div style={{ fontWeight: 700 }}>{new Date(h.date).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' })}</div>
            <div>Запросов: {nf(h.requests)}{h.errors ? ` · с ошибкой: ${nf(h.errors)}` : ''}</div>
            {h.requests > 0 && <div style={{ color: '#cbd5e1' }}>Токены: {nf(h.input_tokens)} вход · {nf(h.output_tokens)} выход</div>}
          </div>
        )}
      </div>
      <div style={{ display: 'flex', marginTop: 6 }}>
        {u.days.map((d) => {
          const n = Number(d.date.slice(8))
          const isToday = d.date === u.today
          return (
            <div key={d.date} style={{ flex: 1, minWidth: 0, textAlign: 'center', fontSize: 11, color: isToday ? GREEN : '#8a8fa8', fontWeight: isToday ? 700 : 400 }}>
              {n}
            </div>
          )
        })}
      </div>
    </div>
  )
}

function Breakdown({ title, rows }: { title: string; rows: ({ label: string } & Counts)[] }) {
  const max = Math.max(1, ...rows.map((r) => r.requests))
  return (
    <div style={{ minWidth: 0 }}>
      <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 10 }}>{title}</div>
      {rows.length === 0 && <div style={{ fontSize: 13, color: '#8a8fa8' }}>Нет запросов за этот месяц.</div>}
      {rows.map((r) => (
        <div key={r.label} style={{ marginBottom: 10 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, fontSize: 13, marginBottom: 4 }}>
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.label}</span>
            <span style={{ fontWeight: 700, flexShrink: 0 }}>
              {nf(r.requests)}
              {r.errors > 0 && <span style={{ fontWeight: 400, color: '#b91c1c' }}> · {nf(r.errors)} с ошибкой</span>}
            </span>
          </div>
          <div style={{ height: 6, borderRadius: 3, background: '#eef0f4' }}>
            <div style={{ height: 6, borderRadius: 3, background: GREEN, width: `${(r.requests / max) * 100}%` }} />
          </div>
        </div>
      ))}
    </div>
  )
}

const th: React.CSSProperties = { textAlign: 'left', padding: '8px 10px', fontSize: 11, fontWeight: 600, color: '#8a8fa8', textTransform: 'uppercase', letterSpacing: '.05em', borderBottom: '1px solid #e8e9ef', whiteSpace: 'nowrap' }
const td: React.CSSProperties = { padding: '9px 10px', fontSize: 13, borderBottom: '1px solid #f1f3f7', verticalAlign: 'top' }

export default function ClaudeSettingsPage() {
  const router = useRouter()
  const { user, companySettings, reloadCompanySettings } = useAuth()
  const [apiKey, setApiKey] = useState('')
  const [saving, setSaving] = useState(false)
  const [checking, setChecking] = useState(false)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [month, setMonth] = useState('')
  const [usage, setUsage] = useState<Usage | null>(null)
  const [usageErr, setUsageErr] = useState('')

  useEffect(() => {
    if (user && user.role !== 'admin') void router.push('/profile')
  }, [user, router])

  const loadUsage = useCallback(async (m: string) => {
    try {
      const r = await api.get<Usage>('company-settings/claude-usage', { params: m ? { month: m } : {} })
      setUsage(r.data)
      setMonth(r.data.month)
      setUsageErr('')
    } catch (e) {
      setUsageErr(apiError(e, 'Не удалось загрузить счётчик запросов'))
    }
  }, [])

  useEffect(() => {
    if (user?.role === 'admin') void loadUsage('')
  }, [user?.role, loadUsage])

  const save = async (body: Record<string, unknown>, okText: string) => {
    setSaving(true)
    setMsg(null)
    try {
      await api.put('company-settings', body)
      await reloadCompanySettings()
      setMsg({ ok: true, text: okText })
    } catch (e) {
      setMsg({ ok: false, text: apiError(e, 'Не удалось сохранить') })
    } finally {
      setSaving(false)
    }
  }

  if (!companySettings || user?.role !== 'admin') {
    return <Layout><PageHeader title="Claude API" subtitle="Загрузка…" /></Layout>
  }
  const s = companySettings
  const currentMonth = usage ? usage.today.slice(0, 7) : ''
  const isCurrent = !!usage && usage.month === currentMonth
  const canPrev = !!usage && !!usage.first_month && usage.month > usage.first_month

  return (
    <Layout>
      <PageHeader
        title="Claude API"
        subtitle="Один ключ и один счётчик на всю систему: действует во всех компаниях, виден администраторам каждой из них."
      />
      <div style={{ padding: '22px 24px 28px', display: 'flex', flexDirection: 'column', gap: 20 }}>
        {msg && (
          <div style={{ background: msg.ok ? '#e8f5ee' : '#fef0f0', color: msg.ok ? '#1a6b3c' : '#e84040', borderRadius: 8, padding: '9px 12px', fontSize: 13 }}>
            {msg.text}
          </div>
        )}

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(380px, 1fr))', gap: 20, alignItems: 'stretch' }}>
          <Card style={{ padding: '22px 24px' }}>
            <div style={{ fontSize: 15, fontWeight: 700, marginBottom: 4 }}>Ключ</div>
            <div style={{ fontSize: 12, color: '#64748b', marginBottom: 14, lineHeight: 1.45 }}>
              Нужен для ИИ-функций: разбор смет и расходников, сверка проектов, импорт P&L. Хранится в зашифрованном виде и
              обратно не показывается. Получить ключ: console.anthropic.com → API Keys.
            </div>
            <KeyStatus
              s={s}
              checking={checking}
              onCheck={async () => {
                setChecking(true)
                setMsg(null)
                try {
                  await api.post('company-settings/check-key')
                  await reloadCompanySettings()
                } catch (e) {
                  setMsg({ ok: false, text: apiError(e, 'Не удалось проверить ключ') })
                } finally {
                  setChecking(false)
                }
              }}
            />
            <Field label={s.claude_key_set ? 'Заменить ключ' : 'Добавить ключ'}>
              <Input type="password" value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder="sk-ant-…" autoComplete="off" />
            </Field>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <BtnPrimary
                disabled={saving || !apiKey.trim()}
                onClick={() => void save({ claude_api_key: apiKey.trim() }, 'Ключ сохранён и проверен — результат в блоке «Ключ»').then(() => setApiKey(''))}
              >
                {saving && apiKey.trim() ? 'Сохраняю и проверяю…' : 'Сохранить ключ'}
              </BtnPrimary>
              {s.claude_key_set && <BtnOutline onClick={() => void save({ claude_api_key: '' }, 'Ключ удалён во всех компаниях')}>Удалить ключ</BtnOutline>}
            </div>
          </Card>

          <Card style={{ padding: '22px 24px' }}>
            <div style={{ fontSize: 15, fontWeight: 700, marginBottom: 4 }}>Модель</div>
            <div style={{ fontSize: 12, color: '#64748b', marginBottom: 14, lineHeight: 1.45 }}>
              Какой моделью разбирать файлы и делать сверку. Выбор сохраняется сразу. Если модель недоступна ключу, система
              сама возьмёт следующую.
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 10 }}>
              {(s.claude_models ?? []).map((m) => {
                const on = s.claude_model === m.id
                return (
                  <button
                    key={m.id}
                    type="button"
                    disabled={saving}
                    onClick={() => { if (!on) void save({ claude_model: m.id }, `Модель: ${m.label}`) }}
                    style={{
                      textAlign: 'left', padding: 12, borderRadius: 12, cursor: on ? 'default' : 'pointer', fontFamily: 'inherit',
                      border: on ? '2px solid #1a6b3c' : '1px solid #e2e8f0', background: on ? '#f0faf4' : '#fff',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
                      <span style={{ width: 16, height: 16, flexShrink: 0, borderRadius: '50%', border: on ? '5px solid #1a6b3c' : '2px solid #cbd5e1', boxSizing: 'border-box' }} />
                      <span style={{ fontSize: 14, fontWeight: 700 }}>{m.label}</span>
                    </div>
                    <div style={{ fontSize: 12, color: '#475569', lineHeight: 1.4 }}>{m.hint}</div>
                  </button>
                )
              })}
            </div>
          </Card>
        </div>

        <Card style={{ padding: '22px 24px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', marginBottom: 4 }}>
            <div style={{ fontSize: 15, fontWeight: 700, flex: 1, minWidth: 200 }}>Запросы к Claude по дням</div>
            {usage && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <BtnOutline disabled={!canPrev} onClick={() => void loadUsage(shiftMonth(usage.month, -1))} style={{ padding: '6px 12px' }} aria-label="Предыдущий месяц">‹</BtnOutline>
                <div style={{ fontSize: 14, fontWeight: 700, minWidth: 130, textAlign: 'center' }}>{monthTitle(usage.month)}</div>
                <BtnOutline disabled={isCurrent} onClick={() => void loadUsage(shiftMonth(usage.month, 1))} style={{ padding: '6px 12px' }} aria-label="Следующий месяц">›</BtnOutline>
              </div>
            )}
          </div>
          <div style={{ fontSize: 12, color: '#64748b', marginBottom: 16, lineHeight: 1.45 }}>
            Считается каждый запрос ИИ из любой компании. Проверка ключа запросом не считается. День — по времени Ташкента.
          </div>
          {usageErr && <div style={{ background: '#fef0f0', color: '#e84040', borderRadius: 8, padding: '9px 12px', fontSize: 13 }}>{usageErr}</div>}
          {!usage && !usageErr && <div style={{ fontSize: 13, color: '#8a8fa8' }}>Загрузка…</div>}
          {usage && (
            <>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 12, marginBottom: 22 }}>
                <Tile label="За месяц" value={nf(usage.total.requests)} hint={usage.total.requests ? `в среднем ${nf(Math.round((usage.total.requests / usage.days.filter((d) => d.date <= usage.today).length || 0) * 10) / 10)} в день` : 'запросов не было'} />
                <Tile label="Сегодня" value={usage.today_requests == null ? '—' : nf(usage.today_requests)} hint={usage.today_requests == null ? 'выбран прошлый месяц' : new Date(usage.today).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' })} />
                <Tile label="С ошибкой" value={nf(usage.total.errors)} warn={usage.total.errors > 0} hint={usage.total.errors ? 'причины — в таблице ниже' : 'все запросы прошли'} />
                <Tile label="Токены" value={nf(usage.total.input_tokens + usage.total.output_tokens)} hint={`${nf(usage.total.input_tokens)} вход · ${nf(usage.total.output_tokens)} выход`} />
              </div>
              <DayBars u={usage} />
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: 28, marginTop: 26 }}>
                <Breakdown title="По компаниям" rows={usage.by_company} />
                <Breakdown title="По функциям" rows={usage.by_feature} />
              </div>
              {usage.recent.length > 0 && (
                <div style={{ marginTop: 26 }}>
                  <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 6 }}>Последние запросы</div>
                  <div style={{ overflowX: 'auto' }}>
                    <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                      <thead>
                        <tr>
                          <th style={th}>Когда</th><th style={th}>Компания</th><th style={th}>Функция</th><th style={th}>Модель</th>
                          <th style={{ ...th, textAlign: 'right' }}>Токены</th><th style={{ ...th, textAlign: 'right' }}>Время</th><th style={th}>Результат</th>
                        </tr>
                      </thead>
                      <tbody>
                        {usage.recent.map((r) => (
                          <tr key={r.id}>
                            <td style={{ ...td, whiteSpace: 'nowrap' }}>{r.at ? new Date(r.at).toLocaleString('ru-RU', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : r.date}</td>
                            <td style={td}>{r.company}</td>
                            <td style={td}>{r.feature}</td>
                            <td style={{ ...td, color: '#64748b' }}>{r.model ?? '—'}</td>
                            <td style={{ ...td, textAlign: 'right', whiteSpace: 'nowrap' }}>{r.ok ? nf(r.input_tokens + r.output_tokens) : '—'}</td>
                            <td style={{ ...td, textAlign: 'right', whiteSpace: 'nowrap' }}>{(r.duration_ms / 1000).toFixed(1)} с</td>
                            <td style={{ ...td, color: r.ok ? '#1a6b3c' : '#b91c1c' }}>{r.ok ? '✓ выполнен' : `✕ ${r.error ?? 'ошибка'}`}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </>
          )}
        </Card>
      </div>
    </Layout>
  )
}

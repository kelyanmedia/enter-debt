import { useEffect, useState } from 'react'
import { useRouter } from 'next/router'
import Layout from '@/components/Layout'
import { PageHeader, Card, BtnPrimary, BtnOutline, Field, Input } from '@/components/ui'
import { useAuth, type CompanySettings } from '@/context/AuthContext'
import api from '@/lib/api'

const FEATURE_LABELS: Record<string, string> = {
  event_assets: 'Раздел «Активы»: стойки и оборудование, отметки вывоза/возврата, PDF, архив проектов',
  event_control: 'Разделы «Введение» и «Сметы и расходы»: загрузка файлов, разбор ИИ, сверка и поиск ошибок',
  month_sheet: 'Раздел «Лист месяца»: таблица проектов, постоянных расходов, ЗП и подписок; проведение в Проекты, Projects Cost и ДДС с журналом и откатом; факт оплат по датам',
}

const KEY_STATUS: Record<string, { bg: string; fg: string; title: string }> = {
  ok: { bg: '#e8f5ee', fg: '#1a6b3c', title: '✓ Ключ работает, модель доступна' },
  no_model: { bg: '#fff7e6', fg: '#b45309', title: '! Ключ работает, но есть замечание' },
  invalid: { bg: '#fef0f0', fg: '#b91c1c', title: '✕ Ключ не принят' },
  network: { bg: '#fff7e6', fg: '#b45309', title: '! Не удалось проверить ключ' },
}

function KeyStatus({ s, checking, onCheck }: { s: CompanySettings; checking: boolean; onCheck: () => void }) {
  if (!s.claude_key_set) {
    return <div style={{ fontSize: 13, marginBottom: 12 }}>Статус: <b style={{ color: '#b45309' }}>ключ не задан</b></div>
  }
  const st = KEY_STATUS[s.claude_key_status ?? ''] ?? { bg: '#f1f5f9', fg: '#475569', title: 'Ключ задан, ещё не проверен' }
  return (
    <div style={{ background: st.bg, borderRadius: 10, padding: '12px 14px', marginBottom: 14, display: 'flex', alignItems: 'flex-start', gap: 12, flexWrap: 'wrap' }}>
      <div style={{ flex: 1, minWidth: 240 }}>
        <div style={{ fontSize: 14, fontWeight: 700, color: st.fg }}>{st.title}</div>
        <div style={{ fontSize: 12, color: '#475569', marginTop: 4, lineHeight: 1.5 }}>
          Ключ {s.claude_key_hint}
          {s.claude_key_shared_from ? <> · общий на всю систему, сохранён в компании «{s.claude_key_shared_from}»</> : <> · действует во всех компаниях</>}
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

export default function GeneralSettingsPage() {
  const router = useRouter()
  const { user, companySettings, reloadCompanySettings } = useAuth()
  const [mode, setMode] = useState('standard')
  const [apiKey, setApiKey] = useState('')
  const [saving, setSaving] = useState(false)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [checking, setChecking] = useState(false)

  useEffect(() => {
    if (user && user.role !== 'admin') void router.push('/profile')
  }, [user, router])

  useEffect(() => {
    if (companySettings) setMode(companySettings.mode)
  }, [companySettings])

  const save = async (body: Record<string, unknown>, okText: string) => {
    setSaving(true)
    setMsg(null)
    try {
      await api.put('company-settings', body)
      await reloadCompanySettings()
      setMsg({ ok: true, text: okText })
    } catch (e) {
      const d = (e as { response?: { data?: { detail?: unknown } } })?.response?.data?.detail
      setMsg({ ok: false, text: typeof d === 'string' ? d : 'Не удалось сохранить' })
    } finally {
      setSaving(false)
    }
  }

  if (!companySettings) {
    return <Layout><PageHeader title="Общие настройки" subtitle="Загрузка…" /></Layout>
  }

  return (
    <Layout>
      <PageHeader title="Общие настройки" subtitle={`Компания: ${companySettings.label}. Настройки действуют только для неё — у каждой компании свои.`} />
      <div style={{ padding: '22px 24px 28px', overflowY: 'auto', flex: 1 }}>
      <div style={{ maxWidth: 1120, display: 'flex', flexDirection: 'column', gap: 20 }}>
        {msg && (
          <div style={{ background: msg.ok ? '#e8f5ee' : '#fef0f0', color: msg.ok ? '#1a6b3c' : '#e84040', borderRadius: 8, padding: '9px 12px', fontSize: 13 }}>
            {msg.text}
          </div>
        )}

        <Card style={{ padding: '22px 24px' }}>
          <div style={{ fontSize: 15, fontWeight: 700, marginBottom: 4 }}>Режим системы</div>
          <div style={{ fontSize: 12, color: '#64748b', marginBottom: 14 }}>
            Режим включает дополнительные разделы, которые нужны только этому типу компании.
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 12 }}>
            {companySettings.modes.map((m) => {
              const on = mode === m.id
              return (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => setMode(m.id)}
                  style={{
                    textAlign: 'left', padding: 16, borderRadius: 12, cursor: 'pointer', fontFamily: 'inherit',
                    border: on ? '2px solid #1a6b3c' : '1px solid #e2e8f0', background: on ? '#f0faf4' : '#fff',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
                    <span style={{ width: 16, height: 16, borderRadius: '50%', border: on ? '5px solid #1a6b3c' : '2px solid #cbd5e1', boxSizing: 'border-box' }} />
                    <span style={{ fontSize: 15, fontWeight: 700 }}>{m.label}</span>
                    {companySettings.mode === m.id && <span style={{ fontSize: 11, color: '#1a6b3c', fontWeight: 600 }}>· сейчас</span>}
                  </div>
                  <div style={{ fontSize: 12, color: '#475569', lineHeight: 1.45 }}>{m.description}</div>
                  {m.features.length > 0 && (
                    <ul style={{ margin: '8px 0 0', paddingLeft: 18, fontSize: 12, color: '#334155', lineHeight: 1.5 }}>
                      {m.features.map((f) => <li key={f}>{FEATURE_LABELS[f] ?? f}</li>)}
                    </ul>
                  )}
                </button>
              )
            })}
          </div>
          <div style={{ marginTop: 14 }}>
            <BtnPrimary disabled={saving || mode === companySettings.mode} onClick={() => void save({ mode }, 'Режим сохранён')}>
              Сохранить режим
            </BtnPrimary>
          </div>
        </Card>

        <Card style={{ padding: '22px 24px' }}>
          <div style={{ fontSize: 15, fontWeight: 700, marginBottom: 4 }}>Claude API</div>
          <div style={{ fontSize: 12, color: '#64748b', marginBottom: 14, lineHeight: 1.45 }}>
            Ключ нужен для ИИ-функций: разбор договоров и расходников, финансовый консультант. Хранится в зашифрованном виде и
            обратно не показывается. Получить ключ: console.anthropic.com → API Keys.
          </div>
          <KeyStatus
            s={companySettings}
            checking={checking}
            onCheck={async () => {
              setChecking(true)
              setMsg(null)
              try {
                await api.post('company-settings/check-key')
                await reloadCompanySettings()
              } catch (e) {
                const d = (e as { response?: { data?: { detail?: unknown } } })?.response?.data?.detail
                setMsg({ ok: false, text: typeof d === 'string' ? d : 'Не удалось проверить ключ' })
              } finally {
                setChecking(false)
              }
            }}
          />
          <Field label={companySettings.claude_key_set ? 'Заменить ключ' : 'Ключ API'}>
            <Input type="password" value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder="sk-ant-…" autoComplete="off" />
          </Field>
          <div style={{ display: 'flex', gap: 8, marginBottom: 22 }}>
            <BtnPrimary
              disabled={saving || !apiKey.trim()}
              onClick={() => void save({ claude_api_key: apiKey.trim() }, 'Ключ сохранён и проверен — результат ниже').then(() => setApiKey(''))}
            >
              {saving && apiKey.trim() ? 'Сохраняю и проверяю…' : 'Сохранить ключ'}
            </BtnPrimary>
            {companySettings.claude_key_set && (
              <BtnOutline onClick={() => void save({ claude_api_key: '' }, 'Ключ удалён')}>Удалить ключ</BtnOutline>
            )}
          </div>

          <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 4 }}>Модель</div>
          <div style={{ fontSize: 12, color: '#64748b', marginBottom: 12, lineHeight: 1.45 }}>
            Какой моделью разбирать файлы и делать сверку. Выбор сохраняется сразу и действует для следующих загрузок. Если модель окажется недоступна ключу, система сама возьмёт следующую: Opus 5.5 → Sonnet 5.5 → Haiku 5.5.
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(230px, 1fr))', gap: 12 }}>
            {(companySettings.claude_models ?? []).map((m) => {
              const on = companySettings.claude_model === m.id
              return (
                <button
                  key={m.id}
                  type="button"
                  disabled={saving}
                  onClick={() => { if (!on) void save({ claude_model: m.id }, `Модель: ${m.label}`) }}
                  style={{
                    textAlign: 'left', padding: 14, borderRadius: 12, cursor: on ? 'default' : 'pointer', fontFamily: 'inherit',
                    border: on ? '2px solid #1a6b3c' : '1px solid #e2e8f0', background: on ? '#f0faf4' : '#fff',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
                    <span style={{ width: 16, height: 16, flexShrink: 0, borderRadius: '50%', border: on ? '5px solid #1a6b3c' : '2px solid #cbd5e1', boxSizing: 'border-box' }} />
                    <span style={{ fontSize: 14, fontWeight: 700 }}>{m.label}</span>
                  </div>
                  <div style={{ fontSize: 12, color: '#475569', lineHeight: 1.45 }}>{m.hint}</div>
                </button>
              )
            })}
          </div>
        </Card>
      </div>
      </div>
    </Layout>
  )
}

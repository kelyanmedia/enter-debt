import { useEffect, useState } from 'react'
import { useRouter } from 'next/router'
import Layout from '@/components/Layout'
import Link from 'next/link'
import { PageHeader, Card, BtnPrimary } from '@/components/ui'
import { useAuth } from '@/context/AuthContext'
import api from '@/lib/api'

const FEATURE_LABELS: Record<string, string> = {
  event_assets: 'Раздел «Активы»: стойки и оборудование, отметки вывоза/возврата, PDF, архив проектов',
  event_control: 'Разделы «Введение» и «Сметы и расходы»: загрузка файлов, разбор ИИ, сверка и поиск ошибок',
  month_sheet: 'Раздел «Лист месяца»: таблица проектов, постоянных расходов, ЗП и подписок; проведение в Проекты, Projects Cost и ДДС с журналом и откатом; факт оплат по датам',
}

export default function GeneralSettingsPage() {
  const router = useRouter()
  const { user, companySettings, reloadCompanySettings } = useAuth()
  const [mode, setMode] = useState('standard')
  const [saving, setSaving] = useState(false)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)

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
    return <Layout><PageHeader title="Режим компании" subtitle="Загрузка…" /></Layout>
  }

  return (
    <Layout>
      <PageHeader title="Режим компании" subtitle={`Компания: ${companySettings.label}. Настройки действуют только для неё — у каждой компании свои.`} />
      <div style={{ padding: '22px 24px 28px', overflowY: 'auto', flex: 1 }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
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

        <div style={{ fontSize: 13, color: '#64748b' }}>
          Ключ Claude API, модель и счётчик запросов — на вкладке{' '}
          <Link href="/settings/claude" style={{ color: '#1a6b3c', fontWeight: 600 }}>Claude API</Link>.
        </div>
      </div>
      </div>
    </Layout>
  )
}

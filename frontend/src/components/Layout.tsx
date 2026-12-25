import { ReactNode, useEffect, useCallback, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import { useRouter } from 'next/router'
import Link from 'next/link'
import { useAuth } from '@/context/AuthContext'
import api from '@/lib/api'
import { NotificationBell } from '@/components/NotificationDrawer'
import { EmployeeQaDrawer } from '@/components/EmployeeSidebarGuide'
import { companyDisplayName, getCompanySlug, getTokenForSlug } from '@/lib/company'
import { canAccessFinanceSection, canAccessPersonalCashFlow } from '@/lib/roles'
import { hasCrmPipelineAccess, hasSalesCompaniesAccess } from '@/lib/salesAccess'

type NavItem = {
  href: string
  label: string
  icon: string
  adminOnly?: boolean
  /** P&L, ДДС, Projects Cost, Оплаты, Расходы — админ и роль «Финансист» */
  financeTeam?: boolean
  /** Пункт «Ввод ДДС» для роли Администрация (упрощённый ввод без полного раздела Финансы) */
  administrationDdsInput?: boolean
  managerHidden?: boolean
  /** Только для роли «Менеджер» (ПМ) — экран «Моя комиссия» */
  managerOnly?: boolean
  administrationHidden?: boolean
  accountantHidden?: boolean
  badge?: string
  /** Подсветка пункта для всех путей с этим префиксом (например /subscriptions/*) */
  activePathPrefix?: string
  /** Раздел «Продажи» — мастер-база лидов, только админ */
  salesClientBase?: boolean
  /** Пункт «Активы» — только в режиме Events (и если раздел открыт пользователю) */
  eventAssets?: boolean
  /** Режим Events: «Введение» и «Сметы и расходы» */
  eventControl?: boolean
  /** Режим WhiteWay: лист месяца */
  monthSheet?: boolean
  /** «Подписки»: один пункт на все категории /subscriptions/* (кроме «Активов» — они в Events) */
  subscriptionsHub?: boolean
  /** «Настройки»: подсвечивается на всех вкладках (профиль, пользователи, уведомления, общие) */
  settingsHub?: boolean
  /** Раздел «Продажи» — список компаний менеджера (и админ) */
  salesCompanies?: boolean
  /** Раздел «Продажи» — воронки/kanban: admin + mop */
  salesPipeline?: boolean
  /** Раздел «Продажи» — аналитика */
  salesAnalytics?: boolean
  /** Раздел «Продажи» — план продаж */
  salesPlan?: boolean
  /** Раздел «Продажи» — календарь встреч */
  salesCalendar?: boolean
  financeSectionKey?: 'ceo' | 'pl' | 'cashflow' | 'projects_cost' | 'received_payments' | 'expenses' | 'lending'
}

type NavSection = { title: string; items: NavItem[]; hideForFinancier?: boolean; hideTitle?: boolean }

const NAV_SECTIONS: NavSection[] = [
  {
    title: 'Аналитика',
    hideForFinancier: true,
    items: [{ href: '/', label: 'Дашборд', icon: '▦', managerHidden: true }],
  },
  {
    title: 'Проекты',
    hideForFinancier: true,
    items: [
      { href: '/debitor', label: 'Дебиторка', icon: '📒' },
      { href: '/payments', label: 'Проекты', icon: '📁', badge: 'overdue' },
      { href: '/partners', label: 'Партнёры', icon: '🤝' },
      {
        href: '/new-contract',
        label: 'Новый договор',
        icon: '📝',
        accountantHidden: true,
      },
      { href: '/commissions', label: 'Комиссия', icon: '💰', administrationHidden: true },
      {
        href: '/finance/dds-input',
        label: 'Ввод ДДС',
        icon: '✏️',
        administrationDdsInput: true,
      },
    ],
  },
  {
    title: 'Финансы',
    items: [
      { href: '/ceo', label: 'CEO Dashboard', icon: '📊', managerHidden: true, financeSectionKey: 'ceo' },
      { href: '/finance/pl', label: 'P&L', icon: '📈', financeTeam: true, financeSectionKey: 'pl' },
      { href: '/finance/cashflow', label: 'ДДС', icon: '💸', financeTeam: true, financeSectionKey: 'cashflow' },
      { href: '/finance/projects-cost', label: 'Projects Cost', icon: '🧮', financeTeam: true, financeSectionKey: 'projects_cost' },
      { href: '/received-payments', label: 'Оплаты', icon: '💳', financeTeam: true, financeSectionKey: 'received_payments' },
      { href: '/finance/expenses', label: 'Расходы', icon: '📤', financeTeam: true, financeSectionKey: 'expenses' },
      { href: '/finance/lending', label: 'Кредитование', icon: '🏦', financeTeam: true, financeSectionKey: 'lending' },
      { href: '/staff', label: 'Команда', icon: '👷', adminOnly: true },
      // Все категории (бытовые, номера, подписки, доступы, имущество) — вкладками внутри раздела
      { href: '/subscriptions/household', label: 'Подписки', icon: '📑', subscriptionsHub: true },
    ],
  },
  {
    title: 'WhiteWay',
    items: [
      { href: '/whiteway/import', label: 'Импорт P&L', icon: '📥', monthSheet: true },
      { href: '/whiteway/month', label: 'Лист месяца', icon: '🗓️', monthSheet: true },
    ],
  },
  {
    title: 'Events',
    items: [
      { href: '/events/intake', label: 'Введение', icon: '📥', eventControl: true },
      { href: '/events/projects', label: 'Сметы и расходы', icon: '🧾', eventControl: true },
      { href: '/subscriptions/assets', label: 'Активы', icon: '📦', activePathPrefix: '/subscriptions/assets', eventAssets: true },
    ],
  },
  {
    title: 'Продажи',
    hideForFinancier: true,
    items: [
      {
        href: '/sales/pipeline',
        label: 'Воронки',
        icon: '📊',
        salesPipeline: true,
        activePathPrefix: '/sales/pipeline',
      },
      {
        href: '/sales/client-base',
        label: 'Клиентская база',
        icon: '🗂️',
        salesClientBase: true,
        activePathPrefix: '/sales/client-base',
      },
      {
        href: '/sales/analytics',
        label: 'Аналитика',
        icon: '📈',
        salesAnalytics: true,
        activePathPrefix: '/sales/analytics',
      },
      {
        href: '/sales/plan',
        label: 'План продаж',
        icon: '🎯',
        salesPlan: true,
        activePathPrefix: '/sales/plan',
      },
      {
        href: '/sales/calendar',
        label: 'Календарь',
        icon: '📅',
        salesCalendar: true,
        activePathPrefix: '/sales/calendar',
      },
      {
        href: '/sales/companies',
        label: 'Компании',
        icon: '🏢',
        salesCompanies: true,
        activePathPrefix: '/sales/companies',
      },
    ],
  },
  {
    // Профиль, пользователи, уведомления, режим компании, Claude API, подписи проектов и архив — вкладки внутри
    title: 'Настройки',
    hideTitle: true,
    items: [{ href: '/profile', label: 'Настройки', icon: '⚙️', settingsHub: true }],
  },
]

const sectionHeadingStyle: CSSProperties = {
  fontSize: 10,
  fontWeight: 600,
  color: '#8a8fa8',
  letterSpacing: '.07em',
  textTransform: 'uppercase',
  padding: '10px 10px 8px',
}

export const SETTINGS_PATHS = ['/profile', '/users', '/notifications', '/settings/general', '/settings/claude', '/settings/payments-ui', '/archive']

/** Вкладки раздела «Настройки». Админ видит все; остальным — только своё (профиль и уведомления). */
function SettingsTabs() {
  const router = useRouter()
  const { user } = useAuth()
  if (!user || !SETTINGS_PATHS.includes(router.pathname)) return null
  const isAdmin = user.role === 'admin'
  const tabs = [
    { href: '/profile', label: 'Профиль', icon: '👤', show: true },
    { href: '/users', label: 'Пользователи', icon: '👥', show: isAdmin },
    { href: '/notifications', label: 'Уведомления', icon: '🔔', show: user.role !== 'employee' },
    { href: '/settings/general', label: 'Режим компании', icon: '🛠️', show: isAdmin },
    { href: '/settings/claude', label: 'Claude API', icon: '🤖', show: isAdmin },
    { href: '/settings/payments-ui', label: 'Подписи проектов', icon: '🏷️', show: isAdmin },
    { href: '/archive', label: 'Архив', icon: '🗄️', show: isAdmin },
  ].filter((t) => t.show)
  if (tabs.length < 2) return null
  return (
    <div style={{ background: '#fff', borderBottom: '1px solid #e8e9ef', padding: '12px 24px 0' }}>
      <div style={{ fontSize: 10, fontWeight: 600, color: '#8a8fa8', letterSpacing: '.08em', textTransform: 'uppercase', marginBottom: 10 }}>
        Настройки
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, paddingBottom: 12 }}>
        {tabs.map((t) => {
          const on = router.pathname === t.href
          return (
            <Link key={t.href} href={t.href} style={{ textDecoration: 'none' }}>
              <span
                style={{
                  display: 'inline-flex', alignItems: 'center', gap: 8, padding: '10px 16px', borderRadius: 10, fontSize: 14,
                  fontWeight: on ? 700 : 600, border: on ? '1px solid #1a6b3c' : '1px solid #e8e9ef',
                  background: on ? '#e8f5ee' : '#fafbfc', color: on ? '#1a6b3c' : '#64748b', cursor: 'pointer',
                }}
              >
                <span style={{ fontSize: 17, lineHeight: 1 }} aria-hidden>{t.icon}</span>
                {t.label}
              </span>
            </Link>
          )
        })}
      </div>
    </div>
  )
}

function CompanyWorkspaceSelect({ readOnly }: { readOnly?: boolean }) {
  const { workspaceCompanies, companySlug, switchCompany } = useAuth()
  const [open, setOpen] = useState(false)
  const [shown, setShown] = useState(false)
  const [pos, setPos] = useState({ left: 0, top: 0, width: 240 })
  const btnRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const label = workspaceCompanies.find((c) => c.slug === companySlug)?.name ?? companyDisplayName(companySlug)

  const close = useCallback(() => {
    setShown(false)
    window.setTimeout(() => setOpen(false), 140)
  }, [])

  const toggle = () => {
    if (open) return close()
    const r = btnRef.current?.getBoundingClientRect()
    // Список открывается под кнопкой с отступом и не уже 240px; fixed — чтобы его не обрезал сайдбар
    if (r) setPos({ left: Math.max(8, r.left - 44), top: r.bottom + 10, width: Math.max(240, r.width + 44) })
    setOpen(true)
    window.requestAnimationFrame(() => window.requestAnimationFrame(() => setShown(true)))
  }

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node
      if (!panelRef.current?.contains(t) && !btnRef.current?.contains(t)) close()
    }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close() }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    window.addEventListener('resize', close)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
      window.removeEventListener('resize', close)
    }
  }, [open, close])

  if (readOnly) {
    return (
      <div
        title="Компания закреплена за этим входом. Переключение включает администратор, если вы работаете с несколькими компаниями (у каждой свои задачи и выплаты)."
        style={{
          marginTop: 4, width: '100%', maxWidth: '100%', fontSize: 11.5, fontWeight: 600, color: '#5c6378',
          border: '1px solid #e8e9ef', borderRadius: 8, padding: '6px 8px', background: '#f8fafc', fontFamily: 'inherit', lineHeight: 1.35,
        }}
      >
        {label}
      </div>
    )
  }
  return (
    <>
      <button
        ref={btnRef}
        type="button"
        onClick={toggle}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label="Организация"
        style={{
          marginTop: 4, width: '100%', maxWidth: '100%', display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5, fontWeight: 600,
          color: '#1a1d23', border: open ? '1px solid #1a6b3c' : '1px solid #e8e9ef', borderRadius: 9, padding: '7px 10px',
          background: open ? '#f0faf4' : '#fafbfc', cursor: 'pointer', fontFamily: 'inherit', textAlign: 'left',
          boxShadow: open ? '0 0 0 3px rgba(26,107,60,.12)' : 'none', transition: 'border-color .15s, background .15s, box-shadow .15s',
        }}
      >
        <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{label}</span>
        <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden style={{ flexShrink: 0, transition: 'transform .2s ease', transform: open && shown ? 'rotate(180deg)' : 'none' }}>
          <path d="M2.5 4.5 6 8l3.5-3.5" fill="none" stroke="#64748b" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {open && (
        <div
          ref={panelRef}
          role="listbox"
          aria-label="Организация"
          style={{
            position: 'fixed', left: pos.left, top: pos.top, width: pos.width, zIndex: 400, background: '#fff',
            border: '1px solid #e8e9ef', borderRadius: 14, padding: 6, boxShadow: '0 18px 44px rgba(15,23,42,.16), 0 2px 8px rgba(15,23,42,.06)',
            transformOrigin: 'top left', opacity: shown ? 1 : 0, transform: shown ? 'translateY(0) scale(1)' : 'translateY(-8px) scale(.97)',
            transition: 'opacity .16s ease, transform .2s cubic-bezier(.2,.9,.3,1.15)',
          }}
        >
          <div style={{ fontSize: 10, fontWeight: 600, color: '#8a8fa8', letterSpacing: '.07em', textTransform: 'uppercase', padding: '6px 10px 6px' }}>
            Компания
          </div>
          {workspaceCompanies.map((c, i) => {
            const on = c.slug === companySlug
            return (
              <button
                key={c.slug}
                type="button"
                role="option"
                aria-selected={on}
                onClick={() => { close(); if (!on) void switchCompany(c.slug) }}
                onMouseEnter={(e) => { if (!on) e.currentTarget.style.background = '#f5f6fa' }}
                onMouseLeave={(e) => { if (!on) e.currentTarget.style.background = 'transparent' }}
                style={{
                  width: '100%', display: 'flex', alignItems: 'center', gap: 10, padding: '10px 10px', border: 'none', borderRadius: 10,
                  background: on ? '#e8f5ee' : 'transparent', color: on ? '#1a6b3c' : '#1a1d23', fontSize: 14.5, fontWeight: on ? 700 : 500,
                  cursor: 'pointer', fontFamily: 'inherit', textAlign: 'left',
                  opacity: shown ? 1 : 0, transform: shown ? 'none' : 'translateY(-4px)',
                  transition: `opacity .18s ease ${40 + i * 35}ms, transform .22s ease ${40 + i * 35}ms, background .12s`,
                }}
              >
                <span
                  style={{
                    width: 28, height: 28, borderRadius: 8, flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center',
                    fontSize: 12, fontWeight: 700, background: on ? '#1a6b3c' : '#eef0f4', color: on ? '#fff' : '#64748b',
                  }}
                >
                  {c.name.replace(/^Enter Group\s+/i, '').charAt(0).toUpperCase()}
                </span>
                <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{c.name}</span>
                {on && (
                  <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden style={{ flexShrink: 0 }}>
                    <path d="M3.5 8.5 6.5 11.5 12.5 5" fill="none" stroke="#1a6b3c" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                )}
              </button>
            )
          })}
        </div>
      )}
    </>
  )
}

function filterVisibleNavItems(section: NavSection, assetsOpen: boolean, eventControlOpen: boolean, monthSheetOpen: boolean, user: { role: string; can_view_sales?: boolean; can_view_crm?: boolean; can_view_subscriptions?: boolean; can_view_accesses?: boolean }) {
  return section.items.filter(n => {
    if (n.eventAssets) return assetsOpen
    if (n.eventControl) return eventControlOpen
    if (n.monthSheet) return monthSheetOpen
    if (n.subscriptionsHub) {
      if (user.role === 'financier') return false
      if (user.role === 'administration') return !!user.can_view_subscriptions || !!user.can_view_accesses
      return true
    }
    if (n.administrationDdsInput) return user.role === 'administration'
    if (n.adminOnly && user.role !== 'admin') return false
    if (
      n.financeTeam &&
      user.role !== 'admin' &&
      user.role !== 'financier' &&
      user.role !== 'accountant' &&
      !(n.financeSectionKey === 'cashflow' && canAccessPersonalCashFlow(user))
    ) return false
    if (
      n.financeSectionKey &&
      !canAccessFinanceSection(user, n.financeSectionKey) &&
      !(n.financeSectionKey === 'cashflow' && canAccessPersonalCashFlow(user))
    ) return false
    if (n.accountantHidden && user.role === 'accountant') return false
    if (n.administrationHidden && user.role === 'administration') return false
    if (n.managerHidden && (user.role === 'manager' || user.role === 'administration')) return false
    if (n.managerOnly && user.role !== 'manager') return false
    if (n.salesClientBase && user.role !== 'admin') return false
    if (n.salesPipeline) return hasCrmPipelineAccess(user)
    if (n.salesAnalytics) return hasCrmPipelineAccess(user)
    if (n.salesPlan) return hasCrmPipelineAccess(user)
    if (n.salesCalendar) return hasCrmPipelineAccess(user)
    if (n.salesCompanies) return hasSalesCompaniesAccess(user)
    if (user.role === 'administration') {
      if (n.href.startsWith('/subscriptions/accesses') || n.href.startsWith('/subscriptions/property')) {
        if (!user.can_view_accesses) return false
      } else if (n.href.startsWith('/subscriptions')) {
        if (!user.can_view_subscriptions) return false
      }
    }
    return true
  })
}

function NavLinkItem({
  n,
  active,
  narrow,
}: {
  n: NavItem
  active: boolean
  narrow: boolean
}) {
  return (
    <Link key={n.href} href={n.href} style={{ textDecoration: 'none' }} title={narrow ? n.label : undefined}>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: narrow ? 'center' : 'flex-start',
          gap: narrow ? 0 : 10,
          padding: narrow ? '10px 0' : '9px 12px',
          borderRadius: 9,
          marginBottom: 2,
          cursor: 'pointer',
          fontSize: 13.5,
          fontWeight: 500,
          background: active ? '#e8f5ee' : 'transparent',
          color: active ? '#1a6b3c' : '#8a8fa8',
          borderLeft: narrow ? 'none' : active ? '2px solid #1a6b3c' : '2px solid transparent',
          transition: 'all .15s',
        }}
      >
        <span style={{ fontSize: narrow ? 18 : 15, lineHeight: 1 }}>{n.icon}</span>
        {!narrow && n.label}
      </div>
    </Link>
  )
}

export default function Layout({ children }: { children: ReactNode }) {
  const { user, loading, logout, authBootstrapFailed, retryAuthBootstrap, canSwitchCompany, companySettings } = useAuth()
  const router = useRouter()
  const [employeeQaOpen, setEmployeeQaOpen] = useState(false)
  const [assetsOpen, setAssetsOpen] = useState(false)
  useEffect(() => {
    if (!user) return
    void api.get<{ enabled: boolean }>('event-assets/section').then((r) => setAssetsOpen(!!r.data.enabled)).catch(() => setAssetsOpen(false))
  }, [user, companySettings?.mode])
  const eventControlOpen =
    !!user && !!companySettings?.features?.includes('event_control') &&
    ['admin', 'manager', 'financier', 'administration'].includes(user.role)
  const monthSheetOpen =
    !!user && !!companySettings?.features?.includes('month_sheet') &&
    ['admin', 'manager', 'financier', 'administration', 'accountant'].includes(user.role)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [sidebarManualExpand, setSidebarManualExpand] = useState(false)

  const isSalesRoute =
    router.pathname.startsWith('/sales/client-base') ||
    router.pathname.startsWith('/sales/companies') ||
    router.pathname.startsWith('/sales/pipeline') ||
    router.pathname.startsWith('/sales/analytics') ||
    router.pathname.startsWith('/sales/plan') ||
    router.pathname.startsWith('/sales/calendar')

  // В «Продажах» режим узкого меню только по явному выбору пользователя (запоминаем).
  // Не сворачиваем снова при каждом переходе между пунктами раздела.
  useEffect(() => {
    if (typeof window === 'undefined') return
    if (isSalesRoute) {
      const preferExpanded = window.localStorage.getItem('sales-sidebar-expanded') !== '0'
      if (preferExpanded) {
        setSidebarCollapsed(false)
        setSidebarManualExpand(true)
      } else {
        setSidebarCollapsed(true)
        setSidebarManualExpand(false)
      }
    } else {
      setSidebarCollapsed(false)
      setSidebarManualExpand(false)
    }
  }, [isSalesRoute])

  const sidebarNarrow = isSalesRoute && sidebarCollapsed && !sidebarManualExpand

  const persistSalesSidebarExpanded = (expanded: boolean) => {
    if (typeof window === 'undefined') return
    window.localStorage.setItem('sales-sidebar-expanded', expanded ? '1' : '0')
  }

  useEffect(() => {
    if (loading || user) return
    const slug = getCompanySlug()
    if (getTokenForSlug(slug)) return
    router.push('/login')
  }, [user, loading, router])

  useEffect(() => {
    if (
      !loading &&
      user?.role === 'employee' &&
      router.pathname !== '/my-work' &&
      router.pathname !== '/my-payments' &&
      router.pathname !== '/profile'
    ) {
      router.replace('/my-work')
    }
  }, [loading, user, router.pathname, router])

  useEffect(() => {
    const mopAllowed = ['/sales/pipeline', '/sales/companies', '/sales/analytics', '/sales/calendar', '/commissions', '/profile']
    if (
      !loading &&
      user?.role === 'mop' &&
      !mopAllowed.some(p => router.pathname.startsWith(p))
    ) {
      router.replace('/sales/pipeline')
    }
  }, [loading, user, router.pathname, router])

  useEffect(() => {
    const salesPaths = ['/sales/pipeline', '/sales/analytics', '/sales/calendar', '/sales/companies', '/sales/client-base', '/sales/plan']
    const onSales = salesPaths.some(p => router.pathname.startsWith(p))
    if (!loading && user && onSales && user.role !== 'admin' && user.role !== 'mop') {
      const pipelinePages = ['/sales/pipeline', '/sales/analytics', '/sales/calendar', '/sales/client-base', '/sales/plan']
      if (pipelinePages.some(p => router.pathname.startsWith(p)) && !hasCrmPipelineAccess(user)) {
        router.replace(hasSalesCompaniesAccess(user) ? '/sales/companies' : '/')
        return
      }
      if (router.pathname.startsWith('/sales/companies') && !hasSalesCompaniesAccess(user)) {
        router.replace(hasCrmPipelineAccess(user) ? '/sales/pipeline' : '/')
      }
    }
  }, [loading, user, router.pathname, router])

  if (authBootstrapFailed && !user) {
    return (
      <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', background: '#f5f6fa', padding: 24 }}>
        <div
          style={{
            maxWidth: 420,
            background: '#fff',
            border: '1px solid #e8e9ef',
            borderRadius: 16,
            padding: '28px 24px',
            boxShadow: '0 4px 24px rgba(0,0,0,.06)',
          }}
        >
          <div style={{ fontSize: 16, fontWeight: 700, color: '#1a1d23', marginBottom: 10 }}>Не удалось восстановить сессию</div>
          <p style={{ margin: 0, fontSize: 14, color: '#64748b', lineHeight: 1.55, marginBottom: 18 }}>
            Часто это краткий сбой сети или бэкенд ещё не поднялся после обновления страницы. Сессия не сброшена — нажмите «Повторить» или обновите страницу ещё раз.
          </p>
          <button
            type="button"
            onClick={() => void retryAuthBootstrap()}
            disabled={loading}
            style={{
              padding: '10px 18px',
              borderRadius: 10,
              border: 'none',
              background: '#1a6b3c',
              color: '#fff',
              fontWeight: 600,
              fontSize: 14,
              cursor: loading ? 'wait' : 'pointer',
              fontFamily: 'inherit',
              opacity: loading ? 0.7 : 1,
            }}
          >
            {loading ? 'Загрузка…' : 'Повторить'}
          </button>
        </div>
      </div>
    )
  }

  if (loading || !user) return (
    <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', background: '#f5f6fa' }}>
      <div style={{ color: '#8a8fa8', fontSize: 14 }}>Загрузка...</div>
    </div>
  )

  const initials = (() => {
    const raw = (user.name || '').trim()
    if (!raw) return '?'
    return raw
      .split(/\s+/)
      .map((w) => w[0])
      .join('')
      .slice(0, 2)
      .toUpperCase()
  })()
  const roleLabel = {
    admin: 'Администратор',
    manager: 'Менеджер',
    accountant: 'Бухгалтерия',
    financier: 'Финансист',
    administration: 'Администрация',
    employee: 'Сотрудник',
    mop: 'МОП',
  }[user.role]
  const buildSha = (process.env.NEXT_PUBLIC_GIT_COMMIT || '').trim().slice(0, 7)

  if (user.role === 'employee') {
    const activeWork = router.pathname === '/my-work'
    const activePayments = router.pathname === '/my-payments'
    const activeProfile = router.pathname === '/profile'
    return (
      <div style={{ display: 'flex', height: '100vh', overflow: 'hidden', background: '#f5f6fa' }}>
        <aside style={{ width: 268, background: '#fff', borderRight: '1px solid #e8e9ef', display: 'flex', flexDirection: 'column', flexShrink: 0 }}>
          <div style={{ padding: '20px 16px 16px', borderBottom: '1px solid #e8e9ef' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <img src="/kelyanmedia-logo.png" alt="" style={{ height: 28, width: 'auto', maxWidth: 56, objectFit: 'contain' }} />
              <div style={{ fontSize: 12, fontWeight: 700, color: '#1a1d23' }}>Задачи</div>
            </div>
            <div style={{ marginTop: 10 }}>
              <CompanyWorkspaceSelect readOnly={!canSwitchCompany} />
            </div>
          </div>
          <nav style={{ padding: 14, flex: 1, minHeight: 0, overflowY: 'auto', display: 'flex', flexDirection: 'column' }}>
            <Link href="/my-work" style={{ textDecoration: 'none' }}>
              <div
                style={{
                  padding: '10px 12px',
                  borderRadius: 9,
                  fontSize: 14,
                  fontWeight: 600,
                  background: activeWork ? '#e8f5ee' : 'transparent',
                  color: activeWork ? '#1a6b3c' : '#8a8fa8',
                  borderLeft: activeWork ? '2px solid #1a6b3c' : '2px solid transparent',
                }}
              >
                📋 Мои задачи
              </div>
            </Link>
            <Link href="/my-payments" style={{ textDecoration: 'none', display: 'block', marginTop: 6 }}>
              <div
                style={{
                  padding: '10px 12px',
                  borderRadius: 9,
                  fontSize: 14,
                  fontWeight: 600,
                  background: activePayments ? '#e8f5ee' : 'transparent',
                  color: activePayments ? '#1a6b3c' : '#8a8fa8',
                  borderLeft: activePayments ? '2px solid #1a6b3c' : '2px solid transparent',
                }}
              >
                💳 История выплат
              </div>
            </Link>
            <Link href="/profile" style={{ textDecoration: 'none', display: 'block', marginTop: 6 }}>
              <div
                style={{
                  padding: '10px 12px',
                  borderRadius: 9,
                  fontSize: 14,
                  fontWeight: 600,
                  background: activeProfile ? '#e8f5ee' : 'transparent',
                  color: activeProfile ? '#1a6b3c' : '#8a8fa8',
                  borderLeft: activeProfile ? '2px solid #1a6b3c' : '2px solid transparent',
                }}
              >
                👤 Профиль
              </div>
            </Link>
            <div style={{ fontSize: 11, color: '#8a8fa8', marginTop: 16, lineHeight: 1.45, padding: '0 4px' }}>
              Задачи и история выплат — разные разделы. В профиле — пароль и реквизиты. Компания сверху совпадает с
              выбранной при входе. Остальной модуль недоступен.
            </div>
            <button
              type="button"
              onClick={() => setEmployeeQaOpen(true)}
              style={{
                marginTop: 12,
                width: '100%',
                padding: '10px 12px',
                borderRadius: 9,
                border: '1px solid #e8e9ef',
                background: '#fff',
                color: '#1a6b3c',
                fontSize: 13,
                fontWeight: 700,
                cursor: 'pointer',
                fontFamily: 'inherit',
                letterSpacing: '0.04em',
              }}
              title="Справка: задачи, выплаты, кнопки в таблице, реквизиты"
            >
              Q&amp;A
            </button>
          </nav>
          <div style={{ padding: '14px 10px', borderTop: '1px solid #e8e9ef' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 12px', background: '#f5f6fa', borderRadius: 9 }}>
              <div style={{ width: 32, height: 32, borderRadius: '50%', background: '#1a6b3c', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 12, fontWeight: 700, color: '#fff' }}>{initials}</div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 13, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{user.name}</div>
                <div style={{ fontSize: 11, color: '#8a8fa8' }}>{roleLabel}</div>
              </div>
              <button type="button" onClick={logout} title="Выйти" style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#8a8fa8', fontSize: 16, padding: 2 }}>↩</button>
            </div>
          </div>
        </aside>
        <div
          style={{
            flex: 1,
            minHeight: 0,
            minWidth: 0,
            display: 'flex',
            flexDirection: 'column',
            overflow: 'hidden',
          }}
        >
          <div
            style={{
              flex: 1,
              minHeight: 0,
              overflowY: 'auto',
              overflowX: 'auto',
              WebkitOverflowScrolling: 'touch',
            }}
          >
            <SettingsTabs />
            {children}
          </div>
        </div>
        <EmployeeQaDrawer open={employeeQaOpen} onClose={() => setEmployeeQaOpen(false)} />
      </div>
    )
  }

  if (user.role === 'mop') {
    const mopNav = [
      { href: '/sales/pipeline', label: 'Воронки', icon: '📊' },
      { href: '/sales/analytics', label: 'Аналитика', icon: '📈' },
      { href: '/sales/plan', label: 'План продаж', icon: '🎯' },
      { href: '/sales/calendar', label: 'Календарь', icon: '📅' },
      { href: '/sales/companies', label: 'Мои компании', icon: '🏢' },
      { href: '/commissions', label: 'Комиссия', icon: '💰' },
      { href: '/profile', label: 'Профиль', icon: '👤' },
    ]
    const mopNarrow = sidebarCollapsed && !sidebarManualExpand
    const toggleMopSidebar = () => {
      if (sidebarManualExpand) {
        setSidebarManualExpand(false)
        setSidebarCollapsed(true)
        persistSalesSidebarExpanded(false)
      } else {
        setSidebarManualExpand(true)
        setSidebarCollapsed(false)
        persistSalesSidebarExpanded(true)
      }
    }
    return (
      <div style={{ display: 'flex', height: '100vh', overflow: 'hidden', background: '#f5f6fa' }}>
        <aside style={{
          width: mopNarrow ? 58 : 240,
          background: '#fff',
          borderRight: '1px solid #e8e9ef',
          display: 'flex',
          flexDirection: 'column',
          flexShrink: 0,
          transition: 'width .2s ease',
          overflow: 'hidden',
          position: 'relative',
        }}>
          <div style={{
            padding: mopNarrow ? '16px 0 12px' : '20px 16px 16px',
            borderBottom: '1px solid #e8e9ef',
            display: 'flex',
            alignItems: 'center',
            justifyContent: mopNarrow ? 'center' : 'flex-start',
            gap: 8,
          }}>
            <img src="/kelyanmedia-logo.png" alt="" style={{ height: 28, width: 'auto', maxWidth: mopNarrow ? 36 : 56, objectFit: 'contain' }} />
            {!mopNarrow && (
              <div>
                <div style={{ fontSize: 12, fontWeight: 700, color: '#1a1d23' }}>Продажи</div>
                <div style={{ fontSize: 10, color: '#8a8fa8' }}>МОП-кабинет</div>
              </div>
            )}
          </div>
          {!mopNarrow && (
            <div style={{ padding: '0 16px 12px' }}>
              <CompanyWorkspaceSelect readOnly />
            </div>
          )}
          <div style={{ padding: mopNarrow ? '4px 6px 8px' : '0 10px 8px', borderBottom: '1px solid #e8e9ef', flexShrink: 0 }}>
            <button
              type="button"
              onClick={toggleMopSidebar}
              title={mopNarrow ? 'Развернуть меню' : 'Свернуть в иконки'}
              style={{
                width: '100%',
                height: 30,
                borderRadius: 8,
                border: '1px solid #e8e9ef',
                background: '#f8fafc',
                color: '#5c6378',
                fontSize: 12,
                fontWeight: 700,
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 6,
                fontFamily: 'inherit',
              }}
            >
              {mopNarrow ? '→' : '←'}
              {!mopNarrow && <span style={{ fontSize: 11, fontWeight: 600 }}>Свернуть</span>}
            </button>
          </div>
          <nav style={{ padding: mopNarrow ? '8px 6px' : 14, flex: 1, minHeight: 0, overflowY: 'auto' }}>
            {!mopNarrow && (
              <div style={{ fontSize: 10, fontWeight: 600, color: '#8a8fa8', letterSpacing: '.07em', textTransform: 'uppercase', padding: '0 4px 8px' }}>Продажи</div>
            )}
            {mopNav.map(n => {
              const active = router.pathname.startsWith(n.href)
              return (
                <Link key={n.href} href={n.href} style={{ textDecoration: 'none' }} title={mopNarrow ? n.label : undefined}>
                  <div style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: mopNarrow ? 'center' : 'flex-start',
                    gap: mopNarrow ? 0 : 10,
                    padding: mopNarrow ? '10px 0' : '10px 12px',
                    borderRadius: 9,
                    marginBottom: 2,
                    cursor: 'pointer',
                    fontSize: 13.5,
                    fontWeight: 500,
                    background: active ? '#e8f5ee' : 'transparent',
                    color: active ? '#1a6b3c' : '#8a8fa8',
                    borderLeft: mopNarrow ? 'none' : active ? '2px solid #1a6b3c' : '2px solid transparent',
                  }}>
                    <span style={{ fontSize: mopNarrow ? 18 : 15 }}>{n.icon}</span>
                    {!mopNarrow && n.label}
                  </div>
                </Link>
              )
            })}
          </nav>
          <div style={{ padding: mopNarrow ? '10px 6px' : '14px 10px', borderTop: '1px solid #e8e9ef' }}>
            {mopNarrow ? (
              <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8 }}>
                <div title={user.name} style={{ width: 36, height: 36, borderRadius: '50%', background: '#1a6b3c', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 12, fontWeight: 700, color: '#fff' }}>{initials}</div>
                <button type="button" onClick={logout} title="Выйти" style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#8a8fa8', fontSize: 16, padding: 2 }}>↩</button>
              </div>
            ) : (
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 12px', background: '#f5f6fa', borderRadius: 9 }}>
                <div style={{ width: 32, height: 32, borderRadius: '50%', background: '#1a6b3c', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 12, fontWeight: 700, color: '#fff' }}>{initials}</div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 13, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{user.name}</div>
                  <div style={{ fontSize: 11, color: '#8a8fa8' }}>МОП</div>
                </div>
                <button type="button" onClick={logout} title="Выйти" style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#8a8fa8', fontSize: 16, padding: 2 }}>↩</button>
              </div>
            )}
          </div>
        </aside>
        <div style={{ flex: 1, minHeight: 0, minWidth: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
          <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', overflowX: 'auto', WebkitOverflowScrolling: 'touch' }}>
            <SettingsTabs />
            {children}
          </div>
        </div>
      </div>
    )
  }

  const canUseSalesFocusMode = isSalesRoute
  const toggleSidebar = () => {
    if (sidebarManualExpand) {
      setSidebarManualExpand(false)
      setSidebarCollapsed(true)
      persistSalesSidebarExpanded(false)
    } else {
      setSidebarManualExpand(true)
      setSidebarCollapsed(false)
      persistSalesSidebarExpanded(true)
    }
  }

  return (
    <div style={{ display: 'flex', height: '100vh', overflow: 'hidden', background: '#f5f6fa' }}>
      {/* Sidebar */}
      <aside
        style={{
          width: sidebarNarrow ? 58 : 260,
          background: '#fff',
          borderRight: '1px solid #e8e9ef',
          display: 'flex',
          flexDirection: 'column',
          flexShrink: 0,
          transition: 'width .2s ease',
          overflow: 'hidden',
          position: 'relative',
        }}
      >
        {/* Logo */}
        <div style={{
          padding: sidebarNarrow ? '16px 0 12px' : '20px 16px 16px',
          borderBottom: '1px solid #e8e9ef',
          display: 'flex',
          alignItems: 'center',
          justifyContent: sidebarNarrow ? 'center' : 'flex-start',
          gap: 8,
          flexDirection: sidebarNarrow ? 'column' : 'row',
        }}>
          <img
            src="/kelyanmedia-logo.png"
            alt="KelyanMedia"
            style={{ height: sidebarNarrow ? 28 : 32, width: 'auto', maxWidth: sidebarNarrow ? 36 : 64, objectFit: 'contain', flexShrink: 0, display: 'block' }}
          />
          {!sidebarNarrow && (
            <div style={{ minWidth: 0, flex: 1 }}>
              <div style={{ fontSize: 12.5, fontWeight: 700, lineHeight: 1.2, color: '#1a1d23', whiteSpace: 'nowrap' }}>
                Финансовый модуль
              </div>
              <CompanyWorkspaceSelect readOnly={!canSwitchCompany} />
            </div>
          )}
        </div>

        {/* Toggle — только в разделе Продажи */}
        {canUseSalesFocusMode && (
          <div style={{
            padding: sidebarNarrow ? '4px 6px 8px' : '0 10px 8px',
            borderBottom: sidebarNarrow ? '1px solid #e8e9ef' : 'none',
            flexShrink: 0,
          }}>
            <button
              type="button"
              onClick={toggleSidebar}
              title={sidebarNarrow ? 'Развернуть меню' : 'Свернуть в иконки'}
              style={{
                width: '100%',
                height: 30,
                borderRadius: 8,
                border: '1px solid #e8e9ef',
                background: '#f8fafc',
                color: '#5c6378',
                fontSize: 12,
                fontWeight: 700,
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 6,
                fontFamily: 'inherit',
              }}
              aria-label={sidebarNarrow ? 'Развернуть меню' : 'Свернуть меню'}
            >
              {sidebarNarrow ? '→' : '←'}
              {!sidebarNarrow && <span style={{ fontSize: 11, fontWeight: 600 }}>Свернуть</span>}
            </button>
          </div>
        )}

        {/* Nav */}
        <nav style={{ padding: sidebarNarrow ? '8px 6px' : '14px 10px', flex: 1, overflowY: 'auto', overflowX: 'hidden' }}>
          {NAV_SECTIONS.map((section, si) => {
            if (section.hideForFinancier && user.role === 'financier') return null
            const visible = filterVisibleNavItems(section, assetsOpen, eventControlOpen, monthSheetOpen, user)
            if (visible.length === 0) return null
            return (
              <div key={section.title} style={{ marginTop: si > 0 ? (sidebarNarrow ? 8 : 12) : 0 }}>
                {!sidebarNarrow && !section.hideTitle && <div style={sectionHeadingStyle}>{section.title}</div>}
                {(sidebarNarrow || section.hideTitle) && si > 0 && (
                  <div style={{ height: 1, background: '#e8e9ef', margin: '6px 4px 8px' }} />
                )}
                {visible.map(n => {
                  if (n.subscriptionsHub) {
                    // Роль «Администрация» без доступа к подпискам попадает сразу в «Доступы»
                    const href = user.role === 'administration' && !user.can_view_subscriptions ? '/subscriptions/accesses' : n.href
                    const on = router.pathname.startsWith('/subscriptions') && !router.pathname.startsWith('/subscriptions/assets')
                    return <NavLinkItem key={n.href} n={{ ...n, href }} active={on} narrow={sidebarNarrow} />
                  }
                  const active = n.settingsHub
                    ? SETTINGS_PATHS.includes(router.pathname)
                    : n.activePathPrefix
                      ? router.pathname.startsWith(n.activePathPrefix)
                      : router.pathname === n.href
                  return <NavLinkItem key={n.href} n={n} active={active} narrow={sidebarNarrow} />
                })}
              </div>
            )
          })}
        </nav>

        {user.role === 'admin' && (
          <div style={{ padding: sidebarNarrow ? '8px 6px' : '10px 10px 12px', borderTop: '1px solid #e8e9ef', flexShrink: 0 }}>
            <Link href="/trash" style={{ textDecoration: 'none' }} title={sidebarNarrow ? 'Корзина' : undefined}>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: sidebarNarrow ? 'center' : 'flex-start',
                  gap: sidebarNarrow ? 0 : 10,
                  padding: sidebarNarrow ? '10px 0' : '9px 12px',
                  borderRadius: 9,
                  fontSize: 13.5,
                  fontWeight: 500,
                  background: router.pathname === '/trash' ? '#f1f5f9' : 'transparent',
                  color: router.pathname === '/trash' ? '#475569' : '#94a3b8',
                  borderLeft: sidebarNarrow ? 'none' : router.pathname === '/trash' ? '2px solid #64748b' : '2px solid transparent',
                }}
              >
                <span style={{ fontSize: sidebarNarrow ? 18 : 15 }}>🗑️</span>
                {!sidebarNarrow && 'Корзина'}
              </div>
            </Link>
            {!sidebarNarrow && (
              <div style={{ fontSize: 10, color: '#94a3b8', lineHeight: 1.35, padding: '4px 12px 0' }}>
                Удалённые проекты и компании до 30 дней; архив — в разделе «Архив».
              </div>
            )}
          </div>
        )}

        {/* User */}
        <div style={{ padding: sidebarNarrow ? '10px 6px' : '14px 10px', borderTop: '1px solid #e8e9ef' }}>
          {sidebarNarrow ? (
            <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8 }}>
              <div
                title={`${user.name} — ${roleLabel}`}
                style={{
                  width: 36, height: 36, borderRadius: '50%', background: '#1a6b3c',
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                  fontSize: 12, fontWeight: 700, color: '#fff', cursor: 'default',
                }}
              >
                {initials}
              </div>
              <button
                type="button"
                onClick={logout}
                title="Выйти"
                style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#8a8fa8', fontSize: 16, padding: 2 }}
              >
                ↩
              </button>
            </div>
          ) : (
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 12px', background: '#f5f6fa', borderRadius: 9 }}>
              <div style={{ width: 32, height: 32, borderRadius: '50%', background: '#1a6b3c', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 12, fontWeight: 700, color: '#fff', flexShrink: 0 }}>{initials}</div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 13, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{user.name}</div>
                <div style={{ fontSize: 11, color: '#8a8fa8' }}>{roleLabel}</div>
                {user.role === 'admin' && buildSha && buildSha !== 'unknown' ? (
                  <div style={{ fontSize: 9, color: '#cbd5e1', marginTop: 2 }} title="Версия сборки на сервере">
                    {buildSha}
                  </div>
                ) : null}
              </div>
              <button onClick={logout} title="Выйти" style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#8a8fa8', fontSize: 16, padding: 2 }}>↩</button>
            </div>
          )}
        </div>
      </aside>

      {/* Main — без правого отступа: контент на всю ширину, колокол поверх (fixed) */}
      <div
        style={{
          flex: 1,
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
          position: 'relative',
          minWidth: 0,
          width: '100%',
        }}
      >
        <div style={{ position: 'fixed', top: 12, right: 16, zIndex: 120 }}>
          <NotificationBell />
        </div>
        <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
          <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', overflowX: 'auto', WebkitOverflowScrolling: 'touch' }}>
            <SettingsTabs />
            {children}
          </div>
        </div>
      </div>
    </div>
  )
}

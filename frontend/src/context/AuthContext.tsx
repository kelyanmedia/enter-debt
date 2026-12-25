import { createContext, useCallback, useContext, useEffect, useMemo, useState, ReactNode } from 'react'
import { useRouter } from 'next/router'
import axios from 'axios'
import api from '@/lib/api'
import {
  clearTokenForSlug,
  DEFAULT_COMPANY_SLUG,
  getCompanySlug,
  getTokenForSlug,
  migrateLegacyToken,
  saveTokenForSlug,
  setCompanySlug as persistCompanySlug,
} from '@/lib/company'
import {
  clearAllLoginCreds,
  clearLoginCreds,
  getRememberLogin,
  saveLoginCreds,
  setRememberLogin,
} from '@/lib/login-cache'

interface User {
  id: number
  name: string
  email: string
  role: 'admin' | 'manager' | 'accountant' | 'financier' | 'administration' | 'employee' | 'mop'
  telegram_username?: string
  telegram_chat_id?: number | null
  is_active: boolean
  can_view_subscriptions?: boolean
  can_view_accesses?: boolean
  /** Администрация: пункт «Ввод ДДС» без просмотра отчёта */
  can_enter_cash_flow?: boolean
  /** Менеджер/администрация: доступ к CRM/Продажи → Компании. По умолчанию закрыто. */
  can_view_sales?: boolean
  can_view_crm?: boolean
  is_sales_rop?: boolean
  mop_default_commission_percent?: number | null
  /** Только бухгалтерия: доступы к пунктам раздела «Финансы». */
  can_view_finance_ceo?: boolean
  can_view_finance_pl?: boolean
  can_view_finance_cashflow?: boolean
  can_view_finance_projects_cost?: boolean
  can_view_finance_received_payments?: boolean
  can_view_finance_expenses?: boolean
  can_view_finance_lending?: boolean
  payment_details?: string | null
  payment_details_updated_at?: string | null
  /** Только сотрудник: переключение компаний в кабинете (иначе закреплена компания входа). */
  multi_company_access?: boolean
  /** Только админ: какие организации в переключателе; undefined/null = все (как раньше). */
  admin_accessible_company_slugs?: string[] | null
  /** Другие компании, куда главный админ дал доступ (переключатель без повторного входа). */
  granted_company_slugs?: string[] | null
  /** Главный админ — единственный, кто выдаёт доступ к другим компаниям. */
  is_main_admin?: boolean
  linked_from_company?: string | null
  /** Только сотрудник: рекламный бюджет клиента — в P&L учитывается только доля «услуга». */
  is_ad_budget_employee?: boolean
  team_expense_control_enabled?: boolean
  team_expense_visible_user_ids?: number[]
}

/** Настройки → Общие: режим системы компании и доступные в нём функции */
export interface CompanySettings {
  slug: string
  label: string
  mode: string
  features: string[]
  modes: { id: string; label: string; description: string; features: string[] }[]
  claude_key_set?: boolean
  claude_key_hint?: string | null
  claude_key_shared_from?: string | null
  claude_model?: string | null
  claude_models?: { id: string; label: string; hint: string }[]
  claude_key_status?: 'ok' | 'invalid' | 'no_model' | 'network' | null
  claude_key_error?: string | null
  claude_key_checked_at?: string | null
}

export interface CompanyOption {
  slug: string
  name: string
}

interface AuthCtx {
  user: User | null
  loading: boolean
  /** После F5: токен есть, но /auth/me не ответил (сеть/таймаут) — не сбрасываем сессию. */
  authBootstrapFailed: boolean
  retryAuthBootstrap: () => void
  companySlug: string
  companies: CompanyOption[]
  /** Список для переключателя (у админа может быть уже полного списка). */
  workspaceCompanies: CompanyOption[]
  /** Можно ли переключать компанию (иначе в боковой панели просто название). */
  canSwitchCompany: boolean
  companySettings: CompanySettings | null
  /** Есть ли у текущей компании функция режима (например 'event_assets' в режиме Events) */
  hasFeature: (feature: string) => boolean
  reloadCompanySettings: () => Promise<void>
  login: (email: string, password: string, remember: boolean) => Promise<User>
  logout: () => void
  refreshUser: () => Promise<void>
  switchCompany: (slug: string) => Promise<void>
}

const Ctx = createContext<AuthCtx>({} as AuthCtx)

const FALLBACK_COMPANIES: CompanyOption[] = [
  { slug: 'kelyanmedia', name: 'KelyanMedia' },
  { slug: 'whiteway', name: 'WhiteWay' },
  { slug: 'enter_group_media', name: 'Enter Group Events' },
  { slug: 'enter_media', name: 'Enter Group Media' },
]

export function AuthProvider({ children }: { children: ReactNode }) {
  const router = useRouter()
  const [user, setUser] = useState<User | null>(null)
  const [loading, setLoading] = useState(true)
  const [authBootstrapFailed, setAuthBootstrapFailed] = useState(false)
  const [companySlug, setCompanySlugState] = useState(DEFAULT_COMPANY_SLUG)
  const [companies, setCompanies] = useState<CompanyOption[]>(FALLBACK_COMPANIES)

  const workspaceCompanies = useMemo(() => {
    if (!user) return companies
    if (user.role === 'admin') {
      const slugs = user.admin_accessible_company_slugs
      // Главный админ видит все компании, в том числе добавленные позже
      if (user.is_main_admin || slugs == null || slugs.length === 0) return companies
      return companies.filter((c) => slugs.includes(c.slug))
    }
    if (user.role === 'employee' && user.multi_company_access === true) return companies
    const granted = user.granted_company_slugs ?? []
    // Остальные видят только свою компанию и те, что открыл главный админ
    return companies.filter((c) => c.slug === companySlug || granted.includes(c.slug))
  }, [companies, user, companySlug])

  const canSwitchCompany = workspaceCompanies.length > 1

  const [companySettings, setCompanySettings] = useState<CompanySettings | null>(null)
  const reloadCompanySettings = useCallback(async () => {
    try {
      const r = await api.get<CompanySettings>('company-settings')
      setCompanySettings(r.data)
    } catch {
      setCompanySettings(null)
    }
  }, [])
  useEffect(() => {
    if (!user) { setCompanySettings(null); return }
    void reloadCompanySettings()
  }, [user?.id, companySlug, reloadCompanySettings])
  const hasFeature = useCallback(
    (feature: string) => !!companySettings?.features?.includes(feature),
    [companySettings]
  )

  const applyMeError = useCallback((err: unknown, slug: string) => {
    if (axios.isAxiosError(err) && err.response?.status === 401) {
      clearTokenForSlug(slug)
      setAuthBootstrapFailed(false)
      return
    }
    setAuthBootstrapFailed(true)
  }, [])

  const retryAuthBootstrap = useCallback(() => {
    const slug = getCompanySlug()
    if (!getTokenForSlug(slug)) {
      setAuthBootstrapFailed(false)
      return
    }
    setLoading(true)
    setAuthBootstrapFailed(false)
    api
      .get<User>('auth/me')
      .then((r) => {
        setUser(r.data)
        setAuthBootstrapFailed(false)
      })
      .catch((err) => applyMeError(err, slug))
      .finally(() => setLoading(false))
  }, [applyMeError])

  useEffect(() => {
    migrateLegacyToken()
    const slug = getCompanySlug()
    setCompanySlugState(slug)
    api
      .get<CompanyOption[]>('auth/companies')
      .then((r) => setCompanies(r.data))
      .catch(() => setCompanies(FALLBACK_COMPANIES))
    const token = getTokenForSlug(slug)
    if (!token) {
      setLoading(false)
      return
    }
    api
      .get<User>('auth/me')
      .then((r) => {
        setUser(r.data)
        setAuthBootstrapFailed(false)
      })
      .catch((err) => applyMeError(err, slug))
      .finally(() => setLoading(false))
  }, [applyMeError])

  const login = async (email: string, password: string, remember: boolean) => {
    const emailKey = email.trim().toLowerCase()
    const slug = getCompanySlug()
    const r = await api.post<{ access_token: string }>('auth/login', {
      email: emailKey,
      password: password.trim(),
    })
    saveTokenForSlug(slug, r.data.access_token, remember)
    setRememberLogin(remember)
    if (remember) {
      saveLoginCreds(slug, emailKey, password)
      localStorage.setItem('saved_email', emailKey)
    } else {
      clearLoginCreds(slug)
      clearAllLoginCreds()
      localStorage.removeItem('saved_email')
    }
    const me = await api.get<User>('auth/me')
    setUser(me.data)
    setAuthBootstrapFailed(false)
    setCompanySlugState(slug)
    return me.data
  }

  const logout = () => {
    clearTokenForSlug(getCompanySlug())
    setUser(null)
  }

  const refreshUser = async () => {
    const slug = getCompanySlug()
    const token = getTokenForSlug(slug)
    if (!token) return
    try {
      const r = await api.get<User>('auth/me')
      setUser(r.data)
    } catch {
      /* ignore */
    }
  }

  const switchCompany = useCallback(
    async (slug: string) => {
      if (!slug || slug === getCompanySlug()) return
      const grantedList = user?.granted_company_slugs ?? []
      if (
        user &&
        user.role !== 'admin' &&
        !(user.role === 'employee' && user.multi_company_access === true) &&
        !grantedList.includes(slug)
      ) {
        return
      }
      if (
        user?.role === 'admin' &&
        !user.is_main_admin &&
        user.admin_accessible_company_slugs != null &&
        user.admin_accessible_company_slugs.length > 0 &&
        !user.admin_accessible_company_slugs.includes(slug)
      ) {
        return
      }
      // Нет токена для этой компании — просим сервер выдать его (доступ открыт главным админом), без повторного входа.
      if (!getTokenForSlug(slug)) {
        try {
          const r = await api.post<{ access_token: string }>('auth/switch-company', { slug })
          saveTokenForSlug(slug, r.data.access_token, true)
        } catch {
          /* нет доступа или учётки — ниже уйдём на экран входа */
        }
      }
      persistCompanySlug(slug)
      setCompanySlugState(slug)
      const tok = getTokenForSlug(slug)
      if (!tok) {
        setUser(null)
        await router.push('/login')
        return
      }
      setLoading(true)
      try {
        const r = await api.get<User>('auth/me')
        setUser(r.data)
        if (router.pathname === '/login') {
          await router.push(r.data.role === 'employee' ? '/my-work' : '/')
        } else if (
          r.data.role === 'employee' &&
          router.pathname !== '/my-work' &&
          router.pathname !== '/profile'
        ) {
          await router.replace('/my-work')
        }
      } catch {
        setUser(null)
        await router.push('/login')
      } finally {
        setLoading(false)
      }
    },
    [router, user, user?.role, user?.multi_company_access, user?.admin_accessible_company_slugs, user?.is_main_admin]
  )

  return (
    <Ctx.Provider
      value={{
        user,
        loading,
        authBootstrapFailed,
        retryAuthBootstrap,
        companySlug,
        companies,
        workspaceCompanies,
        canSwitchCompany,
        companySettings,
        hasFeature,
        reloadCompanySettings,
        login,
        logout,
        refreshUser,
        switchCompany,
      }}
    >
      {children}
    </Ctx.Provider>
  )
}

export const useAuth = () => useContext(Ctx)

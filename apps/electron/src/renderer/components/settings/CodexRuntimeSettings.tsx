import * as React from 'react'
import { useAtomValue, useSetAtom } from 'jotai'
import {
  CheckCircle2,
  Download,
  KeyRound,
  Link2,
  Loader2,
  LogIn,
  LogOut,
  PackageCheck,
  PackageX,
  RefreshCw,
  TriangleAlert,
  UserRound,
  X,
} from 'lucide-react'
import type {
  AgentRuntimeBinding,
  AgentSessionMeta,
  CodexRuntimeBindSessionInput,
  CodexRuntimeInstallProgressPayload,
  CodexRuntimeLoginCompletion,
  CodexRuntimeLoginStartResult,
  CodexRuntimeMcpAuthStatus,
  CodexRuntimeMcpOAuthCompletion,
  CodexRuntimeMcpOAuthInput,
  CodexRuntimeMcpOAuthStartResult,
  CodexRuntimeMcpServerStatus,
  CodexRuntimeMcpStatusInput,
  CodexRuntimeSetupSnapshot,
} from '@proma/shared'
import { agentSessionsAtom, currentAgentSessionIdAtom } from '@/atoms/agent-atoms'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'
import { SettingsCard, SettingsSection } from './primitives'

interface ActiveLogin {
  loginId: string
  cancelRequested: boolean
}

interface CodexRuntimeMcpSessionTarget {
  sessionId: string
  providerSessionId: string
  key: string
}

interface ActiveMcpOAuth {
  input: CodexRuntimeMcpOAuthInput
  targetKey: string
  started: boolean
  cancelRequested: boolean
}

type McpOAuthPhase = 'starting' | 'waiting' | 'cancelling'

interface McpOAuthAction {
  serverName: string
  phase: McpOAuthPhase
}

interface McpStatusRequest {
  targetKey: string
}

const INSTALL_STAGE_LABEL: Record<CodexRuntimeInstallProgressPayload['stage'], string> = {
  downloading: '下载中',
  verifying: '校验中',
  extracting: '解压中',
  validating: '验证 Runtime',
  activating: '启用中',
  'rolling-back': '回滚中',
  complete: '安装完成',
}

const LOGIN_STATUS_LABEL: Record<CodexRuntimeSetupSnapshot['loginStatus'], string> = {
  unknown: '认证待确认',
  'signed-out': '未认证',
  'signed-in': '已认证',
}

const MCP_AUTH_STATUS_LABEL: Record<CodexRuntimeMcpAuthStatus, string> = {
  unsupported: '不支持 OAuth 认证',
  notLoggedIn: '未登录',
  bearerToken: 'Bearer Token 已配置',
  oAuth: 'OAuth 已登录',
}

export interface CodexRuntimeApiKeyLoginAvailability {
  installed: boolean
  apiKey: string
  runtimeBusy: boolean
  oauthBusy: boolean
  otherRequestBusy: boolean
}

export function canSubmitCodexRuntimeApiKeyLogin({
  installed,
  apiKey,
  runtimeBusy,
  oauthBusy,
  otherRequestBusy,
}: CodexRuntimeApiKeyLoginAvailability): boolean {
  return installed
    && apiKey.trim().length > 0
    && !runtimeBusy
    && !oauthBusy
    && !otherRequestBusy
}

export function getCodexRuntimeMcpSessionTarget(
  sessions: readonly AgentSessionMeta[],
  currentSessionId: string | null | undefined,
): CodexRuntimeMcpSessionTarget | null {
  if (!currentSessionId?.trim()) return null

  const session = sessions.find(candidate => candidate.id === currentSessionId)
  if (!session) return null

  const binding = session.runtimeBinding
  if (!binding) return null

  const providerSessionId = binding.providerSessionId?.trim()
  if (
    binding.kind !== 'codex-app-server'
    || binding.capabilitySetVersion !== 'codex-workspace-write-v2'
    || !providerSessionId
  ) {
    return null
  }

  return {
    sessionId: session.id,
    providerSessionId,
    key: JSON.stringify([session.id, providerSessionId]),
  }
}

export function canStartCodexRuntimeMcpOAuth(
  status: Pick<CodexRuntimeMcpServerStatus, 'authStatus'> | null | undefined,
  operationBusy: boolean,
): boolean {
  return status?.authStatus === 'notLoggedIn' && !operationBusy
}

export function getCodexRuntimeMcpAuthStatusLabel(
  status: CodexRuntimeMcpAuthStatus,
): string {
  return MCP_AUTH_STATUS_LABEL[status]
}

export function getCodexRuntimeMcpErrorMessage(
  operation: 'status' | 'login' | 'cancel',
): string {
  if (operation === 'status') return '无法读取 MCP 服务器状态，请重试'
  if (operation === 'cancel') return '无法取消 MCP 登录，请重试'
  return 'MCP 登录失败，请重试'
}

export function getCodexRuntimeApiKeyLoginErrorMessage(): string {
  return 'API Key 登录失败，请检查后重试'
}

export function shouldRenderCodexRuntimeSettings(
  snapshot: CodexRuntimeSetupSnapshot | null | undefined,
): boolean {
  return snapshot?.enabled === true
}

export function getCodexRuntimeInstallProgressPercent(
  progress: CodexRuntimeInstallProgressPayload | null | undefined,
): number | null {
  if (!progress) return null
  if (progress.stage === 'complete') return 100
  if (
    typeof progress.downloadedBytes !== 'number'
    || typeof progress.totalBytes !== 'number'
    || progress.totalBytes <= 0
  ) {
    return null
  }
  return Math.max(
    0,
    Math.min(100, Math.round((progress.downloadedBytes / progress.totalBytes) * 100)),
  )
}

export function canAttemptCodexRuntimeSessionBinding(
  snapshot: CodexRuntimeSetupSnapshot | null | undefined,
  sessionId: string | null | undefined,
): boolean {
  return Boolean(
    snapshot?.enabled
    && snapshot.installed
    && snapshot.loginStatus === 'signed-in'
    && snapshot.profileId?.trim()
    && sessionId?.trim(),
  )
}

export function getCodexRuntimeLoginCompletionError(
  completion: CodexRuntimeLoginCompletion,
): string | null {
  return completion.status === 'failed' ? 'ChatGPT 登录失败，请重试' : null
}

export function getCodexRuntimeErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim()) return error.message.trim()
  if (typeof error === 'string' && error.trim()) return error.trim()
  return fallback
}

export function getCodexRuntimeLoginWaitErrorMessage(error: unknown): string {
  const message = getCodexRuntimeErrorMessage(error, '')
  if (!message) return '无法确认 ChatGPT 登录结果，请重试'
  return /timed?\s*out|timeout/i.test(message)
    ? 'ChatGPT 登录超时，请重试'
    : 'ChatGPT 登录失败，请重试'
}

export function formatCodexRuntimeByteCount(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB'] as const
  const unitIndex = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1)
  const value = bytes / (1024 ** unitIndex)
  return `${value >= 10 || unitIndex === 0 ? Math.round(value) : value.toFixed(1)} ${units[unitIndex]}`
}

export function applyCodexRuntimeBindingToSessions(
  sessions: readonly AgentSessionMeta[],
  sessionId: string,
  runtimeBinding: AgentRuntimeBinding,
): AgentSessionMeta[] {
  if (runtimeBinding.kind !== 'codex-app-server') {
    throw new TypeError('Codex Runtime binding kind is invalid')
  }
  return sessions.map(session => (
    session.id === sessionId
      ? { ...session, runtimeBinding: { ...runtimeBinding } }
      : session
  ))
}

export function CodexRuntimeSettings(): React.ReactElement | null {
  const currentSessionId = useAtomValue(currentAgentSessionIdAtom)
  const agentSessions = useAtomValue(agentSessionsAtom)
  const setAgentSessions = useSetAtom(agentSessionsAtom)
  const mcpTarget = React.useMemo(
    () => getCodexRuntimeMcpSessionTarget(agentSessions, currentSessionId),
    [agentSessions, currentSessionId],
  )
  const mountedRef = React.useRef(false)
  const activeLoginRef = React.useRef<ActiveLogin | null>(null)
  const activeMcpOAuthRef = React.useRef<ActiveMcpOAuth | null>(null)
  const mcpTargetKeyRef = React.useRef<string | null>(mcpTarget?.key ?? null)
  const mcpStatusRequestRef = React.useRef<McpStatusRequest | null>(null)
  const installRequestActiveRef = React.useRef(false)
  const installCancelRequestedRef = React.useRef(false)

  mcpTargetKeyRef.current = mcpTarget?.key ?? null

  const [snapshot, setSnapshot] = React.useState<CodexRuntimeSetupSnapshot | null>(null)
  const [installProgress, setInstallProgress] = React.useState<CodexRuntimeInstallProgressPayload | null>(null)
  const [installing, setInstalling] = React.useState(false)
  const [cancellingInstall, setCancellingInstall] = React.useState(false)
  const [loginStarting, setLoginStarting] = React.useState(false)
  const [pendingLoginId, setPendingLoginId] = React.useState<string | null>(null)
  const [cancellingLogin, setCancellingLogin] = React.useState(false)
  const [apiKey, setApiKey] = React.useState('')
  const [apiKeySubmitting, setApiKeySubmitting] = React.useState(false)
  const [accountAction, setAccountAction] = React.useState<'refresh' | 'logout' | null>(null)
  const [binding, setBinding] = React.useState(false)
  const [boundSessionId, setBoundSessionId] = React.useState<string | null>(null)
  const [mcpServers, setMcpServers] = React.useState<readonly CodexRuntimeMcpServerStatus[]>([])
  const [mcpStatusLoading, setMcpStatusLoading] = React.useState(false)
  const [mcpOAuthAction, setMcpOAuthAction] = React.useState<McpOAuthAction | null>(null)
  const [mcpError, setMcpError] = React.useState<string | null>(null)
  const [error, setError] = React.useState<string | null>(null)

  const refreshSnapshot = React.useCallback(async (): Promise<CodexRuntimeSetupSnapshot> => {
    const next = await window.electronAPI.getCodexRuntimeSetupSnapshot()
    if (mountedRef.current) setSnapshot(next)
    return next
  }, [])

  const syncSnapshot = React.useCallback(async (fallback: string): Promise<void> => {
    try {
      await refreshSnapshot()
    } catch (syncError) {
      if (mountedRef.current) {
        setError(getCodexRuntimeErrorMessage(syncError, fallback))
      }
    }
  }, [refreshSnapshot])

  const refreshMcpServers = React.useCallback(async (
    target: CodexRuntimeMcpSessionTarget,
  ): Promise<void> => {
    const currentRequest = mcpStatusRequestRef.current
    if (currentRequest?.targetKey === target.key) return

    const request = { targetKey: target.key }
    mcpStatusRequestRef.current = request
    if (mountedRef.current) {
      setMcpStatusLoading(true)
      setMcpError(null)
    }

    const input: CodexRuntimeMcpStatusInput = { sessionId: target.sessionId }
    try {
      const statuses: readonly CodexRuntimeMcpServerStatus[]
        = await window.electronAPI.getCodexRuntimeMcpStatus(input)
      if (
        mountedRef.current
        && mcpStatusRequestRef.current === request
        && mcpTargetKeyRef.current === target.key
      ) {
        setMcpServers(statuses)
      }
    } catch {
      if (
        mountedRef.current
        && mcpStatusRequestRef.current === request
        && mcpTargetKeyRef.current === target.key
      ) {
        setMcpError(getCodexRuntimeMcpErrorMessage('status'))
      }
    } finally {
      if (mcpStatusRequestRef.current === request) {
        mcpStatusRequestRef.current = null
        if (mountedRef.current && mcpTargetKeyRef.current === target.key) {
          setMcpStatusLoading(false)
        }
      }
    }
  }, [])

  React.useEffect(() => {
    mountedRef.current = true
    let unsubscribe: (() => void) | undefined

    try {
      unsubscribe = window.electronAPI.onCodexRuntimeInstallProgress((payload) => {
        if (!mountedRef.current) return
        setInstallProgress(payload)
        if (payload.stage !== 'complete') {
          setInstalling(true)
          return
        }
        if (!installRequestActiveRef.current) {
          setInstalling(false)
          void syncSnapshot('无法刷新 Codex Runtime 状态')
        }
      })
    } catch (listenerError) {
      setError(getCodexRuntimeErrorMessage(listenerError, '无法监听 Codex Runtime 安装进度'))
    }

    void syncSnapshot('无法读取 Codex Runtime 状态')

    return () => {
      mountedRef.current = false
      unsubscribe?.()

      const activeLogin = activeLoginRef.current
      activeLoginRef.current = null
      if (activeLogin) {
        activeLogin.cancelRequested = true
        void window.electronAPI
          .cancelCodexChatgptLogin(activeLogin.loginId)
          .catch(() => undefined)
      }

      const activeMcpOAuth = activeMcpOAuthRef.current
      activeMcpOAuthRef.current = null
      if (activeMcpOAuth) {
        activeMcpOAuth.cancelRequested = true
        void window.electronAPI
          .cancelCodexRuntimeMcpOAuth(activeMcpOAuth.input)
          .catch(() => undefined)
      }
    }
  }, [syncSnapshot])

  React.useEffect(() => {
    setBoundSessionId(null)
  }, [currentSessionId])

  React.useEffect(() => {
    const nextTargetKey = mcpTarget?.key ?? null
    const activeMcpOAuth = activeMcpOAuthRef.current
    if (activeMcpOAuth && activeMcpOAuth.targetKey !== nextTargetKey) {
      activeMcpOAuth.cancelRequested = true
      activeMcpOAuthRef.current = null
      void window.electronAPI
        .cancelCodexRuntimeMcpOAuth(activeMcpOAuth.input)
        .catch(() => undefined)
    }

    setMcpServers([])
    setMcpStatusLoading(false)
    setMcpOAuthAction(null)
    setMcpError(null)

    if (mcpTarget) void refreshMcpServers(mcpTarget)
  }, [mcpTarget?.key, refreshMcpServers])

  const handleInstall = async (): Promise<void> => {
    if (!snapshot?.installAvailable || installRequestActiveRef.current || installing) return

    installRequestActiveRef.current = true
    installCancelRequestedRef.current = false
    setError(null)
    setInstallProgress(null)
    setInstalling(true)

    try {
      await window.electronAPI.installCodexRuntime()
    } catch (installError) {
      if (mountedRef.current && !installCancelRequestedRef.current) {
        setError(getCodexRuntimeErrorMessage(installError, 'Codex Runtime 安装失败'))
      }
    } finally {
      installRequestActiveRef.current = false
      installCancelRequestedRef.current = false
      if (mountedRef.current) {
        setInstalling(false)
        setCancellingInstall(false)
        setInstallProgress(null)
        await syncSnapshot('无法刷新 Codex Runtime 状态')
      }
    }
  }

  const handleCancelInstall = async (): Promise<void> => {
    if (installProgress?.stage !== 'downloading' || cancellingInstall) return

    const ownedInstall = installRequestActiveRef.current
    installCancelRequestedRef.current = true
    setError(null)
    setCancellingInstall(true)

    try {
      await window.electronAPI.cancelCodexRuntimeInstall()
      if (!ownedInstall && mountedRef.current) {
        setInstalling(false)
        setCancellingInstall(false)
        setInstallProgress(null)
        await syncSnapshot('无法刷新 Codex Runtime 状态')
      }
    } catch (cancelError) {
      installCancelRequestedRef.current = false
      if (mountedRef.current) {
        setCancellingInstall(false)
        setError(getCodexRuntimeErrorMessage(cancelError, '无法取消 Codex Runtime 安装'))
      }
    }
  }

  const handleStartLogin = async (): Promise<void> => {
    if (!snapshot?.installed || loginStarting || activeLoginRef.current) return

    setError(null)
    setLoginStarting(true)

    let started: CodexRuntimeLoginStartResult
    try {
      started = await window.electronAPI.startCodexChatgptLogin()
    } catch (loginError) {
      if (mountedRef.current) {
        setError(getCodexRuntimeErrorMessage(loginError, '无法启动 ChatGPT 登录'))
      }
      return
    } finally {
      if (mountedRef.current) setLoginStarting(false)
    }

    if (!mountedRef.current) {
      void window.electronAPI.cancelCodexChatgptLogin(started.loginId).catch(() => undefined)
      return
    }

    const activeLogin: ActiveLogin = {
      loginId: started.loginId,
      cancelRequested: false,
    }
    activeLoginRef.current = activeLogin
    setPendingLoginId(started.loginId)

    try {
      const completion = await window.electronAPI.waitForCodexChatgptLogin(started.loginId)
      if (mountedRef.current && activeLoginRef.current === activeLogin) {
        const completionError = getCodexRuntimeLoginCompletionError(completion)
        if (completionError) setError(completionError)
      }
    } catch (waitError) {
      if (
        mountedRef.current
        && activeLoginRef.current === activeLogin
        && !activeLogin.cancelRequested
      ) {
        setError(getCodexRuntimeLoginWaitErrorMessage(waitError))
      }
    } finally {
      if (activeLoginRef.current === activeLogin) {
        activeLoginRef.current = null
        if (mountedRef.current) {
          setPendingLoginId(null)
          setCancellingLogin(false)
          await syncSnapshot('无法刷新 ChatGPT 登录状态')
        }
      }
    }
  }

  const handleCancelLogin = async (): Promise<void> => {
    const activeLogin = activeLoginRef.current
    if (!activeLogin || activeLogin.cancelRequested) return

    activeLogin.cancelRequested = true
    setError(null)
    setCancellingLogin(true)

    try {
      await window.electronAPI.cancelCodexChatgptLogin(activeLogin.loginId)
      if (activeLoginRef.current === activeLogin) {
        activeLoginRef.current = null
        if (mountedRef.current) {
          setPendingLoginId(null)
          setCancellingLogin(false)
          await syncSnapshot('无法刷新 ChatGPT 登录状态')
        }
      }
    } catch (cancelError) {
      if (activeLoginRef.current === activeLogin) {
        activeLogin.cancelRequested = false
        if (mountedRef.current) {
          setCancellingLogin(false)
          setError(getCodexRuntimeErrorMessage(cancelError, '无法取消 ChatGPT 登录'))
        }
      }
    }
  }

  const runAccountAction = async (action: 'refresh' | 'logout'): Promise<void> => {
    if (accountAction || pendingLoginId || loginStarting) return

    setError(null)
    setAccountAction(action)
    try {
      if (action === 'refresh') {
        await window.electronAPI.refreshCodexAccount()
      } else {
        await window.electronAPI.logoutCodexAccount()
        if (mountedRef.current) setBoundSessionId(null)
      }
      await syncSnapshot(
        action === 'refresh' ? '无法刷新 ChatGPT 账户' : '无法刷新退出后的账户状态',
      )
    } catch (accountError) {
      if (mountedRef.current) {
        setError(getCodexRuntimeErrorMessage(
          accountError,
          action === 'refresh' ? '刷新 ChatGPT 账户失败' : '退出 ChatGPT 账户失败',
        ))
      }
    } finally {
      if (mountedRef.current) setAccountAction(null)
    }
  }

  const handleApiKeyLogin = async (): Promise<void> => {
    const runtimeBusy = installing || cancellingInstall
    const oauthBusy = loginStarting || pendingLoginId !== null || cancellingLogin
    const otherRequestBusy = accountAction !== null || binding || apiKeySubmitting
    if (!canSubmitCodexRuntimeApiKeyLogin({
      installed: snapshot?.installed === true,
      apiKey,
      runtimeBusy,
      oauthBusy,
      otherRequestBusy,
    })) return

    const submittedApiKey = apiKey
    setApiKey('')
    setError(null)
    setApiKeySubmitting(true)

    try {
      const authenticatedSnapshot = await window.electronAPI.loginCodexWithApiKey(submittedApiKey)
      if (mountedRef.current) setSnapshot(authenticatedSnapshot)
    } catch {
      if (mountedRef.current) setError(getCodexRuntimeApiKeyLoginErrorMessage())
    } finally {
      if (mountedRef.current) setApiKeySubmitting(false)
    }
  }

  const handleBindSession = async (): Promise<void> => {
    if (
      !canAttemptCodexRuntimeSessionBinding(snapshot, currentSessionId)
      || !currentSessionId
      || !snapshot?.profileId
    ) return

    const sessionId = currentSessionId
    const profileId = snapshot.profileId
    const input: CodexRuntimeBindSessionInput = { sessionId, profileId }
    setError(null)
    setBinding(true)
    setBoundSessionId(null)

    try {
      const runtimeBinding = await window.electronAPI.bindCodexRuntimeSession(input)
      setAgentSessions(sessions => applyCodexRuntimeBindingToSessions(
        sessions,
        sessionId,
        runtimeBinding,
      ))
      if (mountedRef.current) setBoundSessionId(sessionId)
    } catch (bindError) {
      if (mountedRef.current) {
        setError(getCodexRuntimeErrorMessage(bindError, '当前会话无法绑定 Codex Runtime'))
      }
    } finally {
      if (mountedRef.current) setBinding(false)
    }
  }

  const handleStartMcpOAuth = async (
    server: CodexRuntimeMcpServerStatus,
  ): Promise<void> => {
    const target = mcpTarget
    const operationBusy = mcpStatusLoading
      || mcpOAuthAction !== null
      || activeMcpOAuthRef.current !== null
    if (!target || !canStartCodexRuntimeMcpOAuth(server, operationBusy)) return

    const input: CodexRuntimeMcpOAuthInput = {
      sessionId: target.sessionId,
      serverName: server.name,
    }
    const activeMcpOAuth: ActiveMcpOAuth = {
      input,
      targetKey: target.key,
      started: false,
      cancelRequested: false,
    }
    activeMcpOAuthRef.current = activeMcpOAuth
    setMcpError(null)
    setMcpOAuthAction({ serverName: server.name, phase: 'starting' })

    try {
      const started: CodexRuntimeMcpOAuthStartResult
        = await window.electronAPI.startCodexRuntimeMcpOAuth(input)
      activeMcpOAuth.started = true

      if (started.sessionId !== input.sessionId || started.serverName !== input.serverName) {
        await window.electronAPI.cancelCodexRuntimeMcpOAuth(input).catch(() => undefined)
        throw new Error('MCP OAuth start result did not match the requested server')
      }

      if (
        activeMcpOAuth.cancelRequested
        || !mountedRef.current
        || activeMcpOAuthRef.current !== activeMcpOAuth
        || mcpTargetKeyRef.current !== target.key
      ) {
        activeMcpOAuth.cancelRequested = true
        await window.electronAPI.cancelCodexRuntimeMcpOAuth(input).catch(() => undefined)
        return
      }

      setMcpOAuthAction({ serverName: server.name, phase: 'waiting' })
      const completion: CodexRuntimeMcpOAuthCompletion
        = await window.electronAPI.waitForCodexRuntimeMcpOAuth(input)
      if (
        mountedRef.current
        && activeMcpOAuthRef.current === activeMcpOAuth
        && mcpTargetKeyRef.current === target.key
        && (
          completion.serverName !== input.serverName
          || completion.status === 'failed'
        )
      ) {
        setMcpError(getCodexRuntimeMcpErrorMessage('login'))
      }
    } catch {
      if (
        mountedRef.current
        && activeMcpOAuthRef.current === activeMcpOAuth
        && mcpTargetKeyRef.current === target.key
        && !activeMcpOAuth.cancelRequested
      ) {
        setMcpError(getCodexRuntimeMcpErrorMessage('login'))
      }
    } finally {
      if (activeMcpOAuthRef.current === activeMcpOAuth) {
        activeMcpOAuthRef.current = null
        if (mountedRef.current && mcpTargetKeyRef.current === target.key) {
          setMcpOAuthAction(null)
          await refreshMcpServers(target)
        }
      }
    }
  }

  const handleCancelMcpOAuth = async (): Promise<void> => {
    const activeMcpOAuth = activeMcpOAuthRef.current
    if (
      !activeMcpOAuth
      || activeMcpOAuth.cancelRequested
    ) return

    activeMcpOAuth.cancelRequested = true
    setMcpError(null)
    setMcpOAuthAction({
      serverName: activeMcpOAuth.input.serverName,
      phase: 'cancelling',
    })

    // start 还在进行时只记录取消意图；start 返回后由原 flow 发出取消。
    if (!activeMcpOAuth.started) return

    try {
      await window.electronAPI.cancelCodexRuntimeMcpOAuth(activeMcpOAuth.input)
    } catch {
      if (
        mountedRef.current
        && activeMcpOAuthRef.current === activeMcpOAuth
        && mcpTargetKeyRef.current === activeMcpOAuth.targetKey
      ) {
        activeMcpOAuth.cancelRequested = false
        setMcpOAuthAction({
          serverName: activeMcpOAuth.input.serverName,
          phase: 'waiting',
        })
        setMcpError(getCodexRuntimeMcpErrorMessage('cancel'))
      }
      return
    }

    if (activeMcpOAuthRef.current === activeMcpOAuth) {
      activeMcpOAuthRef.current = null
      if (mountedRef.current && mcpTargetKeyRef.current === activeMcpOAuth.targetKey) {
        setMcpOAuthAction(null)
        const currentTarget = mcpTarget
        if (currentTarget?.key === activeMcpOAuth.targetKey) {
          await refreshMcpServers(currentTarget)
        }
      }
    }
  }

  if (!snapshot) {
    if (!error) return null
    return (
      <SettingsSection title="Codex Runtime" description="内部 dogfood Runtime 设置">
        <ErrorNotice message={error} />
      </SettingsSection>
    )
  }

  if (!shouldRenderCodexRuntimeSettings(snapshot)) return null

  const loginPending = pendingLoginId !== null
  const oauthBusy = loginStarting || loginPending || cancellingLogin
  const authBusy = oauthBusy || apiKeySubmitting || accountAction !== null
  const runtimeBusy = installing || cancellingInstall
  const apiKeyControlsDisabled = !snapshot.installed
    || runtimeBusy
    || oauthBusy
    || accountAction !== null
    || binding
    || apiKeySubmitting
  const canSubmitApiKeyLogin = canSubmitCodexRuntimeApiKeyLogin({
    installed: snapshot.installed,
    apiKey,
    runtimeBusy,
    oauthBusy,
    otherRequestBusy: accountAction !== null || binding || apiKeySubmitting,
  })
  const canBindSession = canAttemptCodexRuntimeSessionBinding(snapshot, currentSessionId)
  const currentSessionBound = boundSessionId !== null && boundSessionId === currentSessionId

  return (
    <SettingsSection
      title="Codex Runtime"
      description="内部 dogfood Runtime、认证与会话绑定"
    >
      <SettingsCard divided={false}>
        <div className="divide-y divide-border/50">
          <div className="space-y-3 px-4 py-3">
            <div className="flex flex-col items-stretch gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex min-w-0 items-center gap-3">
                <StatusIcon active={snapshot.installed}>
                  {snapshot.installed ? <PackageCheck /> : <PackageX />}
                </StatusIcon>
                <div className="min-w-0">
                  <div className="text-sm font-medium text-foreground">Runtime</div>
                  <div className="truncate text-xs text-muted-foreground">
                    {getRuntimeStatusLabel(snapshot)}
                  </div>
                </div>
              </div>
              <Button
                type="button"
                size="sm"
                onClick={() => void handleInstall()}
                disabled={!snapshot.installAvailable || runtimeBusy || authBusy}
                title={snapshot.installAvailable ? undefined : '未配置 Runtime 安装源'}
              >
                {installing ? <Loader2 className="animate-spin" /> : <Download />}
                {installing ? '安装中' : snapshot.installed ? '检查更新' : '安装 Runtime'}
              </Button>
            </div>

            {(installing || (installProgress && installProgress.stage !== 'complete')) && (
              <InstallProgress
                progress={installProgress}
                cancelling={cancellingInstall}
                onCancel={() => void handleCancelInstall()}
              />
            )}
          </div>

          <div className="flex flex-col items-stretch gap-3 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex min-w-0 items-center gap-3">
              <StatusIcon active={snapshot.loginStatus === 'signed-in'}>
                <UserRound />
              </StatusIcon>
              <div className="min-w-0">
                <div className="text-sm font-medium text-foreground">Codex 账户</div>
                <div className="truncate text-xs text-muted-foreground" aria-live="polite">
                  {loginPending ? '等待 ChatGPT 浏览器登录' : LOGIN_STATUS_LABEL[snapshot.loginStatus]}
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-end gap-2">
              {loginPending ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => void handleCancelLogin()}
                  disabled={cancellingLogin}
                >
                  {cancellingLogin ? <Loader2 className="animate-spin" /> : <X />}
                  {cancellingLogin ? '取消中' : '取消登录'}
                </Button>
              ) : snapshot.loginStatus !== 'signed-in' ? (
                <Button
                  type="button"
                  size="sm"
                  onClick={() => void handleStartLogin()}
                  disabled={!snapshot.installed || authBusy || runtimeBusy}
                >
                  {loginStarting ? <Loader2 className="animate-spin" /> : <LogIn />}
                  {loginStarting ? '启动中' : '使用 ChatGPT 登录'}
                </Button>
              ) : (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => void runAccountAction('logout')}
                  disabled={authBusy || runtimeBusy || binding}
                >
                  {accountAction === 'logout' ? <Loader2 className="animate-spin" /> : <LogOut />}
                  {accountAction === 'logout' ? '退出中' : '退出'}
                </Button>
              )}

              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                aria-label="刷新 ChatGPT 账户状态"
                title="刷新账户状态"
                onClick={() => void runAccountAction('refresh')}
                disabled={!snapshot.installed || authBusy || runtimeBusy}
              >
                <RefreshCw className={cn(accountAction === 'refresh' && 'animate-spin')} />
              </Button>
            </div>
          </div>

          <div className="flex flex-col items-stretch gap-3 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex min-w-0 items-center gap-3">
              <StatusIcon active={false}>
                <KeyRound />
              </StatusIcon>
              <div className="min-w-0">
                <div className="text-sm font-medium text-foreground">OpenAI API Key</div>
                <div className="text-xs text-muted-foreground">
                  与 ChatGPT OAuth 分开，Key 仅传给本机 Codex Runtime
                </div>
              </div>
            </div>

            <form
              className="flex min-w-0 flex-1 items-center gap-2 sm:max-w-md"
              onSubmit={(event) => {
                event.preventDefault()
                void handleApiKeyLogin()
              }}
            >
              <Input
                type="password"
                value={apiKey}
                onChange={event => setApiKey(event.target.value)}
                placeholder="输入 OpenAI API Key"
                aria-label="OpenAI API Key"
                autoComplete="off"
                spellCheck={false}
                disabled={apiKeyControlsDisabled}
                className="min-w-0"
              />
              <Button
                type="submit"
                size="sm"
                variant="outline"
                className="flex-shrink-0"
                disabled={!canSubmitApiKeyLogin}
              >
                {apiKeySubmitting ? <Loader2 className="animate-spin" /> : <KeyRound />}
                {apiKeySubmitting ? '登录中' : '使用 API Key'}
              </Button>
            </form>
          </div>

          {snapshot.loginStatus === 'signed-in' && (
            <div className="flex flex-col items-stretch gap-3 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex min-w-0 items-center gap-3">
                <StatusIcon active={currentSessionBound}>
                  {currentSessionBound ? <CheckCircle2 /> : <Link2 />}
                </StatusIcon>
                <div className="min-w-0">
                  <div className="text-sm font-medium text-foreground">会话绑定</div>
                  <div
                    className="truncate font-mono text-xs text-muted-foreground"
                    title={currentSessionId ?? undefined}
                  >
                    {currentSessionBound ? '已绑定 Codex Runtime' : currentSessionId ?? '未选择会话'}
                  </div>
                </div>
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => void handleBindSession()}
                disabled={!canBindSession || binding || currentSessionBound || runtimeBusy || authBusy}
              >
                {binding ? <Loader2 className="animate-spin" /> : <Link2 />}
                {binding ? '绑定中' : currentSessionBound ? '已绑定' : '绑定当前空会话'}
              </Button>
            </div>
          )}

          {mcpTarget && (
            <McpServerSection
              servers={mcpServers}
              loading={mcpStatusLoading}
              oauthAction={mcpOAuthAction}
              error={mcpError}
              onRefresh={() => void refreshMcpServers(mcpTarget)}
              onStartOAuth={server => void handleStartMcpOAuth(server)}
              onCancelOAuth={() => void handleCancelMcpOAuth()}
            />
          )}
        </div>
      </SettingsCard>

      {error && <ErrorNotice message={error} />}
    </SettingsSection>
  )
}

function McpServerSection({
  servers,
  loading,
  oauthAction,
  error,
  onRefresh,
  onStartOAuth,
  onCancelOAuth,
}: {
  servers: readonly CodexRuntimeMcpServerStatus[]
  loading: boolean
  oauthAction: McpOAuthAction | null
  error: string | null
  onRefresh: () => void
  onStartOAuth: (server: CodexRuntimeMcpServerStatus) => void
  onCancelOAuth: () => void
}): React.ReactElement {
  const connectedCount = servers.filter(server => server.connected).length

  return (
    <div className="space-y-2 px-4 py-3">
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <StatusIcon active={connectedCount > 0}>
            <Link2 />
          </StatusIcon>
          <div className="min-w-0">
            <div className="text-sm font-medium text-foreground">MCP 服务器</div>
            <div className="truncate text-xs text-muted-foreground" aria-live="polite">
              {loading && servers.length === 0
                ? '正在读取状态'
                : `${connectedCount} / ${servers.length} 已连接`}
            </div>
          </div>
        </div>
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          aria-label="刷新 MCP 服务器状态"
          title="刷新 MCP 服务器状态"
          onClick={onRefresh}
          disabled={loading || oauthAction !== null}
        >
          <RefreshCw className={cn(loading && 'animate-spin')} />
        </Button>
      </div>

      {error && (
        <div role="alert" className="flex items-center gap-2 text-xs text-destructive">
          <TriangleAlert className="h-3.5 w-3.5 flex-shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {!loading && servers.length === 0 ? (
        <div className="pl-10 text-xs text-muted-foreground">未发现 MCP 服务器</div>
      ) : servers.length > 0 ? (
        <div className="divide-y divide-border/40 pl-10">
          {servers.map((server) => {
            const activeAction = oauthAction?.serverName === server.name
              ? oauthAction
              : null
            const loginAvailable = canStartCodexRuntimeMcpOAuth(
              server,
              loading || oauthAction !== null,
            )

            return (
              <div
                key={server.name}
                className="flex min-w-0 flex-col gap-2 py-2 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0">
                  <div className="truncate font-mono text-xs font-medium text-foreground" title={server.name}>
                    {server.name}
                  </div>
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground">
                    <span className={cn(server.connected && 'text-emerald-600 dark:text-emerald-400')}>
                      {server.connected ? '已连接' : '未连接'}
                    </span>
                    <span>{server.toolNames.length} 个工具</span>
                    <span>{getCodexRuntimeMcpAuthStatusLabel(server.authStatus)}</span>
                  </div>
                </div>

                {server.authStatus === 'notLoggedIn' && (
                  activeAction ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="flex-shrink-0"
                      onClick={onCancelOAuth}
                      disabled={activeAction.phase === 'cancelling'}
                    >
                      <Loader2 className="animate-spin" />
                      {activeAction.phase === 'starting'
                        ? '取消启动'
                        : activeAction.phase === 'cancelling'
                          ? '取消中'
                          : '取消登录'}
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="flex-shrink-0"
                      onClick={() => onStartOAuth(server)}
                      disabled={!loginAvailable}
                    >
                      <LogIn />
                      登录
                    </Button>
                  )
                )}
              </div>
            )
          })}
        </div>
      ) : null}
    </div>
  )
}

function InstallProgress({
  progress,
  cancelling,
  onCancel,
}: {
  progress: CodexRuntimeInstallProgressPayload | null
  cancelling: boolean
  onCancel: () => void
}): React.ReactElement {
  const percent = getCodexRuntimeInstallProgressPercent(progress)
  const stageLabel = progress ? INSTALL_STAGE_LABEL[progress.stage] : '准备安装'
  const byteLabel = progress
    && typeof progress.downloadedBytes === 'number'
    && typeof progress.totalBytes === 'number'
    ? `${formatCodexRuntimeByteCount(progress.downloadedBytes)} / ${formatCodexRuntimeByteCount(progress.totalBytes)}`
    : null
  const attemptLabel = progress?.attempt && progress.attempts && progress.attempts > 1
    ? `第 ${progress.attempt}/${progress.attempts} 次`
    : null
  const canCancel = progress?.stage === 'downloading'

  return (
    <div className="space-y-1.5">
      <div className="flex min-w-0 items-center justify-between gap-3 text-[11px] text-muted-foreground">
        <div className="min-w-0 truncate" aria-live="polite">
          {[stageLabel, percent === null ? null : `${percent}%`, byteLabel, attemptLabel]
            .filter(Boolean)
            .join(' · ')}
        </div>
        {canCancel && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-6 flex-shrink-0 px-2"
            onClick={onCancel}
            disabled={cancelling}
          >
            {cancelling ? <Loader2 className="animate-spin" /> : <X />}
            {cancelling ? '取消中' : '取消下载'}
          </Button>
        )}
      </div>
      <div
        role="progressbar"
        aria-label={stageLabel}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent ?? undefined}
        className="h-1.5 w-full overflow-hidden rounded-full bg-foreground/[0.08]"
      >
        <div
          className={cn(
            'h-full rounded-full bg-primary transition-[width] duration-200',
            percent === null && 'w-1/3 animate-pulse',
          )}
          style={percent === null ? undefined : { width: `${percent}%` }}
        />
      </div>
    </div>
  )
}

function StatusIcon({
  active,
  children,
}: {
  active: boolean
  children: React.ReactNode
}): React.ReactElement {
  return (
    <span
      className={cn(
        'flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground [&_svg]:h-3.5 [&_svg]:w-3.5',
        active && 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400',
      )}
    >
      {children}
    </span>
  )
}

function ErrorNotice({ message }: { message: string }): React.ReactElement {
  return (
    <div
      role="alert"
      className="flex items-start gap-2 rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive"
    >
      <TriangleAlert className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" />
      <span className="min-w-0 break-words">{message}</span>
    </div>
  )
}

function getRuntimeStatusLabel(snapshot: CodexRuntimeSetupSnapshot): string {
  if (!snapshot.installed) {
    return snapshot.installAvailable ? '未安装' : '未安装 · 安装源不可用'
  }

  const version = snapshot.runtimeVersion
    ? snapshot.runtimeVersion.startsWith('v') ? snapshot.runtimeVersion : `v${snapshot.runtimeVersion}`
    : '版本未知'
  return snapshot.protocolVersion
    ? `${version} · Protocol ${snapshot.protocolVersion}`
    : version
}

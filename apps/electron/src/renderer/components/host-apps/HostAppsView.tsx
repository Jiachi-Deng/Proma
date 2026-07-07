import * as React from 'react'
import { toast } from 'sonner'
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  ExternalLink,
  Loader2,
  Monitor,
  Play,
  RefreshCw,
  Square,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import type { HostAppActionResult, HostAppErrorInfo, HostAppId, HostAppState, HostAppStatus } from '@proma/shared'

const STATUS_LABEL: Record<HostAppStatus, string> = {
  missing: '缺失',
  discovered: '已发现',
  registered: '已注册',
  stopped: '已停止',
  starting: '启动中',
  running: '运行中',
  active: '当前',
  stopping: '停止中',
  error: '错误',
}

const STATUS_CLASS: Record<HostAppStatus, string> = {
  missing: 'bg-zinc-500/10 text-zinc-500',
  discovered: 'bg-zinc-500/10 text-zinc-500',
  registered: 'bg-zinc-500/10 text-zinc-500',
  stopped: 'bg-zinc-500/10 text-zinc-500',
  starting: 'bg-blue-500/10 text-blue-600 dark:text-blue-400',
  running: 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400',
  active: 'bg-primary/10 text-primary',
  stopping: 'bg-amber-500/10 text-amber-600 dark:text-amber-400',
  error: 'bg-red-500/10 text-red-600 dark:text-red-400',
}

const BUSY_STATUSES = new Set<HostAppStatus>(['starting', 'stopping'])

type ElectronApiWithHostAppInstaller = typeof window.electronAPI & {
  installHostApp?: (id: HostAppId) => Promise<HostAppActionResult>
}

export function HostAppsView(): React.ReactElement {
  const [apps, setApps] = React.useState<HostAppState[]>([])
  const [selectedId, setSelectedId] = React.useState<HostAppId>('proma')
  const [loading, setLoading] = React.useState(true)
  const [busyId, setBusyId] = React.useState<HostAppId | null>(null)
  const [error, setError] = React.useState<string | null>(null)

  const refresh = React.useCallback(async () => {
    try {
      const result = await window.electronAPI.listHostApps()
      setApps(result.apps)
      setError(null)
      if (!result.apps.some((app) => app.id === selectedId)) {
        setSelectedId(result.apps[0]?.id ?? 'proma')
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      setError(message)
    } finally {
      setLoading(false)
    }
  }, [selectedId])

  React.useEffect(() => {
    void refresh()
  }, [refresh])

  React.useEffect(() => {
    const id = window.setInterval(() => {
      void refresh()
    }, 3000)
    return () => window.clearInterval(id)
  }, [refresh])

  const selectedApp = apps.find((app) => app.id === selectedId) ?? apps[0] ?? null
  const selectedUrl = selectedApp ? getHostAppUrl(selectedApp) : null

  const handleStart = React.useCallback(async (appId: HostAppId) => {
    setBusyId(appId)
    try {
      const result = await window.electronAPI.startHostApp({ id: appId })
      if (!result.ok) {
        toast.error(result.error?.message ?? '启动失败')
      } else {
        toast.success('已启动')
      }
      if (result.app) {
        setApps((prev) => upsertHostApp(prev, result.app!))
        setSelectedId(result.app.id)
      }
      await refresh()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '启动失败')
    } finally {
      setBusyId(null)
    }
  }, [refresh])

  const handleStop = React.useCallback(async (appId: HostAppId) => {
    setBusyId(appId)
    try {
      const result = await window.electronAPI.stopHostApp({ id: appId })
      if (!result.ok) {
        toast.error(result.error?.message ?? '停止失败')
      } else {
        toast.success('已停止')
      }
      if (result.app) setApps((prev) => upsertHostApp(prev, result.app!))
      await refresh()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '停止失败')
    } finally {
      setBusyId(null)
    }
  }, [refresh])

  const handleInstall = React.useCallback(async (appId: HostAppId) => {
    const installHostApp = getInstallHostAppApi()
    if (!installHostApp) {
      const errorInfo: HostAppErrorInfo = {
        code: 'HOST_APP_INSTALL_API_MISSING',
        message: '安装接口尚未接入',
        details: '需要 main/preload 暴露 window.electronAPI.installHostApp(id)。',
      }
      toast.error(errorInfo.message, { description: errorInfo.details })
      setApps((prev) => setHostAppError(prev, appId, errorInfo))
      return
    }

    setBusyId(appId)
    try {
      const result = await installHostApp(appId)
      if (!result.ok) {
        const errorInfo = result.error ?? {
          code: 'HOST_APP_INSTALL_FAILED',
          message: '安装失败',
        }
        toast.error(errorInfo.message, { description: errorInfo.details })
        if (result.app) {
          setApps((prev) => upsertHostApp(prev, result.app!))
        } else {
          setApps((prev) => setHostAppError(prev, appId, errorInfo))
        }
        return
      }

      if (result.app) {
        setApps((prev) => upsertHostApp(prev, result.app!))
        setSelectedId(result.app.id)
      } else {
        await refresh()
      }
      toast.success('已安装')
    } catch (err) {
      const errorInfo = toHostAppError('HOST_APP_INSTALL_FAILED', '安装失败', err)
      toast.error(errorInfo.message, { description: errorInfo.details })
      setApps((prev) => setHostAppError(prev, appId, errorInfo))
    } finally {
      setBusyId(null)
    }
  }, [refresh])

  const handleOpenExternal = React.useCallback((url: string) => {
    void window.electronAPI.openExternal(url)
  }, [])

  return (
    <div className="h-full min-h-0 flex flex-col overflow-hidden">
      <div className="titlebar-drag-region flex items-center justify-between max-w-6xl w-full mx-auto px-8 pt-8 pb-5 flex-shrink-0">
        <div>
          <h1 className="text-2xl font-semibold text-foreground">工作区模块</h1>
          <div className="mt-1 text-[13px] text-foreground/45">
            Proma · OpenDesign · OpenScience
          </div>
        </div>
        <button
          type="button"
          onClick={() => void refresh()}
          className="titlebar-no-drag flex items-center gap-1.5 px-3 py-1.5 rounded-md text-[13px] font-medium bg-foreground/[0.06] text-foreground/70 hover:bg-foreground/[0.10] transition-colors"
        >
          <RefreshCw size={14} className={loading ? 'animate-spin' : undefined} />
          <span>刷新</span>
        </button>
      </div>

      <div className="flex-1 min-h-0 overflow-hidden">
        {loading && apps.length === 0 ? (
          <div className="h-full flex items-center justify-center text-foreground/45">
            <Loader2 size={18} className="mr-2 animate-spin" />
            <span>加载中</span>
          </div>
        ) : error ? (
          <div className="h-full flex items-center justify-center">
            <div className="max-w-md rounded-lg border border-red-500/20 bg-red-500/5 px-4 py-3 text-sm text-red-600 dark:text-red-400">
              {error}
            </div>
          </div>
        ) : (
          <div className="h-full max-w-6xl w-full mx-auto px-8 pb-8 grid grid-cols-[300px_minmax(0,1fr)] gap-4">
            <div className="min-h-0 overflow-y-auto pr-1">
              <div className="flex flex-col gap-2">
                {apps.map((app) => (
                  <HostAppCard
                    key={app.id}
                    app={app}
                    active={app.id === selectedApp?.id}
                    busy={busyId === app.id || BUSY_STATUSES.has(app.status)}
                    onSelect={() => setSelectedId(app.id)}
                    onStart={() => void handleStart(app.id)}
                    onStop={() => void handleStop(app.id)}
                    onInstall={() => void handleInstall(app.id)}
                  />
                ))}
              </div>
            </div>

            <div className="min-w-0 min-h-0 rounded-lg border border-border/50 bg-content-area overflow-hidden">
              {selectedApp ? (
                <HostAppPreview
                  app={selectedApp}
                  url={selectedUrl}
                  onStart={() => void handleStart(selectedApp.id)}
                  onInstall={() => void handleInstall(selectedApp.id)}
                  onOpenExternal={selectedUrl ? () => handleOpenExternal(selectedUrl) : undefined}
                  busy={busyId === selectedApp.id || BUSY_STATUSES.has(selectedApp.status)}
                />
              ) : (
                <div className="h-full flex items-center justify-center text-sm text-foreground/45">
                  暂无模块
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

function HostAppCard({
  app,
  active,
  busy,
  onSelect,
  onStart,
  onStop,
  onInstall,
}: {
  app: HostAppState
  active: boolean
  busy: boolean
  onSelect: () => void
  onStart: () => void
  onStop: () => void
  onInstall: () => void
}): React.ReactElement {
  const url = getHostAppUrl(app)
  const canStart = app.manifest?.kind !== 'host' && app.status !== 'missing' && app.installation?.state !== 'not-installed'
  const canInstall = canInstallHostApp(app)
  const running = app.status === 'running' || app.status === 'active'
  const installLabel = getInstallLabel(app)

  return (
    <div
      role="button"
      aria-label={`${app.manifest?.name ?? app.id} 模块`}
      aria-pressed={active}
      data-host-app-card={app.id}
      tabIndex={0}
      onClick={onSelect}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          onSelect()
        }
      }}
      className={cn(
        'titlebar-no-drag rounded-lg border p-3 text-left transition-colors cursor-pointer',
        active
          ? 'border-primary/40 bg-primary/[0.06]'
          : 'border-border/50 bg-content-area hover:bg-foreground/[0.04]',
      )}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <Monitor size={15} className="text-foreground/45" />
            <div className="truncate text-sm font-medium text-foreground">
              {app.manifest?.name ?? app.id}
            </div>
          </div>
          <div className="mt-1 truncate text-[12px] text-foreground/45">
            {url ?? installLabel ?? app.manifest?.adapter.profile ?? app.id}
          </div>
        </div>
        <StatusBadge status={app.status} />
      </div>

      {app.lastError && (
        <div className="mt-2 flex items-start gap-1.5 text-[12px] text-red-600 dark:text-red-400">
          <AlertTriangle size={13} className="mt-0.5 flex-shrink-0" />
          <span className="line-clamp-2">{app.lastError.message}</span>
        </div>
      )}

      <div className="mt-3 flex items-center gap-2">
        {running ? (
          <button
            type="button"
            disabled={!canStart || busy}
            onClick={(event) => {
              event.stopPropagation()
              onStop()
            }}
            className="flex h-8 items-center gap-1.5 rounded-md px-2.5 text-[12px] font-medium bg-foreground/[0.06] text-foreground/70 hover:bg-foreground/[0.10] disabled:opacity-45"
          >
            {busy ? <Loader2 size={13} className="animate-spin" /> : <Square size={13} />}
            <span>停止</span>
          </button>
        ) : canInstall ? (
          <button
            type="button"
            disabled={busy}
            onClick={(event) => {
              event.stopPropagation()
              onInstall()
            }}
            className="flex h-8 items-center gap-1.5 rounded-md bg-primary px-2.5 text-[12px] font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-45"
          >
            {busy ? <Loader2 size={13} className="animate-spin" /> : <Download size={13} />}
            <span>{busy ? '安装中' : '安装'}</span>
          </button>
        ) : (
          <button
            type="button"
            disabled={!canStart || busy}
            onClick={(event) => {
              event.stopPropagation()
              onStart()
            }}
            className="flex h-8 items-center gap-1.5 rounded-md px-2.5 text-[12px] font-medium bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-45"
          >
            {busy ? <Loader2 size={13} className="animate-spin" /> : <Play size={13} />}
            <span>启动</span>
          </button>
        )}
      </div>
    </div>
  )
}

function HostAppPreview({
  app,
  url,
  busy,
  onStart,
  onInstall,
  onOpenExternal,
}: {
  app: HostAppState
  url: string | null
  busy: boolean
  onStart: () => void
  onInstall: () => void
  onOpenExternal?: () => void
}): React.ReactElement {
  const running = app.status === 'running' || app.status === 'active'
  const isNativeHost = app.manifest?.kind === 'host'
  const errorDetails = app.lastError?.details ?? app.installation?.message
  const notInstalled = app.installation?.state === 'not-installed'
  const canInstall = canInstallHostApp(app)

  if (isNativeHost) {
    return (
      <div className="h-full flex items-center justify-center">
        <div className="max-w-sm text-center">
          <CheckCircle2 size={30} className="mx-auto text-primary" />
          <div className="mt-3 text-sm font-medium text-foreground">Proma 原生工作区</div>
          <div className="mt-1 text-[13px] text-foreground/45">当前窗口已在运行</div>
        </div>
      </div>
    )
  }

  if (!running || !url) {
    return (
      <div className="h-full flex items-center justify-center">
        <div className="max-w-sm text-center">
          <Monitor size={30} className="mx-auto text-foreground/35" />
          <div className="mt-3 text-sm font-medium text-foreground">{app.manifest?.name ?? app.id}</div>
          <div className="mt-1 text-[13px] text-foreground/45">
            {app.lastError?.message ?? STATUS_LABEL[app.status]}
          </div>
          {errorDetails && (
            <div className="mt-2 max-w-sm whitespace-pre-line text-[12px] leading-5 text-foreground/40">
              {errorDetails}
            </div>
          )}
          <button
            type="button"
            disabled={busy || (!canInstall && (app.status === 'missing' || notInstalled))}
            onClick={canInstall ? onInstall : onStart}
            className="mt-4 inline-flex h-9 items-center gap-1.5 rounded-md bg-primary px-3 text-[13px] font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-45"
          >
            {busy ? (
              <Loader2 size={14} className="animate-spin" />
            ) : canInstall ? (
              <Download size={14} />
            ) : (
              <Play size={14} />
            )}
            <span>{canInstall ? (busy ? '安装中' : '安装') : notInstalled ? '等待安装' : '启动'}</span>
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className="h-full min-h-0 flex flex-col">
      <div className="flex h-11 flex-shrink-0 items-center justify-between border-b border-border/50 px-3">
        <div className="min-w-0 flex items-center gap-2">
          <StatusBadge status={app.status} />
          <span className="truncate text-[13px] text-foreground/60">{url}</span>
        </div>
        {onOpenExternal && (
          <button
            type="button"
            onClick={onOpenExternal}
            className="flex h-8 items-center gap-1.5 rounded-md px-2 text-[12px] font-medium text-foreground/55 hover:bg-foreground/[0.06] hover:text-foreground"
          >
            <ExternalLink size={13} />
            <span>打开</span>
          </button>
        )}
      </div>
      <iframe
        key={url}
        src={url}
        title={app.manifest?.name ?? app.id}
        sandbox="allow-forms allow-same-origin allow-scripts"
        referrerPolicy="no-referrer"
        className="h-full w-full flex-1 border-0 bg-background"
      />
    </div>
  )
}

function StatusBadge({ status }: { status: HostAppStatus }): React.ReactElement {
  return (
    <span className={cn('inline-flex h-6 flex-shrink-0 items-center rounded-full px-2 text-[11px] font-medium', STATUS_CLASS[status])}>
      {STATUS_LABEL[status]}
    </span>
  )
}

function getHostAppUrl(app: HostAppState): string | null {
  const runtimeUrl = app.runtime?.webUrl ?? app.runtime?.url
  if (runtimeUrl) return runtimeUrl

  const template = app.manifest?.ui.urlTemplate
  const port = app.runtime?.port
  if (!template || port == null) return null
  return template.replaceAll('${port}', String(port))
}

function getInstallLabel(app: HostAppState): string | null {
  const installation = app.installation
  if (!installation) return null

  if (installation.state === 'available') {
    if (installation.source === 'bundled-source') return '本地源码已就绪'
    if (installation.source === 'downloadable') return '已安装'
    return '外部模块已连接'
  }

  if (installation.state === 'not-installed') return '未安装'
  return '安装状态异常'
}

function canInstallHostApp(app: HostAppState): boolean {
  return (
    app.installation?.state === 'not-installed' &&
    app.installation.source === 'downloadable' &&
    (app.installation.action == null || app.installation.action === 'download')
  )
}

function getInstallHostAppApi(): ((id: HostAppId) => Promise<HostAppActionResult>) | null {
  const electronAPI = window.electronAPI as ElectronApiWithHostAppInstaller
  return typeof electronAPI.installHostApp === 'function' ? electronAPI.installHostApp.bind(electronAPI) : null
}

function setHostAppError(apps: HostAppState[], appId: HostAppId, error: HostAppErrorInfo): HostAppState[] {
  return apps.map((app) => (app.id === appId ? { ...app, status: 'error', lastError: error } : app))
}

function toHostAppError(code: string, fallbackMessage: string, error: unknown): HostAppErrorInfo {
  if (error instanceof Error) {
    return {
      code,
      message: error.message || fallbackMessage,
    }
  }
  if (typeof error === 'string') {
    return {
      code,
      message: error,
    }
  }
  return {
    code,
    message: fallbackMessage,
  }
}

function upsertHostApp(apps: HostAppState[], app: HostAppState): HostAppState[] {
  const exists = apps.some((item) => item.id === app.id)
  if (!exists) return [...apps, app]
  return apps.map((item) => (item.id === app.id ? app : item))
}

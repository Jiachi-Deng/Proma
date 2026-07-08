import * as React from 'react'
import { useAtom, useSetAtom } from 'jotai'
import { toast } from 'sonner'
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  ExternalLink,
  LayoutGrid,
  Loader2,
  Monitor,
  Play,
  RefreshCw,
  Square,
  X,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import { hostAppStageAppIdAtom } from '@/atoms/host-apps-atoms'
import { sidebarCollapsedAtom } from '@/atoms/tab-atoms'
import type {
  HostAppActionResult,
  HostAppErrorInfo,
  HostAppId,
  HostAppInstallProgressPayload,
  HostAppReleaseChannel,
  HostAppState,
  HostAppStatus,
} from '@proma/shared'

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

const INSTALL_STAGE_LABEL: Record<string, string> = {
  downloading: '下载中',
  verifying: '校验中',
  extracting: '解压中',
  installing: '安装中',
  complete: '安装完成',
}

export const HOST_APP_IFRAME_SANDBOX = 'allow-forms allow-same-origin allow-scripts'
export const HOST_APP_IFRAME_REFERRER_POLICY = 'no-referrer'

type ElectronApiWithHostAppInstaller = typeof window.electronAPI & {
  installHostApp?: (id: HostAppId) => Promise<HostAppActionResult>
  updateHostApp?: (id: HostAppId) => Promise<HostAppActionResult>
  rollbackHostApp?: (id: HostAppId) => Promise<HostAppActionResult>
  cancelHostAppInstall?: (id: HostAppId) => Promise<boolean>
  onHostAppInstallProgress?: (callback: (payload: HostAppInstallProgressPayload) => void) => () => void
  onHostAppCatalogUpdated?: (callback: (event: HostAppCatalogUpdatedPayload) => void) => () => void
}

type HostAppPackageOperation = 'install' | 'update'

type HostAppCatalogUpdatedPayload = {
  refreshedAt: string
  apps?: HostAppState[]
}

export function HostAppsView(): React.ReactElement {
  const [apps, setApps] = React.useState<HostAppState[]>([])
  const [selectedId, setSelectedId] = React.useState<HostAppId>('proma')
  const [stageAppId, setStageAppId] = useAtom(hostAppStageAppIdAtom)
  const [loading, setLoading] = React.useState(true)
  const [busyId, setBusyId] = React.useState<HostAppId | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const setSidebarCollapsed = useSetAtom(sidebarCollapsedAtom)
  const [installProgress, setInstallProgress] = React.useState<
    Partial<Record<HostAppId, HostAppInstallProgressPayload>>
  >({})
  const [cancellingInstallIds, setCancellingInstallIds] = React.useState<
    Partial<Record<HostAppId, boolean>>
  >({})
  const cancelledInstallIdsRef = React.useRef(new Set<HostAppId>())

  const applyHostApps = React.useCallback((nextApps: HostAppState[]) => {
    setApps(nextApps)
    setSelectedId((currentSelectedId) => (
      nextApps.some((app) => app.id === currentSelectedId)
        ? currentSelectedId
        : nextApps[0]?.id ?? 'proma'
    ))
  }, [])

  const refresh = React.useCallback(async () => {
    try {
      const result = await window.electronAPI.listHostApps()
      applyHostApps(result.apps)
      setError(null)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      setError(message)
    } finally {
      setLoading(false)
    }
  }, [applyHostApps])

  React.useEffect(() => {
    void refresh()
  }, [refresh])

  React.useEffect(() => {
    const id = window.setInterval(() => {
      void refresh()
    }, 3000)
    return () => window.clearInterval(id)
  }, [refresh])

  React.useEffect(() => {
    const onHostAppInstallProgress = getHostAppInstallProgressApi()
    if (!onHostAppInstallProgress) return undefined

    return onHostAppInstallProgress((payload) => {
      setInstallProgress((prev) => ({
        ...prev,
        [payload.id]: payload,
      }))
      if (payload.stage === 'complete') {
        window.setTimeout(() => {
          setInstallProgress((prev) => (
            prev[payload.id]?.stage === 'complete'
              ? removeHostAppInstallProgress(prev, payload.id)
              : prev
          ))
        }, 1500)
      }
    })
  }, [])

  React.useEffect(() => {
    const onHostAppCatalogUpdated = getHostAppCatalogUpdatedApi()
    if (!onHostAppCatalogUpdated) return undefined

    return onHostAppCatalogUpdated((event) => {
      if (event.apps) {
        applyHostApps(event.apps)
        setError(null)
        setLoading(false)
        return
      }

      void refresh()
    })
  }, [applyHostApps, refresh])

  const selectedApp = apps.find((app) => app.id === selectedId) ?? apps[0] ?? null
  const selectedUrl = selectedApp ? getHostAppUrl(selectedApp) : null
  const selectedInstallProgress = selectedApp ? installProgress[selectedApp.id] ?? null : null
  const stageApp = selectedApp && selectedApp.id === stageAppId && canShowHostAppStage(selectedApp, selectedUrl)
    ? selectedApp
    : null
  const stageUrl = stageApp ? selectedUrl : null
  const activeStageAppId = stageApp?.id ?? null

  React.useEffect(() => {
    if (!activeStageAppId) return
    setSidebarCollapsed(true)
  }, [setSidebarCollapsed, activeStageAppId])

  React.useEffect(() => {
    if (!stageAppId) return
    const app = apps.find((item) => item.id === stageAppId)
    if (!app || !canShowHostAppStage(app, getHostAppUrl(app))) {
      if (!app || !canBecomeHostAppStage(app)) {
        setStageAppId(null)
      }
    }
  }, [apps, stageAppId])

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
        if (result.app.manifest?.kind !== 'host') {
          setStageAppId(result.app.id)
        }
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
      setStageAppId((current) => (current === appId ? null : current))
      await refresh()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '停止失败')
    } finally {
      setBusyId(null)
    }
  }, [refresh])

  const handlePackageOperation = React.useCallback(async (appId: HostAppId, operation: HostAppPackageOperation) => {
    const hostAppApi = operation === 'install' ? getInstallHostAppApi() : getUpdateHostAppApi()
    const actionLabel = operation === 'install' ? '安装' : '更新'
    if (!hostAppApi) {
      const errorInfo: HostAppErrorInfo = {
        code: operation === 'install' ? 'HOST_APP_INSTALL_API_MISSING' : 'HOST_APP_UPDATE_API_MISSING',
        message: `${actionLabel}接口尚未接入`,
        details: operation === 'install'
          ? '需要 main/preload 暴露 window.electronAPI.installHostApp(id)。'
          : '需要 main/preload 暴露 window.electronAPI.updateHostApp(id)。',
      }
      toast.error(errorInfo.message, { description: errorInfo.details })
      setApps((prev) => setHostAppError(prev, appId, errorInfo))
      return
    }

    cancelledInstallIdsRef.current.delete(appId)
    setBusyId(appId)
    setInstallProgress((prev) => ({
      ...prev,
      [appId]: { id: appId, stage: 'installing', message: `准备${actionLabel}` },
    }))
    try {
      const result = await hostAppApi(appId)
      if (!result.ok) {
        if (isCancelledHostAppInstall(appId, result.error?.message, cancelledInstallIdsRef.current)) {
          await refresh()
          return
        }
        const errorInfo = result.error ?? {
          code: operation === 'install' ? 'HOST_APP_INSTALL_FAILED' : 'HOST_APP_UPDATE_FAILED',
          message: `${actionLabel}失败`,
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
        setStageAppId(null)
      } else {
        await refresh()
      }
      toast.success(operation === 'install' ? '已安装' : '已更新')
    } catch (err) {
      if (isCancelledHostAppInstall(appId, err, cancelledInstallIdsRef.current)) {
        await refresh()
        return
      }
      const errorInfo = toHostAppError(
        operation === 'install' ? 'HOST_APP_INSTALL_FAILED' : 'HOST_APP_UPDATE_FAILED',
        `${actionLabel}失败`,
        err,
      )
      toast.error(errorInfo.message, { description: errorInfo.details })
      setApps((prev) => setHostAppError(prev, appId, errorInfo))
    } finally {
      setBusyId(null)
      cancelledInstallIdsRef.current.delete(appId)
      setInstallProgress((prev) => removeHostAppInstallProgress(prev, appId))
    }
  }, [refresh])

  const handleInstall = React.useCallback(async (appId: HostAppId) => {
    await handlePackageOperation(appId, 'install')
  }, [handlePackageOperation])

  const handleUpdate = React.useCallback(async (appId: HostAppId) => {
    await handlePackageOperation(appId, 'update')
  }, [handlePackageOperation])

  const handleRollback = React.useCallback(async (appId: HostAppId) => {
    const rollbackHostApp = getRollbackHostAppApi()
    if (!rollbackHostApp) {
      const errorInfo: HostAppErrorInfo = {
        code: 'HOST_APP_ROLLBACK_API_MISSING',
        message: '回滚接口尚未接入',
        details: '需要 main/preload 暴露 window.electronAPI.rollbackHostApp(id)。',
      }
      toast.error(errorInfo.message, { description: errorInfo.details })
      setApps((prev) => setHostAppError(prev, appId, errorInfo))
      return
    }

    setBusyId(appId)
    try {
      const result = await rollbackHostApp(appId)
      if (!result.ok) {
        const errorInfo = result.error ?? {
          code: 'HOST_APP_ROLLBACK_FAILED',
          message: '回滚失败',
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
        setStageAppId(null)
      } else {
        await refresh()
      }
      toast.success('已回滚')
    } catch (err) {
      const errorInfo = toHostAppError('HOST_APP_ROLLBACK_FAILED', '回滚失败', err)
      toast.error(errorInfo.message, { description: errorInfo.details })
      setApps((prev) => setHostAppError(prev, appId, errorInfo))
    } finally {
      setBusyId(null)
      await refresh()
    }
  }, [refresh, setStageAppId])

  const handleCancelInstall = React.useCallback(async (appId: HostAppId) => {
    const cancelHostAppInstall = getCancelHostAppInstallApi()
    if (!cancelHostAppInstall) {
      toast.error('取消安装接口尚未接入')
      return
    }

    setCancellingInstallIds((prev) => ({ ...prev, [appId]: true }))
    try {
      const ok = await cancelHostAppInstall(appId)
      if (!ok) {
        toast.error('取消安装失败')
        return
      }

      cancelledInstallIdsRef.current.add(appId)
      toast.success('已取消安装')
      setBusyId((current) => (current === appId ? null : current))
      setInstallProgress((prev) => removeHostAppInstallProgress(prev, appId))
      await refresh()
    } catch (err) {
      toast.error('取消安装失败', { description: err instanceof Error ? err.message : String(err) })
    } finally {
      setCancellingInstallIds((prev) => {
        const next = { ...prev }
        delete next[appId]
        return next
      })
    }
  }, [refresh])

  const handleOpenExternal = React.useCallback((url: string) => {
    void window.electronAPI.openExternal(url)
  }, [])

  const handleSelectApp = React.useCallback((app: HostAppState) => {
    const url = getHostAppUrl(app)
    setSelectedId(app.id)
    setStageAppId(canShowHostAppStage(app, url) ? app.id : null)
  }, [])

  const handleReturnToCatalog = React.useCallback(() => {
    setStageAppId(null)
  }, [])

  if (stageApp && stageUrl) {
    return (
      <HostAppStage
        app={stageApp}
        url={stageUrl}
        busy={
          busyId === stageApp.id ||
          BUSY_STATUSES.has(stageApp.status) ||
          isHostAppInstallInProgress(selectedInstallProgress)
        }
        onReturnToCatalog={handleReturnToCatalog}
        onStop={() => void handleStop(stageApp.id)}
        onOpenExternal={() => handleOpenExternal(stageUrl)}
      />
    )
  }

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
                {apps.map((app) => {
                  const appInstallProgress = installProgress[app.id] ?? null
                  return (
                    <HostAppCard
                      key={app.id}
                      app={app}
                      active={app.id === selectedApp?.id}
                      busy={
                        busyId === app.id ||
                        BUSY_STATUSES.has(app.status) ||
                        isHostAppInstallInProgress(appInstallProgress)
                      }
                      installProgress={appInstallProgress}
                      cancellingInstall={cancellingInstallIds[app.id] === true}
                      onSelect={() => handleSelectApp(app)}
                      onStart={() => void handleStart(app.id)}
                      onStop={() => void handleStop(app.id)}
                      onInstall={() => void handleInstall(app.id)}
                      onUpdate={() => void handleUpdate(app.id)}
                      onRollback={() => void handleRollback(app.id)}
                      onCancelInstall={() => void handleCancelInstall(app.id)}
                    />
                  )
                })}
              </div>
            </div>

            <div className="min-w-0 min-h-0 rounded-lg border border-border/50 bg-content-area overflow-hidden">
              {selectedApp ? (
                <HostAppPreview
                  app={selectedApp}
                  url={selectedUrl}
                  onStart={() => void handleStart(selectedApp.id)}
                  onInstall={() => void handleInstall(selectedApp.id)}
                  onUpdate={() => void handleUpdate(selectedApp.id)}
                  onRollback={() => void handleRollback(selectedApp.id)}
                  onCancelInstall={() => void handleCancelInstall(selectedApp.id)}
                  onOpenExternal={selectedUrl ? () => handleOpenExternal(selectedUrl) : undefined}
                  busy={
                    busyId === selectedApp.id ||
                    BUSY_STATUSES.has(selectedApp.status) ||
                    isHostAppInstallInProgress(selectedInstallProgress)
                  }
                  installProgress={selectedInstallProgress}
                  cancellingInstall={cancellingInstallIds[selectedApp.id] === true}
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

function HostAppStage({
  app,
  url,
  busy,
  onReturnToCatalog,
  onStop,
  onOpenExternal,
}: {
  app: HostAppState
  url: string
  busy: boolean
  onReturnToCatalog: () => void
  onStop: () => void
  onOpenExternal: () => void
}): React.ReactElement {
  return (
    <div
      data-host-app-stage={app.id}
      className="relative h-full min-h-0 w-full overflow-hidden bg-background titlebar-no-drag"
    >
      <iframe
        key={url}
        src={url}
        title={app.manifest?.name ?? app.id}
        sandbox={HOST_APP_IFRAME_SANDBOX}
        referrerPolicy={HOST_APP_IFRAME_REFERRER_POLICY}
        className="absolute inset-0 h-full w-full border-0 bg-background"
      />
      <div className="pointer-events-none absolute right-3 top-3 z-10 flex items-center gap-1.5 opacity-25 transition-opacity duration-150 hover:opacity-100 focus-within:opacity-100">
        <button
          type="button"
          data-host-app-action="catalog"
          aria-label="返回模块列表"
          title="返回模块列表"
          onClick={onReturnToCatalog}
          className="pointer-events-auto flex size-8 items-center justify-center rounded-md border border-border/70 bg-background/85 text-foreground/65 shadow-sm backdrop-blur hover:bg-background hover:text-foreground"
        >
          <LayoutGrid size={14} />
        </button>
        <button
          type="button"
          data-host-app-action="open"
          aria-label="在浏览器打开"
          title="在浏览器打开"
          onClick={onOpenExternal}
          className="pointer-events-auto flex size-8 items-center justify-center rounded-md border border-border/70 bg-background/85 text-foreground/65 shadow-sm backdrop-blur hover:bg-background hover:text-foreground"
        >
          <ExternalLink size={14} />
        </button>
        <button
          type="button"
          data-host-app-action="stop"
          aria-label="停止模块"
          title="停止模块"
          disabled={busy}
          onClick={onStop}
          className="pointer-events-auto flex size-8 items-center justify-center rounded-md border border-border/70 bg-background/85 text-foreground/65 shadow-sm backdrop-blur hover:bg-background hover:text-foreground disabled:opacity-45"
        >
          {busy ? <Loader2 size={14} className="animate-spin" /> : <Square size={14} />}
        </button>
      </div>
    </div>
  )
}

function HostAppCard({
  app,
  active,
  busy,
  installProgress,
  cancellingInstall,
  onSelect,
  onStart,
  onStop,
  onInstall,
  onUpdate,
  onRollback,
  onCancelInstall,
}: {
  app: HostAppState
  active: boolean
  busy: boolean
  installProgress: HostAppInstallProgressPayload | null
  cancellingInstall: boolean
  onSelect: () => void
  onStart: () => void
  onStop: () => void
  onInstall: () => void
  onUpdate: () => void
  onRollback: () => void
  onCancelInstall: () => void
}): React.ReactElement {
  const url = getHostAppUrl(app)
  const canStart = app.manifest?.kind !== 'host' && app.status !== 'missing' && app.installation?.state !== 'not-installed'
  const canInstall = canInstallHostApp(app)
  const canUpdate = canUpdateHostApp(app)
  const canRollback = canRollbackHostApp(app)
  const updateLabel = getHostAppUpdateActionLabel(app, busy)
  const running = app.status === 'running' || app.status === 'active'
  const installLabel = getInstallLabel(app)
  const versionLabel = getHostAppVersionLabel(app)
  const resourcePackLabel = getHostAppResourcePackLabel(app)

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
          {versionLabel && (
            <div className="mt-1 truncate text-[11px] text-foreground/38">
              {versionLabel}
            </div>
          )}
          {resourcePackLabel && (
            <div className="mt-1 truncate text-[11px] text-foreground/38">
              {resourcePackLabel}
            </div>
          )}
        </div>
        <StatusBadge status={app.status} />
      </div>

      {app.lastError && (
        <div className="mt-2 flex items-start gap-1.5 text-[12px] text-red-600 dark:text-red-400">
          <AlertTriangle size={13} className="mt-0.5 flex-shrink-0" />
          <span className="line-clamp-2">{app.lastError.message}</span>
        </div>
      )}

      {installProgress ? (
        <HostAppInstallProgress
          progress={installProgress}
          cancelling={cancellingInstall}
          onCancel={onCancelInstall}
        />
      ) : (
        <div className="mt-3 flex items-center gap-2">
          {running ? (
            <button
              type="button"
              data-host-app-action="stop"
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
              data-host-app-action="install"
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
            <>
              <button
                type="button"
                data-host-app-action="start"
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
              {canUpdate && (
                <button
                  type="button"
                  data-host-app-action="update"
                  disabled={busy}
                  onClick={(event) => {
                    event.stopPropagation()
                    onUpdate()
                  }}
                  className="flex h-8 items-center gap-1.5 rounded-md px-2.5 text-[12px] font-medium bg-foreground/[0.06] text-foreground/70 hover:bg-foreground/[0.10] disabled:opacity-45"
                >
                  {busy ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />}
                  <span>{updateLabel}</span>
                </button>
              )}
              {canRollback && (
                <button
                  type="button"
                  data-host-app-action="rollback"
                  disabled={busy}
                  onClick={(event) => {
                    event.stopPropagation()
                    onRollback()
                  }}
                  className="flex h-8 items-center gap-1.5 rounded-md px-2.5 text-[12px] font-medium bg-foreground/[0.06] text-foreground/70 hover:bg-foreground/[0.10] disabled:opacity-45"
                >
                  {busy ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />}
                  <span>{busy ? '回滚中' : '回滚'}</span>
                </button>
              )}
            </>
          )}
        </div>
      )}
    </div>
  )
}

function HostAppPreview({
  app,
  url,
  busy,
  installProgress,
  cancellingInstall,
  onStart,
  onInstall,
  onUpdate,
  onRollback,
  onCancelInstall,
  onOpenExternal,
}: {
  app: HostAppState
  url: string | null
  busy: boolean
  installProgress: HostAppInstallProgressPayload | null
  cancellingInstall: boolean
  onStart: () => void
  onInstall: () => void
  onUpdate: () => void
  onRollback: () => void
  onCancelInstall: () => void
  onOpenExternal?: () => void
}): React.ReactElement {
  const running = app.status === 'running' || app.status === 'active'
  const isNativeHost = app.manifest?.kind === 'host'
  const errorDetails = app.lastError?.details ?? app.installation?.message
  const notInstalled = app.installation?.state === 'not-installed'
  const canInstall = canInstallHostApp(app)
  const canUpdate = canUpdateHostApp(app)
  const canRollback = canRollbackHostApp(app)
  const updateLabel = getHostAppUpdateActionLabel(app, busy)
  const versionLabel = getHostAppVersionLabel(app)
  const resourcePackLabel = getHostAppResourcePackLabel(app)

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
          {versionLabel && (
            <div className="mt-1 text-[12px] text-foreground/40">
              {versionLabel}
            </div>
          )}
          {resourcePackLabel && (
            <div className="mt-1 text-[12px] text-foreground/40">
              {resourcePackLabel}
            </div>
          )}
          {errorDetails && (
            <div className="mt-2 max-w-sm whitespace-pre-line text-[12px] leading-5 text-foreground/40">
              {errorDetails}
            </div>
          )}
          {installProgress ? (
            <div className="mt-4 w-full text-left">
              <HostAppInstallProgress
                progress={installProgress}
                cancelling={cancellingInstall}
                onCancel={onCancelInstall}
              />
            </div>
          ) : (
            <div className="mt-4 inline-flex flex-wrap justify-center gap-2">
              <button
                type="button"
                data-host-app-action={canInstall ? 'install' : 'start'}
                disabled={busy || (!canInstall && (app.status === 'missing' || notInstalled))}
                onClick={canInstall ? onInstall : onStart}
                className="inline-flex h-9 items-center gap-1.5 rounded-md bg-primary px-3 text-[13px] font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-45"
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
              {canUpdate && (
                <button
                  type="button"
                  data-host-app-action="update"
                  disabled={busy}
                  onClick={onUpdate}
                  className="inline-flex h-9 items-center gap-1.5 rounded-md bg-foreground/[0.06] px-3 text-[13px] font-medium text-foreground/70 hover:bg-foreground/[0.10] disabled:opacity-45"
                >
                  {busy ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
                  <span>{updateLabel}</span>
                </button>
              )}
              {canRollback && (
                <button
                  type="button"
                  data-host-app-action="rollback"
                  disabled={busy}
                  onClick={onRollback}
                  className="inline-flex h-9 items-center gap-1.5 rounded-md bg-foreground/[0.06] px-3 text-[13px] font-medium text-foreground/70 hover:bg-foreground/[0.10] disabled:opacity-45"
                >
                  {busy ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
                  <span>{busy ? '回滚中' : '回滚'}</span>
                </button>
              )}
            </div>
          )}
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

function HostAppInstallProgress({
  progress,
  cancelling,
  onCancel,
}: {
  progress: HostAppInstallProgressPayload
  cancelling: boolean
  onCancel: () => void
}): React.ReactElement {
  const percent = getInstallProgressPercent(progress)
  const stageLabel = getInstallStageLabel(progress.stage)
  const statusText = percent == null ? stageLabel : `${stageLabel} ${percent}%`
  const canCancel = progress.stage !== 'complete'

  return (
    <div
      className="mt-3 w-full space-y-1.5"
      onClick={(event) => event.stopPropagation()}
    >
      <div className="flex min-w-0 items-center justify-between gap-3 text-[11px] text-foreground/50">
        <div className="min-w-0 truncate">
          {progress.message ? `${statusText} · ${progress.message}` : statusText}
        </div>
        {canCancel && (
          <button
            type="button"
            disabled={cancelling}
            onClick={onCancel}
            className="inline-flex h-6 flex-shrink-0 items-center gap-1 rounded-md px-1.5 font-medium text-foreground/55 hover:bg-foreground/[0.06] hover:text-foreground disabled:opacity-45"
          >
            {cancelling ? <Loader2 size={12} className="animate-spin" /> : <X size={12} />}
            <span>{cancelling ? '取消中' : '取消'}</span>
          </button>
        )}
      </div>
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-foreground/[0.08]">
        <div
          className={cn(
            'h-full rounded-full bg-primary transition-all',
            percent == null && 'w-1/3 animate-pulse',
          )}
          style={percent == null ? undefined : { width: `${percent}%` }}
        />
      </div>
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

function canShowHostAppStage(app: HostAppState, url: string | null): boolean {
  return (
    app.manifest?.kind !== 'host' &&
    (app.status === 'running' || app.status === 'active') &&
    typeof url === 'string' &&
    url.length > 0
  )
}

function canBecomeHostAppStage(app: HostAppState): boolean {
  return (
    app.manifest?.kind !== 'host' &&
    (app.status === 'starting' || app.status === 'running' || app.status === 'active')
  )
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

export function canUpdateHostApp(app: HostAppState): boolean {
  return (
    app.manifest?.kind !== 'host' &&
    app.installation?.state === 'available' &&
    app.installation.source === 'downloadable' &&
    !BUSY_STATUSES.has(app.status) &&
    app.status !== 'running' &&
    app.status !== 'active'
  )
}

export function getHostAppUpdateActionLabel(app: HostAppState, busy = false): string {
  const hasUpdate = app.installation?.updateAvailable === true
  if (busy) return hasUpdate ? '更新中' : '重装中'
  return hasUpdate ? '更新' : '重新安装'
}

export function getHostAppVersionLabel(app: HostAppState): string | null {
  const installation = app.installation
  if (!installation || installation.source !== 'downloadable') return null

  const installedVersion = formatHostAppVersion(installation.installedVersion)
  const catalogVersion = formatHostAppVersion(installation.catalogVersion)
  const catalogChannel = formatHostAppReleaseChannel(installation.catalogChannel)
  const parts: string[] = []
  if (installedVersion && installation.updateAvailable === true && catalogVersion) {
    parts.push(`已装 ${installedVersion}`, `可更新 ${catalogVersion}`)
  } else if (installedVersion) {
    parts.push(`已装 ${installedVersion}`)
  } else if (catalogVersion) {
    parts.push(`可安装 ${catalogVersion}`)
  }

  if (catalogChannel) parts.push(catalogChannel)
  return parts.length > 0 ? parts.join(' · ') : null
}

export function getHostAppResourcePackLabel(app: HostAppState): string | null {
  const statuses = app.installation?.resourceDependencyStatuses
  if (!statuses || statuses.length === 0) return null

  if (statuses.some((item) => item.required && !item.available)) return '资源包缺失'

  const available = statuses.filter((item) => item.available).length
  return `资源包 ${available}/${statuses.length}`
}

function formatHostAppVersion(version: string | undefined): string | null {
  const trimmed = version?.trim()
  if (!trimmed) return null
  return trimmed.startsWith('v') ? trimmed : `v${trimmed}`
}

function formatHostAppReleaseChannel(channel: HostAppReleaseChannel | undefined): string | null {
  return channel ?? null
}

export function canRollbackHostApp(app: HostAppState): boolean {
  return (
    app.manifest?.kind !== 'host' &&
    app.installation?.source === 'downloadable' &&
    app.installation.rollbackAvailable === true &&
    app.installation.state === 'available' &&
    !BUSY_STATUSES.has(app.status) &&
    app.status !== 'running' &&
    app.status !== 'active'
  )
}

function isHostAppInstallInProgress(progress: HostAppInstallProgressPayload | null): boolean {
  return progress != null && progress.stage !== 'complete'
}

function getInstallStageLabel(stage: string): string {
  return INSTALL_STAGE_LABEL[stage] ?? stage
}

function getInstallProgressPercent(progress: HostAppInstallProgressPayload): number | null {
  if (progress.stage === 'complete') return 100
  if (typeof progress.downloaded !== 'number' || typeof progress.total !== 'number' || progress.total <= 0) {
    return null
  }
  return Math.max(0, Math.min(100, Math.round((progress.downloaded / progress.total) * 100)))
}

function getInstallHostAppApi(): ((id: HostAppId) => Promise<HostAppActionResult>) | null {
  const electronAPI = window.electronAPI as ElectronApiWithHostAppInstaller
  return typeof electronAPI.installHostApp === 'function' ? electronAPI.installHostApp.bind(electronAPI) : null
}

function getUpdateHostAppApi(): ((id: HostAppId) => Promise<HostAppActionResult>) | null {
  const electronAPI = window.electronAPI as ElectronApiWithHostAppInstaller
  return typeof electronAPI.updateHostApp === 'function' ? electronAPI.updateHostApp.bind(electronAPI) : null
}

function getRollbackHostAppApi(): ((id: HostAppId) => Promise<HostAppActionResult>) | null {
  const electronAPI = window.electronAPI as ElectronApiWithHostAppInstaller
  return typeof electronAPI.rollbackHostApp === 'function' ? electronAPI.rollbackHostApp.bind(electronAPI) : null
}

function getCancelHostAppInstallApi(): ((id: HostAppId) => Promise<boolean>) | null {
  const electronAPI = window.electronAPI as ElectronApiWithHostAppInstaller
  return typeof electronAPI.cancelHostAppInstall === 'function' ? electronAPI.cancelHostAppInstall.bind(electronAPI) : null
}

function getHostAppInstallProgressApi(): (
  (callback: (payload: HostAppInstallProgressPayload) => void) => () => void
) | null {
  const electronAPI = window.electronAPI as ElectronApiWithHostAppInstaller
  return typeof electronAPI.onHostAppInstallProgress === 'function'
    ? electronAPI.onHostAppInstallProgress.bind(electronAPI)
    : null
}

function getHostAppCatalogUpdatedApi(): (
  (callback: (event: HostAppCatalogUpdatedPayload) => void) => () => void
) | null {
  const electronAPI = window.electronAPI as ElectronApiWithHostAppInstaller
  return typeof electronAPI.onHostAppCatalogUpdated === 'function'
    ? electronAPI.onHostAppCatalogUpdated.bind(electronAPI)
    : null
}

function removeHostAppInstallProgress(
  progressById: Partial<Record<HostAppId, HostAppInstallProgressPayload>>,
  appId: HostAppId,
): Partial<Record<HostAppId, HostAppInstallProgressPayload>> {
  const next = { ...progressById }
  delete next[appId]
  return next
}

function isCancelledHostAppInstall(appId: HostAppId, error: unknown, cancelledInstallIds: Set<HostAppId>): boolean {
  if (cancelledInstallIds.has(appId)) return true
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : null
  return message != null && /cancelled|canceled|aborted|已取消|取消/i.test(message)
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

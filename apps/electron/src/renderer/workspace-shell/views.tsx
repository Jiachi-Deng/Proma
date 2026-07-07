import * as React from 'react'
import { Monitor, type LucideIcon } from 'lucide-react'
import type { ActiveView } from '@/atoms/active-view'
import { HostAppsView } from '@/components/host-apps/HostAppsView'

export interface WorkspaceShellViewDescriptor {
  id: ActiveView
  label: string
  icon: LucideIcon
  hideRightPanel: boolean
  component: React.ComponentType
}

export const WORKSPACE_MODULES_VIEW = {
  id: 'host-apps',
  label: '工作区模块',
  icon: Monitor,
  hideRightPanel: true,
  component: HostAppsView,
} satisfies WorkspaceShellViewDescriptor

export const WORKSPACE_SHELL_VIEWS = [
  WORKSPACE_MODULES_VIEW,
] as const satisfies readonly WorkspaceShellViewDescriptor[]

export function getWorkspaceShellView(activeView: ActiveView): WorkspaceShellViewDescriptor | null {
  return WORKSPACE_SHELL_VIEWS.find((view) => view.id === activeView) ?? null
}

export function renderWorkspaceShellView(activeView: ActiveView): React.ReactElement | null {
  const view = getWorkspaceShellView(activeView)
  if (!view) return null

  const ViewComponent = view.component
  return <ViewComponent />
}

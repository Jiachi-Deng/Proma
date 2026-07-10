import { describe, expect, test } from 'bun:test'
import {
  canRollbackHostApp,
  canUpdateHostApp,
  getHostAppResourcePackLabel,
  getHostAppRuntimePackLabel,
  getHostAppUpdateActionLabel,
  getHostAppVersionLabel,
  HOST_APP_IFRAME_REFERRER_POLICY,
  HOST_APP_IFRAME_SANDBOX,
} from './HostAppsView'
import type { HostAppState } from '@proma/shared'

describe('Host App iframe isolation policy', () => {
  test('given embedded workspace iframe when policy is applied then it keeps narrow sandbox permissions', () => {
    const permissions = new Set(HOST_APP_IFRAME_SANDBOX.split(/\s+/).filter(Boolean))

    expect(permissions).toEqual(new Set([
      'allow-forms',
      'allow-same-origin',
      'allow-scripts',
    ]))
    expect(permissions.has('allow-popups')).toBe(false)
    expect(permissions.has('allow-popups-to-escape-sandbox')).toBe(false)
    expect(permissions.has('allow-top-navigation')).toBe(false)
    expect(permissions.has('allow-top-navigation-by-user-activation')).toBe(false)
    expect(permissions.has('allow-downloads')).toBe(false)
  })

  test('given embedded workspace iframe when policy is applied then it does not send host referrer', () => {
    expect(HOST_APP_IFRAME_REFERRER_POLICY).toBe('no-referrer')
  })
})

describe('Host App update affordance', () => {
  test('given downloadable module is available and stopped when checking update affordance then it can update', () => {
    expect(canUpdateHostApp(createHostAppState({
      id: 'open-design',
      status: 'stopped',
      installation: { state: 'available', source: 'downloadable' },
    }))).toBe(true)
  })

  test('given downloadable module is running when checking update affordance then it must stop first', () => {
    expect(canUpdateHostApp(createHostAppState({
      id: 'open-design',
      status: 'running',
      installation: { state: 'available', source: 'downloadable' },
    }))).toBe(false)
  })

  test('given built-in Proma module when checking update affordance then it cannot update through module installer', () => {
    expect(canUpdateHostApp(createHostAppState({
      id: 'proma',
      status: 'active',
      kind: 'host',
      installation: { state: 'available', source: 'bundled-source' },
    }))).toBe(false)
  })

  test('given update availability state when rendering update action then label distinguishes update from reinstall', () => {
    const availableUpdate = createHostAppState({
      id: 'open-design',
      status: 'stopped',
      installation: { state: 'available', source: 'downloadable', updateAvailable: true },
    })
    const noKnownUpdate = createHostAppState({
      id: 'open-design',
      status: 'stopped',
      installation: { state: 'available', source: 'downloadable', updateAvailable: false },
    })

    expect(getHostAppUpdateActionLabel(availableUpdate)).toBe('更新')
    expect(getHostAppUpdateActionLabel(availableUpdate, true)).toBe('更新中')
    expect(getHostAppUpdateActionLabel(noKnownUpdate)).toBe('重新安装')
    expect(getHostAppUpdateActionLabel(noKnownUpdate, true)).toBe('重装中')
  })

  test('given module version state when rendering metadata then label shows installed and catalog versions', () => {
    expect(getHostAppVersionLabel(createHostAppState({
      id: 'open-design',
      status: 'stopped',
      installation: {
        state: 'available',
        source: 'downloadable',
        installedVersion: '1.0.0',
        catalogVersion: '2.0.0',
        catalogChannel: 'beta',
        updateAvailable: true,
      },
    }))).toBe('已装 v1.0.0 · 可更新 v2.0.0 · beta')

    expect(getHostAppVersionLabel(createHostAppState({
      id: 'open-design',
      status: 'stopped',
      installation: {
        state: 'available',
        source: 'downloadable',
        installedVersion: 'v2.0.0',
        catalogVersion: 'v2.0.0',
        updateAvailable: false,
      },
    }))).toBe('已装 v2.0.0')

    expect(getHostAppVersionLabel(createHostAppState({
      id: 'open-design',
      status: 'missing',
      installation: {
        state: 'not-installed',
        source: 'downloadable',
        catalogVersion: '3.0.0',
        catalogChannel: 'canary',
      },
    }))).toBe('可安装 v3.0.0 · canary')

    expect(getHostAppVersionLabel(createHostAppState({
      id: 'proma',
      status: 'active',
      kind: 'host',
      installation: {
        state: 'available',
        source: 'bundled-source',
        installedVersion: '1.0.0',
        catalogChannel: 'stable',
      },
    }))).toBeNull()
  })

  test('given resource packs are available when rendering metadata then label shows available count', () => {
    expect(getHostAppResourcePackLabel(createHostAppState({
      id: 'openscience',
      status: 'stopped',
      installation: {
        state: 'available',
        source: 'downloadable',
        resourceDependencyStatuses: [
          {
            id: 'openscience-skills',
            name: 'OpenScience skills',
            required: true,
            delivery: 'resource-pack',
            requestedVersion: '>=1.0.0',
            available: true,
            installedVersion: '1.0.0',
          },
        ],
      },
    }))).toBe('资源包 1/1')
  })

  test('given required resource pack is missing when rendering metadata then label shows missing status', () => {
    expect(getHostAppResourcePackLabel(createHostAppState({
      id: 'openscience',
      status: 'missing',
      installation: {
        state: 'not-installed',
        source: 'downloadable',
        resourceDependencyStatuses: [
          {
            id: 'openscience-skills',
            name: 'OpenScience skills',
            required: true,
            delivery: 'resource-pack',
            available: false,
            reason: 'No usable OpenScience skills manifest found',
          },
        ],
      },
    }))).toBe('资源包缺失')
  })

  test('given module has no resource packs when rendering metadata then label is hidden', () => {
    expect(getHostAppResourcePackLabel(createHostAppState({
      id: 'open-design',
      status: 'stopped',
      installation: {
        state: 'available',
        source: 'downloadable',
      },
    }))).toBeNull()
  })

  test('given managed runtime changes state when rendering metadata then label explains it', () => {
    const app = createHostAppState({
      id: 'open-design',
      status: 'missing',
      installation: {
        state: 'not-installed', source: 'downloadable',
        runtimeDependencyStatuses: [{ id: 'node', required: true, available: false, runtimePackId: 'node24' }],
      },
    })
    expect(getHostAppRuntimePackLabel(app)).toBe('Runtime 缺失')
    expect(getHostAppRuntimePackLabel(app, true)).toBe('Runtime 下载中')
    expect(getHostAppRuntimePackLabel({ ...app, installation: { ...app.installation!, action: 'repair' } })).toBe('Runtime 需要修复')
    expect(getHostAppRuntimePackLabel({ ...app, installation: { ...app.installation!, runtimeDependencyStatuses: [{ id: 'node', required: true, available: true }] } })).toBe('Runtime 1/1')
  })
})

describe('Host App rollback affordance', () => {
  test('given downloadable module is available, stopped, and has rollback backup when checking rollback affordance then it can rollback', () => {
    expect(canRollbackHostApp(createHostAppState({
      id: 'open-design',
      status: 'stopped',
      installation: { state: 'available', source: 'downloadable', rollbackAvailable: true },
    }))).toBe(true)
  })

  test('given downloadable module has no rollback backup when checking rollback affordance then it cannot rollback', () => {
    expect(canRollbackHostApp(createHostAppState({
      id: 'open-design',
      status: 'stopped',
      installation: { state: 'available', source: 'downloadable', rollbackAvailable: false },
    }))).toBe(false)

    expect(canRollbackHostApp(createHostAppState({
      id: 'open-design',
      status: 'stopped',
      installation: { state: 'available', source: 'downloadable' },
    }))).toBe(false)
  })

  test('given downloadable module is running or active when checking rollback affordance then it must stop first', () => {
    expect(canRollbackHostApp(createHostAppState({
      id: 'open-design',
      status: 'running',
      installation: { state: 'available', source: 'downloadable', rollbackAvailable: true },
    }))).toBe(false)

    expect(canRollbackHostApp(createHostAppState({
      id: 'open-design',
      status: 'active',
      installation: { state: 'available', source: 'downloadable', rollbackAvailable: true },
    }))).toBe(false)
  })

  test('given built-in Proma module when checking rollback affordance then it cannot rollback through module installer', () => {
    expect(canRollbackHostApp(createHostAppState({
      id: 'proma',
      status: 'active',
      kind: 'host',
      installation: { state: 'available', source: 'bundled-source', rollbackAvailable: true },
    }))).toBe(false)
  })
})

function createHostAppState(input: {
  id: HostAppState['id']
  status: HostAppState['status']
  kind?: NonNullable<HostAppState['manifest']>['kind']
  installation: NonNullable<HostAppState['installation']>
}): HostAppState {
  return {
    id: input.id,
    status: input.status,
    manifest: {
      schemaVersion: 'module-manifest-v0',
      id: input.id,
      name: input.id,
      kind: input.kind ?? 'external-workspace',
      workspacePath: '',
      adapter: {
        type: input.id === 'openscience' ? 'openscience-cli' : input.id === 'open-design' ? 'open-design-sidecars' : 'native-host',
      },
      ui: {
        mode: input.kind === 'host' ? 'native-host' : 'embedded-localhost',
        route: '',
        title: input.id,
      },
      permissions: {
        filesystem: { read: [], write: [] },
        network: { loopback: true, external: 'deny' },
        secrets: 'none',
        process: { spawn: 'deny' },
        hostApi: { allowedMethods: [] },
      },
      lifecycle: {
        autostart: false,
        restartPolicy: 'never',
        shutdown: 'host-managed',
      },
    },
    installation: input.installation,
  }
}

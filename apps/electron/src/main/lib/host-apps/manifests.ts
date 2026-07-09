import type { HostAppManifest } from '@proma/shared'

export const DEFAULT_HOST_APP_MANIFESTS: readonly HostAppManifest[] = [
  {
    schemaVersion: 'module-manifest-v0',
    id: 'proma',
    name: 'Proma',
    kind: 'host',
    workspacePath: 'vendor/Proma',
    adapter: {
      type: 'native-host',
      packageManager: 'bun',
      profile: 'electron-host',
    },
    ui: {
      mode: 'native-host',
      route: '/',
      title: 'Proma',
    },
    permissions: {
      filesystem: {
        read: ['vendor/Proma', '~/.proma'],
        write: ['~/.proma'],
      },
      network: {
        loopback: true,
        external: 'ask',
      },
      secrets: 'host-only',
      process: {
        spawn: 'host-only',
      },
      hostApi: {
        allowedMethods: ['*'],
      },
    },
    lifecycle: {
      autostart: true,
      restartPolicy: 'app-managed',
      shutdown: 'app-managed',
    },
    installation: {
      source: 'bundled-source',
      installHint: 'Proma is the native host workspace bundled with this Electron app.',
    },
  },
  {
    schemaVersion: 'module-manifest-v0',
    id: 'open-design',
    name: 'OpenDesign',
    kind: 'external-workspace',
    workspacePath: 'vendor/open-design',
    adapter: {
      type: 'open-design-sidecars',
      packageManager: 'pnpm',
      profile: 'source-dev',
      cwd: 'vendor/open-design',
      command: 'corepack',
      args: [
        'pnpm',
        'tools-dev',
        'run',
        'web',
        '--namespace',
        '${openDesignNamespace}',
        '--tools-dev-root',
        '${hostStateDir}/open-design/runtime',
        '--no-env-file',
        '--json',
      ],
      launchProfiles: {
        'source-dev': {
          packageManager: 'pnpm',
          profile: 'source-dev',
          cwd: 'vendor/open-design',
          command: 'corepack',
          args: [
            'pnpm',
            'tools-dev',
            'run',
            'web',
            '--namespace',
            '${openDesignNamespace}',
            '--tools-dev-root',
            '${hostStateDir}/open-design/runtime',
            '--no-env-file',
            '--json',
          ],
        },
        'packaged-headless': {
          packageManager: 'node',
          profile: 'packaged-headless',
          cwd: 'vendor/open-design',
          command: 'node',
          args: [
            'apps/packaged/dist/headless.mjs',
          ],
          requiredArtifacts: [
            'apps/packaged/dist/headless.mjs',
            'apps/daemon/dist/sidecar/index.js',
            'apps/web/dist/sidecar/index.js',
            'apps/web/.next/BUILD_ID',
            'apps/web/.next/required-server-files.json',
            'apps/web/.next/routes-manifest.json',
            'apps/web/.next/server/app-paths-manifest.json',
            'apps/web/.next/server/pages-manifest.json',
            'apps/web/.next/static',
            'packages/launcher-proto/dist/index.mjs',
            'packages/platform/dist/index.mjs',
            'packages/release/dist/index.mjs',
            'packages/sidecar/dist/index.mjs',
            'packages/sidecar-proto/dist/index.mjs',
          ],
        },
      },
    },
    ui: {
      mode: 'embedded-localhost',
      route: '/host-apps/open-design',
      title: 'OpenDesign',
      urlTemplate: 'http://127.0.0.1:${port}',
    },
    permissions: {
      filesystem: {
        read: ['vendor/open-design'],
        write: [],
      },
      network: {
        loopback: true,
        external: 'ask',
      },
      secrets: 'none',
      process: {
        spawn: 'host-only',
      },
      hostApi: {
        allowedMethods: ['hostApps.status', 'hostApps.openUrl'],
      },
    },
    lifecycle: {
      autostart: false,
      restartPolicy: 'manual',
      shutdown: 'host-managed',
    },
    installation: {
      source: 'bundled-source',
      installHint: 'Phase 2 currently uses vendor/open-design source. Future builds can switch this module to downloadable.',
    },
    requirements: {
      runtimes: [
        {
          name: 'Node.js',
          command: 'node',
          versionArgs: ['--version'],
          minVersion: '24.0.0',
          maxVersionExclusive: '25.0.0',
          installHint:
            'OpenDesign source-dev profile requires Node.js 24.x. Use a Node 24 runtime or package OpenDesign with its own runtime before starting this module.',
        },
      ],
    },
    health: {
      type: 'reported-url',
      timeoutMs: 30000,
    },
    metadata: {
      notes:
        'Default source-dev profile uses OpenDesign tools-dev JSON readiness. Optional packaged-headless profile uses apps/packaged headless runtime and waits for its reported web URL.',
    },
  },
  {
    schemaVersion: 'module-manifest-v0',
    id: 'openscience',
    name: 'OpenScience',
    kind: 'external-workspace',
    workspacePath: 'vendor/openscience',
    adapter: {
      type: 'openscience-cli',
      packageManager: 'bun',
      profile: 'cli-serve',
      cwd: 'vendor/openscience',
      command: 'bun',
      args: [
        'run',
        '--cwd',
        'backend/cli',
        '--conditions=browser',
        'src/index.ts',
        '--print-logs',
        '--log-level',
        'INFO',
        'serve',
        '--port',
        '0',
        '--cors',
        '${promaOrigin}',
      ],
    },
    ui: {
      mode: 'embedded-localhost',
      route: '/host-apps/openscience',
      title: 'OpenScience',
      urlTemplate: 'http://127.0.0.1:${port}',
    },
    permissions: {
      filesystem: {
        read: ['vendor/openscience'],
        write: [],
      },
      network: {
        loopback: true,
        external: 'ask',
      },
      secrets: 'none',
      process: {
        spawn: 'host-only',
      },
      hostApi: {
        allowedMethods: ['hostApps.status', 'hostApps.openUrl'],
      },
    },
    lifecycle: {
      autostart: false,
      restartPolicy: 'manual',
      shutdown: 'host-managed',
    },
    installation: {
      source: 'bundled-source',
      installHint: 'Phase 2 currently uses vendor/openscience source. Future builds can switch this module to downloadable.',
    },
    health: {
      type: 'http',
      urlTemplate: 'http://127.0.0.1:${port}/global/health',
      timeoutMs: 30000,
    },
    metadata: {
      notes: 'Use OpenScience serve, not web, to avoid opening an external browser.',
    },
  },
] as const

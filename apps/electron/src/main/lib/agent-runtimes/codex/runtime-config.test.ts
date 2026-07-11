import { describe, expect, test } from 'bun:test'
import path from 'node:path'
import { tmpdir } from 'node:os'
import {
  CODEX_RUNTIME_CONFIG_ENV,
  createCodexRuntimeHostConfig,
  DEFAULT_CODEX_RUNTIME_CATALOG_URL,
  resolveCodexRuntimeHostPaths,
} from './runtime-config'

describe('Codex runtime host config', () => {
  test('derives every private runtime path from one Proma config root', () => {
    const configDir = path.join(tmpdir(), 'proma-config-contract')
    expect(resolveCodexRuntimeHostPaths(configDir)).toEqual({
      rootDir: path.join(configDir, 'runtimes', 'codex'),
      profileRoot: path.join(configDir, 'agent-runtimes', 'codex', 'profiles'),
      eventRoot: path.join(configDir, 'agent-runtimes', 'codex', 'events'),
      logRoot: path.join(configDir, 'agent-runtimes', 'codex', 'logs'),
      catalogCachePath: path.join(
        configDir,
        'agent-runtimes',
        'codex',
        'catalog',
        'runtime-artifact-catalog-v1.json',
      ),
    })
  })

  test('uses the production release catalog by default', () => {
    const config = createCodexRuntimeHostConfig({
      configDir: path.join(tmpdir(), 'proma-codex-disabled'),
      env: {},
    })
    expect(config.distribution).toEqual({
      catalogUrl: DEFAULT_CODEX_RUNTIME_CATALOG_URL,
      cachePath: config.paths.catalogCachePath,
      runtimeRoot: config.paths.rootDir,
      allowInsecureLocalhost: false,
      allowFile: false,
    })
  })

  test('never enables local catalog protocols in a production process', () => {
    const config = createCodexRuntimeHostConfig({
      configDir: path.join(tmpdir(), 'proma-codex-production'),
      env: {
        [CODEX_RUNTIME_CONFIG_ENV.catalogUrl]: 'http://127.0.0.1:3000/catalog.json',
        [CODEX_RUNTIME_CONFIG_ENV.allowLocalCatalog]: '1',
      },
    })
    expect(config.distribution).toMatchObject({
      allowInsecureLocalhost: false,
      allowFile: false,
    })
  })

  test('allows explicit local catalog fixtures only in development', () => {
    const config = createCodexRuntimeHostConfig({
      configDir: path.join(tmpdir(), 'proma-codex-development'),
      env: {
        [CODEX_RUNTIME_CONFIG_ENV.catalogUrl]: 'http://127.0.0.1:3000/catalog.json',
        [CODEX_RUNTIME_CONFIG_ENV.allowLocalCatalog]: 'true',
        [CODEX_RUNTIME_CONFIG_ENV.development]: '1',
      },
    })
    expect(config.distribution).toMatchObject({
      allowInsecureLocalhost: true,
      allowFile: true,
    })
  })

  test('rejects unsafe config roots and ambiguous catalog values', () => {
    expect(() => resolveCodexRuntimeHostPaths(path.parse(process.cwd()).root)).toThrow(
      'filesystem root',
    )
    expect(() => createCodexRuntimeHostConfig({
      configDir: path.join(tmpdir(), 'proma-codex-whitespace'),
      env: {
        [CODEX_RUNTIME_CONFIG_ENV.catalogUrl]: ' https://example.test/catalog.json ',
      },
    })).toThrow('surrounding whitespace')
  })
})

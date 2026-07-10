import { describe, expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http'
import type { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  CODEX_RUNTIME_ARTIFACT_COMPATIBILITY,
  type RuntimeArtifactCatalog,
} from './catalog'
import { CODEX_RUNTIME_RELEASE_KEY_ID } from './release-trust'
import { refreshCodexRuntimeReleaseCatalog } from './release-catalog'

const HOUR_MS = 60 * 60 * 1000

describe('Codex runtime release catalog', () => {
  test('Given a validated cache younger than 24 hours When loaded Then skips the network', async () => {
    const root = makeTempRoot()
    const cachePath = path.join(root, 'cache', 'release-catalog.json')
    const cachedCatalog = createCatalog('cached')
    writeCache(cachePath, cachedCatalog, 23 * HOUR_MS)
    const server = await startHttpFixture((_request, response) => {
      sendJson(response, JSON.stringify(createCatalog('remote')))
    })

    try {
      const result = await refreshCodexRuntimeReleaseCatalog({
        catalogUrl: server.url,
        cachePath,
        allowInsecureLocalhost: true,
      })

      expect(result.source).toBe('cache')
      expect(result.stale).toBe(false)
      expect(result.catalog.artifacts[0]?.archiveUrl).toContain('/cached.zip')
      expect(server.requestCount()).toBe(0)
      expect(statSync(path.dirname(cachePath)).mode & 0o777).toBe(0o700)
      expect(statSync(cachePath).mode & 0o777).toBe(0o600)
    } finally {
      await server.close()
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('Given a fresh cache When force is set Then refreshes and atomically tightens cache permissions', async () => {
    const root = makeTempRoot()
    const cachePath = path.join(root, 'cache', 'release-catalog.json')
    writeCache(cachePath, createCatalog('cached'))
    const remoteContent = JSON.stringify(createCatalog('forced'))
    const server = await startHttpFixture((_request, response) => {
      sendJson(response, remoteContent)
    })

    try {
      const result = await refreshCodexRuntimeReleaseCatalog({
        catalogUrl: server.url,
        cachePath,
        force: true,
        allowInsecureLocalhost: true,
      })

      expect(result.source).toBe('remote')
      expect(result.stale).toBe(false)
      expect(result.catalog.artifacts[0]?.archiveUrl).toContain('/forced.zip')
      expect(server.requestCount()).toBe(1)
      expect(readFileSync(cachePath, 'utf-8')).toBe(remoteContent)
      expect(statSync(path.dirname(cachePath)).mode & 0o777).toBe(0o700)
      expect(statSync(cachePath).mode & 0o777).toBe(0o600)
    } finally {
      await server.close()
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('Given an expired validated cache When refresh fails Then returns it as stale cache', async () => {
    const root = makeTempRoot()
    const cachePath = path.join(root, 'cache', 'release-catalog.json')
    writeCache(cachePath, createCatalog('stale'), 25 * HOUR_MS)
    const server = await startHttpFixture((_request, response) => {
      response.writeHead(503)
      response.end('unavailable')
    })

    try {
      const result = await refreshCodexRuntimeReleaseCatalog({
        catalogUrl: server.url,
        cachePath,
        allowInsecureLocalhost: true,
      })

      expect(result.source).toBe('cache')
      expect(result.stale).toBe(true)
      expect(result.catalog.artifacts[0]?.archiveUrl).toContain('/stale.zip')
      expect(server.requestCount()).toBe(1)
    } finally {
      await server.close()
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('Given damaged or malicious cache content When refresh fails Then fails closed', async () => {
    const root = makeTempRoot()
    const maliciousCatalog = createCatalog('malicious')
    maliciousCatalog.artifacts[0]!.archiveUrl = 'https://user:secret@example.test/codex.zip'
    const invalidContents = ['{"schemaVersion":', JSON.stringify(maliciousCatalog)]
    const server = await startHttpFixture((_request, response) => {
      response.writeHead(503)
      response.end('unavailable')
    })

    try {
      for (const [index, content] of invalidContents.entries()) {
        const cachePath = path.join(root, `invalid-${index}`, 'release-catalog.json')
        writeRawCache(cachePath, content)
        await expect(refreshCodexRuntimeReleaseCatalog({
          catalogUrl: server.url,
          cachePath,
          allowInsecureLocalhost: true,
        })).rejects.toThrow('HTTP 503')
      }
      expect(server.requestCount()).toBe(invalidContents.length)
    } finally {
      await server.close()
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('Given a catalog signed by a key not compiled into Proma When refreshed Then fails closed', async () => {
    const root = makeTempRoot()
    const catalog = createCatalog('unknown-key')
    catalog.artifacts[0]!.detachedSignature.keyId = 'codex-release:remote-injected'
    const server = await startHttpFixture((_request, response) => {
      sendJson(response, JSON.stringify(catalog))
    })

    try {
      await expect(refreshCodexRuntimeReleaseCatalog({
        catalogUrl: server.url,
        cachePath: path.join(root, 'cache', 'release-catalog.json'),
        allowInsecureLocalhost: true,
      })).rejects.toThrow('untrusted signature keyId')
    } finally {
      await server.close()
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('Given an oversized remote response When no valid cache exists Then rejects it', async () => {
    const root = makeTempRoot()
    const server = await startHttpFixture((_request, response) => {
      sendJson(response, JSON.stringify(createCatalog('oversized')))
    })

    try {
      await expect(refreshCodexRuntimeReleaseCatalog({
        catalogUrl: server.url,
        cachePath: path.join(root, 'cache', 'release-catalog.json'),
        maxJsonBytes: 128,
        allowInsecureLocalhost: true,
      })).rejects.toThrow('JSON size limit')
    } finally {
      await server.close()
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('Given a remote response that never completes When timeout elapses Then aborts', async () => {
    const root = makeTempRoot()
    const server = await startHttpFixture((_request, response) => {
      const timer = setTimeout(() => sendJson(response, JSON.stringify(createCatalog('late'))), 250)
      response.once('close', () => clearTimeout(timer))
    })

    try {
      await expect(refreshCodexRuntimeReleaseCatalog({
        catalogUrl: server.url,
        cachePath: path.join(root, 'cache', 'release-catalog.json'),
        requestTimeoutMs: 30,
        allowInsecureLocalhost: true,
      })).rejects.toThrow('timed out')
    } finally {
      await server.close()
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('Given unsafe catalog URLs When resolved Then rejects them before access', async () => {
    const root = makeTempRoot()
    const cachePath = path.join(root, 'cache', 'release-catalog.json')
    const unsafeUrls = [
      'http://example.test/release-catalog.json',
      'http://127.0.0.1:12345/release-catalog.json',
      'https://user:secret@example.test/release-catalog.json',
      pathToFileURL(path.join(root, 'release-catalog.json')).toString(),
    ]

    try {
      for (const catalogUrl of unsafeUrls) {
        await expect(refreshCodexRuntimeReleaseCatalog({ catalogUrl, cachePath })).rejects.toThrow()
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('Given an explicitly allowed file URL When refreshed Then validates and caches it', async () => {
    const root = makeTempRoot()
    const sourcePath = path.join(root, 'source-catalog.json')
    const cachePath = path.join(root, 'cache', 'release-catalog.json')
    const content = JSON.stringify(createCatalog('file-source'))
    writeFileSync(sourcePath, content, 'utf-8')

    try {
      const result = await refreshCodexRuntimeReleaseCatalog({
        catalogUrl: pathToFileURL(sourcePath).toString(),
        cachePath,
        allowFile: true,
      })

      expect(result.source).toBe('remote')
      expect(result.stale).toBe(false)
      expect(result.catalog.artifacts[0]?.archiveUrl).toContain('/file-source.zip')
      expect(readFileSync(cachePath, 'utf-8')).toBe(content)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('Given redirects beyond the configured limit When refreshed Then rejects the chain', async () => {
    const root = makeTempRoot()
    const server = await startHttpFixture((request, response) => {
      if (request.url === '/release-catalog.json') {
        response.writeHead(302, { Location: '/redirect-one' })
        response.end()
        return
      }
      response.writeHead(302, { Location: '/redirect-two' })
      response.end()
    })

    try {
      await expect(refreshCodexRuntimeReleaseCatalog({
        catalogUrl: server.url,
        cachePath: path.join(root, 'cache', 'release-catalog.json'),
        maxRedirects: 1,
        allowInsecureLocalhost: true,
      })).rejects.toThrow('redirect limit')
      expect(server.requestCount()).toBe(2)
    } finally {
      await server.close()
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('Given a redirect containing credentials When refreshed Then rejects it', async () => {
    const root = makeTempRoot()
    const server = await startHttpFixture((_request, response) => {
      response.writeHead(302, {
        Location: `http://user:secret@127.0.0.1:${server.port}/redirected`,
      })
      response.end()
    })

    try {
      await expect(refreshCodexRuntimeReleaseCatalog({
        catalogUrl: server.url,
        cachePath: path.join(root, 'cache', 'release-catalog.json'),
        allowInsecureLocalhost: true,
      })).rejects.toThrow('credentials')
      expect(server.requestCount()).toBe(1)
    } finally {
      await server.close()
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('Given concurrent refreshes for one cache path When remote is slow Then deduplicates the request', async () => {
    const root = makeTempRoot()
    const content = JSON.stringify(createCatalog('deduplicated'))
    const server = await startHttpFixture((_request, response) => {
      const timer = setTimeout(() => sendJson(response, content), 75)
      response.once('close', () => clearTimeout(timer))
    })
    const options = {
      catalogUrl: server.url,
      cachePath: path.join(root, 'cache', 'release-catalog.json'),
      force: true,
      allowInsecureLocalhost: true,
    } as const

    try {
      const results = await Promise.all(
        Array.from({ length: 6 }, () => refreshCodexRuntimeReleaseCatalog(options)),
      )

      expect(server.requestCount()).toBe(1)
      expect(results.every((result) => result.source === 'remote' && result.stale === false)).toBe(true)
      expect(results.every((result) => result.catalog.artifacts[0]?.archiveUrl.includes('/deduplicated.zip'))).toBe(true)
    } finally {
      await server.close()
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('Given concurrent refreshes with conflicting settings When sharing a cache Then rejects one', async () => {
    const root = makeTempRoot()
    const first = await startHttpFixture((_request, response) => {
      const timer = setTimeout(() => sendJson(response, JSON.stringify(createCatalog('first'))), 75)
      response.once('close', () => clearTimeout(timer))
    })
    const second = await startHttpFixture((_request, response) => {
      sendJson(response, JSON.stringify(createCatalog('second')))
    })
    const cachePath = path.join(root, 'cache', 'release-catalog.json')

    try {
      const results = await Promise.allSettled([
        refreshCodexRuntimeReleaseCatalog({
          catalogUrl: first.url,
          cachePath,
          force: true,
          allowInsecureLocalhost: true,
        }),
        refreshCodexRuntimeReleaseCatalog({
          catalogUrl: second.url,
          cachePath,
          force: true,
          allowInsecureLocalhost: true,
        }),
      ])
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
      const rejection = results.find((result) => result.status === 'rejected')
      expect(rejection?.status).toBe('rejected')
      if (rejection?.status === 'rejected') {
        expect(String(rejection.reason)).toContain('different settings')
      }
      expect(first.requestCount() + second.requestCount()).toBe(1)
    } finally {
      await first.close()
      await second.close()
      rmSync(root, { recursive: true, force: true })
    }
  })
})

function makeTempRoot(): string {
  return mkdtempSync(path.join(tmpdir(), 'proma-codex-release-catalog-'))
}

function writeCache(cachePath: string, catalog: RuntimeArtifactCatalog, ageMs = 0): void {
  writeRawCache(cachePath, JSON.stringify(catalog))
  if (ageMs <= 0) return
  const timestamp = new Date(Date.now() - ageMs)
  utimesSync(cachePath, timestamp, timestamp)
}

function writeRawCache(cachePath: string, content: string): void {
  mkdirSync(path.dirname(cachePath), { recursive: true })
  writeFileSync(cachePath, content, 'utf-8')
}

function createCatalog(label: string): RuntimeArtifactCatalog {
  return {
    schemaVersion: 'runtime-artifact-catalog-v1',
    artifacts: [
      {
        runtimeId: CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.runtimeId,
        runtimeVersion: CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.runtimeVersion,
        protocolVersion: CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.protocolVersion,
        adapterVersion: CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.adapterVersion,
        platform: CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.platform,
        archiveUrl: `https://example.test/${label}.zip`,
        archiveType: CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.archiveType,
        sha256: 'a'.repeat(64),
        sizeBytes: 1024,
        entrypoint: CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.entrypoint,
        detachedSignature: {
          algorithm: 'ed25519',
          keyId: CODEX_RUNTIME_RELEASE_KEY_ID,
          url: `https://example.test/${label}.zip.sig`,
        },
        provenance: {
          path: CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.provenancePath,
          sourceRepository: 'https://github.com/openai/codex',
          sourceRevision: label,
        },
        license: {
          path: CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.licensePath,
          spdxId: 'Apache-2.0',
        },
      },
    ],
  }
}

interface HttpFixture {
  url: string
  port: number
  requestCount: () => number
  close: () => Promise<void>
}

async function startHttpFixture(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<HttpFixture> {
  let requests = 0
  const sockets = new Set<Socket>()
  const server = createServer((request, response) => {
    requests += 1
    handler(request, response)
  })
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('测试 release catalog server 启动失败')

  return {
    url: `http://127.0.0.1:${address.port}/release-catalog.json`,
    port: address.port,
    requestCount: () => requests,
    close: () => closeServer(server, sockets),
  }
}

function sendJson(response: ServerResponse, body: string): void {
  response.writeHead(200, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
  })
  response.end(body)
}

function closeServer(server: Server, sockets: Set<Socket>): Promise<void> {
  for (const socket of sockets) socket.destroy()
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) reject(error)
      else resolve()
    })
  })
}

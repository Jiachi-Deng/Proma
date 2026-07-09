import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const scriptPath = path.join(import.meta.dir, 'inspect-open-design-next-runtime.ts')
const tempDirs: string[] = []

afterEach(() => {
  for (const tempDir of tempDirs.splice(0)) {
    rmSync(tempDir, { recursive: true, force: true })
  }
})

describe('OpenDesign Next runtime inspector', () => {
  test('Given server build traces sharp and TS config When inspector runs Then it marks SWC and sharp pruning unsafe', async () => {
    const root = makeTempDir('proma-open-design-next-inspect-')
    const openDesignRoot = path.join(root, 'open-design')
    createNextBuild(openDesignRoot, {
      configOrigin: 'next.config.ts',
      output: null,
      imagesUnoptimized: false,
      traceFiles: {
        'next-server.js.nft.json': [
          '../../../../node_modules/.pnpm/sharp@0.34.5/node_modules/sharp/package.json',
          '../../../../node_modules/.pnpm/@img+sharp-libvips-darwin-arm64@1.2.4/node_modules/@img/sharp-libvips-darwin-arm64/package.json',
        ],
      },
      sourceFiles: {
        'src/components/Hero.tsx': 'import Image from "next/image"\nexport default Image\n',
      },
    })

    const result = await runInspectorCli(['--open-design-root', openDesignRoot, '--json'])

    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe('')
    const output = JSON.parse(result.stdout) as {
      standaloneExists: boolean
      requiredServerFiles: { configOrigin: string; imagesUnoptimized: boolean }
      imagesManifest: { imagesUnoptimized: boolean }
      trace: { packages: Record<string, { present: boolean; nftFileCount: number }> }
      source: { nextImageReferenceCount: number }
      decisions: {
        swcPruneReady: boolean
        swcReasons: string[]
        sharpPruneReady: boolean
        sharpReasons: string[]
      }
    }
    expect(output.standaloneExists).toBe(false)
    expect(output.requiredServerFiles.configOrigin).toBe('next.config.ts')
    expect(output.requiredServerFiles.imagesUnoptimized).toBe(false)
    expect(output.imagesManifest.imagesUnoptimized).toBe(false)
    expect(output.trace.packages.sharp?.present).toBe(true)
    expect(output.trace.packages['@img/sharp-libvips']?.present).toBe(true)
    expect(output.source.nextImageReferenceCount).toBe(1)
    expect(output.decisions.swcPruneReady).toBe(false)
    expect(output.decisions.swcReasons).toContain('No .next/standalone directory is present.')
    expect(output.decisions.swcReasons).toContain('Server-mode runtime may still need SWC to transpile next.config.ts.')
    expect(output.decisions.sharpPruneReady).toBe(false)
    expect(output.decisions.sharpReasons).toContain('Next image optimizer is not explicitly disabled in required-server-files and images-manifest.')
    expect(output.decisions.sharpReasons).toContain('Source imports next/image.')
    expect(output.decisions.sharpReasons).toContain('Trace files still reference sharp or @img/sharp packages.')
  })

  test('Given standalone build with unoptimized images and clean traces When inspector runs Then it marks pruning ready', async () => {
    const root = makeTempDir('proma-open-design-next-inspect-ready-')
    const openDesignRoot = path.join(root, 'open-design')
    createNextBuild(openDesignRoot, {
      configOrigin: 'next.config.mjs',
      output: 'standalone',
      imagesUnoptimized: true,
      standalone: true,
      traceFiles: {
        'next-server.js.nft.json': [
          '../../../../node_modules/.pnpm/next@16.2.6/node_modules/next/package.json',
        ],
      },
      sourceFiles: {
        'src/components/Hero.tsx': 'export function Hero() { return <img src="/hero.png" /> }\n',
      },
    })

    const result = await runInspectorCli(['--open-design-root', openDesignRoot, '--json'])

    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe('')
    const output = JSON.parse(result.stdout) as {
      standaloneExists: boolean
      requiredServerFiles: { output: string; imagesUnoptimized: boolean }
      decisions: {
        swcPruneReady: boolean
        swcReasons: string[]
        sharpPruneReady: boolean
        sharpReasons: string[]
      }
    }
    expect(output.standaloneExists).toBe(true)
    expect(output.requiredServerFiles.output).toBe('standalone')
    expect(output.requiredServerFiles.imagesUnoptimized).toBe(true)
    expect(output.decisions.swcPruneReady).toBe(true)
    expect(output.decisions.swcReasons).toEqual([])
    expect(output.decisions.sharpPruneReady).toBe(true)
    expect(output.decisions.sharpReasons).toEqual([])
  })
})

async function runInspectorCli(args: string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([
    process.execPath,
    scriptPath,
    ...args,
  ], {
    cwd: path.resolve(import.meta.dir, '..'),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  return { exitCode, stdout, stderr }
}

function createNextBuild(openDesignRoot: string, options: {
  configOrigin: string
  output: string | null
  imagesUnoptimized: boolean
  standalone?: boolean
  traceFiles: Record<string, string[]>
  sourceFiles: Record<string, string>
}): void {
  const webRoot = path.join(openDesignRoot, 'apps', 'web')
  writeJson(path.join(webRoot, '.next', 'required-server-files.json'), {
    version: 1,
    config: {
      configOrigin: options.configOrigin,
      output: options.output,
      images: {
        unoptimized: options.imagesUnoptimized,
      },
    },
  })
  writeJson(path.join(webRoot, '.next', 'images-manifest.json'), {
    version: 1,
    images: {
      unoptimized: options.imagesUnoptimized,
    },
  })
  for (const [relativePath, files] of Object.entries(options.traceFiles)) {
    writeJson(path.join(webRoot, '.next', relativePath), {
      version: 1,
      files,
    })
  }
  if (options.standalone) writeText(path.join(webRoot, '.next', 'standalone', 'server.js'), 'server\n')
  for (const [relativePath, content] of Object.entries(options.sourceFiles)) {
    writeText(path.join(webRoot, relativePath), content)
  }
}

function makeTempDir(prefix: string): string {
  const tempDir = mkdtempSync(path.join(tmpdir(), prefix))
  tempDirs.push(tempDir)
  return tempDir
}

function writeJson(filePath: string, value: unknown): void {
  writeText(filePath, `${JSON.stringify(value, null, 2)}\n`)
}

function writeText(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, content, 'utf-8')
}

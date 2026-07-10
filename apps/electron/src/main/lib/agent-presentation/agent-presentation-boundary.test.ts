import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'

const repoRoot = path.resolve(import.meta.dir, '../../../../../..')
const productionRoots = [
  'apps/electron/src/main',
  'apps/electron/src/preload',
  'apps/electron/src/renderer',
] as const
const dormantModuleNames = [
  'presentation-id',
  'claude-presentation-projector',
  'claude-presentation-source',
  'codex-presentation-projector',
  'presentation-source-fingerprint',
  'presentation-sidecar-store',
  'presentation-rebuild-coordinator',
  'presentation-rebuild-service',
  'codex-presentation-source',
] as const
const dormantSourceFiles = new Set(dormantModuleNames.map(moduleName => (
  `apps/electron/src/main/lib/agent-presentation/${moduleName}.ts`
)))
const permittedProductionCallers = [
  'apps/electron/src/main/lib/agent-service.ts',
]

function sourceFiles(root: string): string[] {
  const result: string[] = []
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const absolutePath = path.join(directory, entry.name)
      if (entry.isDirectory()) {
        visit(absolutePath)
      } else if (
        /\.(?:ts|tsx)$/u.test(entry.name)
        && !/\.test\.(?:ts|tsx)$/u.test(entry.name)
      ) {
        result.push(absolutePath)
      }
    }
  }
  visit(root)
  return result
}

describe('Agent Presentation Phase 5 boundary', () => {
  test('keeps Presentation behind its single main-process integration boundary', () => {
    const callers: string[] = []

    for (const relativeRoot of productionRoots) {
      for (const filePath of sourceFiles(path.join(repoRoot, relativeRoot))) {
        const relativePath = path.relative(repoRoot, filePath)
        if (dormantSourceFiles.has(relativePath)) continue
        const source = readFileSync(filePath, 'utf8')
        if (dormantModuleNames.some(moduleName => source.includes(moduleName))) {
          callers.push(relativePath)
        }
      }
    }

    expect(callers).toEqual(permittedProductionCallers)
  })
})

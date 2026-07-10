import { afterEach, describe, expect, test } from 'bun:test'
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { FileUpdateChange } from './protocol/0.139.0/v2'
import {
  CodexHostFileChangesError,
  normalizeCodexHostFileChanges,
} from './codex-host-file-changes'

const tempRoots: string[] = []

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
})

function createWorkspace(): string {
  const root = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'proma-codex-changes-')))
  tempRoots.push(root)
  return root
}

function expectCode(run: () => unknown, code: CodexHostFileChangesError['code']): void {
  try {
    run()
    throw new Error('Expected normalization to fail')
  } catch (error) {
    expect(error).toBeInstanceOf(CodexHostFileChangesError)
    expect(error).toMatchObject({ code })
  }
}

function add(path: string, diff = '--- /dev/null\n+++ b/new.ts'): FileUpdateChange {
  return { path, kind: { type: 'add' }, diff }
}

function remove(path: string, diff = '--- a/old.ts\n+++ /dev/null'): FileUpdateChange {
  return { path, kind: { type: 'delete' }, diff }
}

function update(path: string, diff = '@@ -1 +1 @@\n-old\n+new'): FileUpdateChange {
  return { path, kind: { type: 'update', move_path: null }, diff }
}

function rename(path: string, destination: string, diff = ''): FileUpdateChange {
  return { path, kind: { type: 'update', move_path: destination }, diff }
}

describe('normalizeCodexHostFileChanges', () => {
  test('maps relative and absolute add/delete/update paths to normalized Host changes', () => {
    const root = createWorkspace()
    mkdirSync(join(root, 'src'))
    writeFileSync(join(root, 'src/delete.ts'), 'delete')
    writeFileSync(join(root, 'src/update.ts'), 'old')

    expect(normalizeCodexHostFileChanges([
      add('src/new.ts', 'add diff'),
      remove(join(root, 'src/delete.ts'), 'delete diff'),
      update('src/./update.ts', 'update diff'),
    ], root)).toEqual([
      { kind: 'create', path: join(root, 'src/new.ts'), unifiedDiff: 'add diff' },
      { kind: 'delete', path: join(root, 'src/delete.ts'), unifiedDiff: 'delete diff' },
      { kind: 'update', path: join(root, 'src/update.ts'), unifiedDiff: 'update diff' },
    ])
  })

  test('maps update move_path to rename and preserves its unified diff', () => {
    const root = createWorkspace()
    mkdirSync(join(root, 'src'))
    writeFileSync(join(root, 'src/before.ts'), 'before')

    expect(normalizeCodexHostFileChanges([
      rename(join(root, 'src/before.ts'), 'src/after.ts', 'rename diff'),
    ], root)).toEqual([{
      kind: 'rename',
      path: join(root, 'src/before.ts'),
      destinationPath: join(root, 'src/after.ts'),
      unifiedDiff: 'rename diff',
    }])
  })

  test('accepts a nonexistent create tail without creating it', () => {
    const root = createWorkspace()
    const destination = join(root, 'missing/deep/new.ts')

    expect(normalizeCodexHostFileChanges([add('missing/deep/new.ts')], root)[0])
      .toMatchObject({ kind: 'create', path: destination })
    expect(() => realpathSync(destination)).toThrow()
  })

  test('rejects external absolute paths, parent traversal, and the workspace root', () => {
    const root = createWorkspace()
    const outside = createWorkspace()

    expectCode(() => normalizeCodexHostFileChanges([add(join(outside, 'escape.ts'))], root), 'invalid_path')
    expectCode(() => normalizeCodexHostFileChanges([add('../escape.ts')], root), 'invalid_path')
    expectCode(() => normalizeCodexHostFileChanges([add(root)], root), 'invalid_path')
  })

  test.skipIf(process.platform === 'win32')(
    'rejects a symlink escape without resolving outside the workspace',
    () => {
      const root = createWorkspace()
      const outside = createWorkspace()
      symlinkSync(outside, join(root, 'escape'))

      expectCode(
        () => normalizeCodexHostFileChanges([add('escape/new.ts')], root),
        'symlink_path',
      )
    },
  )

  test.skipIf(process.platform === 'win32')(
    'fails closed for a symlink that points to another directory inside the workspace',
    () => {
      const root = createWorkspace()
      mkdirSync(join(root, 'real'))
      symlinkSync(join(root, 'real'), join(root, 'alias'))

      expectCode(
        () => normalizeCodexHostFileChanges([add('alias/new.ts')], root),
        'symlink_path',
      )
    },
  )

  test.skipIf(process.platform === 'win32')(
    'rejects a symlinked or otherwise non-canonical workspace root',
    () => {
      const root = createWorkspace()
      const parent = createWorkspace()
      const alias = join(parent, 'workspace-link')
      symlinkSync(root, alias)

      expectCode(() => normalizeCodexHostFileChanges([add('new.ts')], alias), 'invalid_workspace_root')
      expectCode(
        () => normalizeCodexHostFileChanges([add('new.ts')], `${root}/subdir/..`),
        'invalid_workspace_root',
      )
    },
  )

  test('requires update/delete/rename sources to exist and create/rename targets not to exist', () => {
    const root = createWorkspace()
    writeFileSync(join(root, 'existing.ts'), 'existing')

    expectCode(() => normalizeCodexHostFileChanges([update('missing.ts')], root), 'invalid_path')
    expectCode(() => normalizeCodexHostFileChanges([remove('missing.ts')], root), 'invalid_path')
    expectCode(() => normalizeCodexHostFileChanges([rename('missing.ts', 'new.ts')], root), 'invalid_path')
    expectCode(() => normalizeCodexHostFileChanges([add('existing.ts')], root), 'invalid_path')
    expectCode(
      () => normalizeCodexHostFileChanges([rename('existing.ts', 'existing.ts')], root),
      'duplicate_path',
    )
  })

  test('rejects duplicate source and destination paths across the change set', () => {
    const root = createWorkspace()
    writeFileSync(join(root, 'one.ts'), 'one')
    writeFileSync(join(root, 'two.ts'), 'two')

    expectCode(
      () => normalizeCodexHostFileChanges([update('one.ts'), remove('one.ts')], root),
      'duplicate_path',
    )
    expectCode(
      () => normalizeCodexHostFileChanges([
        rename('one.ts', 'renamed.ts'),
        rename('two.ts', 'renamed.ts'),
      ], root),
      'duplicate_path',
    )
  })

  test('rejects malformed and unsupported provider kinds', () => {
    const root = createWorkspace()
    writeFileSync(join(root, 'file.ts'), 'file')

    const malformed = [
      { path: 'file.ts', kind: { type: 'replace' }, diff: '' },
      { path: 'file.ts', kind: { type: 'add', move_path: null }, diff: '' },
      { path: 'file.ts', kind: { type: 'update' }, diff: '' },
      { path: 'file.ts', kind: { type: 'update', move_path: 42 }, diff: '' },
    ]
    for (const change of malformed) {
      expectCode(
        () => normalizeCodexHostFileChanges([change as unknown as FileUpdateChange], root),
        'invalid_changes',
      )
    }
  })

  test('rejects control characters and overlong paths or diffs', () => {
    const root = createWorkspace()
    expectCode(() => normalizeCodexHostFileChanges([add('bad\nname.ts')], root), 'invalid_path')
    expectCode(() => normalizeCodexHostFileChanges([add(`${'x'.repeat(4_096)}.ts`)], root), 'invalid_path')
    expectCode(
      () => normalizeCodexHostFileChanges([add('large.ts', 'x'.repeat(1_048_577))], root),
      'limit_exceeded',
    )
    expectCode(
      () => normalizeCodexHostFileChanges([add('nul.ts', 'before\0after')], root),
      'invalid_changes',
    )
  })

  test('rejects empty, sparse, oversized, and excessive-total-diff change lists', () => {
    const root = createWorkspace()
    expectCode(() => normalizeCodexHostFileChanges([], root), 'invalid_changes')

    const sparse = new Array<FileUpdateChange>(1)
    expectCode(() => normalizeCodexHostFileChanges(sparse, root), 'invalid_changes')

    const tooMany = Array.from({ length: 129 }, (_, index) => add(`file-${index}.ts`))
    expectCode(() => normalizeCodexHostFileChanges(tooMany, root), 'limit_exceeded')

    const excessiveTotal = Array.from({ length: 5 }, (_, index) => (
      add(`large-${index}.ts`, 'x'.repeat(900_000))
    ))
    expectCode(() => normalizeCodexHostFileChanges(excessiveTotal, root), 'limit_exceeded')
  })

  test('rejects an existing non-directory ancestor and does not mutate the filesystem', () => {
    const root = createWorkspace()
    writeFileSync(join(root, 'plain-file'), 'unchanged')

    expectCode(
      () => normalizeCodexHostFileChanges([add('plain-file/child.ts')], root),
      'invalid_path',
    )
    expect(realpathSync(join(root, 'plain-file'))).toBe(resolve(root, 'plain-file'))
  })
})

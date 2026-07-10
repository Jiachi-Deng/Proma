import { describe, expect, test } from 'bun:test'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { EditResultRenderer, parseUnifiedDiff } from './edit-result'

const MULTI_FILE_DIFF = `diff --git a/src/first.ts b/src/first.ts
index 1111111..2222222 100644
--- a/src/first.ts
+++ b/src/first.ts
@@ -1 +1 @@
-const first = 'old'
+const first = 'new'
diff --git a/src/second.ts b/src/second.ts
index 3333333..4444444 100644
--- a/src/second.ts
+++ b/src/second.ts
@@ -2 +2 @@
-const second = 'old'
+const second = 'new'
`

const HUNK_ONLY_DIFF = `@@ -10,2 +10,2 @@
-const value = 'old'
+const value = 'new'
 return value
`

function renderEditResult(
  input: Record<string, unknown>,
  result = 'edit complete',
  isError = false,
): string {
  return renderToStaticMarkup(React.createElement(EditResultRenderer, {
    result,
    isError,
    input,
  }))
}

describe('Edit unified diff parsing', () => {
  test('parses every file from a multi-file git patch', () => {
    const parsed = parseUnifiedDiff(MULTI_FILE_DIFF)

    expect(parsed.kind).toBe('parsed')
    if (parsed.kind !== 'parsed') return

    expect(parsed.files.map((file) => file.name)).toEqual([
      'src/first.ts',
      'src/second.ts',
    ])
    expect(parsed.files.map((file) => file.hunks.length)).toEqual([1, 1])
  })

  test('adds a parse-only file header to a bare hunk with or without file_path', () => {
    const withPath = parseUnifiedDiff(HUNK_ONLY_DIFF, 'src/example.ts')
    const withoutPath = parseUnifiedDiff(HUNK_ONLY_DIFF)

    expect(withPath.kind).toBe('parsed')
    expect(withoutPath.kind).toBe('parsed')
    if (withPath.kind !== 'parsed' || withoutPath.kind !== 'parsed') return

    expect(withPath.files[0]?.name).toBe('src/example.ts')
    expect(withoutPath.files[0]?.name).toBe('file')
    expect(withPath.files[0]?.hunks[0]?.deletionStart).toBe(10)
    expect(withPath.files[0]?.hunks[0]?.additionStart).toBe(10)
  })

  test('does not mistake deleted hunk content for a patch file header', () => {
    const parsed = parseUnifiedDiff(
      '@@ -1 +1 @@\n--- old heading\n+++ new heading\n',
      'notes.md',
    )

    expect(parsed.kind).toBe('parsed')
    if (parsed.kind !== 'parsed') return

    expect(parsed.files[0]?.name).toBe('notes.md')
    expect(parsed.files[0]?.hunks).toHaveLength(1)
  })

  test('classifies blank input separately and preserves malformed input for raw fallback', () => {
    const malformed = `--- src/example.ts
+++ src/example.ts
@@ invalid hunk
-old
+new
`

    expect(parseUnifiedDiff(' \n\t')).toEqual({ kind: 'empty' })
    expect(parseUnifiedDiff(malformed)).toEqual({ kind: 'raw', raw: malformed })
  })

  test('parses very long changed lines without truncating the patch', () => {
    const oldLine = 'x'.repeat(20_000)
    const newLine = `${oldLine}y`
    const parsed = parseUnifiedDiff(`@@ -1 +1 @@\n-${oldLine}\n+${newLine}\n`, 'large.txt')

    expect(parsed.kind).toBe('parsed')
    if (parsed.kind !== 'parsed') return

    expect(parsed.files[0]?.name).toBe('large.txt')
    expect(parsed.files[0]?.hunks[0]?.deletionLines).toBe(1)
    expect(parsed.files[0]?.hunks[0]?.additionLines).toBe(1)
  })
})

describe('Edit unified diff rendering', () => {
  test('renders one existing FileDiff surface per parsed file', () => {
    const html = renderEditResult({ unified_diff: MULTI_FILE_DIFF })

    expect(html.match(/<diffs-container/g)).toHaveLength(2)
    expect(html).toContain('data-testid="edit-unified-diff"')
    expect(html).toContain('min-w-0 max-w-full overflow-x-hidden')
  })

  test('renders malformed and long content as a bounded readable raw pre', () => {
    const raw = `not a unified diff\n${'x'.repeat(20_000)}`
    const html = renderEditResult({ unified_diff: raw })

    expect(html).toContain('data-testid="edit-unified-diff-raw"')
    expect(html).toContain('max-h-[400px] min-w-0 max-w-full')
    expect(html).toContain('whitespace-pre-wrap break-words [overflow-wrap:anywhere]')
    expect(html.length).toBeGreaterThan(raw.length)
  })

  test('uses the normal success message for an empty unified diff', () => {
    expect(renderEditResult({ unified_diff: ' \n' }, 'no changes')).toBe(
      '<div class="text-[12px] text-muted-foreground">no changes</div>',
    )
  })

  test('keeps the old_string and new_string FileDiff output unchanged', () => {
    expect(renderEditResult({
      file_path: 'src/example.ts',
      old_string: 'const value = 1',
      new_string: 'const value = 2',
    })).toBe(
      '<div class="rounded-md overflow-x-hidden overflow-y-auto bg-content-area max-h-[400px]"><diffs-container></diffs-container></div>',
    )
  })
})

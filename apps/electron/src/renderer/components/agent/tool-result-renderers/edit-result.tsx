/**
 * Edit 工具结果渲染器 — @pierre/diffs 版本
 *
 * old_string → new_string 保持原有 FileDiff 渲染；unified_diff 则解析
 * patch（含多文件）后逐文件渲染，无法解析时回退到原始文本。
 */

import * as React from 'react'
import { useAtomValue } from 'jotai'
import { FileDiff } from '@pierre/diffs/react'
import {
  parseDiffFromFile,
  parsePatchFiles,
  type FileContents,
  type FileDiffMetadata,
} from '@pierre/diffs'
import { resolvedThemeAtom } from '@/atoms/theme'
import { currentAgentSessionIdAtom } from '@/atoms/agent-atoms'
import { PIERRE_DIFF_CSS } from './pierre-styles'

function cheapHash(s: string): number {
  let h = 0
  for (let i = 0; i < s.length; i++) h = (Math.imul(31, h) + s.charCodeAt(i)) | 0
  return h >>> 0
}

export type UnifiedDiffParseResult =
  | { kind: 'empty' }
  | { kind: 'parsed'; files: FileDiffMetadata[] }
  | { kind: 'raw'; raw: string }

const PATCH_FILE_HEADER_RE = /^(?:diff --git |---\s+\S)/m
const PATCH_HUNK_HEADER_RE = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/m
const MAX_HIGHLIGHTED_LINE_LENGTH = 2_000

function safePatchFileName(filePath: string | undefined): string {
  const sanitized = filePath?.replace(/[\t\r\n]/g, ' ').trim()
  return sanitized || 'file'
}

function hasPatchFileHeader(unifiedDiff: string): boolean {
  const fileHeaderIndex = unifiedDiff.search(PATCH_FILE_HEADER_RE)
  const firstHunkIndex = unifiedDiff.search(PATCH_HUNK_HEADER_RE)
  return fileHeaderIndex !== -1 && (firstHunkIndex === -1 || fileHeaderIndex < firstHunkIndex)
}

function addMissingPatchFileHeader(unifiedDiff: string, filePath: string | undefined): string {
  if (hasPatchFileHeader(unifiedDiff) || !PATCH_HUNK_HEADER_RE.test(unifiedDiff)) {
    return unifiedDiff
  }

  const fileName = safePatchFileName(filePath)
  return `--- ${fileName}\n+++ ${fileName}\n${unifiedDiff}`
}

export function parseUnifiedDiff(
  unifiedDiff: string,
  filePath?: string,
): UnifiedDiffParseResult {
  if (!unifiedDiff.trim()) return { kind: 'empty' }

  const patch = addMissingPatchFileHeader(unifiedDiff, filePath)
  try {
    const files = parsePatchFiles(
      patch,
      `edit-unified:${cheapHash(patch)}`,
      true,
    ).flatMap((parsedPatch) => parsedPatch.files)

    if (files.length === 0) return { kind: 'raw', raw: unifiedDiff }

    const fallbackName = safePatchFileName(filePath)
    return {
      kind: 'parsed',
      files: files.map((file) => file.name ? file : { ...file, name: fallbackName }),
    }
  } catch {
    return { kind: 'raw', raw: unifiedDiff }
  }
}

export function UnifiedDiffRawFallback({ diff }: { diff: string }): React.ReactElement {
  return (
    <pre
      data-testid="edit-unified-diff-raw"
      className="max-h-[400px] min-w-0 max-w-full overflow-x-auto overflow-y-auto rounded-md bg-content-area p-3 text-[12px] font-mono whitespace-pre-wrap break-words [overflow-wrap:anywhere]"
    >
      {diff}
    </pre>
  )
}

class UnifiedDiffErrorBoundary extends React.Component<
  React.PropsWithChildren<{ fallback: React.ReactNode }>,
  { hasError: boolean }
> {
  override state = { hasError: false }

  static getDerivedStateFromError(): { hasError: boolean } {
    return { hasError: true }
  }

  override render(): React.ReactNode {
    return this.state.hasError ? this.props.fallback : this.props.children
  }
}

interface EditResultRendererProps {
  result: string
  isError: boolean
  input: Record<string, unknown>
  basePath?: string
}

const HUNK_HEADER_RE = /^@@ -(\d+)(,\d+)? \+(\d+)(,\d+)?( @@.*)$/

function getExplicitStartLine(input: Record<string, unknown>): number | null {
  const value = input.offset ?? input.start_line ?? input.startLine ?? input.line_number ?? input.lineNumber
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(1, Math.floor(value))
    : null
}

function uniqueIndexOf(haystack: string, needle: string): number | null {
  if (!needle) return null
  const first = haystack.indexOf(needle)
  if (first === -1) return null
  return haystack.indexOf(needle, first + needle.length) === -1 ? first : null
}

function lineNumberAtIndex(text: string, index: number): number {
  let lineNumber = 1
  for (let i = 0; i < index; i++) {
    if (text.charCodeAt(i) === 10) lineNumber++
  }
  return lineNumber
}

function findEditedSnippetStartLine(fileContents: string, oldStr: string, newStr: string): number | null {
  const normalizedContents = fileContents.replace(/\r\n?/g, '\n')
  const normalizedNew = newStr.replace(/\r\n?/g, '\n')
  const normalizedOld = oldStr.replace(/\r\n?/g, '\n')
  const matchIndex = uniqueIndexOf(normalizedContents, normalizedNew)
    ?? uniqueIndexOf(normalizedContents, normalizedOld)
  return matchIndex === null ? null : lineNumberAtIndex(normalizedContents, matchIndex)
}

function offsetHunkSpecs(hunkSpecs: string | undefined, offset: number): string | undefined {
  if (!hunkSpecs) return hunkSpecs
  return hunkSpecs.replace(
    HUNK_HEADER_RE,
    (_match, deletionStart: string, deletionCount: string | undefined, additionStart: string, additionCount: string | undefined, suffix: string) => (
      `@@ -${Number(deletionStart) + offset}${deletionCount ?? ''} +${Number(additionStart) + offset}${additionCount ?? ''}${suffix}`
    ),
  )
}

function offsetFileDiffLineNumbers(fileDiff: FileDiffMetadata, lineNumberStart: number | null): FileDiffMetadata {
  const offset = lineNumberStart === null ? 0 : Math.max(0, Math.floor(lineNumberStart) - 1)
  if (offset === 0) return fileDiff
  return {
    ...fileDiff,
    hunks: fileDiff.hunks.map((hunk) => ({
      ...hunk,
      additionStart: hunk.additionStart + offset,
      deletionStart: hunk.deletionStart + offset,
      hunkSpecs: offsetHunkSpecs(hunk.hunkSpecs, offset),
    })),
  }
}

export function EditResultRenderer({ result, isError, input, basePath }: EditResultRendererProps): React.ReactElement {
  const theme = useAtomValue(resolvedThemeAtom)
  const sessionId = useAtomValue(currentAgentSessionIdAtom)
  const unifiedDiff = typeof input.unified_diff === 'string' ? input.unified_diff : null
  const unifiedDiffFilePath = typeof input.file_path === 'string' ? input.file_path : undefined
  const oldStr = typeof input.old_string === 'string' ? input.old_string : ''
  const newStr = typeof input.new_string === 'string' ? input.new_string : ''
  const filePath = typeof input.file_path === 'string' ? input.file_path : 'file'
  const explicitStartLine = getExplicitStartLine(input)
  const [lineNumberStart, setLineNumberStart] = React.useState<number | null>(explicitStartLine)

  const oldFile = React.useMemo<FileContents>(() => ({
    name: filePath,
    contents: oldStr,
    cacheKey: `old:${filePath}:${cheapHash(oldStr)}`,
  }), [filePath, oldStr])

  const newFile = React.useMemo<FileContents>(() => ({
    name: filePath,
    contents: newStr,
    cacheKey: `new:${filePath}:${cheapHash(newStr)}`,
  }), [filePath, newStr])

  const options = React.useMemo(() => ({
    diffStyle: 'unified' as const,
    theme: { dark: 'one-dark-pro' as const, light: 'one-light' as const },
    disableFileHeader: true,
    diffIndicators: 'bars' as const,
    hunkSeparators: 'line-info' as const,
    lineDiffType: 'none' as const,
    overflow: 'scroll' as const,
    themeType: theme as 'light' | 'dark' | 'system',
    unsafeCSS: PIERRE_DIFF_CSS,
  }), [theme])

  const unifiedDiffOptions = React.useMemo(() => ({
    ...options,
    disableFileHeader: false,
    maxLineDiffLength: MAX_HIGHLIGHTED_LINE_LENGTH,
    tokenizeMaxLineLength: MAX_HIGHLIGHTED_LINE_LENGTH,
  }), [options])

  const unifiedDiffResult = React.useMemo(
    () => unifiedDiff === null ? null : parseUnifiedDiff(unifiedDiff, unifiedDiffFilePath),
    [unifiedDiff, unifiedDiffFilePath],
  )

  React.useEffect(() => {
    if (explicitStartLine !== null) {
      setLineNumberStart(explicitStartLine)
      return
    }

    if (isError || !filePath || (!oldStr && !newStr)) {
      setLineNumberStart(null)
      return
    }

    let cancelled = false
    const candidateBasePaths = basePath ? [basePath] : undefined
    window.electronAPI.resolveAndReadFile(filePath, {
      sessionId: sessionId ?? undefined,
      candidateBasePaths,
    })
      .then((file) => {
        if (cancelled) return
        setLineNumberStart(file ? findEditedSnippetStartLine(file.content, oldStr, newStr) : null)
      })
      .catch(() => {
        if (!cancelled) setLineNumberStart(null)
      })

    return () => {
      cancelled = true
    }
  }, [basePath, explicitStartLine, filePath, isError, newStr, oldStr, sessionId])

  const fileDiff = React.useMemo<FileDiffMetadata | null>(() => {
    if ((!oldStr && !newStr) || oldStr === newStr) return null
    try {
      return offsetFileDiffLineNumbers(parseDiffFromFile(oldFile, newFile), lineNumberStart)
    } catch {
      return null
    }
  }, [lineNumberStart, newFile, newStr, oldFile, oldStr])

  if (isError) {
    return (
      <pre className="rounded-md p-3 text-[12px] font-mono text-destructive/80 bg-destructive/5 whitespace-pre-wrap break-all overflow-x-auto">
        {result}
      </pre>
    )
  }

  if (unifiedDiffResult?.kind === 'empty') {
    return (
      <div className="text-[12px] text-muted-foreground">
        {result || '编辑成功'}
      </div>
    )
  }

  if (unifiedDiffResult?.kind === 'raw') {
    return <UnifiedDiffRawFallback diff={unifiedDiffResult.raw} />
  }

  if (unifiedDiffResult?.kind === 'parsed') {
    return (
      <UnifiedDiffErrorBoundary
        key={`${unifiedDiff?.length ?? 0}:${cheapHash(unifiedDiff ?? '')}`}
        fallback={<UnifiedDiffRawFallback diff={unifiedDiff ?? ''} />}
      >
        <div
          data-testid="edit-unified-diff"
          className="max-h-[400px] min-w-0 max-w-full overflow-x-hidden overflow-y-auto rounded-md bg-content-area"
        >
          {unifiedDiffResult.files.map((parsedFile, index) => (
            <div
              key={parsedFile.cacheKey ?? `${parsedFile.name}:${index}`}
              className="min-w-0 max-w-full overflow-x-hidden border-b border-border/50 last:border-b-0"
            >
              <FileDiff fileDiff={parsedFile} options={unifiedDiffOptions} />
            </div>
          ))}
        </div>
      </UnifiedDiffErrorBoundary>
    )
  }

  if (!oldStr && !newStr) {
    return (
      <div className="text-[12px] text-muted-foreground">
        {result || '编辑成功'}
      </div>
    )
  }

  if (!fileDiff) {
    return (
      <div className="text-[12px] text-muted-foreground">
        {result || '编辑成功'}
      </div>
    )
  }

  return (
    <div className="rounded-md overflow-x-hidden overflow-y-auto bg-content-area max-h-[400px]">
      <FileDiff fileDiff={fileDiff} options={options} />
    </div>
  )
}

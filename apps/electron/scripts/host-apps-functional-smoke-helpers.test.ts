import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { assertIsolatedLayout, directorySize, extractArtifactRoot, outputChecks } from './host-apps-functional-smoke-helpers'

const roots: string[] = []
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })))

describe('functional Host App smoke helpers', () => {
  test('parses successful lifecycle output and artifact root', () => {
    const output = '[smoke:host-apps-install] proma:active:available,open-design:stopped:available,openscience:stopped:available\n[smoke:host-apps-install] ok\n[smoke:host-apps-install] keeping artifacts at /tmp/run-a\n'
    expect(extractArtifactRoot(output)).toBe('/tmp/run-a')
    expect(outputChecks(output).map((check) => check.status)).toEqual(['PASS', 'PASS', 'PASS'])
  })

  test('checks isolated roots and sums disk usage without following symlinks', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'functional-host-app-helper-'))
    roots.push(root)
    for (const relative of ['user-data', 'host-state', 'simulator/vendor/open-design', 'simulator/vendor/openscience', '.proma-dev']) {
      mkdirSync(path.join(root, relative), { recursive: true })
    }
    writeFileSync(path.join(root, 'host-state', 'sample.bin'), Buffer.alloc(17))
    expect(assertIsolatedLayout(root).every((check) => check.status === 'PASS')).toBe(true)
    expect(directorySize(root)).toBe(17)
  })

  test('does not treat incomplete output as a pass', () => {
    expect(outputChecks('[smoke:host-apps-install] failed').every((check) => check.status === 'FAIL')).toBe(true)
  })
})


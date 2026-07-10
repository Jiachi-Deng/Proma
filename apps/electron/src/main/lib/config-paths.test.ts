import { describe, expect, test } from 'bun:test'
import path from 'node:path'
import {
  PROMA_CONFIG_DIR_ENV,
  resolvePromaConfigDir,
} from './config-paths'

describe('Proma config directory resolution', () => {
  test('uses the normal home-relative directory without an override', () => {
    expect(resolvePromaConfigDir({
      env: {},
      homeDir: '/Users/example',
      configDirName: '.proma-dev',
    })).toBe('/Users/example/.proma-dev')
  })

  test('uses a normalized absolute override without changing HOME', () => {
    const root = path.parse(process.cwd()).root
    const override = path.join(root, 'tmp', 'proma-dogfood', '..', 'isolated')
    expect(resolvePromaConfigDir({
      env: { [PROMA_CONFIG_DIR_ENV]: override },
      homeDir: '/Users/real-user',
      configDirName: '.proma-dev',
    })).toBe(path.resolve(override))
  })

  test('rejects empty, padded, relative, and filesystem-root overrides', () => {
    const invalid = ['', ' /tmp/proma ', 'relative/proma', path.parse(process.cwd()).root]
    for (const override of invalid) {
      expect(() => resolvePromaConfigDir({
        env: { [PROMA_CONFIG_DIR_ENV]: override },
      })).toThrow(PROMA_CONFIG_DIR_ENV)
    }
  })
})

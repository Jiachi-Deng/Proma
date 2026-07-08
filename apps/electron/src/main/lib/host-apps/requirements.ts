import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import type { HostAppErrorInfo, HostAppManifest, HostAppRuntimeRequirement } from '@proma/shared'

export interface HostAppRequirementContext {
  cwd: string
  env: NodeJS.ProcessEnv
  workspaceRoot: string
}

export async function checkHostAppRequirements(
  manifest: HostAppManifest,
  context: HostAppRequirementContext,
): Promise<HostAppErrorInfo | null> {
  const artifactsError = checkRequiredArtifacts(manifest, context)
  if (artifactsError) return artifactsError

  for (const runtime of manifest.requirements?.runtimes ?? []) {
    const error = await checkRuntimeRequirement(runtime, context)
    if (error) {
      return {
        ...error,
        message: `${manifest.name} ${error.message}`,
      }
    }
  }

  return null
}

function checkRequiredArtifacts(
  manifest: HostAppManifest,
  context: HostAppRequirementContext,
): HostAppErrorInfo | null {
  const requiredArtifacts = manifest.adapter.requiredArtifacts ?? []
  if (requiredArtifacts.length === 0) return null

  const workspaceRoot = path.resolve(context.workspaceRoot)
  const missingArtifacts: string[] = []

  for (const artifact of requiredArtifacts) {
    const artifactPath = path.resolve(workspaceRoot, artifact)
    if (!isPathInside(artifactPath, workspaceRoot)) {
      return {
        code: 'HOST_APP_ARTIFACT_PATH_DENIED',
        message: `${manifest.name} 启动产物路径越界: ${artifact}`,
      }
    }
    if (!existsSync(artifactPath)) missingArtifacts.push(artifact)
  }

  if (missingArtifacts.length === 0) return null

  return {
    code: 'HOST_APP_ARTIFACTS_MISSING',
    message: `${manifest.name} 缺少启动产物`,
    details: [
      `缺少文件: ${missingArtifacts.join(', ')}`,
      '如果这是下载模块，请重新安装模块包；如果这是本地源码，请先构建对应 workspace 产物。',
    ].join('\n'),
  }
}

async function checkRuntimeRequirement(
  runtime: HostAppRuntimeRequirement,
  context: HostAppRequirementContext,
): Promise<HostAppErrorInfo | null> {
  const result = await readRuntimeVersion(runtime, context)
  if (!result.ok) {
    return {
      code: 'HOST_APP_RUNTIME_MISSING',
      message: `需要 ${runtime.name}，但启动前检查失败`,
      details: [result.error, runtime.installHint].filter(Boolean).join('\n'),
    }
  }

  const currentVersion = parseSemver(result.output)
  const minVersion = runtime.minVersion ? parseSemver(runtime.minVersion) : null
  const maxVersionExclusive = runtime.maxVersionExclusive ? parseSemver(runtime.maxVersionExclusive) : null
  if (!currentVersion || (runtime.minVersion && !minVersion) || (runtime.maxVersionExclusive && !maxVersionExclusive)) {
    return {
      code: 'HOST_APP_RUNTIME_VERSION_UNKNOWN',
      message: `无法确认 ${runtime.name} 版本是否满足 ${formatVersionRequirement(runtime)}`,
      details: [`version output: ${result.output}`, runtime.installHint].filter(Boolean).join('\n'),
    }
  }

  if (minVersion && compareSemver(currentVersion, minVersion) < 0) {
    return {
      code: 'HOST_APP_RUNTIME_VERSION_UNSUPPORTED',
      message: `需要 ${runtime.name} ${formatVersionRequirement(runtime)}，当前是 ${formatSemver(currentVersion)}`,
      details: runtime.installHint,
    }
  }

  if (maxVersionExclusive && compareSemver(currentVersion, maxVersionExclusive) >= 0) {
    return {
      code: 'HOST_APP_RUNTIME_VERSION_UNSUPPORTED',
      message: `需要 ${runtime.name} ${formatVersionRequirement(runtime)}，当前是 ${formatSemver(currentVersion)}`,
      details: runtime.installHint,
    }
  }

  return null
}

function readRuntimeVersion(
  runtime: HostAppRuntimeRequirement,
  context: HostAppRequirementContext,
): Promise<{ ok: true; output: string } | { ok: false; error: string }> {
  return new Promise((resolve) => {
    const child = spawn(runtime.command, runtime.versionArgs ?? ['--version'], {
      cwd: context.cwd,
      env: context.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      resolve({ ok: false, error: `${runtime.command} version check timed out` })
    }, 5000)

    let settled = false
    let stdout = ''
    let stderr = ''
    const finish = (result: { ok: true; output: string } | { ok: false; error: string }) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }

    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdout += chunk.toString()
    })
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderr += chunk.toString()
    })
    child.once('error', (error) => {
      finish({ ok: false, error: error.message })
    })
    child.once('exit', (code) => {
      const output = `${stdout}\n${stderr}`.trim()
      if (code === 0 && output) {
        finish({ ok: true, output })
      } else {
        finish({ ok: false, error: output || `${runtime.command} exited with code ${code ?? 'unknown'}` })
      }
    })
  })
}

function parseSemver(value: string): [number, number, number] | null {
  const match = value.match(/(\d+)\.(\d+)\.(\d+)/)
  if (!match) return null

  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

function compareSemver(current: [number, number, number], minimum: [number, number, number]): number {
  const [currentMajor, currentMinor, currentPatch] = current
  const [minimumMajor, minimumMinor, minimumPatch] = minimum
  const pairs: Array<[number, number]> = [
    [currentMajor, minimumMajor],
    [currentMinor, minimumMinor],
    [currentPatch, minimumPatch],
  ]

  for (const [currentPart, minimumPart] of pairs) {
    const diff = currentPart - minimumPart
    if (diff !== 0) return diff
  }

  return 0
}

function formatSemver(version: [number, number, number]): string {
  return version.join('.')
}

function formatVersionRequirement(runtime: HostAppRuntimeRequirement): string {
  return [
    runtime.minVersion ? `>= ${runtime.minVersion}` : null,
    runtime.maxVersionExclusive ? `< ${runtime.maxVersionExclusive}` : null,
  ].filter(Boolean).join(' ') || '当前要求'
}

function isPathInside(childPath: string, parentPath: string): boolean {
  const relativePath = path.relative(parentPath, childPath)
  return relativePath === '' || (!relativePath.startsWith('..') && !path.isAbsolute(relativePath))
}

#!/usr/bin/env bun

import { spawnSync } from 'node:child_process'
import path from 'node:path'

const repoRoot = path.resolve(import.meta.dir, '../../..')

const steps = [
  {
    label: 'runtime contracts and Claude compatibility tests',
    command: 'bun',
    args: [
      'test',
      'packages/shared/src/types/agent-runtime.test.ts',
      'packages/shared/src/types/agent-presentation.test.ts',
      'packages/shared/src/types/codex-runtime.test.ts',
      'packages/shared/src/types/agent-host-interaction.test.ts',
      'packages/shared/src/types/agent-host-runtime.test.ts',
      'apps/electron/src/main/lib/agent-presentation/presentation-id.test.ts',
      'apps/electron/src/main/lib/agent-presentation/agent-presentation-boundary.test.ts',
      'apps/electron/src/main/lib/agent-presentation-ipc.test.ts',
      'apps/electron/src/main/lib/agent-presentation/claude-presentation-projector.test.ts',
      'apps/electron/src/main/lib/agent-presentation/claude-presentation-source.test.ts',
      'apps/electron/src/main/lib/agent-presentation/codex-presentation-projector.test.ts',
      'apps/electron/src/main/lib/agent-presentation/codex-presentation-source.test.ts',
      'apps/electron/src/main/lib/agent-presentation/presentation-source-fingerprint.test.ts',
      'apps/electron/src/main/lib/agent-presentation/presentation-sidecar-store.test.ts',
      'apps/electron/src/main/lib/agent-presentation/presentation-rebuild-coordinator.test.ts',
      'apps/electron/src/main/lib/agent-presentation/presentation-rebuild-service.test.ts',
      'apps/electron/src/main/lib/agent-presentation/presentation-source-to-sidecar.test.ts',
      'apps/electron/src/main/lib/config-paths.test.ts',
      'apps/electron/src/main/lib/agent-host-interaction-service.test.ts',
      'apps/electron/src/main/lib/agent-host-interaction-ipc.test.ts',
      'apps/electron/src/main/lib/agent-host-interaction-trust.test.ts',
      'apps/electron/src/main/lib/host-agent-broker/event-replay-buffer.test.ts',
      'apps/electron/src/main/lib/host-agent-broker/module-grant.test.ts',
      'apps/electron/src/main/lib/host-agent-broker/server.test.ts',
      'apps/electron/src/main/lib/host-agent-broker/runtime-session-registry.test.ts',
      'apps/electron/src/main/lib/host-agent-broker/runtime-event-adapter.test.ts',
      'apps/electron/src/main/lib/host-agent-broker/runtime-executor.test.ts',
      'apps/electron/src/main/lib/host-agent-broker/host-app-grant-coordinator.test.ts',
      'apps/electron/src/main/lib/agent-orchestrator-env-boundary.test.ts',
      'apps/electron/src/main/lib/agent-session-manager.test.ts',
      'apps/electron/src/main/lib/agent-service-runtime-boundary.test.ts',
      'apps/electron/src/main/lib/agent-runtimes/runtime-contract.test.ts',
      'apps/electron/src/main/lib/agent-runtimes/runtime-router.test.ts',
      'apps/electron/src/main/lib/agent-runtimes/feature-policy.test.ts',
      'apps/electron/src/main/lib/agent-runtimes/claude/claude-runtime-env.test.ts',
      'apps/electron/src/main/lib/agent-runtimes/claude/claude-runtime-controller.test.ts',
      'apps/electron/src/main/lib/agent-runtimes/codex/protocol-metadata.test.ts',
      'apps/electron/src/main/lib/agent-runtimes/codex/app-server-transport.test.ts',
      'apps/electron/src/main/lib/agent-runtimes/codex/app-server-supervisor.test.ts',
      'apps/electron/src/main/lib/agent-runtimes/codex/node-process-adapter.test.ts',
      'apps/electron/src/main/lib/agent-runtimes/codex/managed-app-server.test.ts',
      'apps/electron/src/main/lib/agent-runtimes/codex/profile-store.test.ts',
      'apps/electron/src/main/lib/agent-runtimes/codex/runtime-config.test.ts',
      'apps/electron/src/main/lib/agent-runtimes/codex/runtime-event-translator.test.ts',
      'apps/electron/src/main/lib/agent-runtimes/codex/auth-coordinator.test.ts',
      'apps/electron/src/main/lib/agent-runtimes/codex/codex-mcp-config.test.ts',
      'apps/electron/src/main/lib/agent-runtimes/codex/codex-mcp-coordinator.test.ts',
      'apps/electron/src/main/lib/agent-runtimes/codex/runtime-mcp-service.test.ts',
      'apps/electron/src/main/lib/agent-runtimes/codex/redacting-log-sink.test.ts',
      'apps/electron/src/main/lib/agent-runtimes/codex/artifacts/catalog.test.ts',
      'apps/electron/src/main/lib/agent-runtimes/codex/artifacts/release-trust.test.ts',
      'apps/electron/src/main/lib/agent-runtimes/codex/artifacts/release-catalog.test.ts',
      'apps/electron/src/main/lib/agent-runtimes/codex/artifacts/distribution-manager.test.ts',
      'apps/electron/src/main/lib/agent-runtimes/codex/artifacts/signature.test.ts',
      'apps/electron/src/main/lib/agent-runtimes/codex/artifacts/installer.test.ts',
      'apps/electron/src/main/lib/agent-runtimes/codex/runtime-event-store.test.ts',
      'apps/electron/src/main/lib/agent-runtimes/codex/codex-compat-projector.test.ts',
      'apps/electron/src/main/lib/agent-runtimes/codex/codex-compatibility-bridge.test.ts',
      'apps/electron/src/main/lib/agent-runtimes/codex/codex-display-golden.test.ts',
      'apps/electron/src/main/lib/agent-runtimes/codex/codex-execution-policy.test.ts',
      'apps/electron/src/main/lib/agent-runtimes/codex/codex-host-file-changes.test.ts',
      'apps/electron/src/main/lib/agent-runtimes/codex/codex-server-request-bridge.test.ts',
      'apps/electron/src/main/lib/agent-runtimes/codex/codex-host-interaction-coordinator.test.ts',
      'apps/electron/src/main/lib/agent-runtimes/codex/codex-host-interaction-e2e.test.ts',
      'apps/electron/src/main/lib/agent-runtimes/codex/codex-workspace-write-e2e.test.ts',
      'apps/electron/src/main/lib/agent-runtimes/codex/codex-runtime-controller.test.ts',
      'apps/electron/src/main/lib/agent-runtimes/codex/codex-runtime-recovery.test.ts',
      'apps/electron/src/main/lib/agent-runtimes/codex/runtime-setup-service.test.ts',
      'apps/electron/src/main/lib/agent-runtimes/codex/codex-runtime-host.test.ts',
      'apps/electron/src/main/lib/agent-runtimes/codex/codex-runtime-ipc-contract.test.ts',
      'apps/electron/src/renderer/lib/agent-runtime-ui-policy.test.ts',
      'apps/electron/src/renderer/lib/agent-runtime-message-policy.test.ts',
      'apps/electron/src/renderer/lib/dock-badge-count.test.ts',
      'apps/electron/src/renderer/lib/host-interaction-state.test.ts',
      'apps/electron/src/renderer/atoms/agent-atoms-presentation-cache.test.ts',
      'apps/electron/src/renderer/components/settings/CodexRuntimeSettings.test.ts',
      'apps/electron/src/renderer/components/agent/AgentView-runtime-policy.test.ts',
      'apps/electron/src/renderer/components/agent/agent-presentation-history.test.ts',
      'apps/electron/src/renderer/components/agent/AgentDurationBadge.test.tsx',
      'apps/electron/src/renderer/components/agent/presentation-sdk-footer.test.ts',
      'apps/electron/src/renderer/components/agent/presentation-sdk-fallback.test.ts',
      'apps/electron/src/renderer/components/agent/PresentationMessageHistory.test.tsx',
      'apps/electron/src/renderer/components/agent/PresentationToolBlock.test.tsx',
      'apps/electron/src/renderer/components/agent/PresentationFileChangeBlock.test.tsx',
      'apps/electron/src/renderer/components/agent/PresentationApprovalBlock.test.tsx',
      'apps/electron/src/renderer/components/agent/HostInteractionBanner.test.tsx',
      'apps/electron/src/renderer/components/agent/HostInteractionBannerContainer.test.ts',
      'apps/electron/src/renderer/components/agent/tool-result-renderers/edit-result.test.ts',
      'apps/electron/scripts/package-codex-runtime.test.ts',
      'apps/electron/scripts/sign-codex-runtime.test.ts',
      'apps/electron/scripts/smoke-codex-runtime-write.test.ts',
      'apps/electron/scripts/smoke-codex-runtime-mcp.test.ts',
      'apps/electron/scripts/smoke-codex-runtime-steer.test.ts',
    ],
  },
  {
    label: 'trusted Codex runtime IPC tests',
    command: 'bun',
    args: [
      'test',
      'apps/electron/src/main/lib/agent-runtimes/codex/codex-runtime-ipc.test.ts',
    ],
  },
  {
    label: 'shared typecheck',
    command: 'bun',
    args: ['run', '--filter=@proma/shared', 'typecheck'],
  },
  {
    label: 'electron typecheck',
    command: 'bun',
    args: ['run', '--filter=@proma/electron', 'typecheck'],
  },
] as const

console.log('[quality:agent-runtimes] starting')
for (const step of steps) {
  const startedAt = Date.now()
  console.log(`[quality:agent-runtimes] step: ${step.label}`)
  const result = spawnSync(step.command, [...step.args], {
    cwd: repoRoot,
    env: process.env,
    stdio: 'inherit',
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(
      `[quality:agent-runtimes] step failed: ${step.label} exit=${String(result.status)}`,
    )
  }
  console.log(
    `[quality:agent-runtimes] step ok: ${step.label} (${Date.now() - startedAt}ms)`,
  )
}
console.log('[quality:agent-runtimes] ok')

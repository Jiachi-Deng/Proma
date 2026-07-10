/**
 * Shared type definitions for proma
 */

// Placeholder types - will be expanded as needed
export interface Workspace {
  id: string
  name: string
  path: string
}

// 运行时相关类型
export * from './runtime'

// 渠道（AI 供应商）相关类型
export * from './channel'

// 代理配置相关类型
export * from './proxy'

// Chat 相关类型
export * from './chat'

// Agent 相关类型
export * from './agent'

// Agent Runtime 公共契约
export * from './agent-runtime'

// Runtime-neutral Agent 展示投影契约
export * from './agent-presentation'

// Agent Host interaction broker 的 renderer-safe 公共契约
export * from './agent-host-interaction'

// Workspace module 使用的 Host Agent HTTP/SSE wire contract
export * from './agent-host-runtime'

// Codex runtime hidden setup 的 renderer-safe 公共契约
export * from './codex-runtime'

// Agent Provider 适配器接口
export * from './agent-provider'

// 环境检测相关类型
export * from './environment'

// 第三方安装包（Git、Node.js 等）相关类型
export * from './installer'

// GitHub Release 相关类型
export * from './github'

// 系统提示词相关类型
export * from './system-prompt'

// Chat 工具（function calling）相关类型
export * from './chat-tool'

// 飞书集成相关类型
export * from './feishu'

// 钉钉集成相关类型
export * from './dingtalk'

// 微信集成相关类型
export * from './wechat'

// 定时任务（Automation）相关类型
export * from './automation'

// Host App（Proma-as-Host Phase 1）相关类型
export * from './host-app'

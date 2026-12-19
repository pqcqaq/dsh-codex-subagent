// Migrated from dsh-subagent-bridge v1.0.0 (MIT, Dogtiti); legacy dynamic bridge code is incrementally typed.
/** Loopback MCP and the optional local panel for Bridge-managed DSH workers. */
import { claimFiles } from './src/instance.js'
import { dashboardRoute } from './src/dashboard.js'
import { onSessionEvent } from './src/tracking.js'
import { createApi } from './src/api.js'
import { createBridgeServer, loadOrCreateToken, writeEndpointFile } from './src/http.js'
import { loadWorkers } from './src/registry.js'
import { resolveSettings } from './src/settings.js'
import { nativeSettingsRoute } from './src/native-settings.js'
import { createBridgeState } from './src/registry.js'
import type { BridgeState, HostContext } from './src/types.js'

export const name = 'codex-subagent'

interface ConnectionRoute { path: string; methods?: string[]; requestBody?: string; fetch(request: Request): Promise<Response> | Response }
interface InjectionHost {
  effect(callback: () => void | (() => void) | (() => Promise<void>)): void
  connection: { fetch: { register(route: ConnectionRoute): () => void } }
}
interface PluginContext extends HostContext {
  inject(names: string[], callback: (host: InjectionHost) => void): void
  effect(callback: () => void | (() => void) | (() => Promise<void>), label?: string): void
}

export function apply(ctx: PluginContext, config: Parameters<typeof resolveSettings>[0] = {}) {
  const settings = resolveSettings(config)
  // The first-party DSH settings page stays reachable even while the bridge is
  // switched off. It edits this plugin's profile entry through configEditor.
  if (typeof ctx.inject === 'function') {
    ctx.inject(['connection'], host => {
      host.effect(() => host.connection.fetch.register(nativeSettingsRoute(ctx)))
    })
  }
  if (settings.enabled !== true) return

  const state: BridgeState = createBridgeState({
    reserved: new Map<string, string>(),
    openQuestions: new Map(),
    questionAnswerers: new Map(),
  })
  const api = createApi(ctx, state, settings, { deferApprovals: true })
  ctx.effect(() => {
    let bridge: ReturnType<typeof createBridgeServer> | undefined
    let release: (() => Promise<void>) | undefined
    let online = false
    const cleanup = async () => {
      online = false
      state.approvalCleanup?.()
      await bridge?.close()
      await state.saving
      await release?.()
    }
    const ready = (async () => {
      release = await claimFiles(settings)
      if (state.disposed) return
      const token = await loadOrCreateToken(settings.endpointFile)
      if (state.disposed) return
      bridge = createBridgeServer({ api, token, port: settings.port, isReady: () => online && !state.disposed })
      await bridge.listen()
      if (state.disposed) return
      await loadWorkers(settings, state)
      if (state.registryError) throw new Error(state.registryError)
      if (state.disposed) return
      await writeEndpointFile(settings.endpointFile, {
        url: bridge.url, port: bridge.port, token, pid: process.pid, startedAt: new Date().toISOString(),
      })
      if (state.disposed) return
      ctx.on?.('session/event', (
        session: Parameters<typeof onSessionEvent>[3],
        event: Parameters<typeof onSessionEvent>[4],
      ) => onSessionEvent(ctx, state, settings, session, event))
      if (settings.dashboard) ctx.inject(['connection'], host => {
        host.effect(() => host.connection.fetch.register(dashboardRoute(ctx, api, ready)))
      })
      /* Register the approval waterfall last and only on a healthy start, so
       * failed binds leave no listeners and panel registration order is stable. */
      state.installApprovalRouting?.()
      online = true
      ctx.logger?.info?.(`dsh-codex-subagent: MCP endpoint on http://127.0.0.1:${bridge.port}/mcp`)
    })().catch(async error => {
      state.disposed = true
      await cleanup()
      const message = error instanceof Error ? error.message : String(error)
      ctx.logger?.warn?.(`dsh-codex-subagent: could not start on port ${settings.port}: ${message}`)
    })
    return async () => {
      state.disposed = true
      for (const off of state.scopedTools?.values() ?? []) off()
      state.scopedTools?.clear()
      for (const waiter of state.openQuestions?.values() ?? []) waiter.fail(new Error('Bridge stopped'))
      for (const off of state.questionAnswerers?.values() ?? []) off()
      await ready
      await cleanup()
    }
  }, 'dsh-codex-subagent: mcp endpoint')
}

export { createApi } from './src/api.js'
export { createBridgeServer, handleJsonRpc } from './src/http.js'
export { attachQuestionAnswerer, pendingQuestion } from './src/questions.js'
export { operationReport, sumUsage } from './src/operations.js'
export { saveWorkers, loadWorkers } from './src/registry.js'
export { Config } from './src/settings.js'

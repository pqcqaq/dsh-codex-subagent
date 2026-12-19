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
import { claimRuntime, hasLiveRuntime } from './src/handoff.js'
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

  const runtime = claimRuntime(settings, () => createBridgeState({
    reserved: new Map<string, string>(),
    openQuestions: new Map(),
    questionAnswerers: new Map(),
  }))
  const state: BridgeState = runtime.state
  const api = createApi(ctx, state, settings, { deferApprovals: true })
  ctx.effect(() => {
    let bridge: ReturnType<typeof createBridgeServer> | undefined
    let release: (() => Promise<void>) | undefined
    let online = false
    let stopping = false
    let cleaning: Promise<void> | undefined
    const cleanup = (): Promise<void> => {
      online = false
      return cleaning ??= (async () => {
        state.approvalCleanup?.()
        await bridge?.close()
        await state.saving
        await release?.()
      })()
    }
    const ready = (async () => {
      release = await claimFiles(settings)
      if (state.disposed || stopping) return
      const token = await loadOrCreateToken(settings.endpointFile)
      if (state.disposed || stopping) return
      bridge = createBridgeServer({ api, token, port: settings.port, isReady: () => online && !stopping && !state.disposed })
      await bridge.listen()
      if (state.disposed || stopping) return
      /* An HMR successor adopts the complete in-memory runtime. Reading the
       * disk snapshot here would replace live records and cancel waiters. */
      if (!runtime.adopted) await loadWorkers(settings, state)
      if (state.registryError) throw new Error(state.registryError)
      if (state.disposed || stopping) return
      await writeEndpointFile(settings.endpointFile, {
        url: bridge.url, port: bridge.port, token, pid: process.pid, startedAt: new Date().toISOString(),
      })
      if (state.disposed || stopping) return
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
      stopping = true
      await cleanup()
      runtime.release(runtime.adopted || hasLiveRuntime(state))
      const message = error instanceof Error ? error.message : String(error)
      ctx.logger?.warn?.(`dsh-codex-subagent: could not start on port ${settings.port}: ${message}`)
    })
    return async () => {
      stopping = true
      await ready
      await cleanup()
      /* Keep live in-memory state during DSH's hot-reload handoff window.
       * With no successor the lease timer performs final cancellation. */
      runtime.release(hasLiveRuntime(state))
    }
  }, 'dsh-codex-subagent: mcp endpoint')
}

export { createApi } from './src/api.js'
export { createBridgeServer, handleJsonRpc } from './src/http.js'
export { attachQuestionAnswerer, pendingQuestion } from './src/questions.js'
export { operationReport, sumUsage } from './src/operations.js'
export { saveWorkers, loadWorkers } from './src/registry.js'
export { Config } from './src/settings.js'

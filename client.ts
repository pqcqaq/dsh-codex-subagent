// Native DSH client entry. This file deliberately uses React.createElement (no
// JSX/bundler) because DSH loads the compiled module directly in its webview.
export {}

type Strategy = 'round_robin' | 'random'
interface Candidate { model: string; reasoningEffort?: string }
interface RouteValue { pool: Candidate[]; fallback: Candidate[]; strategy: Strategy }
interface RoutePayload { pool: Candidate[]; fallback: Candidate[]; strategy: Strategy }
interface CatalogEffort { id: string; name?: string }
interface CatalogModel {
  key: string
  provider: string
  providerName?: string
  id: string
  name?: string
  defaultEffort?: string
  efforts?: CatalogEffort[]
}
interface CatalogOption { id: string; zh?: string; en?: string }
interface ModelCatalog {
  models?: CatalogModel[]
  routeTypes?: CatalogOption[]
  strategies?: CatalogOption[]
  modes?: CatalogOption[]
  currencies?: string[]
  warnings?: object[]
  revisions?: number[]
  concurrency?: number[]
}
interface SnapshotRoute { pool?: Array<string | Candidate>; fallback?: Array<string | Candidate>; strategy?: string }
interface SnapshotPreferences {
  mode?: string
  planner?: string | Candidate
  executor?: SnapshotRoute | null
  routes?: Record<string, SnapshotRoute>
  concurrency?: string | number
  maxRevisions?: string | number
  independentReview?: boolean
  escalate?: boolean
  compactTools?: boolean
}
interface SnapshotAdvanced {
  port?: string | number
  maxWorkers?: string | number
  taskTimeoutSeconds?: string | number
  approvalTimeoutSeconds?: string | number
  readWaitSeconds?: string | number
  maxResultChars?: string | number
  workerTtlMs?: string | number
  maxHops?: string | number
  dispatchPerMinute?: string | number
  dispatchWindowMs?: string | number
  assumeDefaults?: boolean
  assumptionPolicy?: string
  worktreeRoot?: string
}
interface SnapshotBudget { currency?: string; dailyBudget?: string | number | null; taskBudget?: string | number | null }
interface SettingsSnapshot {
  ok?: boolean
  error?: string
  revision?: string
  effective?: { enabled?: boolean; dashboard?: boolean; approvals?: boolean }
  preferences?: SnapshotPreferences
  advanced?: SnapshotAdvanced
  budget?: SnapshotBudget
  catalog?: ModelCatalog
}
interface Preferences {
  mode: string
  planner: 'caller' | Candidate
  executor: RouteValue | null
  routes: Record<string, RouteValue>
  concurrency: string
  maxRevisions: string
  independentReview: boolean
  escalate: boolean
  compactTools: boolean
}
interface BudgetDraft { currency: string; dailyBudget: string; taskBudget: string }
interface AdvancedDraft {
  port: string
  maxWorkers: string
  taskTimeoutSeconds: string
  approvalTimeoutSeconds: string
  readWaitSeconds: string
  maxResultChars: string
  workerTtlMs: string
  maxHops: string
  dispatchPerMinute: string
  dispatchWindowMs: string
  assumeDefaults: boolean
  assumptionPolicy: string
  worktreeRoot: string
}
interface Draft {
  enabled: boolean
  dashboard: boolean
  approvals: boolean
  preferences: Preferences
  budget: BudgetDraft
  advanced: AdvancedDraft
}
interface OrchestratorChange {
  mode: string
  planner: 'caller' | Candidate
  executor?: RoutePayload
  routes: Record<string, RoutePayload>
  concurrency: number
  maxRevisions: number
  independentReview: boolean
  escalate: boolean
  compactTools: boolean
}
type ChangeValue = string | number | boolean | null | undefined | OrchestratorChange
type Changes = Record<string, ChangeValue>
type NumericAdvancedKey =
  | 'port' | 'maxWorkers' | 'taskTimeoutSeconds' | 'approvalTimeoutSeconds'
  | 'readWaitSeconds' | 'maxResultChars' | 'workerTtlMs' | 'maxHops'
  | 'dispatchPerMinute' | 'dispatchWindowMs'

interface EventTargetValue { value: string; checked: boolean }
interface InputEventLike { target: EventTargetValue }
interface KeyboardEventLike { key: string; ctrlKey: boolean; metaKey: boolean; preventDefault(): void }
type Handler = (event: InputEventLike) => void
type PropValue = string | number | boolean | null | undefined | Handler | object | PropValue[]
type Props = { [key: string]: PropValue }
interface ReactElementValue { readonly __reactElement?: never }
type ReactNode = ReactElementValue | string | number | boolean | null | undefined | ReactNode[]
type ComponentFunction<P> = (props: P) => ReactNode
type ElementType = string | ComponentFunction<never>
interface HFactory {
  (type: string, props?: Props | null, ...children: ReactNode[]): ReactNode
  <P>(type: ComponentFunction<P>, props: P, ...children: ReactNode[]): ReactNode
  (type: ElementType, props: Props | null, ...children: ReactNode[]): ReactNode
}
type StateUpdate<S> = S | ((previous: S) => S)
type HookDependency = object | string | number | boolean | null | undefined
interface RefValue<T> { current: T }
interface ReactRuntime {
  createElement(type: ElementType, props: Props | null, ...children: ReactNode[]): ReactNode
  useState<S>(initial: S | (() => S)): [S, (next: StateUpdate<S>) => void]
  useEffect(effect: () => void | (() => void), dependencies?: readonly HookDependency[]): void
  useRef<T>(initial: T): RefValue<T>
  useCallback<T>(callback: T, dependencies?: readonly HookDependency[]): T
  Fragment: ElementType
}
interface SlotsRegistry {
  inject(name: string, callback: () => void): void
  register(options: { name: string; id: string; order?: number; label?: () => string }, component: ElementType): () => void
}
interface ClientContext { slots: SlotsRegistry }
interface ClientModule { inject: string[]; apply(context: ClientContext): void }

declare global {
  interface Window {
    __ModuleLoader__: { load(definition: { id: string; factory: (require: (id: string) => ReactRuntime) => ClientModule }): void }
  }
}

window.__ModuleLoader__.load({
  id: 'dsh-codex-subagent',
  factory(require): ClientModule {
    const React = require('react')
    const h = React.createElement as HFactory
    const { useState, useEffect, useRef, useCallback } = React

    const isZh = () => (document.documentElement.lang || navigator.language || '').toLowerCase().startsWith('zh')
    const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value))
    const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))
    const endpoint = 'api/codex-subagent/settings'

    function Entry(): ReactNode {
      const [visible, show] = useState(false)
      useEffect(() => {
        const controller = new AbortController()
        let retry: ReturnType<typeof setTimeout> | undefined
        const probe = async (attempt: number): Promise<void> => {
          try {
            const response = await fetch('api/codex-subagent?asset=probe', { signal: controller.signal })
            if (response.ok) {
              const probeResult: { enabled?: boolean } = await response.json()
              show(probeResult.enabled === true)
              return
            }
            if (![404, 503].includes(response.status)) return
          } catch { /* The host may still be starting. */ }
          if (!controller.signal.aborted && attempt < 3)
            retry = setTimeout(() => probe(attempt + 1), 300 * 2 ** attempt)
        }
        void probe(0)
        return () => {
          controller.abort()
          clearTimeout(retry)
        }
      }, [])
      if (!visible) return null
      const label = isZh() ? '任务' : 'Tasks'
      return h('a', {
        href: 'api/codex-subagent', target: '_blank', rel: 'noopener noreferrer',
        title: 'DSH Codex Subagent · ' + label,
        style: { color: 'inherit', fontSize: '13px', padding: '4px 6px', whiteSpace: 'nowrap', textDecoration: 'none' },
      }, label)
    }

    // ---------------------------------------------------------------------
    // Styling: consume DSH's theme tokens, with legible fallbacks for older
    // hosts. All selectors are scoped to this page.
    // ---------------------------------------------------------------------
    const css = `
.dcs-page{--dcs-text:var(--dsw-alias-label-primary,#172033);--dcs-muted:var(--dsw-alias-label-secondary,#647084);--dcs-card:var(--dsw-alias-settings-card-fill,#ffffff);--dcs-line:var(--dsw-alias-border-l3,#dce3ec);--dcs-soft:var(--dsw-alias-bg-layer-1,#f4f7fb);--dcs-accent:var(--dsw-alias-button-primary-fill,#2563eb);--dcs-danger:var(--dsw-alias-state-error-primary,#c53b3b);--dcs-ok:#17835b;max-width:920px;margin:0 auto;padding:28px 20px 18px;box-sizing:border-box;color:var(--dcs-text);font-size:14px;line-height:1.55;font-family:inherit}
.dcs-page *{box-sizing:border-box}
.dcs-page button,.dcs-page input,.dcs-page select,.dcs-page textarea{font:inherit;color:inherit}
.dcs-head{display:flex;align-items:flex-start;justify-content:space-between;gap:18px;margin-bottom:22px}
.dcs-brand{display:flex;gap:14px;align-items:center;min-width:0}
.dcs-mark{width:48px;height:48px;flex:0 0 48px;border-radius:15px;display:grid;place-items:center;background:linear-gradient(140deg,#2563eb 0%,#5b45e0 55%,#0f9b8e 100%);color:white;font-weight:750;font-size:15px;letter-spacing:-.5px;box-shadow:0 8px 22px rgba(46,86,210,.24)}
.dcs-title{margin:0;font-size:25px;line-height:1.25;font-weight:720;letter-spacing:-.35px}
.dcs-sub{margin:5px 0 0;color:var(--dcs-muted);font-size:13px;max-width:640px}
.dcs-head-actions{display:flex;gap:8px;align-items:center;flex-shrink:0}
.dcs-pill{display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border-radius:999px;font-size:12px;font-weight:620;background:var(--dcs-soft);color:var(--dcs-muted);white-space:nowrap}
.dcs-pill i{width:7px;height:7px;border-radius:50%;background:currentColor;display:inline-block}
.dcs-pill.on{background:rgba(23,131,91,.11);color:var(--dcs-ok)}
.dcs-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:34px;padding:6px 13px;border:1px solid var(--dcs-line);border-radius:10px;background:var(--dcs-card);cursor:pointer;font-weight:600;font-size:13px;transition:border-color .15s,background .15s,transform .08s}
.dcs-btn:hover:not(:disabled){border-color:var(--dcs-accent)}
.dcs-btn:active:not(:disabled){transform:translateY(1px)}
.dcs-btn:disabled{opacity:.48;cursor:not-allowed}
.dcs-btn.primary{background:var(--dcs-accent);border-color:var(--dcs-accent);color:#fff;box-shadow:0 5px 14px rgba(37,99,235,.2)}
.dcs-btn.ghost{border-color:transparent;background:transparent;color:var(--dcs-muted)}
.dcs-btn.ghost:hover:not(:disabled){background:var(--dcs-soft);color:var(--dcs-text)}
.dcs-btn.danger{color:var(--dcs-danger)}
.dcs-btn.small{min-height:28px;padding:4px 9px;font-size:12px;border-radius:8px}
.dcs-card{background:var(--dcs-card);border:1px solid var(--dcs-line);border-radius:18px;padding:20px 22px;margin-bottom:16px;box-shadow:0 1px 2px rgba(15,23,42,.025)}
.dcs-card-head{display:flex;align-items:center;gap:10px;margin-bottom:5px}
.dcs-card-kicker{width:27px;height:27px;display:grid;place-items:center;border-radius:9px;background:var(--dcs-soft);color:var(--dcs-accent);font-weight:700;font-size:12px}
.dcs-card h2{font-size:16px;line-height:1.35;margin:0;font-weight:680;letter-spacing:-.1px}
.dcs-card-desc{margin:0 0 14px 37px;color:var(--dcs-muted);font-size:12.5px}
.dcs-row{display:flex;align-items:center;justify-content:space-between;gap:24px;padding:13px 0}
.dcs-row+.dcs-row{border-top:1px solid var(--dcs-line)}
.dcs-row-text{min-width:0}
.dcs-row-title{font-weight:600;font-size:13.5px}
.dcs-row-desc{font-size:12.3px;color:var(--dcs-muted);margin-top:2px}
.dcs-switch{position:relative;width:42px;height:24px;flex:0 0 42px;padding:0;border:0;border-radius:999px;background:var(--dcs-line);cursor:pointer;transition:background .18s}
.dcs-switch .dcs-knob{position:absolute;top:3px;left:3px;width:18px;height:18px;border-radius:50%;background:#fff;box-shadow:0 1px 4px rgba(0,0,0,.2);transition:transform .18s}
.dcs-switch.is-on{background:var(--dcs-accent)}
.dcs-switch.is-on .dcs-knob{transform:translateX(18px)}
.dcs-switch:disabled{opacity:.5;cursor:not-allowed}
.dcs-switch:focus-visible,.dcs-btn:focus-visible,.dcs-input:focus-visible,.dcs-mode:focus-visible{outline:2px solid var(--dcs-accent);outline-offset:2px}
.dcs-field-label{display:block;font-size:12.5px;font-weight:620;color:var(--dcs-muted);margin-bottom:5px}
.dcs-input{width:100%;min-height:35px;padding:6px 10px;border:1px solid var(--dcs-line);border-radius:9px;background:var(--dcs-card);outline:none;transition:border-color .15s,box-shadow .15s}
.dcs-input:hover:not(:disabled){border-color:color-mix(in srgb,var(--dcs-accent) 55%,var(--dcs-line))}
.dcs-input:focus{border-color:var(--dcs-accent);box-shadow:0 0 0 3px color-mix(in srgb,var(--dcs-accent) 14%,transparent)}
.dcs-input:disabled{opacity:.55;background:var(--dcs-soft);cursor:not-allowed}
textarea.dcs-input{resize:vertical;min-height:72px}
.dcs-grid2{display:grid;grid-template-columns:1fr 1fr;gap:14px}
.dcs-grid3{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}
.dcs-modes{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:9px;margin-bottom:18px}
.dcs-mode{text-align:left;padding:11px 11px 10px;border:1px solid var(--dcs-line);border-radius:12px;background:transparent;cursor:pointer;transition:border-color .15s,background .15s}
.dcs-mode:hover{border-color:color-mix(in srgb,var(--dcs-accent) 55%,var(--dcs-line))}
.dcs-mode.active{border-color:var(--dcs-accent);background:color-mix(in srgb,var(--dcs-accent) 7%,var(--dcs-card));box-shadow:inset 0 0 0 1px var(--dcs-accent)}
.dcs-mode-name{display:flex;align-items:center;gap:6px;font-weight:660;font-size:13px}
.dcs-mode-name i{width:8px;height:8px;border-radius:50%;border:1.5px solid var(--dcs-muted);display:inline-block;flex:0 0 8px}
.dcs-mode.active .dcs-mode-name i{border-color:var(--dcs-accent);border-width:3px}
.dcs-mode-desc{font-size:11.3px;color:var(--dcs-muted);line-height:1.45;margin-top:4px}
.dcs-subhead{font-size:13px;font-weight:670;margin:19px 0 9px;display:flex;align-items:center;gap:8px}
.dcs-subhead:first-of-type{margin-top:0}
.dcs-hint{font-size:12px;color:var(--dcs-muted);margin:5px 0 0;line-height:1.5}
.dcs-callout{padding:11px 13px;border-radius:11px;border:1px dashed var(--dcs-line);background:var(--dcs-soft);font-size:12.5px;color:var(--dcs-muted);margin-bottom:12px}
.dcs-callout.warn{border-color:color-mix(in srgb,var(--dsv-warning,#d98b19) 45%,var(--dcs-line));color:var(--dcs-text)}
.dcs-route{border:1px solid var(--dcs-line);border-radius:13px;padding:12px 13px;background:color-mix(in srgb,var(--dcs-soft) 62%,transparent)}
.dcs-candidate{display:grid;grid-template-columns:minmax(0,1.6fr) minmax(130px,.8fr) 30px;gap:8px;align-items:center;margin-bottom:8px}
.dcs-candidate.single{grid-template-columns:minmax(0,1.6fr) minmax(130px,.8fr)}
.dcs-candidate .dcs-input{background:var(--dcs-card)}
.dcs-icon-btn{width:30px;height:32px;display:grid;place-items:center;border:0;border-radius:8px;background:transparent;color:var(--dcs-muted);cursor:pointer;font-size:18px;line-height:1}
.dcs-icon-btn:hover:not(:disabled){background:color-mix(in srgb,var(--dcs-danger) 10%,transparent);color:var(--dcs-danger)}
.dcs-icon-btn:disabled{opacity:.35;cursor:not-allowed}
.dcs-add{display:inline-flex;align-items:center;gap:5px;border:1px dashed var(--dcs-line);background:transparent;color:var(--dcs-accent);font-size:12px;font-weight:600;padding:5px 10px;border-radius:8px;cursor:pointer;margin:2px 8px 2px 0}
.dcs-add:hover:not(:disabled){border-color:var(--dcs-accent);background:color-mix(in srgb,var(--dcs-accent) 5%,transparent)}
.dcs-add:disabled{opacity:.45;cursor:not-allowed}
.dcs-route-foot{display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin-top:6px}
.dcs-strategy{display:flex;align-items:center;gap:6px;font-size:12px;color:var(--dcs-muted)}
.dcs-strategy .dcs-input{width:auto;min-height:29px;padding:3px 8px;font-size:12px}
.dcs-sub-label{font-size:11.5px;color:var(--dcs-muted);margin:8px 0 5px;display:flex;align-items:center;gap:6px}
.dcs-sub-label:first-child{margin-top:0}
.dcs-route-type{border:1px solid var(--dcs-line);border-radius:13px;margin-bottom:9px;overflow:hidden}
.dcs-route-type-head{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 12px;background:color-mix(in srgb,var(--dcs-soft) 45%,transparent)}
.dcs-route-type-name{display:flex;align-items:center;gap:8px;font-weight:610;font-size:13px}
.dcs-route-type-name code{font-size:11px;color:var(--dcs-muted);font-family:ui-monospace,SFMono-Regular,Consolas,monospace}
.dcs-route-type-body{padding:11px 12px 10px}
.dcs-checkbox{display:inline-flex;align-items:center;gap:7px;font-size:12px;color:var(--dcs-muted);cursor:pointer;user-select:none}
.dcs-checkbox input{width:15px;height:15px;accent-color:var(--dcs-accent);margin:0}
.dcs-advanced{border-top:1px solid var(--dcs-line);margin-top:16px;padding-top:14px}
.dcs-advanced summary{cursor:pointer;font-size:13px;font-weight:650;list-style:none;display:flex;align-items:center;gap:7px;user-select:none}
.dcs-advanced summary::-webkit-details-marker{display:none}
.dcs-advanced summary:before{content:'›';font-size:19px;line-height:1;color:var(--dcs-muted);transform:rotate(0);transition:transform .15s}
.dcs-advanced[open] summary:before{transform:rotate(90deg)}
.dcs-advanced-body{margin-top:15px}
.dcs-banner{display:flex;align-items:flex-start;gap:9px;border-radius:11px;padding:10px 12px;font-size:12.5px;margin-bottom:14px;line-height:1.5}
.dcs-banner.error{background:color-mix(in srgb,var(--dcs-danger) 9%,var(--dcs-card));border:1px solid color-mix(in srgb,var(--dcs-danger) 35%,var(--dcs-line));color:var(--dcs-danger)}
.dcs-banner.ok{background:rgba(23,131,91,.09);border:1px solid rgba(23,131,91,.28);color:var(--dcs-ok)}
.dcs-banner.warn{background:rgba(205,132,23,.09);border:1px solid rgba(205,132,23,.3);color:var(--dcs-text)}
.dcs-banner strong{font-weight:650}
.dcs-savebar{position:sticky;bottom:14px;z-index:5;display:flex;align-items:center;justify-content:space-between;gap:16px;padding:10px 12px 10px 17px;border:1px solid var(--dcs-line);border-radius:14px;background:color-mix(in srgb,var(--dcs-card) 94%,transparent);backdrop-filter:blur(12px);box-shadow:0 8px 28px rgba(15,23,42,.12);margin-top:8px}
.dcs-save-note{font-size:12px;color:var(--dcs-muted);display:flex;align-items:center;gap:7px}
.dcs-save-note.dirty{color:var(--dcs-text);font-weight:560}
.dcs-save-note .dot{width:7px;height:7px;border-radius:50%;background:var(--dcs-ok);display:inline-block}
.dcs-save-note.dirty .dot{background:#d88a16}
.dcs-loading{display:flex;align-items:center;justify-content:center;gap:10px;min-height:240px;color:var(--dcs-muted);font-size:13px}
.dcs-spinner{width:16px;height:16px;border:2px solid var(--dcs-line);border-top-color:var(--dcs-accent);border-radius:50%;display:inline-block;animation:dcs-spin .8s linear infinite}
@keyframes dcs-spin{to{transform:rotate(360deg)}}
.dcs-empty{min-height:130px;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;color:var(--dcs-muted);padding:24px}
.dcs-empty h3{color:var(--dcs-text);font-size:16px;margin:0 0 6px}
.dcs-code{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px;background:var(--dcs-soft);padding:2px 5px;border-radius:5px;word-break:break-all}
.dcs-footer-note{font-size:11.5px;color:var(--dcs-muted);margin:12px 3px 0;text-align:center}
@media(max-width:680px){.dcs-page{padding:18px 12px 12px}.dcs-head{gap:10px;flex-wrap:wrap}.dcs-title{font-size:22px}.dcs-card{padding:16px 14px;border-radius:15px}.dcs-modes{grid-template-columns:1fr 1fr}.dcs-grid2,.dcs-grid3{grid-template-columns:1fr}.dcs-candidate{grid-template-columns:minmax(0,1fr) minmax(108px,.65fr) 30px}.dcs-card-desc{margin-left:0}.dcs-row{gap:14px}.dcs-savebar{position:sticky}.dcs-pill{display:none}}
@media(max-width:420px){.dcs-candidate{grid-template-columns:1fr 30px}.dcs-candidate .dcs-effort{grid-column:1/2}.dcs-candidate.single{grid-template-columns:1fr}.dcs-icon-btn{grid-column:2;grid-row:1}.dcs-candidate.single .dcs-effort{grid-column:1}}
`

    // ---------------------------------------------------------------------
    // Data adapters. The server sends a fully resolved snapshot; the draft is
    // intentionally plain, serialisable state and keeps numeric inputs as text
    // until save.
    // ---------------------------------------------------------------------
    function routeOf(route: SnapshotRoute | null | undefined): RouteValue | null {
      if (!route) return null
      return {
        pool: (route.pool || []).map(candidateOf).filter((value): value is Candidate => value !== null),
        fallback: (route.fallback || []).map(candidateOf).filter((value): value is Candidate => value !== null),
        strategy: route.strategy === 'random' ? 'random' : 'round_robin',
      }
    }
    function candidateOf(value: string | Candidate | null | undefined): Candidate | null {
      if (typeof value === 'string') return { model: value }
      if (!value || !value.model) return null
      return { model: value.model, ...(value.reasoningEffort ? { reasoningEffort: value.reasoningEffort } : {}) }
    }
    function toDraft(snapshot: SettingsSnapshot): Draft {
      const p: SnapshotPreferences = snapshot.preferences || {}
      const routes: Record<string, RouteValue> = {}
      for (const [key, route] of Object.entries(p.routes || {})) {
        const value = routeOf(route)
        if (value) routes[key] = value
      }
      const a = snapshot.advanced || {}
      const b = snapshot.budget || {}
      return {
        enabled: snapshot.effective?.enabled === true,
        dashboard: snapshot.effective?.dashboard === true,
        approvals: snapshot.effective?.approvals === true,
        preferences: {
          mode: p.mode || 'auto',
          planner: p.planner === 'caller' ? 'caller' : candidateOf(p.planner) || 'caller',
          executor: routeOf(p.executor),
          routes,
          concurrency: String(p.concurrency ?? 8),
          maxRevisions: String(p.maxRevisions ?? 1),
          independentReview: p.independentReview === true,
          escalate: p.escalate === true,
          compactTools: p.compactTools !== false,
        },
        budget: {
          currency: b.currency || 'USD',
          dailyBudget: b.dailyBudget == null ? '' : String(b.dailyBudget),
          taskBudget: b.taskBudget == null ? '' : String(b.taskBudget),
        },
        advanced: {
          port: String(a.port ?? 47821),
          maxWorkers: String(a.maxWorkers ?? 12),
          taskTimeoutSeconds: String(a.taskTimeoutSeconds ?? 600),
          approvalTimeoutSeconds: String(a.approvalTimeoutSeconds ?? 600),
          readWaitSeconds: String(a.readWaitSeconds ?? 45),
          maxResultChars: String(a.maxResultChars ?? 12000),
          workerTtlMs: String(a.workerTtlMs ?? 86400000),
          maxHops: String(a.maxHops ?? 1),
          dispatchPerMinute: String(a.dispatchPerMinute ?? 10),
          dispatchWindowMs: String(a.dispatchWindowMs ?? 60000),
          assumeDefaults: a.assumeDefaults === true,
          assumptionPolicy: a.assumptionPolicy || '',
          worktreeRoot: a.worktreeRoot || '',
        },
      }
    }

    function candidatePayload(c: Candidate): Candidate {
      const out: Candidate = { model: String(c.model || '').trim() }
      if (c.reasoningEffort) out.reasoningEffort = c.reasoningEffort
      return out
    }
    function routePayload(route: RouteValue | null | undefined): RoutePayload {
      const pool = (route?.pool || []).filter((c): c is Candidate => Boolean(c && c.model))
      const fallback = (route?.fallback || []).filter((c): c is Candidate => Boolean(c && c.model))
      return {
        pool: pool.map(candidatePayload),
        fallback: fallback.map(candidatePayload),
        strategy: route?.strategy === 'random' ? 'random' : 'round_robin',
      }
    }
    function makeChanges(base: Draft, draft: Draft, zh: boolean): Changes {
      const changes: Changes = {}
      if (base.enabled !== draft.enabled) changes.enabled = draft.enabled
      if (base.dashboard !== draft.dashboard) changes.dashboard = draft.dashboard
      if (base.approvals !== draft.approvals) changes.approvals = draft.approvals
      const p = draft.preferences
      const bp = base.preferences
      if (JSON.stringify(p) !== JSON.stringify(bp)) {
        const mode = p.mode
        const routes: Record<string, RoutePayload> = {}
        let problem = ''
        for (const [key, route] of Object.entries(p.routes || {})) {
          if (!route.pool || !route.pool.length || route.pool.some(c => !c || !c.model)) {
            problem = zh ? `请为「${key}」路由至少选择一个有效模型` : `Choose at least one valid model for the ${key} route.`
            break
          }
          const cleaned = routePayload(route)
          routes[key] = cleaned
        }
        if (!problem && mode !== 'off') {
          if (!p.executor || !p.executor.pool || !p.executor.pool.length || p.executor.pool.some(c => !c.model))
            problem = zh ? '请先为「主执行模型」选择模型；如果暂时不使用自动分工，可把模式切换为「关闭」。' : 'Choose a main executor model first, or switch orchestration mode to Off.'
        }
        if (problem) throw new Error(problem)
        const execHasModel = Boolean(p.executor && p.executor.pool && p.executor.pool.some(c => c && c.model))
        const exec = execHasModel ? routePayload(p.executor) : null
        changes.orchestrator = {
          mode,
          planner: p.planner === 'caller' ? 'caller' : candidatePayload(p.planner),
          ...(exec ? { executor: exec } : {}),
          routes,
          concurrency: Number(p.concurrency),
          maxRevisions: Number(p.maxRevisions),
          independentReview: p.independentReview === true,
          escalate: p.escalate === true,
          compactTools: p.compactTools !== false,
        }
      }
      if (base.budget.currency !== draft.budget.currency) changes.currency = draft.budget.currency
      for (const key of ['dailyBudget', 'taskBudget'] as const) {
        if (base.budget[key] !== draft.budget[key]) changes[key] = draft.budget[key] === '' ? null : Number(draft.budget[key])
      }
      for (const key of Object.keys(draft.advanced) as Array<keyof AdvancedDraft>) {
        if (JSON.stringify(base.advanced[key]) === JSON.stringify(draft.advanced[key])) continue
        if (key === 'worktreeRoot') continue
        changes[key] = key === 'assumeDefaults'
          ? draft.advanced.assumeDefaults
          : key === 'assumptionPolicy' ? draft.advanced.assumptionPolicy : Number(draft.advanced[key])
      }
      return changes
    }

    function friendlyError(error: Error | string | null | undefined, zh: boolean): string {
      if (typeof error === 'object' && error !== null && error.name === 'AbortError') return ''
      const text = typeof error === 'string' ? error : String(error?.message || '')
      if (!text) return zh ? '请求没有完成，请重试。' : 'The request did not complete. Try again.'
      if (/Failed to fetch|NetworkError|Load failed/i.test(text))
        return zh ? '无法连接 DSH。若刚安装或更新插件，请完全退出并重新打开 DSH 后再试。' : 'Could not reach DSH. If the plugin was just installed or updated, fully restart DSH and try again.'
      return text
    }

    // ---------------------------------------------------------------------
    // Small accessible primitives.
    // ---------------------------------------------------------------------
    function Switch({ checked, onChange, label, disabled }: {
      checked: boolean
      onChange: (value: boolean) => void
      label: string
      disabled?: boolean
    }): ReactNode {
      return h('button', {
        type: 'button', role: 'switch', 'aria-checked': checked === true, 'aria-label': label,
        className: 'dcs-switch' + (checked ? ' is-on' : ''), disabled: disabled === true,
        onClick: () => onChange(!checked),
      }, h('span', { className: 'dcs-knob' }))
    }

    function ToggleRow({ title, desc, checked, onChange, disabled }: {
      title: string
      desc?: string
      checked: boolean
      onChange: (value: boolean) => void
      disabled?: boolean
    }): ReactNode {
      return h('div', { className: 'dcs-row' },
        h('div', { className: 'dcs-row-text' },
          h('div', { className: 'dcs-row-title' }, title),
          desc ? h('div', { className: 'dcs-row-desc' }, desc) : null,
        ),
        h(Switch, { checked, onChange, label: title, disabled }),
      )
    }

    function Card({ index, title, desc, children }: {
      index: string
      title: string
      desc?: string
      children?: ReactNode
    }): ReactNode {
      return h('section', { className: 'dcs-card' },
        h('div', { className: 'dcs-card-head' },
          h('span', { className: 'dcs-card-kicker' }, index),
          h('h2', null, title),
        ),
        desc ? h('p', { className: 'dcs-card-desc' }, desc) : null,
        children,
      )
    }

    function Select({ value, onChange, disabled, children, ariaLabel }: {
      value?: string | number
      onChange: (value: string) => void
      disabled?: boolean
      children?: ReactNode
      ariaLabel?: string
    }): ReactNode {
      return h('select', {
        className: 'dcs-input', value: value ?? '', disabled: disabled === true,
        onChange: (event: InputEventLike) => onChange(event.target.value), 'aria-label': ariaLabel,
      }, children)
    }

    function EffortSelect({ model, value, onChange, catalog, disabled, zh }: {
      model: string
      value: string
      onChange: (value: string) => void
      catalog: ModelCatalog
      disabled?: boolean
      zh: boolean
    }): ReactNode {
      const row = (catalog.models || []).find(m => m.key === model)
      const known = row?.efforts || []
      type EffortOption = { id: string; label: string }
      let options: EffortOption[] = known.map(e => ({ id: e.id, label: zh && e.name !== e.id ? `${e.name || e.id}（${e.id}）` : e.name || e.id }))
      if (!options.length) return null
      if (value && !options.some(e => e.id === value)) options = [{ id: value, label: value }, ...options]
      return h(Select, {
        value: value || '', onChange, disabled, ariaLabel: zh ? '推理强度' : 'Reasoning effort',
      },
        h('option', { value: '' }, zh ? '推理强度：默认' : 'Reasoning effort: default'),
        options.map(e => h('option', { key: e.id, value: e.id }, e.label)),
      )
    }

    function ModelSelect({ value, onChange, catalog, disabled, zh, ariaLabel }: {
      value: string
      onChange: (next: Candidate) => void
      catalog: ModelCatalog
      disabled?: boolean
      zh: boolean
      ariaLabel?: string
    }): ReactNode {
      const models = catalog.models || []
      const groups = new Map<string, { name: string; items: CatalogModel[] }>()
      for (const m of models) {
        if (!groups.has(m.provider)) groups.set(m.provider, { name: m.providerName || m.provider, items: [] })
        groups.get(m.provider)?.items.push(m)
      }
      const known = models.some(m => m.key === value)
      return h(Select, {
        value: value || '', disabled, ariaLabel: ariaLabel || (zh ? '选择模型' : 'Choose a model'),
        onChange: next => {
          const row = models.find(m => m.key === next)
          onChange(next ? { model: next, ...(row?.defaultEffort ? { reasoningEffort: row.defaultEffort } : {}) } : { model: '' })
        },
      },
        h('option', { value: '' }, zh ? '选择模型…' : 'Choose a model…'),
        value && !known ? h('option', { value }, `${value} ${zh ? '（当前不可用）' : '(unavailable)'}`) : null,
        Array.from(groups.entries()).map(([id, group]) =>
          h('optgroup', { key: id, label: group.name }, group.items.map(m =>
            h('option', { key: m.key, value: m.key }, m.name && m.name !== m.id ? `${m.name} · ${m.id}` : m.id),
          )),
        ),
      )
    }

    function CandidateRow({ candidate, onChange, onRemove, catalog, disabled, zh, removable, single }: {
      candidate?: Candidate | null
      onChange: (next: Candidate) => void
      onRemove: () => void
      catalog: ModelCatalog
      disabled?: boolean
      zh: boolean
      removable?: boolean
      single?: boolean
    }): ReactNode {
      const model = candidate?.model || ''
      const row = (catalog.models || []).find(m => m.key === model)
      const showEffort = row ? (row.efforts?.length || 0) > 0 || Boolean(candidate?.reasoningEffort) : Boolean(candidate?.reasoningEffort)
      const changeEffort = (effort: string): void => {
        const next: Candidate = { ...(candidate || { model: '' }) }
        if (effort) next.reasoningEffort = effort
        else delete next.reasoningEffort
        onChange(next)
      }
      return h('div', { className: 'dcs-candidate' + (single ? ' single' : '') },
        h(ModelSelect, {
          value: model, disabled, catalog, zh,
          onChange: next => onChange({ ...next, ...(next.reasoningEffort ? { reasoningEffort: next.reasoningEffort } : {}) }),
        }),
        showEffort
          ? h('div', { className: 'dcs-effort' }, h(EffortSelect, {
              model, value: candidate?.reasoningEffort || '', catalog, disabled, zh,
              onChange: changeEffort,
            }))
          : null,
        removable && !single ? h('button', {
          type: 'button', className: 'dcs-icon-btn', title: zh ? '移除这个模型' : 'Remove model',
          'aria-label': zh ? '移除这个模型' : 'Remove model', disabled, onClick: onRemove,
        }, '×') : null,
      )
    }

    function RouteEditor({ value, onChange, catalog, disabled, zh, compact }: {
      value?: RouteValue | null
      onChange: (next: RouteValue) => void
      catalog: ModelCatalog
      disabled?: boolean
      zh: boolean
      compact?: boolean
    }): ReactNode {
      const route: RouteValue = value || { pool: [], fallback: [], strategy: 'round_robin' }
      type RouteKey = 'pool' | 'fallback'
      const update = (modifier: (next: RouteValue) => void): void => {
        const next = clone(route)
        next.pool = next.pool || []
        next.fallback = next.fallback || []
        modifier(next)
        onChange(next)
      }
      const add = (kind: RouteKey): void => update(next => { next[kind].push({ model: '' }) })
      const change = (kind: RouteKey, index: number, candidate: Candidate): void => update(next => { next[kind][index] = candidate })
      const remove = (kind: RouteKey, index: number): void => update(next => { next[kind].splice(index, 1) })
      const pool = route.pool || []
      const fallback = route.fallback || []
      return h('div', { className: 'dcs-route' },
        h('div', { className: 'dcs-sub-label' },
          zh ? '主模型池' : 'Primary pool',
          h('span', { style: { fontWeight: 400, opacity: .8 } }, zh ? '按策略选择一个' : 'selected by strategy'),
        ),
        pool.length
          ? pool.map((candidate, index) => h(CandidateRow, {
              key: 'pool-' + index, candidate, catalog, disabled, zh, removable: true,
              onChange: next => change('pool', index, next), onRemove: () => remove('pool', index),
            }))
          : h('div', { className: 'dcs-hint', style: { marginBottom: 8 } }, zh ? '还没有模型。请添加一个模型作为执行者。' : 'No models yet. Add one to become the executor.'),
        h('button', { type: 'button', className: 'dcs-add', disabled: disabled || pool.length >= 32, onClick: () => add('pool') }, zh ? '＋ 添加模型' : '＋ Add model'),
        fallback.length
          ? h('div', { className: 'dcs-sub-label', style: { marginTop: 10 } }, zh ? '备用模型池' : 'Fallback pool', zh ? '（主模型全部不可用时尝试）' : '(tried when the primary pool is unavailable)')
          : null,
        fallback.map((candidate, index) => h(CandidateRow, {
          key: 'fallback-' + index, candidate, catalog, disabled, zh, removable: true,
          onChange: next => change('fallback', index, next), onRemove: () => remove('fallback', index),
        })),
        fallback.length < 32 ? h('button', { type: 'button', className: 'dcs-add', disabled, onClick: () => add('fallback') }, zh ? '＋ 添加备用模型' : '＋ Add fallback') : null,
        h('div', { className: 'dcs-route-foot' },
          h('label', { className: 'dcs-strategy' }, zh ? '主模型池策略' : 'Primary pool strategy',
            h(Select, {
              value: route.strategy || 'round_robin', disabled, zh,
              onChange: next => update(r => { r.strategy = next === 'random' ? 'random' : 'round_robin' }),
            }, (catalog.strategies || []).map(s => h('option', { key: s.id, value: s.id }, zh ? s.zh : s.en))),
          ),
          compact ? h('span', { className: 'dcs-hint', style: { margin: 0 } }, zh ? '全部不可用时可回退到主执行模型。' : 'May fall back to the main executor when nothing here is usable.') : null,
        ),
      )
    }

    // ---------------------------------------------------------------------
    // The native settings section.
    // ---------------------------------------------------------------------
    function SettingsPage(): ReactNode {
      const zh = isZh()
      const t = (a: string, b?: string): string => (zh ? a : (b ?? a))
      const [data, setData] = useState<SettingsSnapshot | null>(null)
      const [base, setBase] = useState<Draft | null>(null)
      const [draft, setDraft] = useState<Draft | null>(null)
      const [loading, setLoading] = useState(true)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const [notice, setNotice] = useState('')
      const [refreshing, setRefreshing] = useState(false)
      const aliveRef = useRef(true)
      const dataRef = useRef<SettingsSnapshot | null>(null)
      dataRef.current = data

      const applySnapshot = useCallback((snapshot: SettingsSnapshot): void => {
        const nextDraft = toDraft(snapshot)
        setData(snapshot)
        setBase(JSON.parse(JSON.stringify(nextDraft)))
        setDraft(nextDraft)
      }, [])

      const fetchSnapshot = useCallback(async (signal?: AbortSignal): Promise<SettingsSnapshot> => {
        const response = await fetch(endpoint, { signal, cache: 'no-store' })
        let body: SettingsSnapshot
        try { body = await response.json() } catch { throw new Error(t('设置服务返回了无法解析的内容（HTTP ' + response.status + '）', 'The settings service returned unreadable data (HTTP ' + response.status + ').')) }
        if (!response.ok || body?.ok !== true) throw new Error(body?.error || ('HTTP ' + response.status))
        return body
      }, [zh])

      useEffect(() => {
        aliveRef.current = true
        const controller = new AbortController()
        setLoading(true)
        fetchSnapshot(controller.signal).then(snapshot => {
          if (!aliveRef.current) return
          applySnapshot(snapshot)
          setError('')
        }).catch(cause => {
          if (!aliveRef.current || cause?.name === 'AbortError') return
          setError(friendlyError(cause instanceof Error ? cause : String(cause), zh))
        }).finally(() => { if (aliveRef.current) setLoading(false) })
        return () => { aliveRef.current = false; controller.abort() }
      }, [applySnapshot, fetchSnapshot, zh])

      const dirty: boolean = Boolean(base && draft && JSON.stringify(base) !== JSON.stringify(draft))

      const reload = async (): Promise<void> => {
        if (dirty && !window.confirm(t('放弃尚未保存的修改并重新读取？', 'Discard unsaved changes and reload?'))) return
        setBusy(true); setRefreshing(true); setError(''); setNotice('')
        try {
          const snapshot = await fetchSnapshot()
          applySnapshot(snapshot)
        } catch (cause) { setError(friendlyError(cause instanceof Error ? cause : String(cause), zh)) }
        finally { setBusy(false); setRefreshing(false) }
      }

      const save = async (): Promise<void> => {
        if (!dirty || busy) return
        setBusy(true); setError(''); setNotice('')
        let changes: Changes
        if (!base || !draft) return
        try { changes = makeChanges(base, draft, zh) } catch (cause) {
          setError(friendlyError(cause instanceof Error ? cause : String(cause), zh)); setBusy(false); return
        }
        if (!Object.keys(changes).length) { setBusy(false); return }
        const previousRevision = data?.revision
        try {
          const response = await fetch(endpoint, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ changes, revision: previousRevision }),
          })
          let body: SettingsSnapshot
          try { body = await response.json() } catch { throw new Error('HTTP ' + response.status) }
          if (!response.ok || body?.ok !== true) throw new Error(body?.error || ('HTTP ' + response.status))
          setNotice(t('已保存，正在应用新设置…', 'Saved. Applying the new settings…'))
          // configEditor hot-reloads the plugin. The old instance can finish its
          // response a moment before the new instance's GET route is available.
          let snapshot: SettingsSnapshot | null = null
          for (let attempt = 0; attempt < 24; attempt++) {
            if (attempt) await sleep(160 + attempt * 35)
            try {
              const candidate = await fetchSnapshot()
              if (candidate && candidate.revision !== previousRevision || attempt >= 2) { snapshot = candidate; break }
            } catch { /* route is being replaced */ }
          }
          if (!snapshot) throw new Error(t('设置已写入，但新配置尚未就绪。请稍等片刻再点刷新。', 'Settings were written, but the new configuration is not ready yet. Wait a moment, then reload.'))
          if (!aliveRef.current) return
          applySnapshot(snapshot)
          setNotice(t('已保存并生效。', 'Saved and applied.'))
        } catch (cause) {
          setError(friendlyError(cause instanceof Error ? cause : String(cause), zh))
        } finally { setBusy(false) }
      }

      useEffect(() => {
        const onKey = (event: KeyboardEvent): void => {
          const keyEvent: KeyboardEventLike = event
          if ((keyEvent.ctrlKey || keyEvent.metaKey) && String(keyEvent.key).toLowerCase() === 's') {
            event.preventDefault()
            void save()
          }
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [save])

      if (loading) return h('div', { className: 'dcs-page' }, h('style', null, css),
        h('div', { className: 'dcs-loading' }, h('span', { className: 'dcs-spinner' }), t('正在读取桥接配置…', 'Loading bridge settings…')),
      )

      if (!data || !draft) return h('div', { className: 'dcs-page' }, h('style', null, css),
        h('div', { className: 'dcs-empty' },
          h('h3', null, t('暂时无法打开设置', 'Settings are unavailable')),
          h('p', { style: { maxWidth: 520 } }, error || t('请确认 DSH Codex Subagent 已启用并已加载。', 'Make sure DSH Codex Subagent is installed and enabled.')),
          error && /Failed to fetch|NetworkError|Load failed|无法连接/i.test(error) ? h('p', { style: { fontSize: 12 } }, t('安装或更新插件后通常需要完全退出并重新打开 DSH。', 'After installing or updating a plugin, fully quit and reopen DSH.')) : null,
          h('button', { type: 'button', className: 'dcs-btn primary', onClick: () => window.location.reload() }, t('重新加载页面', 'Reload page')),
        ),
      )

      const catalog = data.catalog || {}
      const models = catalog.models || []
      const p = draft.preferences
      const plannerModel: Candidate | null = p.planner === 'caller' ? null : p.planner
      const update = (modifier: (next: Draft) => void): void => setDraft(previous => {
        if (!previous) return previous
        const next = clone(previous)
        modifier(next)
        return next
      })
      const setPref = <K extends keyof Preferences>(key: K, value: Preferences[K]): void => update(next => { next.preferences[key] = value })
      const setAdv = <K extends keyof AdvancedDraft>(key: K, value: AdvancedDraft[K]): void => update(next => { next.advanced[key] = value })
      const setBudget = <K extends keyof BudgetDraft>(key: K, value: BudgetDraft[K]): void => update(next => { next.budget[key] = value })
      const modeDisabled = p.mode === 'off'
      const routeTypes = [...(catalog.routeTypes || [])]
      for (const key of Object.keys(p.routes || {})) if (!routeTypes.some(x => x.id === key)) routeTypes.push({ id: key, zh: key, en: key })
      const modeHelp: Record<string, string> = {
        auto: t('显式请求和正常交办都可以安排任务。', 'Explicit requests and normal delegation can schedule tasks.'),
        off: t('关闭自动分工，仍可直接使用任务工具。', 'Turn off automatic routing; direct task tools still work.'),
        manual: t('只有明确要求时才安排 DSH 任务。', 'Only schedule DSH work when explicitly requested.'),
        strict: t('更严格地遵循分工规则，不主动扩展。', 'Follow routing rules strictly and do not expand scope.'),
      }
      const advancedNumberFields: Array<[NumericAdvancedKey, string]> = [
        ['maxWorkers', t('并行任务上限', 'Maximum workers')],
        ['taskTimeoutSeconds', t('单任务超时（秒）', 'Task timeout (seconds)')],
        ['approvalTimeoutSeconds', t('审批等待（秒）', 'Approval timeout (seconds)')],
        ['readWaitSeconds', t('读取结果等待（秒）', 'Result read wait (seconds)')],
        ['maxResultChars', t('最大返回字符数', 'Maximum result characters')],
        ['maxHops', t('最大转派层数', 'Maximum delegation hops')],
        ['dispatchPerMinute', t('每分钟派发上限', 'Dispatches per minute')],
        ['dispatchWindowMs', t('限流窗口（毫秒）', 'Rate-limit window (ms)')],
        ['workerTtlMs', t('历史任务保留（毫秒）', 'Worker retention (ms)')],
      ]
      const currencyLabel = (code: string): string => {
        try { return new Intl.DisplayNames([zh ? 'zh-CN' : 'en'], { type: 'currency' }).of(code) || code } catch { return code }
      }
      const modelCount = models.length
      const warnings = catalog.warnings || []

      return h('div', { className: 'dcs-page', lang: zh ? 'zh-CN' : 'en' },
        h('style', null, css),
        h('header', { className: 'dcs-head' },
          h('div', { className: 'dcs-brand' },
            h('div', { className: 'dcs-mark', 'aria-hidden': true }, 'D×C'),
            h('div', null,
              h('h1', { className: 'dcs-title' }, t('Codex 子代理', 'Codex Subagent')),
              h('p', { className: 'dcs-sub' }, t('选择由哪些模型执行任务、何时自动分工，以及桥接服务如何运行。设置会保存到 DSH 配置并立即应用。', 'Choose which models execute tasks, when work is delegated, and how the bridge runs. Settings are saved to your DSH profile and applied immediately.')),
            ),
          ),
          h('div', { className: 'dcs-head-actions' },
            h('span', { className: 'dcs-pill' + (draft.enabled ? ' on' : '') }, h('i'), draft.enabled ? t('桥接已启用', 'Bridge enabled') : t('桥接已停用', 'Bridge disabled')),
            h('button', { type: 'button', className: 'dcs-btn ghost', disabled: busy, onClick: reload, title: t('重新读取配置', 'Reload settings'), 'aria-label': t('重新读取配置', 'Reload settings') }, refreshing ? h('span', { className: 'dcs-spinner', style: { width: 13, height: 13 } }) : '↻'),
          ),
        ),

        error ? h('div', { className: 'dcs-banner error', role: 'alert' }, h('span', null, '!'), h('div', null, h('strong', null, t('操作没有完成：', 'That did not work: ')), error)) : null,
        notice ? h('div', { className: 'dcs-banner ok', role: 'status' }, h('span', null, '✓'), h('div', null, notice)) : null,
        warnings.length && !modelCount ? h('div', { className: 'dcs-banner warn' },
          h('span', null, 'i'),
          h('div', null, h('strong', null, t('暂时没有读到模型目录。', 'The model catalog is not available. ')), t('你仍可以保存开关与预算，或稍后回来选择模型。', 'You can still save switches and budgets, or come back to choose models later.')),
        ) : null,

        h(Card, { index: '01', title: t('桥接与审批', 'Bridge & approvals'), desc: t('控制 MCP 入口和 Codex 的协作方式。', 'Control the MCP entry point and how Codex collaborates.') },
          h(ToggleRow, { title: t('启用 Codex 子代理桥接', 'Enable Codex Subagent bridge'), desc: t('允许 Codex 通过本机 MCP 或命令行调用 DSH。关闭后设置页仍可打开。', 'Allow Codex to call DSH through local MCP or CLI. The settings page remains available when off.'), checked: draft.enabled, onChange: value => update(next => { next.enabled = value }) }),
          h(ToggleRow, { title: t('在输入框旁显示任务入口', 'Show task link beside the composer'), desc: t('打开桥接仪表盘，查看任务、工作流与使用情况。', 'Opens the bridge dashboard for tasks, workflows, and usage.'), checked: draft.dashboard, onChange: value => update(next => { next.dashboard = value }) }),
          h(ToggleRow, { title: t('把 DSH 审批请求转交给 Codex', 'Route DSH approval requests to Codex'), desc: t('DSH 中的工具调用遇到审批时，由当前 Codex 会话决定允许或拒绝。', 'When a DSH tool asks for approval, the active Codex session decides whether to allow it.'), checked: draft.approvals, onChange: value => update(next => { next.approvals = value }) }),
        ),

        h(Card, { index: '02', title: t('模型分工', 'Model routing'), desc: t('从 DSH 已注册的提供方和模型中挑选执行者，再决定如何分流。', 'Pick executors from providers and models registered in DSH, then decide how work is routed.') },
          h('div', { className: 'dcs-subhead' }, t('分工模式', 'Delegation mode')),
          h('div', { className: 'dcs-modes', role: 'radiogroup', 'aria-label': t('分工模式', 'Delegation mode') },
            (catalog.modes || []).map(mode => h('button', {
              type: 'button', key: mode.id, role: 'radio', 'aria-checked': p.mode === mode.id,
              className: 'dcs-mode' + (p.mode === mode.id ? ' active' : ''),
              onClick: () => setPref('mode', mode.id),
            },
              h('div', { className: 'dcs-mode-name' }, h('i'), zh ? mode.zh : mode.en),
              h('div', { className: 'dcs-mode-desc' }, modeHelp[mode.id] || ''),
            )),
          ),
          modeDisabled ? h('div', { className: 'dcs-callout' }, t('分工模式已关闭。你仍然可以保留下面的模型池，重新开启后继续使用。', 'Delegation is off. Your model pools are kept and will be used again when you switch it back on.')) : null,
          !modelCount ? h('div', { className: 'dcs-callout' },
            t('未发现可选模型。请先确认 DSH 已配置模型提供方，并已刷新本页。', 'No models were found. Check that a model provider is configured in DSH, then reload this page.'),
          ) : null,

          h('div', { className: 'dcs-subhead' }, t('由谁主持', 'Planner')),
          h('div', { className: 'dcs-candidate single' },
            h(Select, {
              value: p.planner === 'caller' ? '__caller__' : (p.planner?.model || '__caller__'), ariaLabel: t('主持者', 'Planner'),
              onChange: next => setPref('planner', next === '__caller__' ? 'caller' : (() => { const row = models.find(m => m.key === next); return { model: next, ...(row?.defaultEffort ? { reasoningEffort: row.defaultEffort } : {}) } })()),
            },
              h('option', { value: '__caller__' }, t('由 Codex 主持（推荐）', 'Led by Codex (recommended)')),
              plannerModel?.model && !models.some(m => m.key === plannerModel.model) ? h('option', { value: plannerModel.model }, `${plannerModel.model} (${t('当前不可用', 'unavailable')})`) : null,
              models.map(m => h('option', { key: m.key, value: m.key }, `${t('由模型主持', 'Planner model')} · ${m.providerName || m.provider} / ${m.name || m.id}`)),
            ),
            plannerModel?.model ? h(EffortSelect, {
              model: plannerModel.model, value: plannerModel.reasoningEffort || '', catalog, zh,
              onChange: effort => setPref('planner', effort ? { ...plannerModel, reasoningEffort: effort } : { model: plannerModel.model }),
            }) : null,
          ),
          h('p', { className: 'dcs-hint' }, t('Codex 主持时由它拆解并分派工作；也可以指定一个 DSH 模型主持。', 'Let Codex break down and assign the work, or hand planning to a DSH model.')),

          h('div', { className: 'dcs-subhead' }, t('主执行模型', 'Main executor')),
          modeDisabled ? null : h(React.Fragment, null,
            h(RouteEditor, {
              value: p.executor, catalog, zh, disabled: modeDisabled,
              onChange: value => setPref('executor', value),
            }),
            h('p', { className: 'dcs-hint' }, t('这些模型会成为 DSH 中执行任务的工作代理；备用模型只在主池不可用时尝试。', 'These models become the worker agents in DSH. Fallback models are tried only when the primary pool is unavailable.')),
          ),

          h('div', { className: 'dcs-subhead' }, t('按任务类型覆盖', 'Route by task type')),
          h('p', { className: 'dcs-hint', style: { marginTop: 0, marginBottom: 10 } }, t('默认全部类型都使用主执行模型。只为需要不同模型的类型开启单独路由。', 'Every task type uses the main executor by default. Turn on a route only where a different model should handle that work.')),
          routeTypes.map(type => {
            const route = p.routes?.[type.id]
            const enabled = Boolean(route)
            const title = zh ? type.zh : type.en
            return h('div', { className: 'dcs-route-type', key: type.id },
              h('div', { className: 'dcs-route-type-head' },
                h('div', { className: 'dcs-route-type-name' }, title, h('code', null, type.id)),
                h('label', { className: 'dcs-checkbox' },
                  h('input', {
                    type: 'checkbox', checked: enabled, disabled: modeDisabled,
                    onChange: event => update(next => {
                      if (event.target.checked) next.preferences.routes[type.id] = { pool: [], fallback: [], strategy: 'round_robin' }
                      else delete next.preferences.routes[type.id]
                    }),
                  }),
                  t('单独指定', 'Use a route'),
                ),
              ),
              enabled && !modeDisabled ? h('div', { className: 'dcs-route-type-body' },
                h(RouteEditor, {
                  value: route, catalog, zh, compact: true,
                  onChange: value => update(next => { next.preferences.routes[type.id] = value }),
                }),
              ) : null,
            )
          }),

          h('div', { className: 'dcs-subhead' }, t('编排选项', 'Orchestration options')),
          h('div', { className: 'dcs-grid3' },
            h('div', null, h('label', { className: 'dcs-field-label' }, t('并行任务数', 'Concurrent workers')),
              h(Select, { value: p.concurrency, onChange: value => setPref('concurrency', value), disabled: modeDisabled },
                (catalog.concurrency || []).map(n => h('option', { key: n, value: String(n) }, String(n))),
              ),
            ),
            h('div', null, h('label', { className: 'dcs-field-label' }, t('最大修订轮次', 'Revision rounds')),
              h(Select, { value: p.maxRevisions, onChange: value => setPref('maxRevisions', value), disabled: modeDisabled },
                (catalog.revisions || [0, 1, 2, 3, 4, 5]).map(n => h('option', { key: n, value: String(n) }, String(n))),
              ),
            ),
            h('div', null, h('label', { className: 'dcs-field-label' }, t('任务工具集', 'Worker tool set')),
              h(Select, { value: p.compactTools ? 'compact' : 'full', onChange: value => setPref('compactTools', value === 'compact'), disabled: modeDisabled },
                h('option', { value: 'compact' }, t('精简（节省上下文）', 'Compact (saves context)')),
                h('option', { value: 'full' }, t('完整工具集', 'Full tool set')),
              ),
            ),
          ),
          h('div', { style: { marginTop: 10 } },
            h(ToggleRow, { title: t('独立复核', 'Independent review'), desc: t('实现完成后，再交给独立任务检查结果。', 'After implementation, ask an independent task to check the result.'), checked: p.independentReview, disabled: modeDisabled, onChange: value => setPref('independentReview', value) }),
            h(ToggleRow, { title: t('允许把难题升级给复杂路由', 'Escalate blocked work to the complex route'), desc: t('任务确实受阻时，允许升级到 complex 路由；不会跨类型随意切换。', 'Permit an escalation to the complex route when a task is truly blocked; never switch categories silently.'), checked: p.escalate, disabled: modeDisabled, onChange: value => setPref('escalate', value) }),
          ),
        ),

        h(Card, { index: '03', title: t('预算', 'Budget'), desc: t('使用量会按 DSH 返回的 token 统计。留空表示不设置上限。', 'Usage is estimated from tokens reported by DSH. Leave a field empty for no limit.') },
          h('div', { className: 'dcs-grid3' },
            h('div', null, h('label', { className: 'dcs-field-label' }, t('币种', 'Currency')),
              h(Select, { value: draft.budget.currency, onChange: value => setBudget('currency', value), ariaLabel: t('币种', 'Currency') },
                (catalog.currencies || ['USD']).map(code => h('option', { key: code, value: code }, `${code} · ${currencyLabel(code)}`)),
              ),
            ),
            h('div', null, h('label', { className: 'dcs-field-label' }, `${t('每日预算', 'Daily budget')} (${draft.budget.currency})`),
              h('input', { className: 'dcs-input', type: 'number', min: 0, step: '0.01', inputMode: 'decimal', placeholder: t('不限制', 'No limit'), value: draft.budget.dailyBudget, onChange: event => setBudget('dailyBudget', event.target.value) }),
            ),
            h('div', null, h('label', { className: 'dcs-field-label' }, `${t('单任务预算', 'Task budget')} (${draft.budget.currency})`),
              h('input', { className: 'dcs-input', type: 'number', min: 0, step: '0.01', inputMode: 'decimal', placeholder: t('不限制', 'No limit'), value: draft.budget.taskBudget, onChange: event => setBudget('taskBudget', event.target.value) }),
            ),
          ),
          h('p', { className: 'dcs-hint' }, t('预算只限制新启动的任务；已经在运行的任务不会被中断。', 'Budgets apply to newly started work; tasks already running are not interrupted.')),
        ),

        h('details', { className: 'dcs-advanced dcs-card', style: { padding: '15px 22px', borderRadius: 16 } },
          h('summary', null, t('高级设置', 'Advanced settings'), h('span', { className: 'dcs-hint', style: { margin: '0 0 0 4px', fontWeight: 400 } }, t('端口、超时与限流', 'Port, timeouts, and rate limits'))),
          h('div', { className: 'dcs-advanced-body' },
            h('div', { className: 'dcs-grid3' },
              h('div', null, h('label', { className: 'dcs-field-label' }, t('本地桥接端口', 'Local bridge port')),
                h('input', { className: 'dcs-input', type: 'number', min: 1, max: 65535, step: 1, value: draft.advanced.port, onChange: event => setAdv('port', event.target.value) }),
              ),
              advancedNumberFields.map(([key, label]) => h('div', { key },
                h('label', { className: 'dcs-field-label' }, label),
                h('input', { className: 'dcs-input', type: 'number', min: 0, step: 1, value: draft.advanced[key], onChange: event => setAdv(key, event.target.value) }),
              )),
            ),
            h('p', { className: 'dcs-hint', style: { marginTop: 8 } }, t('修改端口后，Status 面板会自动更新端点并同步 Codex MCP 的注册地址。端口只绑定 127.0.0.1。', 'Changing the port updates the endpoint file and the registered Codex MCP address. The listener binds only to 127.0.0.1.')),
            h('div', { style: { marginTop: 10 } },
              h(ToggleRow, { title: t('允许任务采用默认假设', 'Allow declared default assumptions'), desc: t('允许工作代理在信息不足时明确记录假设并继续，而不是立刻卡住。', 'Let workers record explicit assumptions and continue when information is missing, instead of blocking immediately.'), checked: draft.advanced.assumeDefaults, onChange: value => setAdv('assumeDefaults', value) }),
            ),
            h('div', { style: { marginTop: 8 } },
              h('label', { className: 'dcs-field-label' }, t('假设处理补充说明（可选）', 'Additional assumption policy (optional)')),
              h('textarea', { className: 'dcs-input', rows: 3, placeholder: t('例如：涉及数据删除、付款或对外发布时不得自行假设。', 'For example: never assume on data deletion, payments, or external publishing.'), value: draft.advanced.assumptionPolicy, onChange: event => setAdv('assumptionPolicy', event.target.value) }),
            ),
            h('p', { className: 'dcs-hint', style: { marginTop: 12 } }, t('工作树目录：', 'Worktree root: '), h('span', { className: 'dcs-code' }, draft.advanced.worktreeRoot || '—')),
          ),
        ),

        h('div', { className: 'dcs-savebar' },
          h('div', { className: 'dcs-save-note' + (dirty ? ' dirty' : '') }, h('span', { className: 'dot' }),
            busy ? t('正在应用配置…', 'Applying settings…') : dirty ? t('有尚未保存的更改', 'You have unsaved changes') : t('所有更改已保存', 'Everything is saved'),
          ),
          h('div', { style: { display: 'flex', gap: 8 } },
            dirty ? h('button', { type: 'button', className: 'dcs-btn', disabled: busy, onClick: () => { setDraft(clone(base)); setNotice(''); setError('') } }, t('放弃更改', 'Discard')) : null,
            h('button', { type: 'button', className: 'dcs-btn primary', disabled: busy || !dirty, onClick: save }, busy ? h('span', { className: 'dcs-spinner', style: { width: 13, height: 13, borderTopColor: '#fff' } }) : null, busy ? t('正在保存…', 'Saving…') : t('保存更改', 'Save changes')),
          ),
        ),
        h('p', { className: 'dcs-footer-note' }, t('设置保存在当前 DSH profile 的 codex-subagent 条目中 · 仅本机可访问', 'Stored in the codex-subagent entry of your current DSH profile · Local access only')),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const name = 'conversation.input.right'
        ctx.slots.inject(name, () =>
          ctx.slots.register({ name, id: 'dsh-codex-subagent' }, () => React.createElement(Entry, null)),
        )
        ctx.slots.inject('settings.section', () =>
          ctx.slots.register({
            name: 'settings.section', id: 'codex-subagent', order: 70,
            label: () => (isZh() ? 'Codex 子代理' : 'Codex Subagent'),
          }, SettingsPage),
        )
      },
    }
  },
})

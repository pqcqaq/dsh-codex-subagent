// Permission selection for Bridge workers. The Bridge asks DSH's own
// permission-presets service to apply a preset to the worker session before
// its first prompt; it never changes the user's default preset.

/** Logical permission presets a Codex caller may request for one worker. */
export type BridgePermission = 'read-only' | 'workspace-write' | 'danger-full-access' | 'auto'

/** Presets a Codex caller may request for one worker. */
export const BRIDGE_PERMISSIONS: readonly string[] = ['read-only', 'workspace-write', 'danger-full-access', 'auto']

const PERMISSION_SET: ReadonlySet<string> = new Set(BRIDGE_PERMISSIONS)

/** Runtime guard for untrusted preset names coming from tool arguments. */
export function isBridgePermission(value: string): value is BridgePermission {
  return PERMISSION_SET.has(value)
}

export const PERMISSION_HINT =
  'Worker permission preset: read-only, workspace-write, danger-full-access, or auto (DSH auto-review). ' +
  'Omit to inherit the DSH default. Applied to this worker before its first prompt; later calls keep the current preset unless set again.'

export interface LoggerLike {
  info?(message: string): void
  warn?(message: string): void
}

/** One option in the permission-presets service catalog. */
export interface PermissionCatalogOption {
  value?: string
}

export interface PermissionCatalog {
  options?: ReadonlyArray<PermissionCatalogOption | undefined>
}

/** Structural view of DSH's permission-presets service. */
export interface PermissionPresetService {
  names?: readonly string[]
  current?(session: object): string | undefined
  set?(session: object, permission: string): void
  catalog?(): PermissionCatalog | undefined
}

/** Structural view of the DSH services this module touches. */
export interface PermissionSessionLookup {
  get?(sessionId: string): object | undefined
}

export interface PermissionAgentLookup {
  get?(sessionId: string): { session?: object } | undefined
}

/**
 * The slice of the DSH plugin context needed to read and apply presets.
 * `get` is overloaded so callers keep precise service types without casts.
 */
export interface PermissionHostContext {
  get?: {
    (name: 'permissionPresets'): PermissionPresetService | undefined
    (name: 'sessions'): PermissionSessionLookup | undefined
    (name: 'agents'): PermissionAgentLookup | undefined
    (name: string): object | undefined
  }
  logger?: LoggerLike
}

/** Validate an untrusted tool argument. Empty/omitted means "inherit". */
export function parsePermission(value: string | null | undefined, label = 'permission'): BridgePermission | undefined {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string' || !isBridgePermission(value)) {
    throw new Error(`${label} must be one of ${BRIDGE_PERMISSIONS.join(', ')}`)
  }
  return value
}

/** Look up the DSH permission-presets service without importing DSH packages. */
export function permissionService(ctx: PermissionHostContext): PermissionPresetService | undefined {
  let service: PermissionPresetService | undefined
  try {
    service = ctx.get?.('permissionPresets')
  } catch {
    return undefined
  }
  if (!service || typeof service.current !== 'function' || typeof service.set !== 'function') return undefined
  return service
}

/** Preset names currently available, including auto only when its integration is live. */
export function availablePresets(ctx: PermissionHostContext): string[] {
  const service = permissionService(ctx)
  if (!service) return []
  let names: string[] = []
  try {
    if (Array.isArray(service.names)) names = service.names.filter((name): name is string => typeof name === 'string')
  } catch { /* fall through to the catalog */ }
  if (names.length === 0) {
    try {
      const options = service.catalog?.()?.options
      if (Array.isArray(options)) {
        names = options.map((option) => option?.value).filter((name): name is string => typeof name === 'string')
      }
    } catch { /* no catalog on an older host */ }
  }
  return [...new Set(names)]
}

/** Read-only permission diagnostics returned by `dsh_permissions` and the panel. */
export interface PermissionInfo {
  available: boolean
  presets: string[]
  auto: boolean
  supported: string[]
}

/** A read-only view for tools and diagnostics. */
export function permissionInfo(ctx: PermissionHostContext): PermissionInfo {
  const service = permissionService(ctx)
  const presets = availablePresets(ctx)
  return {
    available: service !== undefined,
    presets,
    auto: presets.includes('auto'),
    supported: BRIDGE_PERMISSIONS.filter((name) => presets.includes(name)),
  }
}

function sessionFor(ctx: PermissionHostContext, sessionId: string): object | undefined {
  let session: object | undefined
  try {
    session = ctx.get?.('sessions')?.get?.(sessionId)
  } catch { /* older hosts */ }
  if (!session) {
    try {
      session = ctx.get?.('agents')?.get?.(sessionId)?.session
    } catch { /* older hosts */ }
  }
  return session
}

/**
 * Refuse a preset the running DSH cannot supply before any session is created.
 * In particular, `auto` exists only while dsh-experimental-auto-review has
 * called permissionPresets.registerAuto().
 */
export function assertPermissionAvailable(ctx: PermissionHostContext, permission: string | undefined): void {
  if (permission === undefined) return
  const service = permissionService(ctx)
  if (!service) {
    throw new Error('permission presets are unavailable on this DSH host (permissionPresets service is missing)')
  }
  const presets = availablePresets(ctx)
  if (!presets.includes(permission)) {
    if (permission === 'auto') {
      throw new Error(
        'permission "auto" is unavailable: the DSH experimental auto-review integration is not active on this host. ' +
          'Use read-only, workspace-write or danger-full-access instead.',
      )
    }
    throw new Error(`permission "${permission}" is not available on this DSH host (available: ${presets.join(', ') || 'none'})`)
  }
}

/** Result of trying to apply a preset to a live worker session. */
export interface PermissionApplication {
  requested: BridgePermission | undefined
  applied: string | undefined
  previous: string | undefined
  changed?: boolean
}

/**
 * Apply a preset to one live worker session. Safe to call immediately after
 * service.create()/fork() and before the first prompt. Returns the previous
 * preset so callers can report what changed.
 */
export function applyPermission(
  ctx: PermissionHostContext,
  state: object,
  settings: object,
  sessionId: string,
  permission: BridgePermission | undefined,
): PermissionApplication {
  void state
  void settings
  if (permission === undefined) return { requested: undefined, applied: undefined, previous: undefined }
  assertPermissionAvailable(ctx, permission)
  const service = permissionService(ctx)
  const session = sessionFor(ctx, sessionId)
  if (!session) {
    throw new Error(`session ${sessionId} is not live; its permission preset could not be applied`)
  }
  if (!service) {
    throw new Error('permission presets are unavailable on this DSH host (permissionPresets service is missing)')
  }
  let previous: string | undefined
  try {
    previous = service.current?.(session)
  } catch { /* an older shape may omit current */ }
  let changed = false
  try {
    if (previous !== permission) {
      service.set?.(session, permission)
      changed = true
      previous ??= undefined
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`could not set permission "${permission}" on ${sessionId}: ${detail}`)
  }
  let effective: string | undefined
  try {
    effective = service.current?.(session)
  } catch { /* verification is best-effort on older hosts */ }
  if (effective !== undefined && effective !== permission) {
    throw new Error(`permission "${permission}" was not applied to ${sessionId} (DSH reports "${effective}")`)
  }
  if (changed) {
    try {
      ctx.logger?.info?.(`dsh-codex-subagent: ${sessionId} permission ${previous ?? '(default)'} -> ${permission}`)
    } catch { /* logging must not fail a dispatch */ }
  }
  return { requested: permission, applied: effective ?? permission, previous, changed }
}

/** Minimal worker record that can remember its requested preset. */
export interface PermissionRememberingRecord {
  permission?: string
}

/** Attach the requested permission to a worker record for listings. */
export function rememberPermission(record: PermissionRememberingRecord | undefined, permission: string | undefined): void {
  if (record && permission !== undefined) record.permission = permission
}

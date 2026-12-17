// @ts-nocheck
// Permission selection for Bridge workers. The Bridge asks DSH's own
// permission-presets service to apply a preset to the worker session before
// its first prompt; it never changes the user's default preset.

/** Presets a Codex caller may request for one worker. */
export const BRIDGE_PERMISSIONS = ['read-only', 'workspace-write', 'danger-full-access', 'auto']

export const PERMISSION_HINT =
  'Worker permission preset: read-only, workspace-write, danger-full-access, or auto (DSH auto-review). ' +
  'Omit to inherit the DSH default. Applied to this worker before its first prompt; later calls keep the current preset unless set again.'

/** Validate an untrusted tool argument. Empty/omitted means "inherit". */
export function parsePermission(value, label = 'permission') {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string' || !BRIDGE_PERMISSIONS.includes(value)) {
    throw new Error(`${label} must be one of ${BRIDGE_PERMISSIONS.join(', ')}`)
  }
  return value
}

/** Look up the DSH permission-presets service without importing DSH packages. */
export function permissionService(ctx) {
  let service
  try {
    service = ctx.get?.('permissionPresets')
  } catch {
    return undefined
  }
  if (!service || typeof service.current !== 'function' || typeof service.set !== 'function') return undefined
  return service
}

/** Preset names currently available, including auto only when its integration is live. */
export function availablePresets(ctx) {
  const service = permissionService(ctx)
  if (!service) return []
  let names = []
  try {
    if (Array.isArray(service.names)) names = service.names.filter((name) => typeof name === 'string')
  } catch { /* fall through to the catalog */ }
  if (names.length === 0) {
    try {
      const catalog = service.catalog?.()
      if (Array.isArray(catalog?.options)) {
        names = catalog.options.map((option) => option?.value).filter((name) => typeof name === 'string')
      }
    } catch { /* no catalog on an older host */ }
  }
  return [...new Set(names)]
}

/** A read-only view for tools and diagnostics. */
export function permissionInfo(ctx) {
  const service = permissionService(ctx)
  const presets = availablePresets(ctx)
  return {
    available: service !== undefined,
    presets,
    auto: presets.includes('auto'),
    supported: BRIDGE_PERMISSIONS.filter((name) => presets.includes(name)),
  }
}

function sessionFor(ctx, sessionId) {
  let session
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
export function assertPermissionAvailable(ctx, permission) {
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

/**
 * Apply a preset to one live worker session. Safe to call immediately after
 * service.create()/fork() and before the first prompt. Returns the previous
 * preset so callers can report what changed.
 */
export function applyPermission(ctx, state, settings, sessionId, permission) {
  if (permission === undefined) return { requested: undefined, applied: undefined, previous: undefined }
  assertPermissionAvailable(ctx, permission)
  const service = permissionService(ctx)
  const session = sessionFor(ctx, sessionId)
  if (!session) {
    throw new Error(`session ${sessionId} is not live; its permission preset could not be applied`)
  }
  let previous
  try {
    previous = service.current(session)
  } catch { /* an older shape may omit current */ }
  let changed = false
  try {
    if (previous !== permission) {
      service.set(session, permission)
      changed = true
      previous ??= undefined
    }
  } catch (error) {
    throw new Error(`could not set permission "${permission}" on ${sessionId}: ${error?.message ?? error}`)
  }
  let effective
  try {
    effective = service.current(session)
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

/** Attach the requested permission to a worker record for listings. */
export function rememberPermission(record, permission) {
  if (record && permission !== undefined) record.permission = permission
}

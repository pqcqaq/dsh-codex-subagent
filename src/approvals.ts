// @ts-nocheck
// Bridge-owned approval routing. DSH dispatches approval/request as a
// waterfall; a prepended listener owns requests for Bridge workers and returns
// allowed-once / rejected / cancelled, so they never fall through to the DSH
// UI. Sessions the Bridge does not own (or a worker a human has taken over)
// fall through unchanged.
import { randomUUID } from 'node:crypto'
import { saveWorkers } from './registry.js'

export const APPROVAL_DECISIONS = ['allow-once', 'reject']
export const APPROVAL_AUDIT_LIMIT = 200

const MAX_TEXT = 2000
function text(value) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed === '') return undefined
  return trimmed.length > MAX_TEXT ? trimmed.slice(0, MAX_TEXT) + '…' : trimmed
}

function workerName(state, sessionId) {
  try {
    for (const record of state.workers?.values?.() ?? []) if (record.sessionId === sessionId) return record.taskName
  } catch { /* best effort */ }
  return sessionId
}

/** Notify long-poll waiters that pending approvals may have changed. */
export function notifyApprovals(state) {
  for (const listener of [...(state.approvalWaiters ?? [])]) {
    try {
      listener()
    } catch { /* a waiter must not break an approval decision */ }
  }
}

export function addApprovalListener(state, listener) {
  state.approvalWaiters ??= new Set()
  state.approvalWaiters.add(listener)
  return () => state.approvalWaiters.delete(listener)
}

/** Public shape of a pending approval (never exposes the abort signal). */
export function publicApproval(waiter) {
  return {
    id: waiter.id,
    worker: waiter.taskName ?? waiter.sessionId,
    taskName: waiter.taskName ?? waiter.sessionId,
    sessionId: waiter.sessionId,
    toolName: waiter.toolName,
    ...(waiter.callId === undefined ? {} : { callId: waiter.callId }),
    ...(waiter.reason === undefined ? {} : { reason: waiter.reason }),
    ...(waiter.displayReason === undefined ? {} : { displayReason: waiter.displayReason }),
    requestedAt: waiter.requestedAt,
    expiresAt: waiter.expiresAt,
  }
}

/** All pending approvals, optionally restricted to one session. */
export function pendingApprovals(state, sessionId) {
  const list = []
  for (const waiter of state.pendingApprovals?.values?.() ?? []) {
    if (sessionId !== undefined && waiter.sessionId !== sessionId) continue
    list.push(publicApproval(waiter))
  }
  return list
}

export function pendingApprovalFor(state, sessionId) {
  for (const waiter of state.pendingApprovals?.values?.() ?? []) {
    if (waiter.sessionId === sessionId) return publicApproval(waiter)
  }
  return undefined
}

function auditView(entry) {
  return {
    id: entry.id,
    worker: entry.taskName ?? entry.sessionId,
    taskName: entry.taskName ?? entry.sessionId,
    sessionId: entry.sessionId,
    toolName: entry.toolName,
    ...(entry.callId === undefined ? {} : { callId: entry.callId }),
    ...(entry.reason === undefined ? {} : { reason: entry.reason }),
    ...(entry.displayReason === undefined ? {} : { displayReason: entry.displayReason }),
    requestedAt: entry.requestedAt,
    expiresAt: entry.expiresAt,
    decision: entry.decision,
    outcome: entry.outcome,
    ...(entry.resolution === undefined ? {} : { resolution: entry.resolution }),
    ...(entry.resolvedAt === undefined ? {} : { resolvedAt: entry.resolvedAt }),
  }
}

/** List pending approvals and recent resolutions, optionally for one worker. */
export function approvalList(state, sessionId) {
  const pending = pendingApprovals(state, sessionId)
  const recent = []
  for (const entry of [...(state.approvalAudit ?? [])].reverse()) {
    if (sessionId !== undefined && entry.sessionId !== sessionId) continue
    if (state.pendingApprovals?.has(entry.id)) continue
    recent.push(auditView(entry))
    if (recent.length >= 20) break
  }
  return {
    pending,
    recent,
    ...(state.approvalAudit?.length ? {} : {}),
  }
}

/**
 * Resolve one pending approval exactly once. Repeating a decision is
 * idempotent and reports alreadyResolved:true; an unknown id is an error.
 */
export async function decideApproval(settings, state, args) {
  const id = args?.id
  const decision = args?.decision
  if (typeof id !== 'string' || id.trim() === '') throw new Error('id is required: use a pending approval id from dsh_approvals')
  if (!APPROVAL_DECISIONS.includes(decision)) {
    throw new Error(`decision must be one of ${APPROVAL_DECISIONS.join(', ')}`)
  }
  const reason = text(args?.reason)
  const waiter = state.pendingApprovals?.get(id)
  if (!waiter) {
    const prior = [...(state.approvalAudit ?? [])].reverse().find((entry) => entry.id === id)
    if (prior) return { ...auditView(prior), alreadyResolved: true }
    throw new Error(`unknown approval id ${JSON.stringify(id)}; call dsh_approvals to list pending requests`)
  }
  const outcome = decision === 'allow-once' ? 'allowed-once' : 'rejected'
  waiter.settle(outcome, reason ?? (decision === 'allow-once' ? 'allowed once by bridge caller' : 'rejected by bridge caller'))
  await saveWorkers(settings, state)
  const entry = [...(state.approvalAudit ?? [])].reverse().find((item) => item.id === id)
  return { ...(entry ? auditView(entry) : { id, worker: waiter.taskName ?? waiter.sessionId, taskName: waiter.taskName ?? waiter.sessionId, sessionId: waiter.sessionId, toolName: waiter.toolName, outcome }), alreadyResolved: false }
}

/** Cancel every pending approval of one worker (close/unused cleanup). */
export function cancelApprovalsForSession(state, sessionId, reason = 'worker closed') {
  let count = 0
  for (const waiter of [...(state.pendingApprovals?.values?.() ?? [])]) {
    if (waiter.sessionId !== sessionId) continue
    if (waiter.settle('cancelled', reason)) count++
  }
  return count
}

/** Cancel everything; used when the Bridge unloads or a host disposes it. */
export function disposeApprovals(state, reason = 'bridge stopped') {
  let count = 0
  for (const waiter of [...(state.pendingApprovals?.values?.() ?? [])]) {
    if (waiter.settle('cancelled', reason)) count++
  }
  state.approvalWaiters?.clear?.()
  return count
}

/**
 * Install the approval/request waterfall listener.
 * @param owns - callback deciding whether this Bridge currently owns the session.
 * @returns a disposer (also registered through ctx.effect when available).
 */
export function installApprovals(ctx, state, settings, owns) {
  state.pendingApprovals ??= new Map()
  state.approvalAudit ??= []
  state.approvalWaiters ??= new Set()
  const timeoutSeconds = Math.max(1, Number(settings.approvalTimeoutSeconds) || 600)
  const timeoutMs = timeoutSeconds * 1000
  const route = settings.approvals === false ? 'native' : 'bridge'
  let off = () => {}
  const onRequest = (request, next) => {
    if (typeof next !== 'function') next = () => Promise.resolve('unavailable')
    if (state.disposed || route !== 'bridge') return next()
    const sessionId = String(request?.agent?.session?.id ?? request?.agent?.id ?? '')
    if (sessionId === '') return next()
    let mine = false
    try {
      mine = owns(sessionId) === true
    } catch (error) {
      try {
        ctx.logger?.warn?.(`dsh-codex-subagent: approval ownership check failed: ${error?.message ?? error}`)
      } catch { /* ignore */ }
    }
    if (!mine) return next()
    return new Promise((resolve) => {
      const id = `apr_${randomUUID()}`
      const requestedAt = Date.now()
      const entry = {
        id,
        sessionId,
        taskName: workerName(state, sessionId),
        toolName: String(request?.toolName ?? 'tool'),
        ...(typeof request?.callId === 'string' && request.callId !== '' ? { callId: request.callId } : {}),
        ...(text(request?.reason) === undefined ? {} : { reason: text(request.reason) }),
        ...(text(request?.displayReason) === undefined ? {} : { displayReason: text(request.displayReason) }),
        requestedAt,
        expiresAt: requestedAt + timeoutMs,
      }
      const waiter = {
        ...entry,
        signal: request?.signal,
        settled: false,
        resolve,
        settle: undefined,
      }
      const settle = (outcome, resolution) => {
        if (waiter.settled) return false
        waiter.settled = true
        clearTimeout(waiter.timer)
        try {
          waiter.signal?.removeEventListener?.('abort', waiter.onAbort)
        } catch { /* ignore */ }
        state.pendingApprovals.delete(id)
        const record = [...(state.approvalAudit ?? [])].reverse().find((item) => item.id === id)
        if (record) {
          record.outcome = outcome
          record.decision = outcome === 'allowed-once' ? 'allow-once' : outcome === 'rejected' ? 'reject' : 'cancelled'
          record.resolvedAt = Date.now()
          if (resolution !== undefined) record.resolution = resolution
        }
        notifyApprovals(state)
        void saveWorkers(settings, state)
        waiter.resolve(outcome)
        return true
      }
      waiter.settle = settle
      waiter.onAbort = () => settle('cancelled', 'the tool call was aborted before a decision')
      state.pendingApprovals.set(id, waiter)
      state.approvalAudit.push(entry)
      if (state.approvalAudit.length > APPROVAL_AUDIT_LIMIT) state.approvalAudit.splice(0, state.approvalAudit.length - APPROVAL_AUDIT_LIMIT)
      notifyApprovals(state)
      void saveWorkers(settings, state)
      try {
        if (request?.signal?.aborted === true) {
          settle('cancelled', 'the tool call was aborted before a decision')
          return
        }
        request?.signal?.addEventListener?.('abort', waiter.onAbort, { once: true })
      } catch { /* the caller can still decide explicitly */ }
      waiter.timer = setTimeout(() => {
        settle('cancelled', `no bridge decision within ${timeoutSeconds}s`)
      }, timeoutMs)
      waiter.timer?.unref?.()
      try {
        ctx.logger?.info?.(`dsh-codex-subagent: approval ${id} requested by ${sessionId} (${entry.toolName})`)
      } catch { /* ignore */ }
    })
  }
  let installed = false
  try {
    off = ctx.on('approval/request', onRequest, { prepend: true }) ?? (() => {})
    installed = true
  } catch (error) {
    off = () => {}
    state.approvalRouting = 'unavailable'
    try {
      ctx.logger?.warn?.(`dsh-codex-subagent: approval routing is unavailable: ${error?.message ?? error}`)
    } catch { /* ignore */ }
  }
  state.approvalRouting = installed ? route : 'unavailable'
  const cleanup = () => {
    try {
      if (typeof off === 'function') off()
    } catch { /* ignore */ }
    off = () => {}
    disposeApprovals(state, 'bridge stopped')
    state.approvalRouting = 'unavailable'
  }
  state.approvalCleanup = cleanup
  if (typeof ctx.effect === 'function') {
    try {
      ctx.effect(() => cleanup, 'dsh-codex-subagent: approvals')
    } catch { /* index cleanup calls approvalCleanup when effect is unavailable */ }
  }
  return cleanup
}

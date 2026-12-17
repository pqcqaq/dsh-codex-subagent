// @ts-nocheck
// Migrated from dsh-subagent-bridge v1.0.0 (MIT, Dogtiti); legacy dynamic bridge code is incrementally typed.
import { resolveWorker } from './registry.js'
const questionCache = new WeakMap()

export function questionOperation(state, sessionId) {
  if (state.disposed || !state.owned?.has(sessionId)) return
  const record = [...state.workers.values()].find(w => w.sessionId === sessionId)
  if (record?.status !== 'open' || record.handedOff) return
  const owner = state.openQuestions?.get(sessionId)?.operationId
  // An accepted queue entry can be newer than the turn asking the question.
  return [...state.operations.values()].findLast(op =>
    op.sessionId === sessionId && (!owner || owner === op.operationId) && !op.endedAt && !op.queued &&
    ['accepted', 'dispatching'].includes(op.status))
}

export function releaseQuestions(state, op) {
  const record = state.workers.get(op.taskName)
  const pending = state.openQuestions?.get(op.sessionId)
  if (pending?.operationId === op.operationId || record?.handedOff)
    pending?.fail?.(new Error('Bridge operation ended'))
  if (!record?.handedOff && record?.operationId !== op.operationId) return
  state.questionAnswerers?.get(op.sessionId)?.()
  state.questionAnswerers?.delete(op.sessionId)
}

export function attachQuestionAnswerer(state, agent) {
  if (state.disposed || agent?.ctx === undefined || typeof agent.ctx.on !== 'function') return
  state.openQuestions ??= new Map()
  state.questionAnswerers ??= new Map()
  const sessionId = String(agent.id)
  if (!questionOperation(state, sessionId) || state.questionAnswerers.has(sessionId)) return
  const handler = (request, next) => {
    const questions = Array.isArray(request?.questions) ? request.questions : []
    const op = questionOperation(state, sessionId)
    if (!questions.length || !op || state.openQuestions.has(sessionId)) return next()
    return new Promise((resolve, reject) => {
      const waiter = {
        operationId: op.operationId,
        questions,
        settle(answer) {
          state.openQuestions.delete(sessionId)
          waiter.cleanup()
          resolve(answer)
        },
        fail(error) {
          state.openQuestions.delete(sessionId)
          waiter.cleanup()
          reject(error)
        },
      }
      const signal = request?.signal
      const onAbort = () => waiter.fail(new Error('the question was withdrawn'))
      waiter.cleanup = () => signal?.removeEventListener?.('abort', onAbort)
      if (signal?.aborted === true) {
        waiter.fail(new Error('the question was withdrawn'))
        return
      }
      signal?.addEventListener?.('abort', onAbort)
      state.openQuestions.set(sessionId, waiter)
    })
  }
  try {
    const off = agent.ctx.on('user-questions/request', handler)
    state.questionAnswerers.set(sessionId, typeof off === 'function' ? off : () => {})
  } catch {
    /* An older Host without the waterfall: the continued-state path still works. */
  }
}

/**
 * The question a worker is currently blocked on, if any.
 * `ask_user_question` records a tool call and waits for an answer; while it waits the call
 * has no result yet, which is exactly the signal used here.
 * @param ctx - Host context.
 * @param sessionId - session to inspect.
 * @returns the pending call and its questions, or undefined.
 */

export function askable(state, ctx, targets) {
  for (const target of targets) {
    const resolved = resolveWorker(state, target)
    const sessionId = resolved === undefined ? target : resolved.sessionId
    if (!resolved || resolved.record?.outcome || resolved.record?.status === 'closed') continue
    const asked = pendingQuestion(ctx, sessionId, state)
    if (asked !== undefined) return { worker: target, ...asked }
  }
  return undefined
}

export function pendingQuestion(ctx, sessionId, state) {
  const op = state && questionOperation(state, sessionId)
  if (state && !op) return
  const open = state?.openQuestions?.get(sessionId)
  if (open !== undefined) {
    return {
      callId: `open:${sessionId}`,
      questions: open.questions.map((question) => ({
        id: String(question?.id ?? ''),
        question: String(question?.question ?? ''),
        ...(typeof question?.header === 'string' ? { header: question.header } : {}),
        ...(question?.multiSelect === true ? { multiSelect: true } : {}),
        ...(Array.isArray(question?.options)
          ? {
              options: question.options.map((option) => ({
                label: String(option?.label ?? ''),
                ...(typeof option?.description === 'string' ? { description: option.description } : {}),
              })),
            }
          : {}),
      })),
    }
  }
  const session = ctx.get('sessions')?.get?.(sessionId)
  if (session === undefined || session === null) return undefined
  const cached = questionCache.get(session)
  if (cached && cached.id === op?.operationId && session.seq != null && cached.seq === session.seq) return cached.value
  const value = readQuestion(session, op?.readFrom ?? op?.seqStart)
  questionCache.set(session, { seq: session.seq, id: op?.operationId, value })
  return value
}

function readQuestion(session, floor) {
  const settled = new Set()
  let waiting
  for (const event of session.snapshotEvents()) {
    if (floor != null && event.seq <= floor) continue
    if (event.type === 'tool/result' && typeof event.data?.callId === 'string') settled.add(event.data.callId)
    if (event.type === 'tool/call' && event.data?.name === 'ask_user_question') waiting = event.data
  }
  if (waiting === undefined || settled.has(waiting.callId)) return undefined
  let parsed
  try {
    parsed = JSON.parse(typeof waiting.arguments === 'string' ? waiting.arguments : '{}')
  } catch {
    return undefined
  }
  const questions = Array.isArray(parsed?.questions) ? parsed.questions : []
  if (questions.length === 0) return undefined
  return {
    callId: String(waiting.callId),
    questions: questions.map((question) => ({
      id: String(question?.id ?? ''),
      question: String(question?.question ?? ''),
      ...(typeof question?.header === 'string' ? { header: question.header } : {}),
      ...(question?.multi_select === true ? { multiSelect: true } : {}),
      ...(Array.isArray(question?.options)
        ? {
            options: question.options.map((option) => ({
              label: String(option?.label ?? ''),
              ...(typeof option?.description === 'string' ? { description: option.description } : {}),
            })),
          }
        : {}),
    })),
  }
}

/**
 * Sequence number of the first message the caller itself delivered after `sinceSeq`.
 * With steer the reply shares the running turn, so "the last assistant text of the turn"
 * can be a step of the original task; anchoring on our own message keeps it exact.
 * @param ctx - Host context.
 * @param sessionId - session to read.
 * @param sinceSeq - sequence captured before the prompt was delivered.
 * @returns the sequence, or the original value when nothing matches.
 */

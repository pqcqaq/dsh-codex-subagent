// Migrated from dsh-subagent-bridge v1.0.0 (MIT, Dogtiti); legacy dynamic bridge code is incrementally typed.
import { resolveWorker } from './registry.js'
import type { AgentLike, SessionLike, UserQuestionsHandler } from './sessions.js'
import type {
  BridgeState,
  HostContext,
  OpenQuestionWaiter,
  OperationRecord,
  PendingQuestion,
  QuestionAnswerPayload,
  QuestionItem,
  QuestionOption,
  QuestionRequest,
  TrackingEventData,
  TrackingValue,
} from './types.js'

interface QuestionCacheEntry {
  seq: number | undefined
  id: string | undefined
  value: PendingQuestion | undefined
}

const questionCache = new WeakMap<SessionLike, QuestionCacheEntry>()

/**
 * Find the bridge operation currently allowed to answer questions for a session.
 * @param state - bridge bookkeeping.
 * @param sessionId - session to inspect.
 * @returns the owning operation, or undefined when the bridge does not own the turn.
 */
export function questionOperation(state: BridgeState, sessionId: string): OperationRecord | undefined {
  if (state.disposed || !state.owned?.has(sessionId)) return undefined
  const record = [...state.workers.values()].find(w => w.sessionId === sessionId)
  if (record?.status !== 'open' || record.handedOff) return undefined
  const owner = state.openQuestions?.get(sessionId)?.operationId
  // An accepted queue entry can be newer than the turn asking the question: scan newest first.
  const operations = [...state.operations.values()]
  for (let index = operations.length - 1; index >= 0; index -= 1) {
    const op = operations[index]
    if (op.sessionId === sessionId && (!owner || owner === op.operationId) && !op.endedAt && !op.queued &&
      ['accepted', 'dispatching'].includes(op.status ?? '')) return op
  }
  return undefined
}

/**
 * Release any pending question waiter and detach the waterfall handler for an operation.
 * @param state - bridge bookkeeping.
 * @param op - the operation that ended.
 */
export function releaseQuestions(state: BridgeState, op: OperationRecord): void {
  const record = op.taskName === undefined ? undefined : state.workers.get(op.taskName)
  const pending = state.openQuestions?.get(op.sessionId)
  if (pending?.operationId === op.operationId || record?.handedOff)
    pending?.fail?.(new Error('Bridge operation ended'))
  if (!record?.handedOff && record?.operationId !== op.operationId) return
  state.questionAnswerers?.get(op.sessionId)?.()
  state.questionAnswerers?.delete(op.sessionId)
}

/** Whether the value is a plain JSON object with string keys. */
function isRecord(value: TrackingValue | undefined): value is { [key: string]: TrackingValue } {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** A question shape normalized from either the Host request or raw tool arguments. */
interface QuestionSourceOption {
  label?: TrackingValue
  description?: TrackingValue
}

interface QuestionSource {
  id?: TrackingValue
  question?: TrackingValue
  header?: TrackingValue
  multiSelect?: TrackingValue
  options?: readonly QuestionSourceOption[]
}

function isQuestionRequestList(value: readonly QuestionRequest[] | undefined): value is readonly QuestionRequest[] {
  return Array.isArray(value)
}

function isOptionList(value: readonly QuestionSourceOption[] | undefined): value is readonly QuestionSourceOption[] {
  return Array.isArray(value)
}

/** Normalize one raw `ask_user_question` argument entry into the shared source shape. */
function rawQuestionSource(value: TrackingValue): QuestionSource {
  if (!isRecord(value)) return {}
  const rawOptions = value.options
  const options: QuestionSourceOption[] | undefined = Array.isArray(rawOptions)
    ? rawOptions.map((option): QuestionSourceOption =>
        isRecord(option) ? { label: option.label, description: option.description } : {})
    : undefined
  const multiSelect = value.multi_select === true
    ? true
    : value.multiSelect === true
      ? true
      : undefined
  return {
    id: value.id,
    question: value.question,
    header: value.header,
    multiSelect,
    options,
  }
}

function mapQuestions(sources: readonly QuestionSource[]): QuestionItem[] {
  return sources.map((question) => {
    const item: QuestionItem = {
      id: String(question.id ?? ''),
      question: String(question.question ?? ''),
    }
    if (typeof question.header === 'string') item.header = question.header
    if (question.multiSelect === true) item.multiSelect = true
    if (isOptionList(question.options)) {
      item.options = question.options.map((option) => {
        const mapped: QuestionOption = { label: String(option.label ?? '') }
        if (typeof option.description === 'string') mapped.description = option.description
        return mapped
      })
    }
    return item
  })
}

/** Parse the JSON tool arguments of `ask_user_question`, tolerating malformed payloads. */
function parseQuestionArguments(text: string): QuestionSource[] | undefined {
  let parsed: TrackingValue
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (!isRecord(parsed)) return undefined
  const questions = parsed.questions
  if (!Array.isArray(questions)) return undefined
  return questions.map(rawQuestionSource)
}

/**
 * Attach a `user-questions/request` waterfall handler that lets the bridge answer
 * the `ask_user_question` call of the operation owning this session.
 * @param state - bridge bookkeeping.
 * @param agent - the live agent whose context exposes the waterfall.
 */
export function attachQuestionAnswerer(state: BridgeState, agent?: AgentLike | null): void {
  if (state.disposed || agent === undefined || agent === null) return
  const context = agent.ctx
  if (context === undefined || typeof context.on !== 'function') return
  const openQuestions: Map<string, OpenQuestionWaiter> =
    state.openQuestions ?? new Map<string, OpenQuestionWaiter>()
  const answerers: Map<string, () => void> = state.questionAnswerers ?? new Map<string, () => void>()
  state.openQuestions = openQuestions
  state.questionAnswerers = answerers
  const sessionId = String(agent.id)
  if (!questionOperation(state, sessionId) || answerers.has(sessionId)) return
  const handler: UserQuestionsHandler = (request, next) => {
    const requested = request?.questions
    const questions: QuestionRequest[] = isQuestionRequestList(requested) ? [...requested] : []
    const op = questionOperation(state, sessionId)
    if (!questions.length || op === undefined || openQuestions.has(sessionId)) return next()
    return new Promise<QuestionAnswerPayload>((resolve, reject) => {
      const waiter: OpenQuestionWaiter = {
        operationId: op.operationId,
        questions,
        settle(answer) {
          openQuestions.delete(sessionId)
          waiter.cleanup()
          resolve(answer)
        },
        fail(error) {
          openQuestions.delete(sessionId)
          waiter.cleanup()
          reject(error)
        },
        cleanup: () => {},
      }
      const signal = request?.signal
      const onAbort = (): void => waiter.fail(new Error('the question was withdrawn'))
      waiter.cleanup = () => signal?.removeEventListener?.('abort', onAbort)
      if (signal?.aborted === true) {
        waiter.fail(new Error('the question was withdrawn'))
        return
      }
      signal?.addEventListener?.('abort', onAbort)
      openQuestions.set(sessionId, waiter)
    })
  }
  try {
    /*
     * DSH's Web UI registers its own `user-questions/request` waterfall
     * answerer first and holds the request open until a browser user replies.
     * Our worker is driven from Codex, not from that UI, so an appended
     * listener would never receive the request. Prepend to claim questions for
     * bridge-owned operations before the UI answerer; unrelated sessions still
     * fall through via `next()`.
     */
    const off = context.on('user-questions/request', handler, { prepend: true })
    answerers.set(sessionId, typeof off === 'function' ? off : () => {})
  } catch {
    /* An older Host without the waterfall: the continued-state path still works. */
  }
}

/**
 * The question a worker is currently blocked on, if any, together with its worker name.
 * @param state - bridge bookkeeping.
 * @param ctx - Host context.
 * @param targets - worker references to inspect in order.
 * @returns the first pending question, tagged with the worker it belongs to.
 */
export function askable(
  state: BridgeState,
  ctx: HostContext,
  targets: readonly string[],
): (PendingQuestion & { worker: string }) | undefined {
  for (const target of targets) {
    const resolved = resolveWorker(state, target)
    const sessionId = resolved === undefined ? target : resolved.sessionId
    if (!resolved || resolved.record?.outcome || resolved.record?.status === 'closed') continue
    const asked = pendingQuestion(ctx, sessionId, state)
    if (asked !== undefined) return { worker: target, ...asked }
  }
  return undefined
}

/**
 * The question a worker is currently blocked on, if any.
 * `ask_user_question` records a tool call and waits for an answer; while it waits the call
 * has no result yet, which is exactly the signal used here.
 * @param ctx - Host context.
 * @param sessionId - session to inspect.
 * @param state - bridge bookkeeping; optional for read-only callers.
 * @returns the pending call and its questions, or undefined.
 */
export function pendingQuestion(
  ctx: HostContext,
  sessionId: string,
  state?: BridgeState,
): PendingQuestion | undefined {
  const op = state === undefined ? undefined : questionOperation(state, sessionId)
  if (state !== undefined && op === undefined) return undefined
  const open = state?.openQuestions?.get(sessionId)
  if (open !== undefined) {
    return {
      callId: `open:${sessionId}`,
      questions: mapQuestions(open.questions),
    }
  }
  const session = ctx.get('sessions')?.get?.(sessionId)
  if (session === undefined || session === null) return undefined
  const cached = questionCache.get(session)
  if (cached !== undefined && cached.id === op?.operationId && session.seq != null && cached.seq === session.seq) {
    return cached.value
  }
  const value = readQuestion(session, op?.readFrom ?? op?.seqStart)
  const entry: QuestionCacheEntry = { seq: session.seq, id: op?.operationId, value }
  questionCache.set(session, entry)
  return value
}

function readQuestion(session: SessionLike, floor: number | undefined): PendingQuestion | undefined {
  const settled = new Set<string>()
  let waiting: TrackingEventData | undefined
  for (const event of session.snapshotEvents()) {
    if (floor != null && event.seq <= floor) continue
    const data = event.data
    if (data == null) continue
    if (event.type === 'tool/result' && typeof data.callId === 'string') settled.add(data.callId)
    if (event.type === 'tool/call' && data.name === 'ask_user_question') waiting = data
  }
  if (waiting === undefined) return undefined
  if (typeof waiting.callId === 'string' && settled.has(waiting.callId)) return undefined
  const raw = typeof waiting.arguments === 'string' ? waiting.arguments : '{}'
  const questions = parseQuestionArguments(raw)
  if (questions === undefined || questions.length === 0) return undefined
  return {
    callId: String(waiting.callId),
    questions: mapQuestions(questions),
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

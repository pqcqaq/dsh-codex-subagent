// Migrated from dsh-subagent-bridge v1.0.0 (MIT, Dogtiti).

/** Any JSON value accepted at untrusted boundaries such as MCP arguments and hook payloads. */
export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }

/** A JSON object as produced by `JSON.parse` for an object literal. */
export type JsonObject = { [key: string]: JsonValue }

/** JSON-RPC request identifier; notifications carry no id and use `null` in error replies. */
export type JsonRpcId = string | number | null

/** MCP text content block. */
export interface TextContent {
  type: 'text'
  text: string
}

/** Tool result carrying one serialized JSON document. */
export interface ToolTextResult {
  content: TextContent[]
}

/** JSON-RPC 2.0 success envelope. */
export interface JsonRpcSuccess<T> {
  jsonrpc: '2.0'
  id: JsonRpcId
  result: T
}

/** JSON-RPC 2.0 error envelope. */
export interface JsonRpcErrorResponse {
  jsonrpc: '2.0'
  id: JsonRpcId
  error: {
    code: number
    message: string
  }
}

/** True for a parsed JSON object (a non-null, non-array object). */
export function isJsonObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** True for a parsed JSON array. */
export function isJsonArray(value: JsonValue | undefined): value is JsonValue[] {
  return Array.isArray(value)
}

/** Wrap a JSON-serializable value as MCP text content. */
export function text<T>(value: T): ToolTextResult {
  const serialized = JSON.stringify(value, null, 2)
  return { content: [{ type: 'text', text: serialized ?? '' }] }
}

/** Build a JSON-RPC success response. */
export function ok<T>(id: JsonRpcId, result: T): JsonRpcSuccess<T> {
  return { jsonrpc: '2.0', id, result }
}

/** Build a JSON-RPC error response. */
export function errorResponse(id: JsonRpcId, code: number, message: string): JsonRpcErrorResponse {
  return { jsonrpc: '2.0', id, error: { code, message } }
}

/** Validate that a caller-supplied value is a non-empty string. */
export function requireString(value: JsonValue | undefined, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${label} must be a non-empty string`)
  return value
}

/** Wait one short interval. */
export function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms)
  })
}

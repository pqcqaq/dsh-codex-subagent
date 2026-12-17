#!/usr/bin/env node
/**
 * dsh-codex-subagent command line.
 *
 * install / status / doctor / uninstall manage the loopback bridge and its
 * DSH + Codex registrations. `tools`, `call`, `mcp-call` and the dynamic
 * `dsh_*` shortcuts talk to the already running bridge over its authenticated
 * loopback JSON-RPC endpoint (the token is not exposed in argv or output).
 */
import { Command, CommanderError, InvalidArgumentError } from 'commander'
import { PACKAGE_VERSION } from './constants.js'
import { TOOLS } from './tools.js'
import type { JsonSchema, JsonSchemaType, ToolDefinition } from './tools.js'
import {
  PACKAGE_NAME,
  doctor,
  firstLine,
  getStatus,
  install,
  invokeTool,
  readEndpointFile,
  resolveScope,
  rpcRequest,
  toolSummary,
  uninstall,
  validatePort,
} from './install.js'
import type {
  DoctorReport,
  EndpointInfo,
  InstallReport,
  ScopeOptions,
  StatusReport,
  ToolOutcome,
  UninstallReport,
} from './install.js'

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

class CliError extends Error {}

type JsonPrimitive = string | number | boolean | null
type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue }
type ToolArgs = { [key: string]: JsonValue }
type EnumValue = string | number | boolean
type FlagKind = 'boolean' | 'number' | 'bool-or-string' | 'array' | 'json' | 'string'
/** JSON Schema type text; CLI parsers also recognise the standard "integer" alias. */
type SchemaTypeText = string | readonly string[]

interface JsonOutputOptions {
  json?: boolean
}

interface GlobalOptions extends JsonOutputOptions {
  dshHome?: string
  profile?: string
  codexHome?: string
  stateDir?: string
  endpointFile?: string
  mcpName?: string
  packageRoot?: string
  timeout?: number
}

interface InstallCliOptions extends GlobalOptions {
  port?: number
  hooks?: boolean
  mcp?: boolean
  replace?: boolean
  force?: boolean
}

interface UninstallCliOptions extends GlobalOptions {
  force?: boolean
}

/** Options after commander merges global flags and per-schema tool flags. */
interface ToolCallOptions extends GlobalOptions {
  args?: string
  params?: string
  raw?: boolean
  [key: string]: JsonValue | undefined
}

const argv = process.argv.slice(2)
/** Prescan so commander's own error lines can be replaced by one JSON line. */
const wantJsonErrors = argv.includes('--json')

interface FlagDef {
  prop: string
  flag: string
  attr: string
  kind: FlagKind
}

const ROOT_OPTION_NAMES = new Set([
  'json',
  'dsh-home',
  'profile',
  'codex-home',
  'state-dir',
  'endpoint-file',
  'mcp-name',
  'package-root',
  'timeout',
  'version',
  'help',
])
const LOCAL_RESERVED = new Set(['args', 'raw', 'help'])

const TOOL_ALIASES: Record<string, string[]> = {
  dsh_task: ['task'],
  dsh_spawn: ['spawn'],
  dsh_followup: ['followup'],
  dsh_close: ['close'],
  dsh_answer: ['answer'],
  dsh_list_workers: ['list-workers'],
  dsh_dispatch: ['dispatch'],
  dsh_wait: ['wait'],
  dsh_read_result: ['read-result'],
  dsh_list_sessions: ['list-sessions'],
  // `status` is intentionally not an alias: the installer's `status` command owns that name.
  dsh_result: ['result'],
  dsh_logs: ['logs'],
  dsh_cancel: ['cancel'],
  dsh_usage: ['usage'],
  dsh_worktree: ['worktree'],
  dsh_batch: ['batch'],
  dsh_policy: ['policy'],
  dsh_orchestrate: ['orchestrate'],
  dsh_workflow: ['workflow'],
  dsh_permissions: ['permissions'],
  dsh_approvals: ['approvals'],
  dsh_decide_approval: ['decide-approval'],
}

function toKebab(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/_/g, '-')
    .toLowerCase()
}

function toCamel(kebab: string): string {
  return kebab.replace(/-([a-z0-9])/g, (_match, char: string) => char.toUpperCase())
}

function parseJsonText(value: string, label: string): JsonValue {
  try {
    const parsed: JsonValue = JSON.parse(value)
    return parsed
  } catch (error) {
    throw new CliError(`${label} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function isJsonObject(value: JsonValue): value is { [key: string]: JsonValue } {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function parseArgsObject(value: string): ToolArgs {
  const parsed = parseJsonText(value, '--args')
  if (!isJsonObject(parsed)) {
    throw new CliError('--args must be a JSON object, for example \'{"root":"D:\\\\repo"}\'')
  }
  return parsed
}

function parsePortArg(value: string): number {
  try {
    return validatePort(value)
  } catch (error) {
    throw new InvalidArgumentError(error instanceof Error ? error.message : `invalid port: ${value}`)
  }
}

function parseTimeoutArg(value: string): number {
  const seconds = Number(value)
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 3600) {
    throw new InvalidArgumentError('timeout must be a number of seconds in (0, 3600]')
  }
  return seconds
}

function scopeFrom(opts: GlobalOptions): ScopeOptions {
  const scope: ScopeOptions = {}
  if (opts.dshHome !== undefined) scope.dshHome = opts.dshHome
  if (opts.profile !== undefined) scope.profile = opts.profile
  if (opts.codexHome !== undefined) scope.codexHome = opts.codexHome
  if (opts.stateDir !== undefined) scope.stateDir = opts.stateDir
  if (opts.endpointFile !== undefined) scope.endpointFile = opts.endpointFile
  if (opts.mcpName !== undefined) scope.mcpName = opts.mcpName
  if (opts.packageRoot !== undefined) scope.packageRoot = opts.packageRoot
  return scope
}

function emitJson(value: JsonValue | object): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
}

/** Print structured data with --json, otherwise run the human formatter. */
function emit<T extends object>(opts: JsonOutputOptions, data: T, human: () => string): void {
  if (opts.json) emitJson(data)
  else process.stdout.write(`${human()}\n`)
}

async function loadEndpoint(opts: GlobalOptions): Promise<EndpointInfo> {
  const scope = resolveScope(scopeFrom(opts))
  try {
    return await readEndpointFile(scope.endpointFile)
  } catch (error) {
    throw new CliError(
      `${error instanceof Error ? error.message : String(error)}\nRun "dsh-codex-subagent status" to inspect the profile, or "dsh-codex-subagent install" to register the bridge.`,
    )
  }
}

// ---------------------------------------------------------------------------
// Tool flag generation from the MCP inputSchema
// ---------------------------------------------------------------------------

function isTypeList(value: SchemaTypeText | undefined): value is readonly string[] {
  return Array.isArray(value)
}

function definitionsFor(tool: ToolDefinition): FlagDef[] {
  const properties = tool.inputSchema.properties
  const definitions: FlagDef[] = []
  const seen = new Set<string>()
  for (const [prop, rawSchema] of Object.entries(properties)) {
    if (!rawSchema || typeof rawSchema !== 'object') continue
    const kebab = toKebab(prop)
    if (!kebab || ROOT_OPTION_NAMES.has(kebab) || LOCAL_RESERVED.has(kebab) || seen.has(kebab)) continue
    // `--no-x` would be parsed by commander as the negation of `--x`; leave such names to --args.
    if (kebab.startsWith('no-')) continue
    const rawType: SchemaTypeText | undefined = rawSchema.type
    let kind: FlagKind
    if (isTypeList(rawType)) {
      kind = rawType.includes('boolean') && (rawType.includes('string') || rawType.includes('number')) ? 'bool-or-string' : 'json'
    } else if (rawType === 'boolean') {
      kind = 'boolean'
    } else if (rawType === 'integer' || rawType === 'number') {
      kind = 'number'
    } else if (rawType === 'array') {
      kind = 'array'
    } else if (rawType === 'object') {
      kind = 'json'
    } else {
      kind = 'string'
    }
    seen.add(kebab)
    definitions.push({ prop, flag: kebab, attr: toCamel(kebab), kind })
  }
  return definitions
}

function enumParser(values: readonly EnumValue[]): (value: string) => string {
  return (value: string) => {
    if (values.some((entry) => entry === value)) return value
    throw new InvalidArgumentError(`allowed values: ${values.join(', ')}`)
  }
}

function parseNumberFor(schema: { type?: SchemaTypeText }): (value: string) => number {
  return (value: string) => {
    const parsed = Number(value)
    if (!Number.isFinite(parsed)) throw new InvalidArgumentError(`"${value}" is not a number`)
    if (schema?.type === 'integer' && !Number.isInteger(parsed)) throw new InvalidArgumentError(`"${value}" is not an integer`)
    return parsed
  }
}

function parseArrayValue(
  value: string,
  itemType: SchemaTypeText | undefined,
): JsonValue[] {
  const trimmed = value.trim()
  if (trimmed.startsWith('[') || itemType === 'object') {
    let parsed: JsonValue
    try {
      parsed = JSON.parse(trimmed)
    } catch (error) {
      throw new InvalidArgumentError(`invalid JSON array: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (Array.isArray(parsed)) return parsed
    if (itemType === 'object' && parsed !== null && typeof parsed === 'object') return [parsed]
    throw new InvalidArgumentError('expected a JSON array')
  }
  if ((itemType === 'string' || itemType === undefined) && value.includes(',')) {
    return value.split(',').map((entry) => entry.trim()).filter(Boolean)
  }
  if (itemType === 'number' || itemType === 'integer') {
    return value.split(',').map((entry) => {
      const parsed = Number(entry.trim())
      if (!Number.isFinite(parsed)) throw new InvalidArgumentError(`"${entry}" is not a number`)
      return parsed
    })
  }
  if (itemType === 'boolean') {
    return value.split(',').map((entry) => {
      const normalized = entry.trim().toLowerCase()
      if (normalized === 'true') return true
      if (normalized === 'false') return false
      throw new InvalidArgumentError(`"${entry}" is not a boolean`)
    })
  }
  return [trimmed]
}

function attachToolOptions(command: Command, tool: ToolDefinition): FlagDef[] {
  const definitions = definitionsFor(tool)
  const properties = tool.inputSchema.properties
  for (const def of definitions) {
    const schema: JsonSchema = properties[def.prop] ?? {}
    const enumValues: readonly EnumValue[] | null = Array.isArray(schema.enum) ? schema.enum : null
    let description = firstLine(schema.description ?? '', 150)
    if (!description) description = def.kind === 'boolean' ? `Set ${def.prop}` : `${def.prop} (${def.kind})`
    if (enumValues) description += ` (choices: ${enumValues.join(', ')})`
    switch (def.kind) {
      case 'boolean':
        command.option(`--${def.flag}`, description)
        break
      case 'number':
        command.option(`--${def.flag} <n>`, description, parseNumberFor(schema))
        break
      case 'bool-or-string':
        command.option(`--${def.flag} <value>`, description, (value: string) => {
          if (value === 'true') return true
          if (value === 'false') return false
          return value
        })
        break
      case 'array': {
        const itemType: SchemaTypeText | undefined = schema.items?.type
        const collect = (value: string, previous: JsonValue[] | undefined): JsonValue[] | undefined => [
          ...(Array.isArray(previous) ? previous : []),
          ...parseArrayValue(value, itemType),
        ]
        const shape = itemType === 'object' ? 'JSON array or object; repeatable' : 'repeatable; comma-separated or JSON array'
        command.option(`--${def.flag} <value>`, `${description} (${shape})`, collect)
        break
      }
      case 'json':
        command.option(
          `--${def.flag} <json>`,
          `${description} (JSON)`,
          (value: string, _previous: JsonValue | undefined): JsonValue | undefined => {
          try {
            const parsed: JsonValue = JSON.parse(value)
            return parsed
          } catch (error) {
            throw new InvalidArgumentError(`invalid JSON: ${error instanceof Error ? error.message : String(error)}`)
          }
          },
        )
        break
      default:
        if (enumValues) command.option(`--${def.flag} <value>`, description, enumParser(enumValues))
        else command.option(`--${def.flag} <value>`, description)
        break
    }
  }
  return definitions
}

function toolArgsFrom(tool: ToolDefinition, merged: ToolCallOptions): ToolArgs {
  const args: ToolArgs = merged.args !== undefined ? parseArgsObject(String(merged.args)) : {}
  for (const def of definitionsFor(tool)) {
    const value = merged[def.attr]
    if (value !== undefined) args[def.prop] = value
  }
  return args
}

/** Fail fast on missing schema-required fields instead of sending a doomed call. */
function assertRequiredArgs(tool: ToolDefinition, args: ToolArgs): void {
  const required: readonly string[] = tool.inputSchema.required ?? []
  if (required.length === 0) return
  const flags = new Map<string, string>(
    definitionsFor(tool).map((def): [string, string] => [def.prop, def.flag]),
  )
  const missing = required.filter((prop) => args[prop] === undefined)
  if (missing.length === 0) return
  const hints = missing.map((prop) => {
    const flag = flags.get(prop)
    return flag ? `--${flag} <value>` : `"${prop}" (via --args JSON)`
  })
  throw new CliError(
    `missing required argument${missing.length > 1 ? 's' : ''} for ${tool.name}: ${hints.join(', ')}. Run "dsh-codex-subagent ${tool.name} --help" for the flags.`,
  )
}

async function runToolCall(merged: ToolCallOptions, toolName: string, args: ToolArgs): Promise<void> {
  const tool = TOOLS.find((entry) => entry.name === toolName)
  if (!tool) {
    throw new CliError(
      `unknown tool "${toolName}". Run "dsh-codex-subagent tools" to list the ${TOOLS.length} available tools.`,
    )
  }
  assertRequiredArgs(tool, args)
  const endpoint = await loadEndpoint(merged)
  const timeoutMs = Math.round(Number(merged.timeout ?? 300) * 1000)
  const outcome = await invokeTool(endpoint, toolName, args, timeoutMs)
  if (merged.json) {
    const payload: { ok: boolean; tool: string; isError: boolean; text: string; result?: ToolOutcome['result'] } = {
      ok: !outcome.isError,
      tool: toolName,
      isError: outcome.isError,
      text: outcome.text,
    }
    if (merged.raw) payload.result = outcome.result
    emitJson(payload)
  } else if (outcome.text) {
    process.stdout.write(outcome.text.endsWith('\n') ? outcome.text : `${outcome.text}\n`)
  } else if (outcome.result !== undefined) {
    emitJson(outcome.result)
  }
  if (outcome.isError) process.exitCode = 1
}

// ---------------------------------------------------------------------------
// Human formatters
// ---------------------------------------------------------------------------

function formatInstall(report: InstallReport): string {
  const lines: string[] = []
  lines.push(`${report.package}@${report.version} installed`)
  lines.push(`  profile : ${report.profile} (${report.profileDir})`)
  lines.push(`  payload : ${report.targetDir}${report.payloadCopied ? '' : ' (already current)'}`)
  lines.push(`  endpoint: port ${report.port} — ${report.endpointFile}`)
  lines.push(`  workers : ${report.workersFile}`)
  lines.push(
    `  mcp     : ${
      report.mcpSkipped
        ? 'skipped (--no-mcp)'
        : report.mcpRegistered
          ? `registered as "${report.mcpName}" in Codex config.toml`
          : `not registered ("${report.mcpName}")`
    }`,
  )
  lines.push(
    `  hooks   : ${
      report.hooksSkipped
        ? 'skipped (--no-hooks)'
        : report.hooksInstalled
          ? 'installed (UserPromptSubmit + PreToolUse)'
          : 'not installed'
    }`,
  )
  lines.push(`  legacy  : ${report.replacedLegacy ? 'subagent-bridge registration retired' : 'no legacy bridge retired'}`)
  lines.push(`  backup  : ${report.backupDir}`)
  if (Array.isArray(report.warnings) && report.warnings.length > 0) {
    lines.push('  warnings:')
    for (const warning of report.warnings) lines.push(`    - ${warning}`)
  }
  if (Array.isArray(report.nextSteps) && report.nextSteps.length > 0) {
    lines.push('  next steps:')
    report.nextSteps.forEach((step: string, index: number) => lines.push(`    ${index + 1}. ${step}`))
  }
  return lines.join('\n')
}

function formatStatus(status: StatusReport): string {
  const state = status.installed ? 'installed' : status.partial ? 'PARTIAL install' : 'not installed'
  const lines: string[] = []
  lines.push(`${status.package} v${status.version ?? '?'} — ${state} (available: ${status.availableVersion ?? '?'})`)
  lines.push(`  profile : ${status.profile} (${status.profileDir})`)
  lines.push(`  payload : ${status.targetDirExists ? 'present' : 'missing'} — ${status.targetDir}`)
  lines.push(`  cordis  : ${status.cordis.found ? `row "${status.cordis.name}" port ${status.cordis.port ?? '?'}` : 'row not found'}`)
  lines.push(
    `  endpoint: ${
      status.endpoint.valid
        ? `port ${status.endpoint.port} ${status.endpoint.reachable ? 'reachable' : status.endpoint.portOpen ? 'port open, not responding' : 'not running'}`
        : status.endpoint.exists
          ? `invalid — ${status.endpoint.file}`
          : `not created — ${status.endpoint.file}`
    }`,
  )
  lines.push(`  workers : ${status.workersFile}`)
  lines.push(
    `  mcp     : ${
      status.mcp.configured
        ? `configured as "${status.mcp.name}"${status.mcp.urlIsLoopback ? '' : ' (URL is not loopback!)'}`
        : `not configured as "${status.mcp.name}"`
    }`,
  )
  lines.push(
    `  hooks   : ${
      status.hooks.error
        ? `error — ${status.hooks.error}`
        : status.hooks.active
          ? 'active (both events, runtime matches)'
          : status.hooks.configured
            ? 'stale — re-run install'
            : 'not installed'
    }`,
  )
  lines.push(`  legacy  : ${status.legacy?.found ? 'subagent-bridge row present (install --replace retires it)' : 'none'}`)
  return lines.join('\n')
}

function formatDoctor(report: DoctorReport): string {
  const lines: string[] = []
  for (const check of report.checks ?? []) {
    const badge = check.ok === true ? '[ ok ]' : check.ok === 'warn' ? '[warn]' : '[FAIL]'
    lines.push(`${badge} ${check.name}: ${check.detail}`)
  }
  lines.push('')
  lines.push(
    report.ok
      ? report.healthy
        ? 'Doctor: healthy.'
        : `Doctor: no failures, ${report.warnings} warning(s).`
      : `Doctor: ${report.failed} check(s) failed, ${report.warnings} warning(s).`,
  )
  return lines.join('\n')
}

function formatUninstall(report: UninstallReport): string {
  if (report.message === 'nothing to uninstall') return `${report.package}: nothing to uninstall.`
  const lines: string[] = []
  lines.push(`${report.package} uninstalled (profile: ${report.profile})`)
  lines.push(`  payload removed        : ${report.payloadRemoved}`)
  lines.push(`  profile dependency     : ${report.profileDependencyRemoved ? 'removed' : 'absent'}`)
  lines.push(`  bundle entry           : ${report.bundleEntryRemoved ? 'removed' : 'absent'}`)
  lines.push(`  cordis row             : ${report.cordisRowRemoved ? 'removed' : 'absent'}`)
  lines.push(`  mcp registration       : ${report.mcpRemoved ? 'removed' : 'absent'}`)
  lines.push(`  hook handlers removed  : ${report.hooksRemoved ?? 0}`)
  lines.push(`  endpoint file          : ${report.endpointRemoved ? 'removed' : 'absent'}`)
  lines.push(`  backup                 : ${report.backupDir}`)
  if (Array.isArray(report.warnings) && report.warnings.length > 0) {
    lines.push('  warnings:')
    for (const warning of report.warnings) lines.push(`    - ${warning}`)
  }
  return lines.join('\n')
}

function formatTools(): string {
  const width = Math.max(...TOOLS.map((tool) => tool.name.length), 4)
  const lines: string[] = []
  lines.push(`${TOOLS.length} tools:`)
  for (const tool of TOOLS) {
    lines.push(`  ${tool.name.padEnd(width)}  ${toolSummary(tool)}`)
  }
  lines.push('')
  lines.push('Run "dsh-codex-subagent <tool> --help" for the schema flags, or "dsh-codex-subagent tools <name>" for details.')
  return lines.join('\n')
}

function formatToolDetail(tool: ToolDefinition): string {
  const lines: string[] = []
  lines.push(`${tool.name} — ${firstLine(tool.description ?? '', 300)}`)
  const aliases = TOOL_ALIASES[tool.name]
  if (aliases?.length) lines.push(`aliases: ${aliases.join(', ')}`)
  lines.push('')
  lines.push('flags:')
  lines.push('  --args <json>        Tool arguments as a JSON object (schema flags override its keys)')
  const required = new Set<string>(tool.inputSchema.required ?? [])
  for (const def of definitionsFor(tool)) {
    const schema: JsonSchema = tool.inputSchema.properties[def.prop] ?? {}
    const placeholder = def.kind === 'boolean' ? '' : def.kind === 'number' ? ' <n>' : ' <value>'
    const suffix = required.has(def.prop) ? ' (required)' : ''
    lines.push(`  --${def.flag}${placeholder}  ${firstLine(schema.description ?? '', 150)}${suffix}`)
  }
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// Program
// ---------------------------------------------------------------------------

const program = new Command()

// Configure before adding subcommands: commander copies these settings into each
// command at creation time, so late configuration would miss subcommand errors.
program.exitOverride()
program.configureOutput({
  writeOut: (text) => process.stdout.write(text),
  writeErr: (text) => {
    if (!wantJsonErrors) process.stderr.write(text)
  },
})

program
  .name('dsh-codex-subagent')
  .description(
    `${PACKAGE_NAME} ${PACKAGE_VERSION} — the Codex <-> DeepSeek Harness subagent bridge: installer, health checks and MCP tool CLI.`,
  )
  .version(PACKAGE_VERSION, '-V, --version', 'Print the CLI version')
  .option('--json', 'Print machine-readable JSON (errors go to stderr as JSON)')
  .option('--dsh-home <dir>', 'DSH home directory (default: $DSH_HOME or ~/.dsh)')
  .option('--profile <name>', 'DSH profile to manage (default: desktop)')
  .option('--codex-home <dir>', 'Codex home directory (default: $CODEX_HOME or ~/.codex)')
  .option('--state-dir <dir>', 'Bridge state directory (default: <dsh-home>/codex-subagent)')
  .option('--endpoint-file <file>', 'Bridge endpoint file (default: <state-dir>/endpoint.json)')
  .option('--mcp-name <name>', 'MCP server name in Codex config.toml (default: dsh-codex-subagent)')
  .option('--package-root <dir>', 'Package root containing dist/ (default: this build)')
  .option('--timeout <seconds>', 'Seconds to wait for an MCP tool call', parseTimeoutArg, 300)
  .addHelpText(
    'after',
    `
Examples:
  $ dsh-codex-subagent install
  $ dsh-codex-subagent status --json
  $ dsh-codex-subagent doctor
  $ dsh-codex-subagent dsh_list_workers --json
  $ dsh-codex-subagent task --prompt "Summarize README.md" --cwd D:\\repo
  $ dsh-codex-subagent call dsh_task --args '{"prompt":"Summarize README.md","cwd":"D:\\\\repo"}'
  $ dsh-codex-subagent mcp-call ping
  $ dsh-codex-subagent uninstall

Exit codes: 0 success; 1 failure, tool error, or unhealthy/not-installed status/doctor result.`,
  )

// -- install ---------------------------------------------------------------
program
  .command('install')
  .description('Install or update the plugin in the DSH profile and register the Codex MCP server + hooks')
  .option('--port <port>', 'Loopback port for the bridge (default: keep a live endpoint, else 47831)', parsePortArg)
  .option('--no-hooks', 'Do not install or modify Codex hooks')
  .option('--no-mcp', 'Do not register the MCP server in Codex config.toml')
  .option('--replace', 'Replace an existing install/payload and retire the legacy dsh-subagent-bridge registration')
  .option('--force', 'Overwrite the payload and regenerate the endpoint even when the install looks healthy')
  .action(async (_opts: InstallCliOptions, command: Command) => {
    const opts = command.optsWithGlobals<InstallCliOptions>()
    const report = await install({
      ...scopeFrom(opts),
      port: opts.port,
      hooks: opts.hooks !== false,
      mcp: opts.mcp !== false,
      replace: Boolean(opts.replace),
      force: Boolean(opts.force),
    })
    emit(opts, report, () => formatInstall(report))
  })

// -- status ----------------------------------------------------------------
program
  .command('status')
  .description('Show install, endpoint, Codex MCP/hook and legacy registration status (exit 1 unless installed)')
  .action(async (_opts: GlobalOptions, command: Command) => {
    const opts = command.optsWithGlobals<GlobalOptions>()
    const status = await getStatus(scopeFrom(opts))
    emit(opts, status, () => formatStatus(status))
    if (!status.installed) process.exitCode = 1
  })

// -- doctor ----------------------------------------------------------------
program
  .command('doctor')
  .description('Check the install end to end: files, profile entries, endpoint, MCP registration and hooks')
  .action(async (_opts: GlobalOptions, command: Command) => {
    const opts = command.optsWithGlobals<GlobalOptions>()
    const report = await doctor(scopeFrom(opts))
    emit(opts, report, () => formatDoctor(report))
    if (!report.ok) process.exitCode = 1
  })

// -- uninstall -------------------------------------------------------------
program
  .command('uninstall')
  .description('Back up and remove the bridge registration, payload, endpoint and hooks (keeps workers/history/backups)')
  .option('--force', 'Proceed even when the bridge endpoint appears to be live')
  .action(async (_opts: UninstallCliOptions, command: Command) => {
    const opts = command.optsWithGlobals<UninstallCliOptions>()
    const report = await uninstall({ ...scopeFrom(opts), force: Boolean(opts.force) })
    emit(opts, report, () => formatUninstall(report))
  })

// -- tools -----------------------------------------------------------------
program
  .command('tools [name]')
  .alias('tool')
  .description('List the bridge MCP tools, or show the flags for one tool')
  .action(async (name: string | undefined, _opts: GlobalOptions, command: Command) => {
    const opts = command.optsWithGlobals<GlobalOptions>()
    if (!name) {
      emit(
        opts,
        TOOLS.map((tool) => ({
          name: tool.name,
          description: toolSummary(tool),
          aliases: TOOL_ALIASES[tool.name] ?? [],
        })),
        formatTools,
      )
      return
    }
    const tool = TOOLS.find((entry) => entry.name === name || (TOOL_ALIASES[entry.name] ?? []).includes(name))
    if (!tool) throw new CliError(`unknown tool "${name}". Run "dsh-codex-subagent tools" to list available tools.`)
    emit(
      opts,
      {
        name: tool.name,
        description: tool.description,
        aliases: TOOL_ALIASES[tool.name] ?? [],
        flags: definitionsFor(tool),
        inputSchema: tool.inputSchema,
      },
      () => formatToolDetail(tool),
    )
  })

// -- call <tool> -----------------------------------------------------------
program
  .command('call <tool>')
  .description('Call any bridge MCP tool with a JSON arguments object')
  .option('--args <json>', 'Tool arguments as a JSON object')
  .option('--raw', 'Include the raw JSON-RPC result in --json output')
  .action(async (toolName: string, _opts: ToolCallOptions, command: Command) => {
    const opts = command.optsWithGlobals<ToolCallOptions>()
    const args = opts.args !== undefined ? parseArgsObject(String(opts.args)) : {}
    await runToolCall(opts, toolName, args)
  })

// -- mcp-call <method> -----------------------------------------------------
program
  .command('mcp-call <method>')
  .description('Send a raw JSON-RPC method to the bridge MCP endpoint (for example ping or tools/list)')
  .option('--params <json>', 'JSON value passed as JSON-RPC params')
  .action(async (method: string, _opts: ToolCallOptions, command: Command) => {
    const opts = command.optsWithGlobals<ToolCallOptions>()
    const params = opts.params !== undefined ? parseJsonText(String(opts.params), '--params') : undefined
    const endpoint = await loadEndpoint(opts)
    const timeoutMs = Math.round(Number(opts.timeout ?? 300) * 1000)
    const response = await rpcRequest(endpoint, method, params, timeoutMs)
    if (response.error) {
      throw new CliError(`JSON-RPC error ${response.error.code ?? ''}: ${response.error.message ?? 'unknown error'}`.trim())
    }
    const result = response.result ?? null
    if (opts.json) emitJson({ ok: true, result })
    else emitJson(result)
  })

// -- Dynamic dsh_* shortcuts with per-schema flags --------------------------
for (const tool of TOOLS) {
  const command = program
    .command(tool.name)
    .description(firstLine(tool.description ?? '', 400))
    .option('--args <json>', 'Tool arguments as a JSON object; per-schema flags override its keys')
  const aliases = TOOL_ALIASES[tool.name]
  if (aliases?.length) command.aliases(aliases)
  attachToolOptions(command, tool)
  command.option('--raw', 'Include the raw JSON-RPC result in --json output')
  command.action(async (_opts: ToolCallOptions, cmd: Command) => {
    const merged = cmd.optsWithGlobals<ToolCallOptions>()
    await runToolCall(merged, tool.name, toolArgsFrom(tool, merged))
  })
}

async function main(): Promise<void> {
  try {
    await program.parseAsync(process.argv)
  } catch (error) {
    if (error instanceof CommanderError) {
      const code = String(error.code ?? '')
      if (code === 'commander.helpDisplayed' || code === 'commander.help' || code === 'commander.version') {
        process.exitCode = 0
        return
      }
      process.exitCode = error.exitCode || 1
      if (wantJsonErrors) {
        process.stderr.write(`${JSON.stringify({ ok: false, error: error.message.replace(/^error:\s*/, '') })}\n`)
      }
      return
    }
    const message = error instanceof Error ? error.message : String(error)
    process.exitCode = 1
    if (wantJsonErrors) process.stderr.write(`${JSON.stringify({ ok: false, error: message })}\n`)
    else process.stderr.write(`error: ${message}\n`)
  }
}

await main()

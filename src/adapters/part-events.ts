/** Browser-safe native-frame projection. Retained ingest supplies its real source and clipping policy. */
import type { RecordEvent, RecordNode } from '../record.js'
export type Json = any // eslint-disable-line @typescript-eslint/no-explicit-any
export const str = (value: unknown) => typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value)
export const num = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : undefined
export const isoAt = (value: unknown): string | null => {
  if (typeof value !== 'string' && typeof value !== 'number') return null
  const date = new Date(typeof value === 'number' && value < 1e11 ? value * 1000 : value)
  return Number.isFinite(date.valueOf()) && date.valueOf() >= Date.UTC(2001, 0, 1) && date.valueOf() < Date.UTC(2100, 0, 1) ? date.toISOString() : null
}
/** The argument names harnesses use for what a call acts on, first match wins. */
const SUBJECT_KEYS: [string, 'path' | 'query' | 'command' | 'url'][] = [
  ['filePath', 'path'], ['file_path', 'path'], ['path', 'path'], ['notebook_path', 'path'], ['pattern', 'query'],
  ['command', 'command'], ['cmd', 'command'], ['url', 'url'], ['query', 'query'], ['q', 'query'],
]
/** What a tool call acted on, read from its arguments (an object or its JSON text): a file, a query, a command or an address. */
export function callSubject(args: unknown): { kind: 'path' | 'query' | 'command' | 'url'; key: string; text: string } | undefined {
  let value = args as Json
  if (typeof value === 'string') try { value = JSON.parse(value) } catch { return undefined }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  for (const [key, kind] of SUBJECT_KEYS) if (typeof value[key] === 'string' && value[key].trim()) return { kind, key, text: value[key].trim() }
  return undefined
}
/** A producer sequence is not a physical source line. Only supplied source anchors become provenance. */
export interface PartEventRow {
  seq: number
  at?: string
  stream?: string
  attempt?: number
  type?: string
  data?: unknown
  source?: RecordEvent['source']
}
interface NativeFrame { event: Json; at?: string; row?: PartEventRow }
interface PartFrame extends NativeFrame { where(): Json; full(path: (string | number)[], value: Json): Json }
type Content = { path: (string | number)[]; value: Json; text?: string }
type Draft = { firstSeq?: number; frame: NativeFrame; at?: string; kind: string; category: string; label: string; detail: Json; item?: number; body?: Content; input?: Content }
type Seen = { part: Json; frame: NativeFrame; firstMs: number | null; firstSeq?: number; boundary?: number }
const content = (path: (string | number)[], value: Json, text?: string): Content => ({ path, value, text })

// Runtime's sandbox-executor-output preserves the native status on a failed
// tool. Keep the selected field so a clipped reply still opens its source.
const terminalFailure = /^(error|errored|failed|failure|cancelled|canceled|timeout|timed_out)$/i
export function toolReply(tool: unknown, state: Json): { failed: boolean; field: 'output' | 'error' | 'message'; exitCode?: number } | undefined {
  const completed = state?.status === 'completed'
  if (!completed && (typeof state?.status !== 'string' || !terminalFailure.test(state.status))) return
  // OpenCode's bash tool can finish normally after a command failed. Only
  // an explicit null means timeout or abort. Omission carries no exit code.
  // https://github.com/anomalyco/opencode/blob/v1.19.6/packages/opencode/src/tool/shell.ts#L505-L551
  const exit = tool === 'bash' ? state.metadata?.exit : undefined
  const code = exit === undefined ? state.metadata?.exitCode : exit
  const observed = Number.isSafeInteger(code)
  return {
    failed: !completed || exit === null || (observed && code !== 0),
    field: completed ? 'output' : state.error != null ? 'error' : state.message != null ? 'message' : 'output',
    ...(observed ? { exitCode: code } : {}),
  }
}

// Runtime may store a placeholder input or output to satisfy a transport
// schema. A completed call can still have no recorded payload.
export function toolOutput(state: Json, field: string) {
  return field === 'output' && state.metadata?.outputCaptured === false ? undefined : state[field]
}

const codexTools = new Set(['command_execution', 'web_search', 'file_change', 'mcp_tool_call', 'collab_tool_call'])
type CodexItem = Seen & { phase: string; endMs: number | null; path: string[] }

// Codex exec wrote raw items directly in data before the SDK wrapped them
// in data.event. A later start from an overlapping window cannot reopen a result.
function observeCodex(items: Map<string, CodexItem>, frame: NativeFrame, clock: number | null) {
  const data = frame.event.data
  if (!data || (data.backend != null && data.backend !== 'codex')) return
  const inner = data.event ?? data, part = inner.item, phase = inner.type
  if (!part || !codexTools.has(part.type) || typeof part.id !== 'string' || !part.id) return
  if (phase !== 'item.started' && phase !== 'item.updated' && phase !== 'item.completed') return
  const previous = items.get(part.id)
  if (previous?.phase === 'item.completed' && phase !== 'item.completed') return
  const path = data.event ? ['data', 'event', 'item'] : ['data', 'item']
  items.set(part.id, { part, frame, path, phase, endMs: clock,
    firstMs: previous?.firstMs ?? clock, firstSeq: previous?.firstSeq ?? frame.row?.seq })
}

// Some producers use the same part id for every assistant item in a turn.
// A new tool followed by a non-extending snapshot starts another item. A
// continuation can span tool activity. Within an item the final revision wins.
function startsNewText(previous: Seen, part: Json, boundary: number) {
  return part.type === 'text' && previous.boundary !== boundary &&
    typeof previous.part.text === 'string' && previous.part.text.length > 0 &&
    typeof part.text === 'string' && part.text.length > 0 && !part.text.startsWith(previous.part.text)
}

/** Preserve first observation order and the final source frame of each item. */
function collect(node: Json, frames: Iterable<NativeFrame>) {
  const roles = new Map<string, string>(), parts: Seen[] = [], codex = new Map<string, CodexItem>()
  const current = new Map<string, Seen>(), tools = new Map<string, number>()
  const extras: { frame: NativeFrame; at: number | null; kind: string; data: Json }[] = []
  let clock: number | null = node.start ? Date.parse(node.start) : null, done: Json = null
  for (const frame of frames) {
    const { event } = frame, data = event?.data ?? {}, recorded = isoAt(frame.at ?? event?.at)
    if (recorded) clock = Date.parse(recorded)
    if (event?.type === 'message.updated' && data.info?.id && data.info?.role) roles.set(data.info.id, data.info.role)
    else if (event?.type === 'message.part.updated' && data.part?.id) {
      const part = data.part, time = num(part.state?.time?.start) ?? num(part.time?.start)
      if (time !== undefined) clock = Math.max(clock ?? 0, time)
      const session = part.sessionID ?? '', key = JSON.stringify([session, part.type, part.id])
      const previous = current.get(key)
      const boundary = tools.get(session) ?? 0
      if (previous && part.type === 'text' && previous.boundary !== boundary && !part.text) continue
      if (!previous || startsNewText(previous, part, boundary)) {
        const item = { part, frame, firstMs: clock, firstSeq: frame.row?.seq, boundary }
        current.set(key, item)
        parts.push(item)
        if (part.type === 'tool') tools.set(session, boundary + 1)
      } else {
        previous.part = part
        previous.frame = frame
        previous.firstMs ??= clock
        previous.boundary = boundary
      }
      const end = num(part.state?.time?.end) ?? num(part.time?.end)
      if (end !== undefined) clock = Math.max(clock ?? 0, end)
    } else if (event?.type === 'raw' && data.event?.role === 'tool' && typeof data.event.tool_call_id === 'string') extras.push({ frame, at: clock, kind: 'tool-result', data: data.event })
    else if (event?.type === 'raw' && data.event?.type === 'rate_limit_event') extras.push({ frame, at: clock, kind: 'rate-limit', data: data.event.rate_limit_info ?? {} })
    else if (event?.type === 'raw') observeCodex(codex, frame, clock)
    else if (event?.type === 'done') done = { data, usage: event.usage }
    else if (event?.type === 'result' && data.outcome && data.outcome.type !== 'completed') extras.push({ frame, at: clock, kind: 'execution-error', data: data.outcome })
  }
  return { roles, parts, codex, extras, done }
}

/** Calls from different harnesses share emission and clipping semantics, not a second parser. */
type ToolOptions = {
  category: string; error: boolean; exitCode?: number
  end?: string; duration?: number; carried?: boolean; marked?: boolean
}
function toolDrafts(frame: NativeFrame, at: string | undefined, name: string, id: string, native: string,
  input: Content | undefined, result: Content | undefined, options: ToolOptions): Draft[] {
  const base = { frame, at, category: options.category }, nativeRecordId = native
  const call: Draft = { ...base, kind: 'message', label: `assistant · ${name}`, ...(options.marked ? { item: 0 } : {}), input,
    detail: { role: 'assistant', nativeRecordId, publicToolCalls: [{ id, name, ...(input ? { input: input.text ?? JSON.stringify(input.value) } : {}) }] } }
  if (!result) return [call]
  const body = result.value === undefined ? undefined : result
  return [call, { ...base, at: options.end ?? at, kind: 'tool-result', item: 1, label: `tool result · ${name}`, body,
    detail: { role: 'toolResult', nativeRecordId, toolCallId: id, isError: options.error, ...(body ? { publicText: body.text ?? str(body.value) } : {}),
      ...(options.exitCode !== undefined ? { exitCode: options.exitCode } : {}),
      ...(options.duration !== undefined ? { durationMs: options.duration } : {}), ...(options.carried ? { atBasis: 'carried' } : {}) } }]
}

function partDrafts(node: Json, seen: Seen, roles: Map<string, string>, categoryOf?: (name: string, input: unknown) => string): Draft[] {
  const { part, frame, firstMs } = seen, id = part.id, role = part.role === 'user' || roles.get(part.messageID) === 'user' ? 'user' : 'assistant'
  const at = isoAt((part.type === 'tool' ? num(part.state?.time?.start) : num(part.time?.start)) ?? firstMs ?? undefined) ?? node.start
  if (part.type === 'text' || part.type === 'reasoning') {
    const text = str(part.text)
    return text ? [{ frame, at, kind: 'message', category: 'reasoning', label: role, body: content(['data', 'part', 'text'], text),
      detail: { role, nativeRecordId: id, [part.type === 'text' ? 'publicText' : 'reasoning']: text, ...(part.time?.start ? {} : { atBasis: 'carried' }) } }] : []
  }
  if (part.type !== 'tool') return []
  const state = part.state ?? {}, name = str(part.tool), reply = toolReply(name, state)
  const started = num(state.time?.start), start = started ?? firstMs, end = num(state.time?.end)
  // A duration is the part's own start and end; the clock of the frame that first showed the part measures nothing.
  const input = state.metadata?.argsCaptured === false ? undefined : content(['data', 'part', 'state', 'input'], state.input ?? {})
  const result = reply && at ? content(['data', 'part', 'state', reply.field], toolOutput(state, reply.field)) : undefined
  return toolDrafts(frame, at, name, str(part.callID || id), id, input, result,
    { category: categoryOf?.(name, state.input) ?? 'other', error: reply?.failed ?? false, exitCode: reply?.exitCode,
      marked: !!reply, end: isoAt(end ?? start ?? undefined) ?? node.start,
      ...(end !== undefined && started !== undefined ? { duration: Math.max(0, end - started) } : {}) })
}

function codexDrafts(node: Json, seen: CodexItem, categoryOf?: (name: string, input: unknown) => string): Draft[] {
  const { part: item, frame, path, phase, firstMs, endMs } = seen
  const at = isoAt(firstMs ?? undefined) ?? node.start
  if (!at) return []
  const name = item.type === 'mcp_tool_call' || item.type === 'collab_tool_call'
    ? [item.server, item.tool ?? item.name].filter(Boolean).join('/') || item.type : item.type
  const input = item.type === 'command_execution' ? { command: item.command }
    : item.type === 'web_search' ? { query: item.query, action: item.action }
    : item.type === 'file_change' ? { changes: item.changes } : item.arguments ?? {}
  const exitCode = item.type === 'command_execution' && Number.isSafeInteger(item.exit_code) ? item.exit_code : undefined
  const error = (exitCode !== undefined && exitCode !== 0) || item.status === 'failed' || item.status === 'declined' ||
    item.error != null || (item.type === 'mcp_tool_call' && (item.result?.isError === true || item.result?.is_error === true))
  const output = item.aggregated_output ?? item.result ?? item.output ?? item.error?.message ?? item.error ?? item.status
  const reply = phase === 'item.completed' ? content(path, item, str(output)) : undefined
  return toolDrafts(frame, at, name, item.id, item.id, content(path, item, JSON.stringify(input)), reply,
    { category: categoryOf?.(name, input) ?? 'other', error, exitCode, marked: true,
      carried: true, end: isoAt(endMs ?? undefined) ?? at })
}

function extraDraft(node: Json, extra: ReturnType<typeof collect>['extras'][number]): Draft | undefined {
  const at = isoAt(extra.at ?? undefined) ?? node.start, { frame, kind, data } = extra
  if (!at) return undefined
  if (kind === 'tool-result') {
    const body = typeof data.content === 'string' ? data.content : Array.isArray(data.content) ? data.content.map((part: Json) => str(part?.text ?? part)).join('\n') : str(data.content)
    return { frame, at, kind, category: 'other', label: 'tool result', body: content(['data', 'event', 'content'], data.content),
      detail: { role: 'toolResult', toolCallId: str(data.tool_call_id), isError: /<system>ERROR/.test(body), publicText: body, atBasis: 'carried' } }
  }
  const window = data.rateLimitType ?? null, utilization = window ? num(data.unifiedWindows?.[window]?.utilization) ?? null : null
  return { frame, at, kind, category: 'lifecycle', label: kind === 'rate-limit' ? `rate limit · ${window ?? 'window unknown'}` : 'execution error',
    detail: kind === 'rate-limit' ? { rateLimit: { window, utilization, status: data.status ?? null }, data } : { responseStatus: 'error', isError: true, publicText: str(data.error ?? data) } }
}

function project(node: Json, frames: Iterable<NativeFrame>, categoryOf?: (name: string, input: unknown) => string) {
  const state = collect(node, frames), drafts: Draft[] = []
  let produced = 0
  const append = (seen: Seen, part: Draft[], countResults = false) => {
    for (const draft of part) draft.firstSeq = draft.kind === 'tool-result' ? draft.frame.row?.seq : seen.firstSeq
    drafts.push(...part); produced += countResults ? part.length : part.filter(draft => draft.at && draft.kind === 'message').length
  }
  for (const seen of state.parts) append(seen, partDrafts(node, seen, state.roles, categoryOf))
  for (const seen of state.codex.values()) append(seen, codexDrafts(node, seen, categoryOf), true)
  for (const extra of state.extras) {
    const draft = extraDraft(node, extra)
    if (draft) { drafts.push(draft); if (draft.kind === 'tool-result') produced++ }
  }
  return { drafts, done: state.done, produced }
}

function applyUsage(target: Json, done: Json) {
  const usage = done?.usage ?? done?.data?.tokenUsage, cost = num(usage?.cost) ?? num(done?.data?.totalCostUsd)
  const [input, output, cacheRead, cacheWrite] = ['inputTokens', 'outputTokens', 'cacheReadInputTokens', 'cacheCreationInputTokens'].map((key) => num(usage?.[key])) // input includes both caches
  if (target && usage && !(done?.data?.tokensKnown === false && !input && !output && !cacheRead && !cacheWrite && !cost)) Object.assign(target.detail, {
    usage: { input: input === undefined ? undefined : Math.max(0, input - (cacheRead ?? 0) - (cacheWrite ?? 0)), output, cacheRead, cacheWrite },
    usageScope: 'execution-total', ...(cost === undefined ? {} : { costListUsd: cost, usdKnown: false }),
  })
}

/** Materialize only real retained policy: every clip still resolves its original value through the original frame. */
function retainedEvent(draft: Draft, node: Json, rel: string, entry: { sha256: string }, context: Json) {
  const { body, input } = draft, frame = draft.frame as PartFrame
  const { atBasis, durationMs, ...detail } = draft.detail
  const clipped = (text: string, value: Content) => context.clip(text, () => frame.full(value.path, value.value))
  if (input) {
    const call = detail.publicToolCalls[0], shown = clipped(call.input, input)
    detail.publicToolCalls = [{ ...call, input: shown.text, ...(shown.clip ? { clip: shown.clip } : {}) }]
  }
  if (body) {
    const field = detail.reasoning !== undefined ? 'reasoning' : 'publicText', shown = clipped(detail[field], body)
    detail[field] = shown.text
    if (shown.clip) detail.clip = shown.clip
  }
  if (durationMs !== undefined) detail.durationMs = durationMs
  if (atBasis !== undefined) detail.atBasis = atBasis
  if (!draft.at) return undefined
  if (draft.kind === 'rate-limit') detail.data = context.compactValue(detail.data)
  if (draft.kind === 'execution-error') detail.publicText = context.clip(detail.publicText, null).text
  return { node: node.id, at: draft.at, kind: draft.kind, category: draft.category, label: draft.label,
    source: { path: rel, sha256: entry.sha256, ...frame.where(), ...(draft.item !== undefined ? { item: draft.item } : {}) }, detail }
}

/** The retained streaming importer keeps its original sink, source anchors, clipping and usage target. */
export function projectPartFrames(context: Json, node: Json, rel: string, entry: { sha256: string }, frames: Iterable<PartFrame>, categoryOf: (name: string, input: unknown) => string): number {
  const { drafts, done, produced } = project(node, frames, categoryOf)
  let lastText: Json
  for (const draft of drafts) {
    const event = retainedEvent(draft, node, rel, entry, context)
    if (!event) continue
    context.emit(event)
    if (draft.kind === 'message' && draft.detail.role === 'assistant' && draft.body) lastText = context.events.at(-1)
  }
  if (!done) return produced
  if (typeof done.data?.effectiveBackend?.model === 'string') {
    node.servedModel ??= done.data.effectiveBackend.model
    node.modelSource ??= 'effective backend'
  }
  applyUsage(lastText ?? [...context.events].reverse().find((event: Json) => event.node === node.id && event.source?.path === context.sourcePath(rel)), done)
  return produced
}

export function projectPartEvents(node: Pick<RecordNode, 'id' | 'start'>, rows: readonly PartEventRow[]): RecordEvent[]
export function projectPartEvents(context: Json, node: Json, rel: string, entry: { sha256: string }, events: Json[], loc: { where(index: number): Json; full(index: number, path: (string | number)[], value: Json): Json }, categoryOf: (name: string, input: unknown) => string): number
export function projectPartEvents(first: Json, second: Json, rel?: string, entry?: { sha256: string }, events?: Json[], loc?: Json, categoryOf?: (name: string, input: unknown) => string): number | RecordEvent[] {
  if (events && loc && entry && rel !== undefined && categoryOf) {
    function* frames(): Generator<PartFrame> {
      for (const [index, event] of events!.entries()) yield { event, where: () => loc.where(index), full: (path, value) => loc.full(index, path, value) }
    }
    return projectPartFrames(first, second, rel, entry, frames(), categoryOf)
  }
  const node = first as Pick<RecordNode, 'id' | 'start'>, groups = new Map<string, PartEventRow[]>()
  for (const row of second as readonly PartEventRow[]) {
    const key = JSON.stringify([row.stream ?? null, row.attempt ?? null]), group = groups.get(key) ?? []
    group.push(row); groups.set(key, group)
  }
  const result: RecordEvent[] = []
  for (const rows of groups.values()) {
    // History and the resumed live window may overlap. The sequence belongs
    // to this stream and attempt. Do not move a part back to an earlier frame.
    if (rows.some((row, i) => i > 0 && row.seq < rows[i - 1].seq)) rows.sort((a, b) => a.seq - b.seq)
    const frames = rows.map(row => ({ event: row, at: row.at, row }))
    const { drafts, done } = project(node, frames)
    const identities = new Set<string>()
    const projected = drafts.filter(draft => draft.at).map(draft => {
      const row = draft.frame.row!, native = draft.detail.nativeRecordId ?? row.seq
      const detail = { ...draft.detail, streamSeq: draft.firstSeq ?? row.seq, ...(row.stream !== undefined ? { stream: row.stream } : {}), ...(row.attempt !== undefined ? { attempt: row.attempt } : {}) }
      const identity = [node.id, row.stream ?? null, row.attempt ?? null, native, draft.kind, draft.item ?? (draft.kind === 'tool-result' ? 1 : 0)]
      const base = JSON.stringify(identity)
      // Keep the original live key for the first item. Its successors must
      // keep their keys as more snapshots arrive or the final source moves.
      const id = identities.has(base) ? JSON.stringify([...identity, detail.streamSeq]) : base
      identities.add(base)
      return { id, node: node.id, at: draft.at, kind: draft.kind, category: draft.category, label: draft.label, ...(row.source ? { source: row.source } : {}), detail } as RecordEvent
    })
    applyUsage([...projected].reverse().find(event => event.kind === 'message' && event.detail.role === 'assistant' && (event.detail.publicText || event.detail.reasoning)) ?? projected.at(-1), done)
    result.push(...projected)
  }
  return result
}

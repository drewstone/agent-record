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
/** A body over the caller's limit, cut as its frame was read: what is shown, its full length, and the source that holds it. */
export class Cut { constructor(readonly text: string, readonly bytes: number, readonly source: Json) {} }
export type Text = string | Cut
/** Takes a body out of its frame: whole, or cut to what the record shows so that the frame can be let go. */
export type Take = (text: string, path: (string | number)[], value: Json) => Text
type CategoryOf = (name: string, input: unknown) => string
interface NativeFrame { where?: Json; row?: PartEventRow }
type Draft = { firstSeq?: number; frame: NativeFrame; at?: string; kind: string; category: string; label: string; detail: Json; item?: number; body?: Text; input?: Text }
type Seen = { part: Json; frame: NativeFrame; firstMs: number | null; firstSeq?: number; item?: number }
/** Where one reply starts in the text of its part, and when it was first recorded. */
export type Reply = { from: number; ms: number | null }
/** A text part as last recorded: its length and last characters, the replies in it, which message holds the last, and the calls seen by then. */
type Told = { length: number; tail: string; replies: Reply[]; item: number; calls: number }
/** Enough of a text's end to tell a longer one that continues it from a rewritten one. */
const TAIL = 64

/** What the record shows of a part: its identity, clocks and bodies. Anything else in the frame can be dropped. */
function takePart(part: Json, take: Take, categoryOf?: CategoryOf, text = str(part.text)): Json {
  const { id, messageID, type, time } = part
  if (type === 'text' || type === 'reasoning') return { id, messageID, type, time, body: take(text, ['data', 'part', 'text'], str(part.text)) }
  if (type !== 'tool') return { id, messageID, type }
  const state = part.state ?? {}, name = str(part.tool), field = state.status === 'error' ? 'error' : 'output', input = state.input ?? {}
  return { id, messageID, type, name, callID: part.callID, error: state.status === 'error', time: state.time, category: categoryOf?.(name, state.input) ?? 'other',
    input: take(JSON.stringify(input), ['data', 'part', 'state', 'input'], input),
    result: state.status === 'completed' || state.status === 'error' ? take(str(state[field]), ['data', 'part', 'state', field], state[field]) : undefined }
}

const CODEX_CALLS = ['command_execution', 'mcp_tool_call', 'web_search', 'file_change']
function takeCodexItem(item: Json, take: Take, categoryOf?: CategoryOf): Json {
  const { id, type } = item, path = ['data', 'event', 'item']
  if (!CODEX_CALLS.includes(type)) return { id }
  const name = type === 'mcp_tool_call' ? str(item.tool ?? item.name) : type
  const input = type === 'command_execution' ? { command: item.command } : type === 'web_search' ? { query: item.query } : type === 'file_change' ? { changes: item.changes } : item.arguments ?? {}
  return { id, name, category: categoryOf?.(name, input) ?? 'other', error: typeof item.exit_code === 'number' && item.exit_code !== 0 || item.status === 'failed',
    input: take(JSON.stringify(input), path, item), result: take(str(item.aggregated_output ?? item.result ?? item.output ?? item.status), path, item) }
}

function takeToolReply(data: Json, take: Take): Json {
  const text = typeof data.content === 'string' ? data.content : Array.isArray(data.content) ? data.content.map((part: Json) => str(part?.text ?? part)).join('\n') : str(data.content)
  return { toolCallId: str(data.tool_call_id), isError: /<system>ERROR/.test(text), body: take(text, ['data', 'event', 'content'], data.content) }
}

/**
 * Collapses updates by native identity, keeping each part's final state and its first recorded clock. Every body is taken as
 * its frame arrives and the frame is dropped: a tool result that holds a picture is megabytes in the stream, kilobytes here.
 */
export class Parts {
  readonly roles = new Map<string, string>()
  readonly parts = new Map<string, Seen>()
  readonly codex = new Map<string, Seen>()
  readonly extras: { frame: NativeFrame; at: number | null; kind: string; data: Json }[] = []
  done: Json = null
  private readonly told = new Map<string, Told>()
  private calls = 0
  private clock: number | null
  private readonly categoryOf?: CategoryOf
  constructor(start: string | undefined, categoryOf?: CategoryOf) {
    this.clock = start ? Date.parse(start) : null
    this.categoryOf = categoryOf
  }
  /** The replies of a text part `length` long, or none when another length of it was recorded last. */
  replies(id: string, length: number): Reply[] {
    const told = this.told.get(id)
    return told?.length === length ? told.replies : []
  }
  /**
   * One text part can hold every reply of a turn: Claude Code's streams send one id whose text only grows. A reply ends where
   * a tool call begins, so the text a later row brings is another message with its own clock. Until then the last revision wins.
   */
  private say(part: Json, frame: NativeFrame, take: Take) {
    const text = str(part.text), told = this.told.get(part.id), last = told?.replies.at(-1)
    const grows = !!told && text.startsWith(told.tail, told.length - told.tail.length)
    const added = !!text.slice(grows ? told.length : 0).trim(), another = !!told?.length && added && told.calls !== this.calls
    const from = another ? (grows ? told.length : 0) : last && last.from < text.length ? last.from : 0
    const reply = { from, ms: last && !another ? last.ms : this.clock }, before = another ? (grows ? told.replies : []) : told?.replies.slice(0, -1) ?? []
    const replies = [...before, reply], item = (told?.item ?? 0) + (another ? 1 : 0)
    this.told.set(part.id, { length: text.length, tail: text.slice(-TAIL), replies, item, calls: added || !told ? this.calls : told.calls })
    this.put(part, frame, take, text.slice(from), item, reply.ms)
  }
  /** A finished output keeps only the last state of a part. The stream that recorded the same text says where its replies start. */
  tell(part: Json, frame: NativeFrame, take: Take, replies: Reply[]) {
    for (const [item, { from, ms }] of replies.entries()) this.put(part, frame, take, str(part.text).slice(from, replies[item + 1]?.from), item, ms)
  }
  private put(part: Json, frame: NativeFrame, take: Take, text: string, item: number, firstMs: number | null) {
    const key = item ? `${part.id}\0${item}` : part.id
    this.parts.set(key, { part: takePart(part, take, undefined, text), frame, firstMs, firstSeq: this.parts.get(key)?.firstSeq ?? frame.row?.seq, ...(item ? { item } : {}) })
  }
  add(event: Json, frame: NativeFrame, take: Take, at?: string) {
    const { parts, codex, categoryOf } = this, data = event?.data ?? {}, recorded = isoAt(at)
    const extra = (kind: string, value: Json) => this.extras.push({ frame, at: this.clock, kind, data: value })
    if (recorded) this.clock = Date.parse(recorded)
    if (event?.type === 'message.updated' && data.info?.id && data.info?.role) this.roles.set(data.info.id, data.info.role)
    else if (event?.type === 'message.part.updated' && data.part?.id) {
      const part = data.part, time = num(part.state?.time?.start) ?? num(part.time?.start), seen = parts.get(part.id)
      if (time !== undefined) this.clock = Math.max(this.clock ?? 0, time)
      if (part.type === 'tool' && !seen) this.calls++
      if (part.type === 'text') this.say(part, frame, take)
      else parts.set(part.id, { part: takePart(part, take, categoryOf), frame, firstMs: seen?.firstMs ?? this.clock, firstSeq: seen?.firstSeq ?? frame.row?.seq })
      const end = num(part.state?.time?.end) ?? num(part.time?.end)
      if (end !== undefined) this.clock = Math.max(this.clock ?? 0, end)
    } else if (event?.type === 'raw' && data.event?.type === 'item.completed' && data.event.item?.id) {
      const item = data.event.item
      if (CODEX_CALLS.includes(item.type) && !codex.has(item.id)) this.calls++
      codex.set(item.id, { part: takeCodexItem(item, take, categoryOf), frame, firstMs: this.clock, firstSeq: codex.get(item.id)?.firstSeq ?? frame.row?.seq })
    } else if (event?.type === 'raw' && data.event?.role === 'tool' && typeof data.event.tool_call_id === 'string') extra('tool-result', takeToolReply(data.event, take))
    else if (event?.type === 'raw' && data.event?.type === 'rate_limit_event') extra('rate-limit', data.event.rate_limit_info ?? {})
    else if (event?.type === 'done') {
      const { tokenUsage, totalCostUsd, tokensKnown, effectiveBackend } = data
      this.done = { data: { tokenUsage, totalCostUsd, tokensKnown, effectiveBackend }, usage: event.usage }
    } else if (event?.type === 'result' && data.outcome && data.outcome.type !== 'completed') extra('execution-error', data.outcome)
  }
}

/** Calls from different harnesses share emission and clipping semantics, not a second parser. */
function toolDrafts({ frame, part }: Seen, at: string | undefined, id: string, result: Text | undefined, options: { end?: string; duration?: number; carried?: boolean; marked?: boolean }): Draft[] {
  const { name, category, input } = part, base = { frame, at, category }, nativeRecordId = str(part.id)
  const call: Draft = { ...base, kind: 'message', label: `assistant · ${name}`, ...(options.marked ? { item: 0 } : {}), input,
    detail: { role: 'assistant', nativeRecordId, publicToolCalls: [{ id, name, input }] } }
  if (result === undefined) return [call]
  return [call, { ...base, at: options.end ?? at, kind: 'tool-result', item: 1, label: `tool result · ${name}`, body: result,
    detail: { role: 'toolResult', nativeRecordId, toolCallId: id, isError: part.error, publicText: result, ...(options.duration !== undefined ? { durationMs: options.duration } : {}), ...(options.carried ? { atBasis: 'carried' } : {}) } }]
}

function partDrafts(node: Json, seen: Seen, roles: Map<string, string>): Draft[] {
  const { part, frame, firstMs, item } = seen, role = roles.get(part.messageID) === 'user' ? 'user' : 'assistant'
  const native = item ? undefined : num(part.time?.start), start = native ?? firstMs, end = num(part.time?.end), at = isoAt(start ?? undefined) ?? node.start
  if (part.type === 'text' || part.type === 'reasoning') {
    const { body } = part
    return body ? [{ frame, at, kind: 'message', category: 'reasoning', label: role, body, ...(item ? { item } : {}),
      detail: { role, nativeRecordId: part.id, [part.type === 'text' ? 'publicText' : 'reasoning']: body, ...(native ? {} : { atBasis: 'carried' }) } }] : []
  }
  if (part.type !== 'tool') return []
  return toolDrafts(seen, at, str(part.callID || part.id), at ? part.result : undefined,
    { marked: part.result !== undefined, end: isoAt(end ?? start ?? undefined) ?? node.start, ...(end !== undefined && start !== null ? { duration: Math.max(0, end - start) } : {}) })
}

function codexDrafts(node: Json, seen: Seen): Draft[] {
  const { part, firstMs } = seen, at = isoAt(firstMs ?? undefined) ?? node.start
  return at && part.name !== undefined ? toolDrafts(seen, at, str(part.id), part.result, { marked: true, carried: true }) : []
}

function extraDraft(node: Json, extra: Parts['extras'][number]): Draft | undefined {
  const at = isoAt(extra.at ?? undefined) ?? node.start, { frame, kind, data } = extra
  if (!at) return undefined
  if (kind === 'tool-result') {
    const { toolCallId, isError, body } = data
    return { frame, at, kind, category: 'other', label: 'tool result', body, detail: { role: 'toolResult', toolCallId, isError, publicText: body, atBasis: 'carried' } }
  }
  const window = data.rateLimitType ?? null, utilization = window ? num(data.unifiedWindows?.[window]?.utilization) ?? null : null
  return { frame, at, kind, category: 'lifecycle', label: kind === 'rate-limit' ? `rate limit · ${window ?? 'window unknown'}` : 'execution error',
    detail: kind === 'rate-limit' ? { rateLimit: { window, utilization, status: data.status ?? null }, data } : { responseStatus: 'error', isError: true, publicText: str(data.error ?? data) } }
}

function project(node: Json, state: Parts) {
  const drafts: Draft[] = []
  let produced = 0
  const append = (seen: Seen, part: Draft[], countResults = false) => {
    for (const draft of part) draft.firstSeq = draft.kind === 'tool-result' ? draft.frame.row?.seq : seen.firstSeq
    drafts.push(...part); produced += countResults ? part.length : part.filter(draft => draft.at && draft.kind === 'message').length
  }
  for (const seen of state.parts.values()) append(seen, partDrafts(node, seen, state.roles))
  for (const seen of state.codex.values()) append(seen, codexDrafts(node, seen), true)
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

/** Materialize one draft: a cut body registers the source that holds its original. */
function retainedEvent(draft: Draft, node: Json, rel: string, entry: { sha256: string }, context: Json) {
  const { body, input, frame } = draft
  const { atBasis, durationMs, ...detail } = draft.detail
  const shown = (key: string, text: Text) => text instanceof Cut
    ? { [key]: text.text, clip: { bytes: text.bytes, sha256: context.addSource({ path: rel, ...text.source }).sha256 ?? null } } : { [key]: text }
  if (input !== undefined) detail.publicToolCalls = [{ ...detail.publicToolCalls[0], ...shown('input', input) }]
  if (body !== undefined) Object.assign(detail, shown(detail.reasoning !== undefined ? 'reasoning' : 'publicText', body))
  if (durationMs !== undefined) detail.durationMs = durationMs
  if (atBasis !== undefined) detail.atBasis = atBasis
  if (!draft.at) return undefined
  if (draft.kind === 'rate-limit') detail.data = context.compactValue(detail.data)
  if (draft.kind === 'execution-error') detail.publicText = context.clip(detail.publicText, null).text
  return { node: node.id, at: draft.at, kind: draft.kind, category: draft.category, label: draft.label,
    source: { path: rel, sha256: entry.sha256, ...frame.where, ...(draft.item !== undefined ? { item: draft.item } : {}) }, detail }
}

/** The events of a retained stream or output: its own sink, source anchors and usage target. */
export function projectParts(context: Json, node: Json, rel: string, entry: { sha256: string }, parts: Parts): number {
  const { drafts, done, produced } = project(node, parts)
  let lastText: Json
  for (const draft of drafts) {
    const event = retainedEvent(draft, node, rel, entry, context)
    if (!event) continue
    context.emit(event)
    if (draft.kind === 'message' && draft.detail.role === 'assistant' && draft.body !== undefined) lastText = context.events.at(-1)
  }
  if (!done) return produced
  if (typeof done.data?.effectiveBackend?.model === 'string') {
    node.servedModel ??= done.data.effectiveBackend.model
    node.modelSource ??= 'effective backend'
  }
  applyUsage(lastText ?? [...context.events].reverse().find((event: Json) => event.node === node.id && event.source?.path === context.sourcePath(rel)), done)
  return produced
}

export function projectPartEvents(node: Pick<RecordNode, 'id' | 'start'>, events: readonly PartEventRow[]): RecordEvent[] {
  const groups = new Map<string, PartEventRow[]>()
  for (const row of events) {
    const key = JSON.stringify([row.stream ?? null, row.attempt ?? null]), group = groups.get(key) ?? []
    group.push(row); groups.set(key, group)
  }
  const result: RecordEvent[] = []
  for (const rows of groups.values()) {
    const parts = new Parts(node.start)
    for (const row of rows) parts.add(row, { row }, text => text, row.at)
    const { drafts, done } = project(node, parts)
    const projected = drafts.filter(draft => draft.at).map(draft => {
      const row = draft.frame.row!, native = draft.detail.nativeRecordId ?? row.seq
      const detail = { ...draft.detail, streamSeq: draft.firstSeq ?? row.seq, ...(row.stream !== undefined ? { stream: row.stream } : {}), ...(row.attempt !== undefined ? { attempt: row.attempt } : {}) }
      return { id: JSON.stringify([node.id, row.stream ?? null, row.attempt ?? null, native, draft.kind, draft.item ?? (draft.kind === 'tool-result' ? 1 : 0)]), node: node.id, at: draft.at, kind: draft.kind, category: draft.category, label: draft.label, ...(row.source ? { source: row.source } : {}), detail } as RecordEvent
    })
    applyUsage([...projected].reverse().find(event => event.kind === 'message' && event.detail.role === 'assistant' && (event.detail.publicText || event.detail.reasoning)) ?? projected.at(-1), done)
    result.push(...projected)
  }
  return result
}

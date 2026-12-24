/** Retained cli-bridge exports (`trace/bridge-sessions/*.jsonl` in a run): rows of `{table, row}` from the bridge store. */
import { existsSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { Ingest, NodeDraft } from './agent-runtime.js'
import { categoryOf, CuttingLines, filesUnder, isoAt, readLines, sha, splitLines, str, type Category, type Json, type Line, type SessionFile, type SessionReader } from './harness-reader.js'
import { Cut, type Text } from './part-events.js'

/** A bridge export: its rows, and the bridge session id its `sessions` row names. */
export interface BridgeStream extends SessionFile {
  rows: Line[]
  sessionId: string | null
  sessionLine: number | null
}

/** One bridge export. A line that is not a table row is skipped without a gap. */
function bridgeStream(ingest: Ingest, rel: string): BridgeStream {
  const rows = [...splitLines(ingest.file(rel).bytes)].filter((row) => typeof row.value?.table === 'string')
  const session = rows.find((row) => row.value.table === 'sessions')
  return { rel, rows, sessionId: str(session?.value?.row?.external_id) || null, sessionLine: session?.line ?? null }
}

/** Every bridge export a run retained. */
export const bridgeStreams = (ingest: Ingest) => filesUnder(ingest.runDir, 'trace/bridge-sessions', '.jsonl').map((rel) => bridgeStream(ingest, rel))

/** A bundle's bridge export, one node per bridge session id (or file name). */
export const readBridgeBundle: SessionReader = (main, session) => {
  const stream = bridgeStream(main, session.path)
  const id = `bridge:${session.sessionId ?? stream.sessionId ?? basename(session.path, '.jsonl')}`
  const node = main.ensureNode(id, { label: session.label ?? id })
  readBridgeStream(main, node, { ...stream, window: session.lines })
  return node
}

/** A bridge export's rows as events: false when another node already holds it. Prompts and tool results are not exported. */
export function readBridgeStream(ingest: Ingest, node: NodeDraft, stream: BridgeStream) {
  const read = readLines(ingest, node, stream, {
    unit: 'rows',
    at(value) {
      const fields = value.row ?? {}
      return isoAt(fields.occurred_at) ?? isoAt(fields.received_at) ?? isoAt(Number(fields.created_at)) ?? isoAt(Number(fields.updated_at))
    },
    line({ value, at, source, full, emit }) {
      const fields = value.row ?? {}
      if (value.table !== 'retained_events') return ingest.emitRecord(node, at, source, { type: `bridge ${value.table.replaceAll('_', ' ')}`, ...fields })
      let event: Json
      try {
        event = JSON.parse(str(fields.event_json))
      } catch {
        event = null
      }
      const inner = event?.event ?? {}
      const native = typeof fields.event_id === 'string' ? { nativeRecordId: fields.event_id } : {}
      if (typeof inner.content === 'string' && inner.content) {
        emit({ kind: 'message', category: 'reasoning', label: 'assistant', detail: { role: 'assistant', ...native, ...ingest.shown('publicText', inner.content, full) } })
      } else if (Array.isArray(inner.tool_calls) && inner.tool_calls.length) {
        inner.tool_calls.forEach((call: Json, index: number) => {
          const input = typeof call?.arguments === 'string' ? call.arguments : JSON.stringify(call?.arguments ?? {})
          emit({
            kind: 'message',
            category: categoryOf(str(call?.name), call?.arguments),
            label: `assistant · ${str(call?.name)}`,
            item: inner.tool_calls.length > 1 ? index : undefined,
            detail: { role: 'assistant', ...native, publicToolCalls: [{ id: str(call?.id), name: str(call?.name), ...ingest.shown('input', input, full) }] },
          })
        })
      } else {
        const kind = Object.keys(inner)[0] ?? str(event?.type) ?? 'event'
        ingest.emitRecord(node, at, source, { type: `bridge ${kind.replaceAll('_', ' ')}`, ...inner }, { ...native, ...(inner.error ? { isError: true } : {}) })
      }
    },
  })
  if (!read) return false
  node.harness ??= 'opencode'
  node.capture = { channel: 'bridge', status: 'lossy', reason: 'bridge-stream-without-prompts-or-results' }
  return true
}

/** A root stream row with its bodies cut, and the digest that tells a replayed row from a new one. */
interface RootRow { line: number; at: string | null; attempt: number; seq?: unknown; event: Json; kind: string; category?: Category; body?: Text; isError?: boolean; same: string }
/** The rows of a root stream, in order; no row's whole text is kept. */
class RootLines extends CuttingLines {
  readonly rows: RootRow[] = []
  protected take({ line, value }: Line, cut: (text: string) => Text) {
    const { event, seq } = value
    if (!event) return
    const kind = str(event.kind), { toolCallId, toolName } = event
    const row = { line, at: isoAt(value.at), attempt: Number(value.attempt ?? 1), ...(seq !== undefined ? { seq } : {}), kind,
      same: `${event.kind}\0${toolCallId ?? ''}\0${sha(JSON.stringify(event.text ?? event.args ?? event.result ?? ''))}` }
    if (kind === 'text_delta' || kind === 'reasoning_delta') this.rows.push({ ...row, event: { text: str(event.text) }, body: cut(str(event.text)) })
    else if (kind === 'tool_call') {
      // A stream row without args says nothing about them: the call omits `input` rather than claiming `{}`.
      const said = event.args !== undefined && event.args !== null
      this.rows.push({ ...row, event: { toolCallId, toolName }, category: categoryOf(str(toolName), event.args), ...(said ? { body: cut(JSON.stringify(event.args)) } : {}) })
    } else if (kind === 'tool_result') {
      const { result } = event
      const body = typeof result === 'string' ? result : result && typeof result === 'object' && typeof result.error === 'string' && Object.keys(result).length === 1 ? result.error : JSON.stringify(result ?? null)
      this.rows.push({ ...row, event: { toolCallId, toolName }, category: categoryOf(str(toolName), null), body: cut(body),
        isError: Boolean(result && typeof result === 'object' && ('error' in result || result.isError === true)) })
    } else this.rows.push({ ...row, event })
  }
}

export function readRootStream(ingest: Ingest, node: NodeDraft) {
  const rel = 'root-stream.jsonl'
  const abs = join(ingest.runDir, rel)
  if (!existsSync(abs)) return false
  const { reader: { rows }, ...digest } = ingest.lines(rel, 'root', () => new RootLines(ingest.maxText))
  if (!rows.length) return false
  if (!ingest.claim(digest.sha256, node.id, rel)) return false
  ingest.addSource({ path: rel, ...digest })
  // A resumed attempt can replay its predecessor from the start; drop the replayed prefix.
  const byAttempt = new Map<number, RootRow[]>()
  for (const row of rows) {
    const list = byAttempt.get(row.attempt) ?? []
    list.push(row)
    byAttempt.set(row.attempt, list)
  }
  const kept: RootRow[] = []
  let previous: RootRow[] = []
  let replayed = 0
  for (const attempt of [...byAttempt.keys()].sort((a, b) => a - b)) {
    const list = byAttempt.get(attempt)!
    let skip = 0
    while (skip < list.length && skip < previous.length && list[skip]!.same === previous[skip]!.same) skip++
    replayed += skip
    for (const row of list.slice(skip)) kept.push(row)
    previous = list
  }
  let block: { kind: string; rows: RootRow[] } | null = null
  let untimed = 0
  const callIds = new Map<string, number>()
  const resultIds = new Set<string>()
  const native = (row: RootRow) => (row.seq !== undefined ? { nativeRecordId: String(row.seq) } : {})
  const shown = (key: string, body: Text) => body instanceof Cut
    ? { [key]: body.text, clip: { bytes: body.bytes, sha256: ingest.addSource({ path: rel, ...body.source }).sha256 } } : { [key]: body }
  const flush = () => {
    if (!block) return
    const { kind, rows } = block, first = rows[0]!
    const text = rows.length === 1 ? first.event.text : rows.map((row) => row.event.text).join('')
    if (first.at && text.trim()) {
      const key = kind === 'text_delta' ? 'publicText' : 'reasoning'
      ingest.emit({
        node: node.id,
        at: first.at,
        kind: 'message',
        category: 'reasoning',
        label: 'assistant',
        source: { path: rel, sha256: digest.sha256, line: first.line },
        detail: { role: 'assistant', ...native(first), ...(rows.length === 1 ? shown(key, first.body!) : { ...ingest.shown(key, text, null), anchorRange: [first.line, rows.at(-1)!.line] }) },
      })
    }
    block = null
  }
  for (const row of kept) {
    const { kind, event, at } = row
    if (kind === 'text_delta' || kind === 'reasoning_delta') {
      if (block && block.kind !== kind) flush()
      block ??= { kind, rows: [] }
      block.rows.push(row)
      continue
    }
    flush()
    if (!at) {
      untimed++
      continue
    }
    const source = { path: rel, sha256: digest.sha256, line: row.line }, id = str(event.toolCallId), name = str(event.toolName)
    if (kind === 'tool_call') {
      callIds.set(id, Date.parse(at))
      ingest.emit({
        node: node.id,
        at,
        kind: 'message',
        category: row.category!,
        label: `assistant · ${name}`,
        source,
        detail: { role: 'assistant', ...native(row), publicToolCalls: [{ id, name, ...(row.body === undefined ? {} : shown('input', row.body)) }] },
      })
    } else if (kind === 'tool_result') {
      resultIds.add(id)
      ingest.emit({
        node: node.id,
        at,
        kind: 'tool-result',
        category: row.category!,
        label: `tool result · ${name}`,
        source,
        detail: {
          role: 'toolResult',
          ...native(row),
          toolCallId: id,
          ...(callIds.has(id) ? { durationMs: Math.max(0, Date.parse(at) - callIds.get(id)!) } : {}),
          isError: row.isError,
          ...shown('publicText', row.body!),
        },
      })
    } else {
      // Turn boundaries, usage and status rows are events of their own kind.
      ingest.emitRecord(node, at, source, { ...event, type: kind || 'event' }, native(row))
    }
  }
  flush()
  if (untimed) ingest.gaps.push({ nodeId: node.id, code: 'untimed-lines', detail: `${untimed} rows of ${ingest.sourcePath(rel)} carry no time` })
  if (replayed) ingest.gaps.push({ nodeId: node.id, code: 'root-replay-dropped', detail: `${replayed} rows of a resumed attempt repeat its predecessor and are not events` })
  const unanswered = [...callIds.keys()].filter((id) => !resultIds.has(id)).length
  node.capture = {
    channel: 'root',
    status: unanswered || replayed ? 'lossy' : 'complete',
    reason: unanswered ? 'tool-results-not-streamed' : replayed ? 'resumed-attempt-replay-dropped' : null,
  }
  return true
}

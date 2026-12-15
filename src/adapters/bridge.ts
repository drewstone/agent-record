/** Retained cli-bridge exports (`trace/bridge-sessions/*.jsonl` in a run): rows of `{table, row}` from the bridge store. */
import { existsSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { Ingest, NodeDraft } from './agent-runtime.js'
import { categoryOf, filesUnder, isoAt, readLines, splitLines, str, type Json, type Line, type SessionFile, type SessionReader } from './harness-reader.js'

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

// A retry may repeat an entire prefix, or reissue the same call and get a
// different answer. Only trim through a boundary with no outstanding calls.
function replayPrefix(previous: Line[], next: Line[]): number {
  const pending = new Set<string>()
  let end = 0
  for (let i = 0; i < Math.min(previous.length, next.length); i++) {
    const event = next[i]!.value.event
    if (JSON.stringify(event) !== JSON.stringify(previous[i]!.value.event)) break
    if (event.kind === 'tool_call') {
      if (!event.toolCallId || pending.has(event.toolCallId)) break
      pending.add(event.toolCallId)
    } else if (event.kind === 'tool_result' && !pending.delete(event.toolCallId)) break
    if (!pending.size) end = i + 1
  }
  return end
}

export function readRootStream(ingest: Ingest, node: NodeDraft) {
  const rel = 'root-stream.jsonl'
  const abs = join(ingest.runDir, rel)
  if (!existsSync(abs)) return false
  const entry = ingest.file(rel)
  const rows = [...splitLines(entry.bytes)].filter((row) => row.value?.event)
  if (!rows.length) return false
  if (!ingest.claim(entry.sha256, node.id, rel)) return false
  ingest.fileSource(rel)
  // File order survives a supervisor restart, while attempt numbers can reset.
  const attempts: Line[][] = []
  for (const row of rows) {
    const last = attempts.at(-1)
    if (last && last[0]!.value.attempt === row.value.attempt) last.push(row)
    else attempts.push([row])
  }
  let replayed = 0
  let block: { kind: string; rows: Line[] } | null = null
  let untimed = 0
  let unanswered = 0
  const callIds = new Map<string, number[]>()
  let scope: { attempt?: number; stream?: string } = {}
  const flush = () => {
    if (!block) return
    const first = block.rows[0]!
    const text = block.rows.map((row) => str(row.value.event.text)).join('')
    const at = isoAt(first.value.at)
    if (!at) untimed += block.rows.length
    const lastRow = block.rows.at(-1)!
    if (at && text.trim()) {
      ingest.emit({
        node: node.id,
        at,
        kind: 'message',
        category: 'reasoning',
        label: 'assistant',
        source: { path: rel, sha256: entry.sha256, line: first.line },
        detail: {
          role: 'assistant',
          ...scope,
          ...(first.value.seq !== undefined ? { nativeRecordId: String(first.value.seq) } : {}),
          ...ingest.shown(block.kind === 'text_delta' ? 'publicText' : 'reasoning', text, block.rows.length === 1 ? () => ingest.lineSource(rel, first.line, first.raw) : null),
          ...(block.rows.length > 1 ? { anchorRange: [first.line, lastRow.line] } : {}),
        },
      })
    }
    block = null
  }
  const consume = (row: Line) => {
    const event = row.value.event
    const kind = str(event.kind)
    if (kind === 'text_delta' || kind === 'reasoning_delta') {
      if (block && block.kind !== kind) flush()
      block ??= { kind, rows: [] }
      block.rows.push(row)
      return
    }
    flush()
    const at = isoAt(row.value.at)
    if (!at) {
      untimed++
      return
    }
    const source = { path: rel, sha256: entry.sha256, line: row.line }
    const native = { ...scope, ...(row.value.seq !== undefined ? { nativeRecordId: String(row.value.seq) } : {}) }
    const full = () => ingest.lineSource(rel, row.line, row.raw)
    const id = str(event.toolCallId)
    if (kind === 'tool_call') {
      // A stream row without args says nothing about them: the call omits `input` rather than claiming `{}`.
      unanswered++
      if (id) {
        const queue = callIds.get(id) ?? []
        queue.push(Date.parse(at))
        callIds.set(id, queue)
      }
      ingest.emit({
        node: node.id,
        at,
        kind: 'message',
        category: categoryOf(str(event.toolName), event.args),
        label: `assistant · ${str(event.toolName)}`,
        source,
        detail: { role: 'assistant', ...native, publicToolCalls: [{ id, name: str(event.toolName), ...(event.argsCaptured === false || event.args == null ? {} : ingest.shown('input', JSON.stringify(event.args), full)) }] },
      })
    } else if (kind === 'tool_result') {
      const start = callIds.get(id)?.shift()
      if (start !== undefined) unanswered--
      const result = event.outputCaptured === false ? undefined : event.result === undefined ? event.error?.message : event.result
      const exitCode = Number.isSafeInteger(event.exitCode) ? event.exitCode : undefined
      const body = typeof result === 'string' ? result : result && typeof result === 'object' && typeof result.error === 'string' && Object.keys(result).length === 1 ? result.error : JSON.stringify(result ?? null)
      ingest.emit({
        node: node.id,
        at,
        kind: 'tool-result',
        category: categoryOf(str(event.toolName), null),
        label: `tool result · ${str(event.toolName)}`,
        source,
        detail: {
          role: 'toolResult',
          ...native,
          ...(id ? { toolCallId: id } : {}),
          ...(start !== undefined && Date.parse(at) > start ? { durationMs: Date.parse(at) - start } : {}),
          ...(exitCode !== undefined ? { exitCode } : {}),
          isError: event.status === 'error' || event.isError === true || (exitCode !== undefined && exitCode !== 0) ||
            (event.status == null && event.isError == null && exitCode === undefined &&
              Boolean(event.error != null || (result && typeof result === 'object' &&
                (result.error != null || result.isError === true || result.is_error === true)))),
          ...(result === undefined ? {} : ingest.shown('publicText', body, full)),
        },
      })
    } else {
      // Turn boundaries, usage and status rows are events of their own kind.
      ingest.emitRecord(node, at, source, { ...event, type: kind || 'event' }, native)
    }
  }
  const seen = new Set<number>()
  for (const [index, list] of attempts.entries()) {
    const attempt = list[0]!.value.attempt
    scope = Number.isSafeInteger(attempt) ? { attempt } : {}
    if (seen.has(attempt)) scope.stream = `${rel}#L${list[0]!.line}`
    seen.add(attempt)
    callIds.clear()
    const skip = index ? replayPrefix(attempts[index - 1]!, list) : 0
    replayed += skip
    for (let i = skip; i < list.length; i++) consume(list[i]!)
    flush()
  }
  if (untimed) ingest.gaps.push({ nodeId: node.id, code: 'untimed-lines', detail: `${untimed} rows of ${ingest.sourcePath(rel)} carry no time` })
  if (replayed) ingest.gaps.push({ nodeId: node.id, code: 'root-replay-dropped', detail: `${replayed} rows of a resumed attempt repeat its predecessor and are not events` })
  node.capture = {
    channel: 'root',
    status: unanswered || replayed || untimed ? 'lossy' : 'complete',
    reason: unanswered ? 'tool-results-not-streamed' : replayed ? 'resumed-attempt-replay-dropped' : untimed ? 'untimed-lines' : null,
  }
  return true
}

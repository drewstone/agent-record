/**
 * Status is part of the native Codex envelope. A reply can be a poll or an
 * interrupted script, and a script can finish after a child reported an error.
 * Never read commands or search a program's stdout for an outcome.
 */
type Outcome = {
  responseStatus: 'completed' | 'error' | 'running' | 'terminated' | 'unknown'
  isError?: boolean
  exitCode?: number
}
const failed = { responseStatus: 'error', isError: true } as const
const completed = { responseStatus: 'completed', isError: false } as const
const unknown = { responseStatus: 'unknown' } as const

function command(output: unknown): Outcome {
  if (typeof output !== 'string') return unknown
  const header = /^(?:Chunk ID:[^\n]*\n)?Wall time[^\n]*\nProcess (?:exited with code (-?\d+)|running with session ID \d+)\r?(?:\n|$)/
  const first = header.exec(output)
  if (!first) return unknown
  if (first[1] === undefined) return { responseStatus: 'running' }
  const code = Number(first[1])
  return Number.isSafeInteger(code) ? { ...(code === 0 ? completed : failed), exitCode: code } : unknown
}

function script(output: unknown): Outcome {
  const blocks: unknown[] = Array.isArray(output) ? output : []
  const text = (block: unknown) => block && typeof block === 'object' && 'type' in block && block.type === 'input_text'
    && 'text' in block && typeof block.text === 'string' ? block.text : ''
  const header = typeof output === 'string' ? output : text(blocks[0])
  const status = /^Script (completed|failed|running with cell ID \d+|terminated)\r?\nWall time\b/.exec(header)?.[1]
  if (!status) return unknown
  if (status === 'failed') return failed

  // A returned process chunk is a separate structured item. Its exit code
  // belongs to the child, never to the script. Leave the chunk's output opaque.
  let partial = false
  for (let i = 1; i < blocks.length; i++) {
    const raw = text(blocks[i])
    if (!raw.includes('"chunk_id"')) continue
    let chunk
    try { chunk = JSON.parse(raw) } catch { continue }
    if (typeof chunk?.chunk_id !== 'string' || typeof chunk.output !== 'string') continue
    if (Number.isSafeInteger(chunk.exit_code) && chunk.exit_code !== 0) return failed
    if (!Number.isSafeInteger(chunk.exit_code)) partial = true
  }
  if (status === 'terminated') return { responseStatus: 'terminated' }
  if (status !== 'completed') return { responseStatus: 'running' }
  return partial ? unknown : completed
}

export function codexOutcome(name: string | undefined, output: unknown, reportedError = false): Outcome {
  let result: Outcome
  if (output && typeof output === 'object' && 'success' in output && typeof output.success === 'boolean')
    result = output.success ? completed : failed
  else if (name === 'exec_command' || name === 'write_stdin') result = command(output)
  else if (name === 'exec' || name === 'wait') result = script(output)
  else result = unknown
  return reportedError && !result.isError ? failed : result
}

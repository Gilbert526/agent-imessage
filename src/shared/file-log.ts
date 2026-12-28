import { appendFileSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { dirname } from 'node:path'

/** Field values a diagnostic entry may carry: numbers, flags and short ASCII codes. */
export type LogValue = string | number | boolean
/** Structured fields for one entry; undefined fields are dropped. */
export type LogFields = Record<string, LogValue | undefined>
/** Sink for one structured diagnostics entry. */
export type LogEvent = (name: string, fields?: LogFields) => void

export interface DiagnosticsLog {
  /** Absolute path of the active log file. */
  readonly file: string
  /** Append one entry; failures are dropped so diagnostics never break transport. */
  readonly event: LogEvent
}

const ENTRY_NAME = /^[a-z][a-z0-9-]{0,63}$/
/** Field keys keep the call site's camelCase but never carry punctuation. */
const FIELD_KEY = /^[A-Za-z][A-Za-z0-9]{0,63}$/
/**
 * Keep entries machine-readable and secret-free: provider tokens always contain
 * a colon, so any value holding one is refused instead of written out.
 * Parentheses carry the sanitized transport code, e.g. TelegramError[0](UND_ERR_SOCKET).
 */
const FIELD_TEXT = /^[A-Za-z0-9._/\[\]()-]{1,120}$/

/** Drop fields that could carry provider text or credentials into the log. */
function safeFields(fields: LogFields | undefined): Record<string, LogValue> {
  const safe: Record<string, LogValue> = {}
  if (fields === undefined) return safe
  for (const [key, value] of Object.entries(fields)) {
    if (!FIELD_KEY.test(key) || value === undefined) continue
    if (typeof value === 'number') { if (Number.isFinite(value)) safe[key] = value }
    else if (typeof value === 'boolean') safe[key] = value
    else if (typeof value === 'string' && FIELD_TEXT.test(value)) safe[key] = value
  }
  return safe
}

/** Local wall-clock timestamp with its UTC offset, so a crash window reads directly. */
export function localTimestamp(ms: number): string {
  const date = new Date(ms)
  const pad = (value: number) => String(value).padStart(2, '0')
  const offset = -date.getTimezoneOffset()
  const sign = offset >= 0 ? '+' : '-'
  const body = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${String(date.getMilliseconds()).padStart(3, '0')}`
  return `${body}${sign}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`
}

/**
 * Newline-delimited JSON log with one rotation: when the active file reaches
 * `maxBytes` it is renamed to `<file>.1` and a fresh file starts.
 */
export function createDiagnosticsLog(file: string, options: { maxBytes?: number; now?: () => number } = {}): DiagnosticsLog {
  const maxBytes = options.maxBytes ?? 2 * 1024 * 1024
  const now = options.now ?? Date.now
  return {
    file,
    event(name, fields) {
      if (!ENTRY_NAME.test(name)) return
      try {
        mkdirSync(dirname(file), { recursive: true })
        let size = 0
        try { size = statSync(file).size } catch { /* first entry */ }
        if (size >= maxBytes) {
          rmSync(`${file}.1`, { force: true })
          renameSync(file, `${file}.1`)
        }
        appendFileSync(file, `${JSON.stringify({ ts: localTimestamp(now()), pid: process.pid, event: name, ...safeFields(fields) })}\n`)
      } catch {
        // Diagnostics are best effort; a full disk must not take the channel down.
      }
    },
  }
}

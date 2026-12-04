import type { LogFields } from './file-log.js'

/** Internal diagnostic sink. Provider details are untrusted and must never be serialized directly. */
export type ChannelLog = (event: string, detail?: unknown) => void

/** Default sink for tests and for call sites that do not pass one. */
export const silentLog: ChannelLog = () => {}

/**
 * Reduce one untrusted detail to fields the diagnostics log may persist.
 * Strings still pass through the log sink's own allowlist, which refuses
 * anything shaped like a provider credential.
 */
export function describeDetail(detail: unknown): LogFields {
  if (detail === undefined) return {}
  if (typeof detail === 'number' || typeof detail === 'boolean') return { detail }
  if (typeof detail === 'string') return { detail }
  if (detail instanceof Error) return { error: sanitizeDetail(detail) }
  if (typeof detail === 'object' && detail !== null) {
    const fields: LogFields = {}
    for (const [key, value] of Object.entries(detail)) {
      if (typeof value === 'number' && Number.isFinite(value)) fields[key] = value
      else if (typeof value === 'boolean') fields[key] = value
      else if (typeof value === 'string') fields[key] = value
    }
    return fields
  }
  return {}
}

/** Stable network error codes (Node/undici) that are safe to persist. */
export const TRANSPORT_CODE = /^(?:E[A-Z0-9_]{1,63}|UND_ERR_[A-Z_]{1,40})$/
export function isTransportCode(value: unknown): value is string {
  return typeof value === 'string' && TRANSPORT_CODE.test(value)
}

/** Keep diagnostic identity, never arbitrary provider messages or objects. */
export function sanitizeDetail(detail: unknown): string {
  if (!(detail instanceof Error)) return `Non-Error failure (${typeof detail})`
  const identity = detail.constructor?.name ?? 'Error'
  const name = /^(?:Error|[A-Za-z][A-Za-z0-9]{0,63}(?:Error|Exception))$/.test(identity) ? identity : 'Error'
  const code = (detail as Error & { code?: unknown }).code
  const safeCode = typeof code === 'number' && Number.isSafeInteger(code) ? String(code)
    : isTransportCode(code) ? code : undefined
  // A transport failure keeps its stable network code, so a bare code 0 never
  // hides whether the socket died, timed out or was refused.
  const transport = (detail as Error & { transportCode?: unknown }).transportCode
  const safeTransport = isTransportCode(transport) ? transport : undefined
  const bracketed = safeCode === undefined ? '' : `[${safeCode}]`
  return `${name}${bracketed}${safeTransport === undefined ? '' : `(${safeTransport})`}`
}

/** Reject when `work` does not settle inside `ms`, without cancelling it. */
export function withDeadline<T>(work: Promise<T>, ms: number, label = 'operation'): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} exceeded ${ms}ms`)), ms)
    timer.unref?.()
    work.then(
      value => { clearTimeout(timer); resolve(value) },
      error => { clearTimeout(timer); reject(error) },
    )
  })
}

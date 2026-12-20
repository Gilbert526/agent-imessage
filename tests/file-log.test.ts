import { afterEach, expect, it } from 'vitest'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDiagnosticsLog, localTimestamp } from '../src/shared/file-log.js'

const dirs: string[] = []
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }) })
async function logDir() {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-channels-log-'))
  dirs.push(dir)
  return dir
}
async function lines(file: string) {
  return (await readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
}

it('writes newline-delimited entries and refuses credential-shaped fields', async () => {
  const file = join(await logDir(), 'nested', 'dsh-channels.log')
  const log = createDiagnosticsLog(file, { now: () => Date.parse('2026-12-05T03:41:47.123+08:00') })
  log.event('connected', { idleMs: 1234, attempt: 0 })
  log.event('retry', { code: 409, token: '123456:private-token-abc', note: '123456:private-token-abc' })
  log.event('Bad Event', { code: 1 })
  const written = await lines(file)
  expect(written).toHaveLength(2)
  expect(written[0]).toMatchObject({ event: 'connected', idleMs: 1234, attempt: 0 })
  expect(typeof written[0]!.ts).toBe('string')
  expect(written[0]!.pid).toBe(process.pid)
  expect(written[1]).toMatchObject({ event: 'retry', code: 409 })
  expect(JSON.stringify(written)).not.toContain('private-token')
})

it('rotates once the active file reaches the size limit', async () => {
  const file = join(await logDir(), 'dsh-channels.log')
  const log = createDiagnosticsLog(file, { maxBytes: 10 })
  log.event('first', { n: 1 })
  log.event('second', { n: 2 })
  expect(await readFile(file, 'utf8')).toContain('"event":"second"')
  expect(await readFile(`${file}.1`, 'utf8')).toContain('"event":"first"')
})

it('keeps a sanitized error that carries a transport code', async () => {
  const file = join(await logDir(), 'dsh-channels.log')
  const log = createDiagnosticsLog(file)
  log.event('outbound-failed', { error: 'TelegramError[0](UND_ERR_SOCKET)' })
  const [entry] = await lines(file)
  expect(entry).toMatchObject({ event: 'outbound-failed', error: 'TelegramError[0](UND_ERR_SOCKET)' })
})

it('stamps local wall-clock time with an explicit offset', () => {
  expect(localTimestamp(new Date(2026, 11, 5, 3, 41, 47, 123).getTime()))
    .toMatch(/^2026-12-05T03:41:47\.123[+-]\d{2}:\d{2}$/)
})

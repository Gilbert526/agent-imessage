import { Context } from '@deepseek-ai/cordis'
import { SessionId, buildSessionHeader, checkSessionLog, type Session as SessionInterface, type SessionHeaderMeta } from '@deepseek-ai/dsh-session'
import { ArraySessionData, type SessionDataService } from '@deepseek-ai/dsh-session-data'
import { Session } from '@deepseek-ai/dsh-session-store'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'

const fallback = new Context()
new MemorySessionDataService(fallback)

/**
 * DSH 0.4 removed the `Session.create` static factory. This builds the same
 * kind of detached, writable in-memory Session for tests that only need a
 * real event log (no Store, persistence, or `session/*` publication).
 * Pass `ctx` when the test's projections or approval service must register
 * state definitions on the same `sessionData` service the Session reads from.
 */
export function createTestSession(id: string, meta?: SessionHeaderMeta, ctx?: Context): SessionInterface {
  const target = ctx ?? fallback
  if (!target.get('sessionData')) new MemorySessionDataService(target)
  const header = buildSessionHeader(SessionId(id), meta)
  const log = checkSessionLog(header.id, header, undefined, undefined, 'snapshot')
  const data = new ArraySessionData(log, target.get('sessionData') as SessionDataService)
  return Session.fromData(data, { mode: 'create' })
}

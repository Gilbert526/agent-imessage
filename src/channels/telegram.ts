import type { RouteState } from '../channels/state.js'
import type { RuntimeView, TelegramRetryReason } from '../types.js'
import type { ChannelAdapter, ChannelMessage } from './types.js'
import { TelegramApi, TelegramError, supportsTelegramVoice } from './telegram-api.js'
import { OutboundQueue } from './telegram-queue.js'
import { pause, record } from './weixin-api.js'
import { approvalStatus, APPROVAL_STATUS_RESERVE } from './approval.js'
import type { LogEvent, LogFields } from '../shared/file-log.js'
import { sanitizeDetail } from '../shared/log.js'

export function splitTelegramText(text: string, limit = 4096): string[] {
  const result: string[] = []; let part = ''
  for (const {segment} of new Intl.Segmenter(undefined,{granularity:'grapheme'}).segment(text)) {
    if (segment.length > limit) throw new Error('Oversized text segment')
    if (part.length + segment.length > limit) { result.push(part); part = '' }
    part += segment
  }
  if (part) result.push(part)
  return result
}

/** Telegram HTML parse mode only needs these three entities escaped. */
function escapeTelegramHtml(text: string): string {
  return text.replace(/[&<>]/g, char => char === '&' ? '&amp;' : char === '<' ? '&lt;' : '&gt;')
}

/** Upper bound on humanized line splitting; a longer wall of lines stays one reply. */
export const MAX_LINE_PARTS = 12
/**
 * Short lines read as a leisurely 600 chars/min, but never wait longer than a
 * second: at 100ms/char the cap lands on the 10-character point.
 */
const SHORT_LINE_MS_PER_CHAR = 100
const SHORT_LINE_CAP_MS = 1000
/**
 * From the 30-character point the faster 1800 chars/min curve (33ms/char)
 * overtakes the cap, so 10-30 characters all wait the same second instead of
 * getting shorter as the line grows.
 */
const FAST_LINE_MS_PER_CHAR = 33
/** Total typing-style gaps one delivery may spend; bridge.deliver is bounded at 30s. */
const LINE_PAUSE_BUDGET_MS = 18_000
/** Normalization never squeezes a bubble below a visible beat. */
const MIN_LINE_PAUSE_MS = 150
/** Telegram expires a chat action after about five seconds; beat well inside it. */
const CHAT_ACTION_HEARTBEAT_MS = 4_000
/** A stalled status update must never own the delivery window. */
const ANNOUNCE_TIMEOUT_MS = 5_000
/** One bubble's own bound; the idle beat between bubbles is never counted. */
const TEXT_SEND_TIMEOUT_MS = 15_000
/** One retry recovers a single slow bubble without risking a duplicate storm. */
const TEXT_SEND_ATTEMPTS = 2
/** Only a bubble this slow earns an entry beyond the batch summary. */
const SLOW_BUBBLE_MS = 5_000
/** Appended to a bubble that only went out on a retry. */
const RETRY_MARK = '本条消息重试发出'

/**
 * One chat message per non-empty line, so a reply arrives as a short burst of
 * bubbles. Over MAX_LINE_PARTS lines the text is not split by line at all and
 * falls back to the 4096-character chunker.
 */
export function splitTelegramLines(text: string, limit = 4096, maxParts = MAX_LINE_PARTS): string[] {
  const trimmed = text.trim()
  if (!trimmed) return []
  const lines = trimmed.split(/\r?\n/).map(line => line.replace(/\s+$/u, '')).filter(line => line.trim().length > 0)
  if (lines.length > maxParts) return splitTelegramText(trimmed, limit)
  return lines.flatMap(line => line.length > limit ? splitTelegramText(line, limit) : line)
}

/** Typing-style gap before one part; ±5% jitter keeps an even pace readable. */
function lineGap(next: string): number {
  const slow = Math.min(next.length * SHORT_LINE_MS_PER_CHAR, SHORT_LINE_CAP_MS)
  const fast = next.length * FAST_LINE_MS_PER_CHAR
  return Math.round(Math.max(slow, fast) * (0.95 + Math.random() * 0.1))
}

/** Gaps before parts[1..], scaled down together when the batch exceeds the budget. */
export function planLineGaps(parts: readonly string[]): number[] {
  const gaps = parts.slice(1).map(lineGap)
  const total = gaps.reduce((sum, gap) => sum + gap, 0)
  if (total <= LINE_PAUSE_BUDGET_MS) return gaps
  const scale = LINE_PAUSE_BUDGET_MS / total
  return gaps.map(gap => Math.max(MIN_LINE_PAUSE_MS, Math.round(gap * scale)))
}
type ChatActionHolder = { action: string; signal: AbortSignal; onAbort: () => void }

/**
 * One status line per message object. Senders hold the action they want shown;
 * the keeper re-sends a chat action every few seconds while anyone is holding
 * one, and a live upload always wins over typing. It never blocks a send.
 */
export class ChatActionKeeper {
  private readonly holders = new Set<ChatActionHolder>()
  private timer: ReturnType<typeof setTimeout> | undefined
  constructor(private readonly send: (action: string, signal: AbortSignal) => Promise<unknown>,
    private readonly intervalMs = CHAT_ACTION_HEARTBEAT_MS) {}
  /** Hold `action` until the returned release runs; `immediate` may beat now. */
  hold(action: string, signal: AbortSignal, immediate = false): () => void {
    if (signal.aborted) return () => {}
    const holder: ChatActionHolder = { action, signal, onAbort: () => {} }
    holder.onAbort = () => this.release(holder)
    this.holders.add(holder)
    signal.addEventListener('abort', holder.onAbort, { once: true })
    if (immediate) void this.pulse(holder.action, holder.signal)
    this.schedule()
    return () => this.release(holder)
  }
  /** One shot status beat; it never joins the repeating line. */
  pulse(action: string, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.resolve()
    // An immediate typing beat must not steal a live upload's status.
    if (action === 'typing' && this.upload()) return Promise.resolve()
    try { return this.send(action, signal).then(() => {}, () => {}) } catch { return Promise.resolve() }
  }
  private upload(): ChatActionHolder | undefined {
    for (const holder of this.holders) if (holder.action.startsWith('upload_')) return holder
    return undefined
  }
  private release(holder: ChatActionHolder): void {
    if (!this.holders.delete(holder)) return
    holder.signal.removeEventListener('abort', holder.onAbort)
    if (this.holders.size === 0 && this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
  }
  private schedule(): void {
    if (this.timer !== undefined || this.holders.size === 0) return
    this.timer = setTimeout(() => { this.timer = undefined; this.beat(); this.schedule() }, this.intervalMs)
    this.timer.unref?.()
  }
  /** A repeating beat; an upload owns the line while it runs. */
  private beat(): void {
    const chosen = this.upload() ?? [...this.holders][0]
    if (chosen) void this.pulse(chosen.action, chosen.signal)
  }
}

const approvalCallback = /^dsh:(approve|deny):(a-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/

export interface TelegramCredential { token: string; botId: string; ownerUserId: string }

/** A silent listener stays visible in the log at least this often. */
const HEARTBEAT_MS = 60 * 60_000

/** One long-poll consumer per bot, accepting only the configured owner's private DM. */
export class TelegramAdapter implements ChannelAdapter {
  state: RuntimeView = {phase:'stopped'}
  private controller: AbortController | undefined
  private task: Promise<void> | undefined
  private stopping: Promise<void> | undefined
  private readonly statuses: ChatActionKeeper
  private readonly outbound: OutboundQueue
  constructor(private readonly credential: TelegramCredential,
    private readonly store: {state: RouteState; save(): Promise<void>},
    private readonly onMessage: (message: ChannelMessage) => Promise<void>,
    private readonly onState: (state: RuntimeView) => void,
    private readonly api = new TelegramApi(),
    private readonly log: LogEvent = () => {}) {
    // One status line and one outbound order per bot: a private DM is one place.
    this.statuses = new ChatActionKeeper((action, signal) =>
      this.api.request(credential.token,'sendChatAction',{chat_id:credential.ownerUserId,action},signal))
    this.outbound = new OutboundQueue(this.statuses, { pause })
  }
  private publish(state: RuntimeView) { this.state = state; this.onState(state) }
  async start() {
    await this.stopping
    if (this.controller) return
    const controller = new AbortController()
    this.controller = controller
    this.publish({phase:'starting'})
    this.log('start')
    this.task = this.run(controller.signal).catch(error=>{
      if (this.controller === controller && !controller.signal.aborted) {
        this.publish({phase:'failed',error:{code:'runtime-failed',message:'Telegram 连接停止，请重试。'}})
        this.log('runtime-stopped', {error:sanitizeDetail(error)})
      }
    }).finally(()=>{
      // A run that ended on its own leaves no live consumer behind; clearing the
      // controller lets a later start() really try again instead of returning.
      if (this.controller === controller) this.controller = undefined
    })
  }
  stop(): Promise<void> {
    if (this.stopping) return this.stopping
    this.log('stop')
    this.controller?.abort(); this.controller = undefined
    // Nothing queued survives a stop: every pending item is rejected, and the
    // one in flight fails through its own abort signal.
    this.outbound.cancel(new Error('Telegram is not connected'))
    this.publish({phase:'stopped'})
    this.stopping = Promise.resolve(this.task).finally(()=>{this.stopping=undefined})
    return this.stopping
  }
  approvalMessage() { return this.scheduledMessage('approval', '') }
  async scheduledMessage(id: string, text: string): Promise<ChannelMessage> {
    const signal = this.controller?.signal
    if (!signal || signal.aborted || this.state.phase !== 'listening') throw new Error('Telegram is not connected')
    return this.message(id,text,signal)
  }
  /** Run one outbound delivery and record its kind, duration and outcome. */
  private async deliver<Result>(kind: string, work: () => Promise<Result>, fields: LogFields | (() => LogFields) = {}): Promise<Result> {
    const started = Date.now()
    // A function reads the batch summary after the work settles; an object is a
    // live reference the caller keeps updating.
    const current = () => typeof fields === 'function' ? fields() : fields
    try {
      const result = await work()
      this.log('outbound', { kind, elapsedMs: Date.now() - started, ...current() })
      return result
    } catch (error) {
      this.log('outbound-failed', { kind, elapsedMs: Date.now() - started, error: sanitizeDetail(error), ...current() })
      throw error
    }
  }
  /** Announce a media status, hold it through the transfer, then release. */
  private async mediaPhase(action: string, signal: AbortSignal, timing: LogFields | undefined, run: () => Promise<void>): Promise<void> {
    const {token,ownerUserId} = this.credential
    const release = this.statuses.hold(action, signal)
    const announced = Date.now()
    try {
      // Announce once and await it, so the status is on screen before the
      // transfer starts. A stalled announce is bounded: it must not own the
      // delivery window.
      await this.api.request(token,'sendChatAction',{chat_id:ownerUserId,action},
        AbortSignal.any([signal, AbortSignal.timeout(ANNOUNCE_TIMEOUT_MS)])).catch(()=>{})
      if (timing) timing.actionMs = Date.now() - announced
      const started = Date.now()
      try { await run() } finally { if (timing) timing.uploadMs = Date.now() - started }
    } finally { release() }
  }
  private message(id: string, text: string, signal: AbortSignal): ChannelMessage {
    const {token,ownerUserId} = this.credential
    // One text delivery shared by the final reply and mid-turn segments.
    const sendText = async (value: string, priority = false) => {
      const parts = splitTelegramLines(value)
      if (parts.length === 0) return
      const gaps = planLineGaps(parts)
      // Idle beats are clamped to what is left of the batch budget; one slow
      // bubble no longer eats the whole receipt's window.
      const deadline = Date.now() + LINE_PAUSE_BUDGET_MS
      const batch = new AbortController()
      const combined = AbortSignal.any([signal, batch.signal])
      // Batch diagnostics stay one entry per delivery; only an outlier gets its
      // own line, so a wall of bubbles cannot flood the log.
      const stats = { maxMs: 0, retries: 0 }
      return this.deliver('text', async () => {
        const jobs = parts.map((part, index) => this.outbound.enqueue({
          id: `${id}:text:${index}`,
          lane: priority ? 'priority' : 'normal',
          gapBefore: index === 0 ? 0 : (gaps[index - 1] ?? 0),
          deadline,
          signal: combined,
          run: async () => {
            const started = Date.now()
            let attempts = 0
            try {
              for (;;) {
                attempts += 1
                // The bound covers this send only; the idle beat before it lives
                // in the queue and never counts against it.
                const attemptSignal = AbortSignal.any([combined, AbortSignal.timeout(TEXT_SEND_TIMEOUT_MS)])
                try {
                  await this.api.request(token, 'sendMessage', attempts > 1
                    ? { chat_id: ownerUserId, text: `${escapeTelegramHtml(part)}\n\n<i>${RETRY_MARK}</i>`, parse_mode: 'HTML' }
                    : { chat_id: ownerUserId, text: part }, attemptSignal)
                  stats.retries += attempts - 1
                  return
                } catch (error) {
                  if (attempts >= TEXT_SEND_ATTEMPTS || combined.aborted) throw error
                }
              }
            } finally {
              const elapsed = Date.now() - started
              stats.maxMs = Math.max(stats.maxMs, elapsed)
              if (elapsed >= SLOW_BUBBLE_MS) this.log('slow-bubble', { index, ms: elapsed, attempt: attempts })
            }
          },
        }))
        // One failed bubble stops the rest of its batch; bubbles already sent
        // stay sent, exactly like the old in-order loop.
        const tracked = jobs.map(job => job.catch(error => { batch.abort(); throw error }))
        for (const result of await Promise.allSettled(tracked)) {
          if (result.status === 'rejected') throw result.reason
        }
      }, () => ({ parts: parts.length, maxMs: stats.maxMs, retries: stats.retries }))
    }
    return {id,text,nativeVoice:true,supportsNativeVoice:supportsTelegramVoice,
      send: value => sendText(value),
      sendPriority: value => sendText(value, true),
      relayText: value => sendText(value),
      sendApproval: (value, approvalToken, cancellation) => this.deliver('approval', async () => {
        const combined = AbortSignal.any([signal, cancellation])
        const parts = splitTelegramText(value, 4096 - APPROVAL_STATUS_RESERVE)
        const last = parts.pop()
        if (!last) throw new Error('Telegram approval prompt is empty')
        for (const part of parts) {
          await this.api.request(token, 'sendMessage', { chat_id: ownerUserId, text: part }, combined)
        }
        const sent = record(await this.api.request(token, 'sendMessage', {
          chat_id: ownerUserId,
          text: last,
          reply_markup: { inline_keyboard: [[
            { text: '批准一次', callback_data: `dsh:approve:${approvalToken}` },
            { text: '拒绝', callback_data: `dsh:deny:${approvalToken}` },
          ]] },
        }, combined))
        const messageId = sent.message_id
        if (!Number.isSafeInteger(messageId)) return
        return async outcome => {
          const status = approvalStatus(outcome)
          await this.api.request(token, 'editMessageText', {
            chat_id: ownerUserId, message_id: messageId, text: `${last}\n\n${status}`,
            reply_markup: { inline_keyboard: [] },
          }, AbortSignal.any([signal, AbortSignal.timeout(3000)]))
        }
      }),
      sendImage: (media, cancellation) => {
        const combined = cancellation ? AbortSignal.any([signal,cancellation]) : signal
        return this.deliver('image', async () => {
          await this.outbound.enqueue({
            id: `${id}:image`, lane: 'normal', gapBefore: 0, signal: combined,
            run: () => this.mediaPhase('upload_photo', combined, undefined, () => this.api.photo(token,ownerUserId,media,combined)),
          })
        })
      },
      sendFile: (media, cancellation) => {
        const combined = cancellation ? AbortSignal.any([signal,cancellation]) : signal
        return this.deliver('file', async () => {
          await this.outbound.enqueue({
            id: `${id}:file`, lane: 'normal', gapBefore: 0, signal: combined,
            run: () => this.mediaPhase('upload_document', combined, undefined, () => this.api.file(token,ownerUserId,media,combined)),
          })
        })
      },
      sendVoice: (media, cancellation) => {
        // The announce and the upload are timed separately, so a stalled start
        // stays distinguishable from a stalled transfer.
        const timing: LogFields = {}
        const combined = cancellation ? AbortSignal.any([signal,cancellation]) : signal
        return this.deliver('voice', async () => {
          await this.outbound.enqueue({
            id: `${id}:voice`, lane: 'normal', gapBefore: 0, signal: combined,
            run: () => this.mediaPhase('upload_voice', combined, timing, () => this.api.voice(token,ownerUserId,media,combined)),
          })
        }, timing)
      },
      responding: async callback => {
        // The keeper owns the status line: a live upload beats typing, and the
        // heartbeat stops as soon as the turn stops.
        const release = this.statuses.hold('typing', signal, true)
        try { return await callback() } finally { release() }
      },
    }
  }
  private async admit(message: ChannelMessage, signal: AbortSignal) {
    // Handler admission may wait for a backend. Stop polling promptly on abort.
    signal.throwIfAborted()
    let onAbort!: () => void
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason)
      signal.addEventListener('abort', onAbort, { once: true })
    })
    try { await Promise.race([this.onMessage(message), aborted]) }
    finally { signal.removeEventListener('abort', onAbort) }
  }
  private async handleApprovalCallback(raw: unknown, signal: AbortSignal) {
    const { token, botId, ownerUserId } = this.credential
    const query = record(raw), sender = record(query.from), prompt = record(query.message)
    const chat = record(prompt.chat), author = record(prompt.from)
    if (sender.is_bot !== false || String(sender.id) !== ownerUserId || chat.type !== 'private'
      || String(chat.id) !== ownerUserId || author.is_bot !== true || String(author.id) !== botId
      || typeof query.id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(query.id)) return

    const match = typeof query.data === 'string' ? approvalCallback.exec(query.data) : null
    // Acknowledge transport receipt immediately. This grants nothing: the bridge
    // still persists admission before recording the actual approval decision.
    const acknowledgement = this.api.request(token, 'answerCallbackQuery', { callback_query_id: query.id },
      AbortSignal.any([signal, AbortSignal.timeout(3000)])).catch(() => {})
    if (match) {
      const message = this.message(`telegram-callback:${query.id}`, `/${match[1]} ${match[2]}`, signal)
      await this.admit(message, signal)
    }
    await acknowledgement
  }
  private async run(signal: AbortSignal) {
    let verified = false, failures = 0, outageStarted = 0, lastSuccess = 0, lastHeartbeat = 0
    while (!signal.aborted) {
      let retryReason: TelegramRetryReason = 'telegram-verify'
      try {
        if (!verified) {
          const me = record(await this.api.request(this.credential.token,'getMe',{},signal))
          if (String(me.id) !== this.credential.botId || me.is_bot !== true) throw new TelegramError(401)
          verified = true
        }
        retryReason = 'telegram-poll'
        const batch = await this.api.request(this.credential.token,'getUpdates',{
          offset:Number(this.store.state.channelCursor ?? 0),timeout:25,allowed_updates:['message', 'callback_query'],
        },signal)
        signal.throwIfAborted()
        if (!Array.isArray(batch)) throw new TelegramError(0)
        // A recovery entry carries the outage length and how many tries it took;
        // a single-update batch adds nothing on top of its inbound entry.
        const recoveredAttempts = failures, outageMs = outageStarted === 0 ? undefined : Date.now() - outageStarted
        failures = 0
        outageStarted = 0
        const at = Date.now(), idleMs = lastSuccess === 0 ? undefined : at - lastSuccess
        lastSuccess = at
        if (this.state.phase !== 'listening') {
          this.publish({phase:'listening',connectedAt:at})
          this.log('connected', { idleMs,
            ...(recoveredAttempts === 0 ? {} : { attempts: recoveredAttempts }),
            ...(outageMs === undefined ? {} : { outageMs }) })
          lastHeartbeat = at
        } else if (batch.length > 1) this.log('batch', {updates:batch.length})
        else if (batch.length === 0 && at - lastHeartbeat >= HEARTBEAT_MS) { this.log('heartbeat', {idleMs}); lastHeartbeat = at }
        for (const item of batch) {
          signal.throwIfAborted()
          retryReason = 'telegram-poll'
          const update = record(item)
          if (!Number.isSafeInteger(update.update_id) || Number(update.update_id) < 0) throw new TelegramError(0)
          const raw = record(update.message), from = record(raw.from), chat = record(raw.chat)
          if (update.callback_query !== undefined) {
            retryReason = 'telegram-admission'
            await this.handleApprovalCallback(update.callback_query, signal)
          } else if (chat.type === 'private' && from.is_bot === false && String(from.id) === this.credential.ownerUserId && String(chat.id) === this.credential.ownerUserId && Number.isSafeInteger(raw.message_id)) {
            retryReason = 'telegram-admission'
            const id = `telegram:${raw.message_id}`
            if (typeof raw.text === 'string' && raw.text.trim()) {
              await this.admit(this.message(id, raw.text, signal), signal)
            } else if (['photo','voice','audio','document','video','sticker','animation','video_note'].some(key=>key in raw) && !this.store.state.seen.includes(id)) {
              await this.message(id,'',signal).send('目前支持文字任务和文件回传；请将图片、语音或文件中的任务改为文字发送。')
              this.store.state.seen.push(id); this.store.state.seen = this.store.state.seen.slice(-1024)
            }
          }
          retryReason = 'telegram-checkpoint'
          this.store.state.channelCursor = String(Number(update.update_id)+1)
          await this.store.save()
        }
        await pause(signal,250)
      } catch (error) {
        if (signal.aborted) return
        const code = error instanceof TelegramError ? error.code : 0
        // 401/403 mean the credential itself is dead: reconnecting cannot help and
        // would only burn Telegram's rate limit. A 409 means another consumer still
        // holds the update queue (a half-closed long poll after a network blip),
        // which clears itself, so it backs off and keeps polling.
        if (code === 401 || code === 403) {
          const reason = code === 401 ? 'telegram-401' : 'telegram-403'
          this.publish({phase:'failed',error:{code:'runtime-failed',
            message:code === 401 ? 'Telegram 授权失败，Bot Token 可能已失效，请检查后重试。' : 'Telegram 拒绝访问，机器人可能已被停用或拉黑。',
            details:[reason]}})
          this.log('terminal', {code})
          return
        }
        if (code === 409) retryReason = 'telegram-conflict'
        const wait = Math.max(error instanceof TelegramError ? error.retryAfter : 0,Math.min(60_000,1000 * 2 ** Math.min(failures,6)))
        if (failures === 0) outageStarted = Date.now()
        this.publish({phase:'retrying',attempt:failures+1,retryAt:Date.now()+wait,retryReason})
        // One entry per outage: the first failure names the reason, the recovery
        // summary names how many attempts it took.
        if (failures === 0) this.log('retry', {code, waitMs:wait, reason:retryReason})
        failures++
        await pause(signal,wait)
      }
    }
  }
}

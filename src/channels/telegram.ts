import { readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { MediaPath, PendingImage, RouteState } from '../channels/state.js'
import type { RuntimeView, TelegramRetryReason } from '../types.js'
import type { ChannelAdapter, ChannelMessage } from './types.js'
import { TelegramApi, TelegramError, TELEGRAM_DOWNLOAD_LIMIT, supportsTelegramVoice } from './telegram-api.js'
import { ensureInbox, finalizeDownload, imageExtension, imageFileName, sha256File, INBOX_DIRNAME } from './telegram-inbox.js'
import { OutboundQueue } from './telegram-queue.js'
import { pause, record } from './weixin-api.js'
import { approvalStatus, APPROVAL_STATUS_RESERVE } from './approval.js'
import type { LogEvent, LogFields } from '../shared/file-log.js'
import { sanitizeDetail } from '../shared/log.js'
import { COUNTERPART } from '../shared/wording.js'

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
/** Three attempts: two recovery chances after the first failure. */
const TEXT_SEND_ATTEMPTS = 3
/** First retry waits a fixed beat; the last waits for the poller to see the link again. */
const TEXT_RETRY_FIRST_DELAY_MS = 2_000
const TEXT_RETRY_RECONNECT_WAIT_MS = 30_000
/** A media upload that dies on the link gets one more try after a short beat. */
const MEDIA_SEND_ATTEMPTS = 2
const MEDIA_RETRY_DELAY_MS = 2_000
/** One upload attempt's own bound: 38 of 39 historical successes finished inside 30s. */
const MEDIA_ATTEMPT_TIMEOUT_MS = 30_000
/** Only a bubble this slow earns an entry beyond the batch summary. */
const SLOW_BUBBLE_MS = 5_000
/** Appended to a bubble that only went out on a retry. */
const RETRY_MARK = '本条消息重试发出'

/**
 * Inbound image tuning. A download may outlive the polling loop, so the
 * adapter keeps the bytes, the queued texts and the notices in the route state.
 */
export interface TelegramImageOptions {
  /** Bound workspace where `inbox/` lives; without it images cannot be kept. */
  cwd: string
  /** Queue a model-facing note when a split image finally lands. */
  notifyModel?: (account: string, summary: string) => void
  softNoticeMs?: number
  splitMs?: number
  giveUpMs?: number
  /** Attempts in one download round before backing off. */
  attempts?: number
}

/** A photo that has not landed after this long gets one quiet "still working" note. */
const IMAGE_SOFT_NOTICE_MS = 12_000
/** Held texts are released even while the image keeps downloading after this long. */
const IMAGE_SPLIT_MS = 90_000
/** A download that never completes is abandoned after this long. */
const IMAGE_GIVE_UP_MS = 10 * 60_000
/** Attempts in one download round before backing off. */
const IMAGE_ATTEMPTS = 2
const IMAGE_RETRY_MS = 3_000
const IMAGE_RETRY_MAX_MS = 30_000
/** Newest images buffered for one chat; older entries are settled first. */
const MAX_PENDING_IMAGES = 8
/** Recent media message ids kept for naming quoted files; older ones fall back. */
const MAX_MEDIA_PATHS = 128
/** Quoted text is context, not the message itself: keep it short. */
const MAX_QUOTED_CHARS = 1000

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

/** One quoted message kept readable but short. */
function quotedExcerpt(text: string): string {
  const trimmed = text.trim()
  return trimmed.length > MAX_QUOTED_CHARS ? `${trimmed.slice(0, MAX_QUOTED_CHARS)}…` : trimmed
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
  /** Text retries parked until the poller reports the link listening again. */
  private readonly listeningWaiters = new Set<(ok: boolean) => void>()
  private imageWorker: Promise<void> | undefined
  private readonly imageTimers = new Map<string, { soft?: ReturnType<typeof setTimeout>; split?: ReturnType<typeof setTimeout> }>()
  /** Route-state writes from the poll loop and the image worker never interleave. */
  private saveChain: Promise<void> = Promise.resolve()
  constructor(private readonly credential: TelegramCredential,
    private readonly store: {state: RouteState; save(): Promise<void>},
    private readonly onMessage: (message: ChannelMessage) => Promise<void>,
    private readonly onState: (state: RuntimeView) => void,
    private readonly api = new TelegramApi(),
    private readonly log: LogEvent = () => {},
    private readonly images?: TelegramImageOptions) {
    // One status line and one outbound order per bot: a private DM is one place.
    this.statuses = new ChatActionKeeper((action, signal) =>
      this.api.request(credential.token,'sendChatAction',{chat_id:credential.ownerUserId,action},signal))
    this.outbound = new OutboundQueue(this.statuses, { pause })
  }
  private publish(state: RuntimeView) {
    this.state = state
    this.onState(state)
    // A text retry waiting for the link comes back as soon as the poller does.
    if (state.phase === 'listening' && this.listeningWaiters.size > 0) {
      for (const wake of [...this.listeningWaiters]) wake(true)
      this.listeningWaiters.clear()
    }
  }
  /** Wait, bounded, for the poller to report listening again. */
  private waitListening(signal: AbortSignal, timeoutMs: number): Promise<boolean> {
    if (this.state.phase === 'listening') return Promise.resolve(true)
    if (signal.aborted) return Promise.resolve(false)
    return new Promise<boolean>(resolve => {
      let done = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const waiter = {
        wake: (ok: boolean) => {
          if (done) return
          done = true
          if (timer !== undefined) clearTimeout(timer)
          signal.removeEventListener('abort', abort)
          this.listeningWaiters.delete(waiter.wake)
          resolve(ok)
        },
      }
      const abort = () => waiter.wake(false)
      timer = setTimeout(() => waiter.wake(false), timeoutMs)
      timer.unref?.()
      signal.addEventListener('abort', abort, { once: true })
      this.listeningWaiters.add(waiter.wake)
      // The poller may have reported listening before we registered.
      if (this.state.phase === 'listening') waiter.wake(true)
    })
  }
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
    // Pick up what the previous process left: a finished file gets admitted,
    // a partial one resumes from its `.part` bytes.
    this.resumeImages(controller.signal)
  }
  stop(): Promise<void> {
    if (this.stopping) return this.stopping
    this.log('stop')
    this.controller?.abort(); this.controller = undefined
    // Nothing queued survives a stop: pending image timers die with it, and an
    // in-flight download keeps its `.part` for the next start to resume.
    this.clearImageTimers()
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
  private async mediaPhase<Result>(action: string, signal: AbortSignal, timing: LogFields | undefined, run: (signal: AbortSignal) => Promise<Result>): Promise<Result> {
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
      let attempts = 0
      try {
        for (;;) {
          attempts += 1
          // Each attempt has its own bound, so one hung upload cannot eat the
          // whole delivery window (the batch window stays as a backstop).
          const attemptSignal = AbortSignal.any([signal, AbortSignal.timeout(MEDIA_ATTEMPT_TIMEOUT_MS)])
          try { return await run(attemptSignal) }
          catch (error) {
            if (attempts >= MEDIA_SEND_ATTEMPTS || signal.aborted) throw error
            // A link that dies mid-upload (or a stuck attempt) gets one more try.
            await pause(signal, MEDIA_RETRY_DELAY_MS)
            if (this.state.phase !== 'listening') await this.waitListening(signal, TEXT_RETRY_RECONNECT_WAIT_MS)
          }
        }
      } finally { if (timing) { timing.attempts = attempts; timing.uploadMs = Date.now() - started } }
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
                  // First retry: a short fixed beat. The last one: wait, bounded,
                  // until the poller sees the link listening again.
                  if (attempts === 1) await pause(combined, TEXT_RETRY_FIRST_DELAY_MS)
                  else if (this.state.phase !== 'listening') await this.waitListening(combined, TEXT_RETRY_RECONNECT_WAIT_MS)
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
            run: async () => {
              const sent = await this.mediaPhase('upload_photo', combined, undefined, attempt => this.api.photo(token,ownerUserId,media,attempt))
              this.rememberMediaPath(sent, media.relativePath)
            },
          })
        })
      },
      sendFile: (media, cancellation) => {
        const combined = cancellation ? AbortSignal.any([signal,cancellation]) : signal
        return this.deliver('file', async () => {
          await this.outbound.enqueue({
            id: `${id}:file`, lane: 'normal', gapBefore: 0, signal: combined,
            run: async () => {
              const sent = await this.mediaPhase('upload_document', combined, undefined, attempt => this.api.file(token,ownerUserId,media,attempt))
              this.rememberMediaPath(sent, media.relativePath)
            },
          })
        })
      },
      sendVoice: (media, cancellation) => {
        // The announce and the upload are timed separately, so a stalled start
        // stays distinguishable from a stalled transfer.
        const timing: LogFields = { bytes: media.bytes.byteLength }
        const combined = cancellation ? AbortSignal.any([signal,cancellation]) : signal
        return this.deliver('voice', async () => {
          await this.outbound.enqueue({
            id: `${id}:voice`, lane: 'normal', gapBefore: 0, signal: combined,
            run: async () => {
              const sent = await this.mediaPhase('upload_voice', combined, timing, attempt => this.api.voice(token,ownerUserId,media,attempt))
              this.rememberMediaPath(sent, media.relativePath)
            },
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
  /** Route-state writes are chained so the poll loop and the image worker never interleave. */
  private persist(): Promise<void> {
    const next = this.saveChain.then(() => this.store.save())
    this.saveChain = next.catch(() => {})
    return next
  }
  private markSeen(id: string): void {
    if (this.store.state.seen.includes(id)) return
    this.store.state.seen.push(id)
    this.store.state.seen = this.store.state.seen.slice(-1024)
  }
  private get pendingImages(): PendingImage[] {
    return this.store.state.pendingImages ??= []
  }
  private get mediaPaths(): MediaPath[] {
    return this.store.state.mediaPaths ??= []
  }
  /** Remember which workspace file one Telegram message carried. */
  private rememberMediaPath(messageId: number | undefined, path: string | undefined): void {
    if (messageId === undefined || path === undefined || path === '') return
    const list = this.mediaPaths
    const id = String(messageId)
    const existing = list.findIndex(entry => entry.messageId === id)
    if (existing >= 0) list.splice(existing, 1)
    list.push({ messageId: id, path })
    if (list.length > MAX_MEDIA_PATHS) list.splice(0, list.length - MAX_MEDIA_PATHS)
    void this.persist().catch(() => {})
  }
  /** Context for a message that replies to an earlier one, quoted or not. */
  private async quotedContext(raw: Record<string, unknown>): Promise<string> {
    const reply = record(raw.reply_to_message)
    if (Object.keys(reply).length === 0) return ''
    const from = record(reply.from)
    const date = typeof reply.date === 'number' ? new Date(reply.date * 1000) : undefined
    const stamp = date === undefined ? '之前' : `在 ${date.toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'})}`
    const lines = [`[${COUNTERPART}引用了${from.is_bot === true ? '你' : '自己'}${stamp}发的消息]`]
    const quote = record(raw.quote)
    const selected = typeof quote.text === 'string' ? quote.text : undefined
    const full = typeof reply.text === 'string' ? reply.text : typeof reply.caption === 'string' ? reply.caption : undefined
    const body = selected ?? full
    if (body !== undefined && body.trim() !== '') lines.push(quotedExcerpt(body))
    const media = await this.quotedMedia(reply)
    if (media !== undefined) lines.push(media)
    if (lines.length === 1) lines.push('（一条消息）')
    return lines.join('\n')
  }
  /** Name the workspace file behind a quoted image or voice, when known. */
  private async quotedMedia(reply: Record<string, unknown>): Promise<string | undefined> {
    const document = record(reply.document)
    const kind = Array.isArray(reply.photo) ? '图片'
      : Object.keys(record(reply.voice)).length > 0 ? '语音'
      : Object.keys(record(reply.video)).length > 0 || Object.keys(record(reply.video_note)).length > 0 ? '视频'
      : Object.keys(record(reply.sticker)).length > 0 ? '贴纸'
      : Object.keys(document).length > 0
        ? (typeof document.mime_type === 'string' && document.mime_type.toLowerCase().startsWith('image/') ? '图片' : '文件')
      : undefined
    if (kind === undefined) return undefined
    const messageId = typeof reply.message_id === 'number' ? reply.message_id : undefined
    if (messageId === undefined) return `（一条${kind}，本地没有保存）`
    const remembered = this.mediaPaths.find(entry => entry.messageId === String(messageId))?.path
    const path = remembered ?? (kind === '图片' ? await this.findInboundImage(messageId) : undefined)
    return path === undefined ? `（一条${kind}，本地没有保存）` : `（${kind}：${path}）`
  }
  /** Images downloaded before the map existed are still in the inbox. */
  private async findInboundImage(messageId: number): Promise<string | undefined> {
    if (this.images === undefined) return undefined
    try {
      const inbox = await ensureInbox(this.images.cwd)
      if (inbox === undefined) return undefined
      const name = (await readdir(inbox)).find(entry => entry.startsWith(`telegram-${messageId}.`))
      return name === undefined ? undefined : `${INBOX_DIRNAME}/${name}`
    } catch {
      return undefined
    }
  }
  /** The image ta's current lines belong to; a split image no longer holds text. */
  private heldImage(): PendingImage | undefined {
    for (let index = this.pendingImages.length - 1; index >= 0; index -= 1) {
      const pending = this.pendingImages[index]!
      if (pending.phase === 'downloading') return pending
    }
    return undefined
  }
  /**
   * Hold one text line while an image downloads. Returns true when the line was
   * buffered; commands always pass through so /cancel stays responsive.
   */
  private async holdText(id: string, text: string, signal: AbortSignal): Promise<boolean> {
    const command = text.trim()
    if (command.startsWith('/')) {
      if (command === '/cancel' || command === '/stop') await this.abandonImages()
      return false
    }
    const pending = this.heldImage()
    if (pending === undefined) return false
    if (!pending.supplements.some(entry => entry.messageId === id)) {
      pending.supplements.push({ messageId: id, text })
      await this.persist()
    }
    return true
  }
  /** Stop buffering and downloading; a command asked for it. */
  private async abandonImages(): Promise<void> {
    if (this.pendingImages.length === 0) return
    this.clearImageTimers()
    this.store.state.pendingImages = []
    await this.persist().catch(() => {})
  }
  /** The image in one update, at its largest size, or undefined for other media. */
  private inboundImage(raw: Record<string, unknown>): { fileId: string; extension?: string } | undefined {
    if (Array.isArray(raw.photo)) {
      let best: Record<string, unknown> | undefined
      let bestScore = -1
      for (const candidate of raw.photo) {
        const entry = record(candidate)
        if (typeof entry.file_id !== 'string' || entry.file_id === '') continue
        const score = typeof entry.file_size === 'number' && Number.isFinite(entry.file_size)
          ? entry.file_size
          : (Number(entry.width) || 0) * (Number(entry.height) || 0)
        if (score > bestScore) { best = entry; bestScore = score }
      }
      if (best !== undefined) return { fileId: best.file_id as string }
    }
    const document = record(raw.document)
    // An animation also carries `document`; it is not a still image.
    if (raw.animation === undefined && typeof document.file_id === 'string' && document.file_id !== ''
      && typeof document.mime_type === 'string' && document.mime_type.toLowerCase().startsWith('image/')) {
      const extension = imageExtension([typeof document.file_name === 'string' ? document.file_name : undefined, document.mime_type])
      return extension === undefined ? { fileId: document.file_id } : { fileId: document.file_id, extension }
    }
    return undefined
  }
  /** Queue one image; its download runs in the background while polling continues. */
  private async beginImage(id: string, messageId: number, image: { fileId: string; extension?: string }, raw: Record<string, unknown>, signal: AbortSignal): Promise<void> {
    // A replayed update must not queue the same image twice.
    if (this.pendingImages.some(entry => entry.messageId === String(messageId))) return
    if (this.images === undefined) {
      this.markSeen(id)
      await this.message(id,'',signal).send('这个渠道还没有配置工作区，图片暂时存不下来。')
      return
    }
    const quoted = await this.quotedContext(raw)
    const pending: PendingImage = {
      messageId: String(messageId),
      fileId: image.fileId,
      caption: [quoted, typeof raw.caption === 'string' ? raw.caption : '']
        .filter(part => part.trim() !== '').join('\n\n'),
      supplements: [],
      phase: 'downloading',
      splitInjected: false,
      startedAt: Date.now(),
      ...(image.extension === undefined ? {} : { extension: image.extension }),
    }
    this.markSeen(id)
    const list = this.pendingImages
    list.push(pending)
    if (list.length > MAX_PENDING_IMAGES) list.splice(0, list.length - MAX_PENDING_IMAGES)
    this.armImageTimers(signal)
    await this.persist()
    this.ensureImageWorker(signal)
  }
  private armImageTimers(signal: AbortSignal): void {
    const now = Date.now()
    for (const pending of this.pendingImages) {
      if (pending.phase !== 'downloading' || this.imageTimers.has(pending.messageId)) continue
      const softAt = pending.startedAt + (this.images?.softNoticeMs ?? IMAGE_SOFT_NOTICE_MS)
      const splitAt = pending.startedAt + (this.images?.splitMs ?? IMAGE_SPLIT_MS)
      const soft = setTimeout(() => { void this.sendSlowNotice(pending, signal) }, Math.max(0, softAt - now))
      const split = setTimeout(() => { void this.splitImage(pending, signal) }, Math.max(0, splitAt - now))
      soft.unref?.(); split.unref?.()
      this.imageTimers.set(pending.messageId, { soft, split })
    }
  }
  private clearImageTimer(messageId: string): void {
    const timers = this.imageTimers.get(messageId)
    if (timers === undefined) return
    if (timers.soft !== undefined) clearTimeout(timers.soft)
    if (timers.split !== undefined) clearTimeout(timers.split)
    this.imageTimers.delete(messageId)
  }
  private clearImageTimers(): void {
    for (const messageId of [...this.imageTimers.keys()]) this.clearImageTimer(messageId)
  }
  /** One quiet status line; best effort and never part of delivery accounting. */
  private async sendNotice(text: string, signal?: AbortSignal): Promise<void> {
    const base = signal ?? this.controller?.signal
    const timeout = AbortSignal.timeout(10_000)
    const combined = base === undefined ? timeout : AbortSignal.any([base, timeout])
    try {
      await this.api.request(this.credential.token, 'sendMessage', {
        chat_id: this.credential.ownerUserId, text: `<i>${escapeTelegramHtml(text)}</i>`, parse_mode: 'HTML',
      }, combined)
    } catch {
      // A notice is a courtesy; the download itself must not depend on it.
    }
  }
  private async sendSlowNotice(pending: PendingImage, signal: AbortSignal): Promise<void> {
    if (!this.pendingImages.includes(pending) || pending.phase !== 'downloading' || pending.softNoticeAt !== undefined) return
    pending.softNoticeAt = Date.now()
    await this.persist().catch(() => {})
    await this.sendNotice('图片收到啦，网有点慢，还在下载，稍等一会儿～', signal)
  }
  /** Caption and held lines in ta's own order, with an optional trailing hint. */
  private heldText(pending: PendingImage, hint?: string): string {
    return [pending.caption, ...pending.supplements.map(entry => entry.text), ...(hint === undefined ? [] : [hint])]
      .filter(line => line.trim() !== '').join('\n')
  }
  /**
   * Release the held text at the split deadline so ta is not left waiting on a
   * slow image. The download keeps going and announces the file when it lands.
   */
  private async splitImage(pending: PendingImage, signal: AbortSignal): Promise<void> {
    if (!this.pendingImages.includes(pending) || pending.phase !== 'downloading') return
    pending.phase = 'split'
    await this.persist().catch(() => {})
    pending.splitInjected = await this.injectHeldText(pending, '[图片还在下载（网络慢），先按文字处理；下好之后再告诉你]', signal)
    await this.persist().catch(() => {})
    await this.sendNotice('图片还在下载，我先把文字处理啦～', signal)
    this.clearImageTimer(pending.messageId)
  }
  private async injectHeldText(pending: PendingImage, hint: string | undefined, signal: AbortSignal): Promise<boolean> {
    const text = this.heldText(pending, hint)
    if (text === '') return true
    try {
      await this.admit(this.imageMessage(pending, text, false), signal)
      return true
    } catch (error) {
      if (!signal.aborted) this.log('inbound-media-admit-failed', { error: sanitizeDetail(error) })
      return false
    }
  }
  private ensureImageWorker(signal: AbortSignal): void {
    if (this.imageWorker !== undefined) return
    this.imageWorker = this.runImageQueue(signal).finally(() => {
      this.imageWorker = undefined
      // An image queued during the worker's last step still needs a worker; a
      // stop() leaves the queue for the next start, so only a live signal counts.
      const current = this.controller?.signal
      if (this.pendingImages.length > 0 && current !== undefined && !current.aborted) this.ensureImageWorker(current)
    })
    void this.imageWorker.catch(error => {
      if (!signal.aborted) this.log('inbound-media-failed', { error: sanitizeDetail(error) })
    })
  }
  private async runImageQueue(signal: AbortSignal): Promise<void> {
    for (;;) {
      signal.throwIfAborted()
      const pending = this.pendingImages[0]
      if (pending === undefined) return
      if (pending.phase === 'ready') { await this.admitReady(pending, signal); continue }
      if (pending.phase === 'failed') { await this.finishFailed(pending, signal); continue }
      await this.downloadImage(pending, signal)
    }
  }
  /** Admit the finished image together with caption and held lines: one event. */
  private async admitReady(pending: PendingImage, signal: AbortSignal): Promise<void> {
    try {
      await this.admit(this.imageMessage(pending, this.heldText(pending), true), signal)
    } catch (error) {
      if (signal.aborted) throw error
      this.log('inbound-media-admit-failed', { error: sanitizeDetail(error) })
    }
    this.removePending(pending)
    await this.persist().catch(() => {})
  }
  /** Release whatever text was held, then tell ta the image never arrived. */
  private async finishFailed(pending: PendingImage, signal: AbortSignal): Promise<void> {
    if (!pending.splitInjected) {
      pending.splitInjected = await this.injectHeldText(pending, '[图片没下载下来，先按文字处理；可以再发一次]', signal)
      await this.persist().catch(() => {})
    }
    await this.sendNotice('图片没下载下来，再发一次试试～', signal)
    this.removePending(pending)
    await this.persist().catch(() => {})
  }
  private async downloadImage(pending: PendingImage, signal: AbortSignal): Promise<void> {
    const options = this.images
    if (options === undefined) { await this.failImage(pending, 'workspace-missing'); return }
    const inbox = await ensureInbox(options.cwd)
    if (inbox === undefined) { await this.failImage(pending, 'inbox-unavailable'); return }
    const attempts = Math.max(1, options.attempts ?? IMAGE_ATTEMPTS)
    const giveUpAt = pending.startedAt + (options.giveUpMs ?? IMAGE_GIVE_UP_MS)
    let round = 0
    for (;;) {
      signal.throwIfAborted()
      for (let attempt = 1; attempt <= attempts; attempt += 1) {
        let part: string | undefined
        try {
          const started = Date.now()
          const file = await this.api.getFile(this.credential.token, pending.fileId, signal)
          if (file.fileSize !== undefined) pending.expectedBytes = file.fileSize
          if (pending.expectedBytes !== undefined && pending.expectedBytes > TELEGRAM_DOWNLOAD_LIMIT) {
            await this.failImage(pending, 'too-large')
            return
          }
          const extension = pending.extension ?? imageExtension([file.filePath]) ?? 'jpg'
          const name = imageFileName(pending.messageId, extension)
          const target = join(inbox, name)
          part = `${target}.part`
          const progress = await this.api.download(this.credential.token, file.filePath, part, signal)
          const expected = pending.expectedBytes ?? progress.total
          pending.receivedBytes = progress.size
          if (progress.size === 0 || (expected !== undefined && progress.size !== expected)) throw new TelegramError(0)
          // A cancelled image must not leave a fresh file behind.
          if (!this.pendingImages.includes(pending)) { await rm(part, { force: true }).catch(() => {}); return }
          const digest = await sha256File(part)
          await finalizeDownload(part, target)
          part = undefined
          if (!this.pendingImages.includes(pending)) return
          pending.path = `${INBOX_DIRNAME}/${name}`
          pending.digest = digest
          this.rememberMediaPath(Number(pending.messageId), pending.path)
          if (pending.phase === 'split') {
            await this.persist()
            this.log('inbound-media', { bytes: progress.size, ms: Date.now() - started, attempt, digest })
            await this.announceLateImage(pending, signal)
            this.removePending(pending)
            await this.persist()
            return
          }
          pending.phase = 'ready'
          await this.persist()
          this.log('inbound-media', { bytes: progress.size, ms: Date.now() - started, attempt, digest })
          return
        } catch (error) {
          if (signal.aborted) throw error
          const code = error instanceof TelegramError ? error.code : 0
          if (code === 413) { await this.failImage(pending, 'too-large'); return }
          if (code === 400 || code === 403 || code === 404) { await this.failImage(pending, `http-${code}`); return }
          // A 416 means the kept partial already covers the file, so restart it.
          if (code === 416 && part !== undefined) await rm(part, { force: true }).catch(() => {})
          this.log('inbound-media-retry', { code, attempt, round })
        }
      }
      const wait = Math.min(IMAGE_RETRY_MAX_MS, IMAGE_RETRY_MS * 2 ** round)
      if (Date.now() + wait >= giveUpAt) { await this.failImage(pending, 'timeout'); return }
      round += 1
      await pause(signal, wait)
    }
  }
  /** A split image finally landed: tell ta, and leave a note for the model. */
  private async announceLateImage(pending: PendingImage, signal: AbortSignal): Promise<void> {
    const time = new Date(pending.startedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
    await this.sendNotice(`${time} 发的那张图下好啦，现在能看了～`, signal)
    try {
      this.images?.notifyModel?.(
        `[通知] ${COUNTERPART}在 ${time} 发了一张图片，现在已经下载到 ${pending.path}；需要看内容时请调用 read_image。`,
        `图片已就绪：${pending.path}`,
      )
    } catch {
      // The model-side note is best effort; the file and the owner notice stand.
    }
  }
  private async failImage(pending: PendingImage, reason: string): Promise<void> {
    pending.phase = 'failed'
    pending.failure = reason
    this.clearImageTimer(pending.messageId)
    await this.persist().catch(() => {})
    this.log('inbound-media-failed', { reason })
  }
  private removePending(pending: PendingImage): void {
    const list = this.pendingImages
    const index = list.indexOf(pending)
    if (index >= 0) list.splice(index, 1)
    this.clearImageTimer(pending.messageId)
  }
  private imageMessage(pending: PendingImage, text: string, withAttachment: boolean): ChannelMessage {
    const signal = this.controller?.signal
    if (signal === undefined) throw new Error('Telegram is not connected')
    const message = this.message(`telegram:${pending.messageId}`, text, signal)
    return withAttachment && pending.path !== undefined
      ? { ...message, attachments: [{ kind: 'image', path: pending.path }] }
      : message
  }
  /** Pick up whatever the previous process left behind. */
  private resumeImages(signal: AbortSignal): void {
    if (this.pendingImages.length === 0) return
    void this.resumeSplitText(signal)
    this.armImageTimers(signal)
    this.ensureImageWorker(signal)
  }
  /** A split that died between phase and injection still owes ta its held text. */
  private async resumeSplitText(signal: AbortSignal): Promise<void> {
    for (const pending of [...this.pendingImages]) {
      if (pending.phase !== 'split' || pending.splitInjected) continue
      pending.splitInjected = await this.injectHeldText(pending, '[图片还在下载（网络慢），先按文字处理；下好之后再告诉你]', signal)
      await this.persist().catch(() => {})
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
              // A command must stay a command; a quoted reply gains its context.
              const quoted = raw.text.trim().startsWith('/') ? '' : await this.quotedContext(raw)
              const text = quoted === '' ? raw.text : `${quoted}\n\n${raw.text}`
              // Lines ta sends while a photo downloads describe that photo: hold
              // them so the model reads one message instead of two turns.
              if (!await this.holdText(id, text, signal)) await this.admit(this.message(id, text, signal), signal)
            } else if (!this.store.state.seen.includes(id)) {
              const image = this.inboundImage(raw)
              if (image !== undefined) await this.beginImage(id, Number(raw.message_id), image, raw, signal)
              else if (Array.isArray(raw.photo)) {
                await this.message(id,'',signal).send('这张图没拿到文件信息，再发一次试试。')
                this.markSeen(id)
              } else if (['photo','voice','audio','document','video','sticker','animation','video_note'].some(key=>key in raw)) {
                await this.message(id,'',signal).send('目前只支持文字和图片；语音、视频、贴纸等请改用文字或截图发送。')
                this.markSeen(id)
              }
            }
          }
          retryReason = 'telegram-checkpoint'
          this.store.state.channelCursor = String(Number(update.update_id)+1)
          await this.persist()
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

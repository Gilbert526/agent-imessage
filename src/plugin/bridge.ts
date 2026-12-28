import { randomUUID } from 'node:crypto'
import type { BindingCommands } from './commands.js'
import { ChannelInteractions } from './interactions.js'
import { bounded } from './delivery.js'
import { sanitizeDetail, silentLog, type ChannelLog } from '../shared/log.js'
import type { LogEvent } from '../shared/file-log.js'
import type { LegacySessionIdentity } from './identity.js'
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import type { ApprovalInteraction, InteractionHandlers } from './interaction-types.js'
import type { ChannelAttachment, ChannelMessage } from '../channels/types.js'
import type { MediaHandler, MediaInteraction, MediaDeliveryResult, StoredMediaReceipt } from './media-delivery.js'
import { deliveryNoticeText, type DeliveryRecord } from './chat-style.js'

export interface NativeResult { text: string; reason: string; suppressed?: boolean | undefined; alreadySent?: boolean | undefined }
export interface NativeSession {
  readonly id: string
  isLive?(): boolean
  /** Queue a delivery note the model reads before its next inbound message. */
  injectNotice?(account: string, summary: string): void
  submit(id: string, text: string, progress: () => void, interactions?: InteractionHandlers, media?: MediaHandler, stream?: (text:string)=>void, notice?: (text:string)=>Promise<void>, relay?: (text:string)=>Promise<void>, attachments?: readonly ChannelAttachment[]): { admitted: Promise<void>; result: Promise<NativeResult> }
  cancel(): void
  close(): Promise<void>
}
export interface NativePreferences {model?:{provider:string;model:string}|undefined;preset?:string|undefined}
export interface NativeHost {
  configure?(preferences:NativePreferences):void

  open(id?: string, signal?: AbortSignal): Promise<NativeSession>
  inspect(sessionId: string, inputId: string): Promise<NativeResult | undefined>
}
/** Receipts track delivery only. DSH remains the execution and inbox authority. */
export interface Receipt {
  id: string
  inputId: string
  sessionId: string
  delivery: 'pending' | 'sending' | 'sent' | 'uncertain'
  result?: NativeResult | undefined
  media?: StoredMediaReceipt[] | undefined
}
export interface BindingState {scopeKey?:string|undefined; preferences?:NativePreferences|undefined; sessionId?: string | undefined; receipts: Receipt[]; legacyIdentity?: LegacySessionIdentity | undefined }
export interface BindingStore {
  read(): BindingState
  write(value: BindingState): Promise<void>
}

/** Owner-facing label for one outbound media kind. */
const MEDIA_LABELS: Readonly<Record<string, string>> = { voice: '语音', image: '图片', file: '文件' }

/** Keep every unsettled receipt and the most recent settled ones; older ids are provider-deduped. */
const SENT_KEEP = 512
/** A whole text batch may outlive one slow bubble; each bubble has its own bound. */
const TEXT_DELIVERY_WINDOW_MS = 120_000
/** An approved upload may wait out one reconnect cycle before it is declared failed. */
const MEDIA_RECONNECT_WAIT_MS = 60_000
/** A media upload may outlive a text batch on a slow link (Telegram allows 50 MB per file). */
const MEDIA_DELIVERY_WINDOW_MS = 90_000
function prune(receipts: Receipt[]): Receipt[] {
  const sent = receipts.filter(receipt => receipt.delivery === 'sent')
  if (sent.length <= SENT_KEEP) return receipts
  const keep = new Set(sent.slice(-SENT_KEEP).map(receipt => receipt.id))
  return receipts.filter(receipt => receipt.delivery !== 'sent' || keep.has(receipt.id))
}

/** One verified channel binding. No session adoption, cross-chat switch, or prompt replay. */
export class ChannelBridge {
  private session: NativeSession | undefined
  private tail = Promise.resolve()
  private readonly work = new Set<Promise<void>>()
  private readonly receiving = new Set<string>()
  private readonly delivering = new Set<string>()
  private readonly executing = new Set<string>()
  private readonly bindingStop = new AbortController()
  private closed = false
  private generation = 0
  private connected = true
  private readonly interactions: ChannelInteractions
  private readonly connectionWaiters = new Set<(ok: boolean) => void>()
  /**
   * Delivery notes waiting for the next inbound message. A failed delivery is
   * only actionable once the model answers again, so notes are held here and
   * injected right before that reply rather than waking an idle Agent.
   */
  private readonly pendingDelivery: DeliveryRecord[] = []
  /** One-off notes (a late image became readable) for the next inbound message. */
  private readonly pendingNotes: Array<{ account: string; summary: string }> = []
  /** Older failures folded away by the buffer bound; reported as a count. */
  private droppedNotices = 0
  /** Bound on retained failures: a burst of failures is one story, not a log. */
  private static readonly MAX_NOTICES = 8
  constructor(private readonly host: NativeHost, private readonly store: BindingStore, private readonly commands?: BindingCommands, private readonly log: ChannelLog = silentLog, private readonly diagnose: LogEvent = () => {}, private readonly mediaReconnectWaitMs = MEDIA_RECONNECT_WAIT_MS) {
    this.interactions = new ChannelInteractions(() => this.connected && !this.closed, 120_000, diagnose)
  }
  setConnected(healthy: boolean): void {
    this.connected = healthy
    if (!healthy) this.interactions.cancel()
    else this.releaseWaiters(true)
  }
  private releaseWaiters(ok: boolean): void {
    for (const waiter of [...this.connectionWaiters]) waiter(ok)
    this.connectionWaiters.clear()
  }
  /** Wait, bounded, for the transport to come back; an approved upload may outlive a blip. */
  private waitForConnection(timeoutMs: number, signal: AbortSignal): Promise<boolean> {
    if (this.connected) return Promise.resolve(true)
    if (this.closed) return Promise.resolve(false)
    return new Promise<boolean>(resolve => {
      let done = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const waiter = {
        wake: (ok: boolean) => {
          if (done) return
          done = true
          if (timer !== undefined) clearTimeout(timer)
          signal.removeEventListener('abort', abort)
          this.connectionWaiters.delete(waiter.wake)
          resolve(ok)
        },
      }
      const abort = () => waiter.wake(false)
      timer = setTimeout(() => waiter.wake(false), timeoutMs)
      timer.unref?.()
      signal.addEventListener('abort', abort, { once: true })
      this.connectionWaiters.add(waiter.wake)
      // A reconnect may have won the race before we registered.
      if (this.connected) waiter.wake(true)
      else if (this.closed) waiter.wake(false)
    })
  }
  /** Name the exact scope failure instead of one generic scope error. */
  private mediaScopeReason(generation: number, session: NativeSession | undefined, request: MediaInteraction): string {
    if (this.closed) return 'Channel media not sent: the channel is closed.'
    if (generation !== this.generation) return 'Channel media not sent: this turn was cancelled.'
    if (session ? this.session !== session : this.store.read().sessionId !== request.sessionId) {
      return 'Channel media not sent: the turn already ended.'
    }
    if (!request.current()) return 'Channel media not sent: the approval is no longer active.'
    if (request.signal.aborted) return 'Channel media not sent: the request was cancelled.'
    if (!this.connected) return 'Channel media not sent: the channel did not reconnect in time.'
    return 'Channel media delivery scope is no longer active.'
  }
  async approveShared(scope: ApprovalInteraction, destination: () => Promise<ChannelMessage>, settled: Promise<ApprovalOutcome>): Promise<ApprovalOutcome> {
    if (!this.connected || this.closed || this.store.read().sessionId !== scope.sessionId) {
      // The desktop prompt still appears after this returns unavailable, so the
      // reason has to be recorded here or the channel silence looks identical.
      this.diagnose('approval-unavailable', { connected: this.connected, closed: this.closed,
        session: this.store.read().sessionId === scope.sessionId ? 'match' : 'mismatch' })
      return 'unavailable'
    }
    let message: ChannelMessage
    try { message = await destination() } catch (error) {
      this.diagnose('approval-unavailable', { reason: 'destination', error: sanitizeDetail(error) })
      throw error
    }
    return this.interactions.approval(scope, message, settled)
  }
  deliverExternal(id:string,sessionId:string,result:NativeResult,destination:(id:string)=>Promise<ChannelMessage>):Promise<void>{
    const work=(async()=>{
      let receipt:Receipt|undefined
      await this.serial(async()=>{
        if(this.closed||this.store.read().sessionId!==sessionId)return
        const previous=this.store.read().receipts.find(r=>r.id===id)
        if(previous){if(previous.delivery==='pending')receipt=previous;return}
        receipt={id,inputId:id,sessionId,delivery:'pending',result}
        await this.replace(receipt)
      })
      // Journal before acquiring an online transport. A pre-send failure stays pending.
      if(receipt&&this.connected&&!this.closed)await this.deliver(receipt,await destination(id))
    })()
    this.work.add(work)
    void work.finally(()=>this.work.delete(work)).catch(()=>{})
    return work
  }
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(fn)
    this.tail = next.then(() => { }, () => { })
    return next
  }
  /** Recovery never resubmits input or retries an ambiguous external send. */
  recover(delivery: (id: string) => Promise<ChannelMessage>): Promise<void> {
    if (this.closed) return Promise.resolve()
    const work = this.recoverPending(delivery)
    this.work.add(work)
    void work.finally(() => this.work.delete(work)).catch(() => { })
    return work
  }
  private async recoverPending(delivery: (id: string) => Promise<ChannelMessage>): Promise<void> {
    for (const {id} of this.store.read().receipts) {
      if (this.closed || !this.connected) return
      const pending=await this.serial(async()=>{
        if(this.closed)return
        let receipt=this.store.read().receipts.find(r=>r.id===id)
        if(!receipt||this.delivering.has(id)||this.executing.has(id))return
        if(receipt.media?.some(m=>m.delivery==='sending')){
          receipt={...receipt,media:receipt.media.map(m=>m.delivery==='sending'?{...m,delivery:'uncertain'}:m)}
          await this.replace(receipt)
        }
        if(receipt.delivery==='sending'){await this.replace({...receipt,delivery:'uncertain'});return}
        return receipt.delivery==='pending'?receipt:undefined
      })
      if(!pending)continue
      const result=pending.result??await this.host.inspect(pending.sessionId,pending.inputId)
        ??{text:'DSH 上次执行未确认结束；请检查会话后重新提交。未自动重跑。',reason:'interrupted'}
      const ready=await this.serial(async()=>{
        const receipt=this.store.read().receipts.find(r=>r.id===id)
        if(this.closed||!receipt||receipt.delivery!=='pending')return
        if(receipt.result)return receipt
        const ready={...receipt,result};await this.replace(ready);return ready
      })
      if(ready&&this.connected&&!this.closed)await this.deliver(ready,await delivery(id))
    }
  }
  /** Resolve after durable admission, keeping the channel free for /cancel. */
  async receive(message: ChannelMessage): Promise<void> {
    // An image-only message carries no text; the attachment is the message.
    if (this.closed || (!message.text.trim() && !message.attachments?.length) || this.receiving.has(message.id) || this.store.read().receipts.some(r => r.id === message.id)) return
    this.receiving.add(message.id)
    try {
      const command = message.text.trim()
      if (command === '/cancel' || command === '/stop') { this.generation++; this.interactions.cancel(); this.session?.cancel() }
      const generation = this.generation
      let reply: Receipt | undefined
      await this.serial(async () => {
        if (this.closed || this.store.read().receipts.some(r => r.id === message.id)) return
        const text = message.text.trim()
        if (/^\/(approve|deny|answer)(?:\s|$)/.test(text)) {
          let receipt:Receipt={id:message.id,inputId:randomUUID(),sessionId:this.store.read().sessionId ?? '',delivery:'pending',result:{text:'交互回复已接收。',reason:'command'}}
          await this.replace(receipt)
          let response:string,accepted=false
          try {response=this.interactions.reply(text);accepted=true} catch(error) {response=error instanceof Error?error.message:'交互回复无效。'}
          receipt={...receipt,result:{text:response,reason:'command'}}
          await this.replace(receipt)
          // Accept only after the broker consumed a valid one-time request.
          // A slow/failing QQ callback must not change the native decision.
          if(message.acknowledgeDecision)await bounded(message.acknowledgeDecision(accepted),2500,this.bindingStop.signal).catch(()=>{})
          reply=receipt;return
        }
        if (this.commands?.matches(text)) {
          const outcome = await this.commands.run(text, {
            sessionId:this.store.read().sessionId, preferences:this.store.read().preferences??{},
            reset:async()=>{await this.resetSession()},
            resume:async()=>{
              if(!this.session||this.session.isLive?.()===false){
                this.host.configure?.(this.store.read().preferences??{})
                this.session=await this.host.open(this.store.read().sessionId,this.bindingStop.signal)
              }
            },
          })
          const result=outcome.text
          if(outcome.preferences){await this.store.write({...this.store.read(),preferences:outcome.preferences});this.host.configure?.(outcome.preferences)}
          reply={id:message.id,inputId:randomUUID(),sessionId:this.store.read().sessionId??'',delivery:'pending',result:{text:result,reason:'command'}}
          await this.replace(reply);return
        }
        if (['/cancel', '/stop', '/status', '/help', '/reset', '/new'].includes(text)) {
          if (text === '/reset' || text === '/new') await this.resetSession()
          const result = text === '/status' ? `DSH 会话：${this.store.read().sessionId ?? '尚未创建'}`
            : text === '/help' ? '发送文字任务；/cancel 取消；/reset 换新会话（旧会话保留）；/status 查看会话。审批用 /approve 或 /deny；问答用 /answer，必须携带请求凭据。'
              : text === '/reset' || text === '/new' ? '已重置。下一条消息会开新会话；旧会话仍然保留在 DSH 里，随时能打开。'
                : '已请求 DSH 取消本渠道工作。'
          // Commands are deduplicated too; cancellation bypasses the execution queue.
          const receipt: Receipt = { id: message.id, inputId: randomUUID(), sessionId: this.store.read().sessionId ?? '', delivery: 'pending', result: { text: result, reason: 'command' } }
          await this.replace(receipt)
          if (text === '/cancel' || text === '/stop') this.session?.cancel()
          reply = receipt
          return
        }
        if (!this.session || this.session.isLive?.() === false) {
          await this.session?.close()
          this.host.configure?.(this.store.read().preferences??{})
          this.session = await this.host.open(this.store.read().sessionId, this.bindingStop.signal)
        }
        const state = this.store.read()
        await this.store.write({ ...state, sessionId: this.session.id })
        const receipt: Receipt = { id: message.id, inputId: randomUUID(), sessionId: this.session.id, delivery: 'pending' }
        await this.replace(receipt)
        const session = this.session
        this.flushNotices(session)
        let streamed=false, streamChain=Promise.resolve()
        const stream=message.progressText ? (text:string)=>{
          streamChain=streamChain.then(async()=>{
            if(this.closed||generation!==this.generation)return
            if(!streamed){await this.serial(async()=>{const current=this.store.read().receipts.find(r=>r.id===receipt.id);if(current?.delivery!=='pending')throw new Error('Delivery already claimed');await this.replace({...current,delivery:'sending'})});streamed=true}
            await message.progressText!(text)
          })
          void streamChain.catch(error => this.log('stream-failed', error))
        } : undefined
        const notice=message.commandChannel==='qqbot' ? async(text:string)=>{if(!this.closed&&generation===this.generation&&this.connected)await bounded(message.send(text),30000,this.bindingStop.signal)} : undefined
        const operation = generation !== this.generation || this.closed
          ? { admitted: Promise.resolve(), result: Promise.resolve({ text: '已取消。', reason: 'interrupted' }) }
          : session.submit(receipt.inputId, message.text, () => {}, {
            question:request => this.interactions.question({...request,current:()=>request.current() && generation===this.generation && this.session===session && !this.closed},message),
          }, request => this.sendMedia(receipt.id, session, generation, message, request), stream, notice,
            message.relayText ? text => message.relayText!(text) : undefined, message.attachments)
        this.executing.add(receipt.id)
        const job = this.execute(operation.result, receipt, message, async()=>{await streamChain;return streamed})
        this.work.add(job)
        void job.finally(() => {this.executing.delete(receipt.id);this.work.delete(job)}).catch(() => { })
        await operation.admitted
        if (generation !== this.generation || this.closed) session.cancel()
      })
      if (reply) await this.deliver(reply, message)
    } finally { this.receiving.delete(message.id) }
  }
  /**
   * Detach the binding from its DSH session so the next message opens a new
   * one. Only the pointer is cleared: the old session file, its history and the
   * receipt journal stay untouched, so it can still be opened from the desktop.
   */
  private async resetSession(): Promise<void> {
    this.generation++
    this.interactions.cancel()
    this.session?.cancel()
    await this.session?.close()
    this.session = undefined
    // Queued delivery notes describe the conversation being left behind; the
    // next message starts fresh and must not be told about a previous session.
    this.pendingDelivery.splice(0)
    this.pendingNotes.splice(0)
    this.droppedNotices = 0
    const { sessionId: _sessionId, ...state } = this.store.read()
    await this.store.write(state)
  }
  private async execute(resultPromise: Promise<NativeResult>, receipt: Receipt, message: ChannelMessage, streamed:()=>Promise<boolean> = async()=>false): Promise<void> {
    const result = await message.responding(() => resultPromise)
       .catch(error => { this.log('execution-interrupted', error); return { text: 'DSH 执行未确认完成；请检查会话。未自动重跑。', reason: 'interrupted' } })
    let started=false,failed=false
    try{started=await streamed()}catch(error){this.log('stream-start-failed',error);started=true;failed=true}
    const ready = { ...receipt, result, delivery:started?'sending' as const:'pending' as const }
    await this.serial(() => this.replace(ready))
    if(started){
      let delivery:'sent'|'uncertain'='uncertain'
      try{if(!failed&&!this.closed&&message.completeText){await bounded(message.completeText(result.text||`DSH 已结束：${result.reason}`),30000,this.bindingStop.signal);delivery='sent'}}catch(error){this.log('completion-failed',error)}
      await this.serial(()=>this.replace({...ready,delivery}))
    }else if (!this.closed) await this.deliver(ready, message)
  }
  async deliverExternalMedia(message:ChannelMessage,request:MediaInteraction):Promise<MediaDeliveryResult>{
    const id=`qq-present:${request.sessionId}:${request.callId}`
    await this.serial(async()=>{
      if(this.closed||this.store.read().sessionId!==request.sessionId||!request.current())throw new Error('External media owner mismatch')
      if(!this.store.read().receipts.some(r=>r.id===id))await this.replace({id,inputId:request.inputId,sessionId:request.sessionId,delivery:'sent'})
    })
    return this.sendMedia(id,undefined,this.generation,message,request)
  }
  private async sendMedia(receiptId: string, session: NativeSession|undefined, generation: number, message: ChannelMessage, request: MediaInteraction): Promise<MediaDeliveryResult> {
    const current = () => !this.closed && this.connected && generation === this.generation && (session?this.session===session:this.store.read().sessionId===request.sessionId) && request.current() && !request.signal.aborted
    if (!current()) {
      // Only a plain reconnect is worth waiting for; an ended turn or a revoked
      // approval is terminal right away.
      if (!this.connected && !this.closed && request.current() && !request.signal.aborted) {
        await this.waitForConnection(this.mediaReconnectWaitMs, request.signal)
      }
      if (!current()) throw new Error(this.mediaScopeReason(generation, session, request))
    }
    const mode = request.kind === 'voice' && (message.nativeVoice === false || message.supportsNativeVoice?.(request.media) === false) ? 'file' : request.kind
    const item: StoredMediaReceipt = { callId: request.callId, name: request.media.name, bytes: request.media.bytes.byteLength, mode, delivery: 'sending' }
    const prior = await this.serial(async () => {
      if (!current()) throw new Error('Channel media delivery scope is no longer active.')
      const receipt = this.store.read().receipts.find(r => r.id === receiptId)
      if (!receipt || receipt.inputId !== request.inputId || receipt.sessionId !== request.sessionId) throw new Error('Channel media owner mismatch.')
      const existing = receipt.media?.find(m => m.callId === request.callId)
      if (existing) return existing
      if ((receipt.media?.length ?? 0) >= 32) throw new Error('Media send limit reached for this input (32).')
      await this.replace({ ...receipt, media: [...(receipt.media ?? []), item] })
      return undefined
    })
    if (prior) return { name: prior.name, bytes: prior.bytes, mode: prior.mode, delivery: prior.delivery === 'sent' ? 'sent' : 'uncertain' }
    let delivery: 'sent' | 'uncertain' = 'uncertain'
    try {
      if (!current()) throw new Error('Channel media delivery cancelled.')
      const signal = AbortSignal.any([request.signal, this.bindingStop.signal, AbortSignal.timeout(MEDIA_DELIVERY_WINDOW_MS)])
      const send = mode === 'voice' ? message.sendVoice.bind(message)
        : mode === 'image' ? (message.sendImage ?? message.sendFile).bind(message) : message.sendFile.bind(message)
      await bounded(send(request.media, signal), MEDIA_DELIVERY_WINDOW_MS, signal)
      delivery = 'sent'
    } catch { /* Ambiguous provider errors are quarantined, never retried. */ }
    if (delivery === 'uncertain') this.rememberDelivery({ media: { kind: MEDIA_LABELS[request.kind] ?? request.kind, name: item.name } })
    await this.serial(async () => {
      const receipt = this.store.read().receipts.find(r => r.id === receiptId)
      if (!receipt) throw new Error('Channel media receipt missing.')
      await this.replace({ ...receipt, media: receipt.media!.map(m => m.callId === request.callId ? { ...m, delivery } : m) })
    })
    return { name: item.name, bytes: item.bytes, mode, delivery,
      ...(request.kind === 'voice' && mode === 'file' ? { reason: 'This channel or audio payload cannot use native voice; audio-file delivery was selected.' } : {}) }
  }
  private async replace(receipt: Receipt): Promise<void> {
    const state = this.store.read()
    const previous = state.receipts.find(r => r.id === receipt.id)
    const merged = { ...receipt, ...(receipt.media === undefined && previous?.media !== undefined ? { media: previous.media } : {}) }
    await this.store.write({ ...state, receipts: prune([...state.receipts.filter(r => r.id !== receipt.id), merged]) })
  }
  private async deliver(receipt: Receipt, message: ChannelMessage): Promise<void> {
    if (!receipt.result || this.closed || !this.connected || this.delivering.has(receipt.id)) return
    // Every segment of this turn already went out while it was running.
    if (receipt.result.alreadySent && !receipt.result.text.trim()) {
      await this.serial(() => this.replace({ ...receipt, delivery: 'sent' }))
      return
    }
    this.delivering.add(receipt.id)
    try {
      const claimed = await this.serial(async () => {
        const current = this.store.read().receipts.find(r => r.id === receipt.id)
        if (this.closed || !this.connected || current?.delivery !== 'pending') return false
        if (receipt.result?.suppressed) {
          await this.replace({ ...receipt, delivery: 'sent' }); return false
        }
        await this.replace({ ...receipt, delivery: 'sending' })
        return true
      })
      if (!claimed) return
      let delivery: Receipt['delivery'] = 'sent'
      // Command replies jump the outbound queue where the channel has one: a
      // /status answer must not wait behind a burst of chat bubbles.
      const text = receipt.result.text || `DSH 已结束：${receipt.result.reason}`
      const call = receipt.result.reason === 'command' && message.sendPriority
        ? message.sendPriority(text) : message.send(text)
      try { await bounded(call, TEXT_DELIVERY_WINDOW_MS, this.bindingStop.signal) }
      catch (error) { this.log('delivery-uncertain', error); delivery = 'uncertain' }
      // A crash or failed commit here leaves 'sending'; recovery quarantines it.
      await this.serial(() => this.replace({ ...receipt, delivery }))
      // An ambiguous delivery is never retried automatically. One short note
      // tells the owner it may not have arrived, so they can ask for a resend.
      if (delivery === 'uncertain' && !this.closed) await this.notifyUncertain(message, text)
    } finally { this.delivering.delete(receipt.id) }
  }
  /**
   * One quiet note after an ambiguous delivery; lost notes are dropped, not
   * retried. The same failure is queued for the model: the owner sees "maybe
   * not delivered", the model learns which reply, so it can own the gap
   * instead of asking which message the owner means.
   */
  private async notifyUncertain(message: ChannelMessage, text: string): Promise<void> {
    this.rememberDelivery({ text })
    try {
      await bounded(message.send('刚才那条可能没送到，要不要我再发一遍？'), 30_000, this.bindingStop.signal)
    } catch { /* the note is best effort too */ }
  }
  /** Keep one failure record, folding the oldest away past the bound. */
  private rememberDelivery(record: DeliveryRecord): void {
    this.pendingDelivery.push(record)
    if (this.pendingDelivery.length > ChannelBridge.MAX_NOTICES) {
      this.pendingDelivery.shift()
      this.droppedNotices += 1
    }
  }
  /**
   * Hand queued delivery notes to the model. Called right before an inbound
   * message is admitted, so the note is claimed ahead of the message it
   * explains (`next-step` is claimed before `next-turn`).
   */
  /**
   * Queue one note the model reads before its next inbound message. Used for
   * events that arrive between turns, such as a split image finally landing.
   */
  notice(account: string, summary: string = account): void {
    this.pendingNotes.push({ account, summary })
    if (this.pendingNotes.length > ChannelBridge.MAX_NOTICES) this.pendingNotes.shift()
  }
  private flushNotices(session: NativeSession): void {
    for (const note of this.pendingNotes.splice(0)) {
      try { session.injectNotice?.(note.account, note.summary) } catch { /* best effort */ }
    }
    if (this.pendingDelivery.length === 0) return
    const note = deliveryNoticeText(this.pendingDelivery.splice(0), this.droppedNotices)
    this.droppedNotices = 0
    if (note === undefined) return
    try { session.injectNotice?.(note.account, note.summary) } catch { /* best effort */ }
  }
  async drain(): Promise<void> { await this.tail; await Promise.all([...this.work]); await this.tail }
  async close(): Promise<void> {
    this.closed = true; this.generation++; this.interactions.cancel(); this.bindingStop.abort()
    // A pending reconnect wait must not outlive the binding.
    this.releaseWaiters(false)
    this.session?.cancel()
    await this.tail
    this.session?.cancel()
    await this.session?.close()
    // The manager bounds the complete teardown and retains ownership on failure.
    await this.drain()
  }
}

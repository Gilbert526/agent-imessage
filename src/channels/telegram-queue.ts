/** The status line the queue is allowed to keep alive between items. */
export interface QueueStatus {
  pulse(action: string, signal: AbortSignal): Promise<unknown>
  hold(action: string, signal: AbortSignal): () => void
}

export interface QueueItem {
  id: string
  /** Priority items (approval and command replies) jump ahead of normal ones. */
  lane: 'normal' | 'priority'
  /** Idle beat before this item starts; clamped by the batch deadline. */
  gapBefore: number
  /** Absolute instant after which this batch stops waiting between items. */
  deadline?: number
  signal: AbortSignal
  /** The actual provider call; the item owns its own result and judgement. */
  run: () => Promise<void>
}

interface PendingItem extends QueueItem {
  resolve: () => void
  reject: (error: unknown) => void
}

/**
 * One outbound line per bot: a strict FIFO that can be jumped by priority
 * items. The queue only schedules; each item decides what it sends and how a
 * failure is judged, so a receipt stays the single source of truth.
 */
export class OutboundQueue {
  private readonly items: PendingItem[] = []
  private readonly waiters: Array<() => void> = []
  private running = false
  constructor(private readonly status: QueueStatus,
    private readonly options: { pause: (signal: AbortSignal, ms: number) => Promise<void> }) {}
  /** Resolves after this item was sent; rejects when it was dropped or failed. */
  enqueue(item: QueueItem): Promise<void> {
    const deferred = Promise.withResolvers<void>()
    this.items.push({ ...item, resolve: deferred.resolve, reject: deferred.reject })
    this.schedule()
    return deferred.promise
  }
  /** Reject every item that has not started yet. */
  cancel(reason: Error): void {
    for (const item of this.items.splice(0)) item.reject(reason)
    this.wake()
  }
  /** Resolve once nothing is running or waiting. */
  async drain(): Promise<void> {
    while (this.running || this.items.length > 0) await new Promise<void>(resolve => this.waiters.push(resolve))
  }
  private schedule(): void {
    if (this.running || this.items.length === 0) return
    this.running = true
    void this.run().catch(() => {})
  }
  private async run(): Promise<void> {
    try {
      for (;;) {
        const item = this.take()
        if (!item) return
        try {
          if (item.signal.aborted) throw item.signal.reason ?? new Error('Delivery cancelled')
          const wait = this.waitBefore(item)
          if (wait > 0) {
            // A delivered message clears the client's status, so re-arm it and
            // wait for it to land before the pause: a status request still in
            // flight must never outlive the last bubble.
            await this.status.pulse('typing', item.signal)
            await this.options.pause(item.signal, wait)
          }
          if (item.signal.aborted) throw item.signal.reason ?? new Error('Delivery cancelled')
          // A single slow provider call still reads as "typing": the keeper
          // spends a beat only once the transfer outlives its first interval.
          const release = this.status.hold('typing', item.signal)
          try {
            await item.run()
            item.resolve()
          } finally { release() }
        } catch (error) {
          item.reject(error)
        }
      }
    } finally {
      this.running = false
      if (this.items.length > 0) this.schedule()
      else this.wake()
    }
  }
  private take(): PendingItem | undefined {
    const index = this.items.findIndex(item => item.lane === 'priority')
    return index < 0 ? this.items.shift() : this.items.splice(index, 1)[0]
  }
  private waitBefore(item: QueueItem): number {
    if (item.gapBefore <= 0) return 0
    if (item.deadline === undefined) return item.gapBefore
    return Math.min(item.gapBefore, Math.max(0, item.deadline - Date.now()))
  }
  private wake(): void {
    for (const resolve of this.waiters.splice(0)) resolve()
  }
}

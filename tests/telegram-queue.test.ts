import { expect, it } from 'vitest'
import { OutboundQueue, type QueueItem } from '../src/channels/telegram-queue.js'

function harness() {
  const order: string[] = []
  const calls: string[] = []
  const pulses: string[] = []
  const holds: string[] = []
  const waits: number[] = []
  const queue = new OutboundQueue({
    pulse: async action => { pulses.push(action); calls.push(`pulse:${action}`) },
    hold: action => { holds.push(action); return () => {} },
  }, {
    pause: async (_signal, ms) => { waits.push(ms); calls.push('pause') },
  })
  const item = (id: string, extra: Partial<QueueItem> = {}): QueueItem => ({
    id,
    lane: 'normal',
    gapBefore: 0,
    signal: new AbortController().signal,
    run: async () => { order.push(id); calls.push(`run:${id}`) },
    ...extra,
  })
  return { queue, order, calls, pulses, holds, waits, item }
}

it('sends items in order and settles each one', async () => {
  const h = harness()
  await Promise.all(['a', 'b', 'c'].map(id => h.queue.enqueue(h.item(id))))
  expect(h.order).toEqual(['a', 'b', 'c'])
})

it('lets a priority item jump the line without reordering the rest', async () => {
  const h = harness()
  h.queue.enqueue(h.item('a'))
  h.queue.enqueue(h.item('b'))
  h.queue.enqueue(h.item('urgent', { lane: 'priority' }))
  await h.queue.drain()
  expect(h.order).toEqual(['a', 'urgent', 'b'])
})

it('paces items with the idle beat and clamps it to the batch deadline', async () => {
  const h = harness()
  h.queue.enqueue(h.item('first'))
  h.queue.enqueue(h.item('second', { gapBefore: 800, deadline: Date.now() + 10_000 }))
  h.queue.enqueue(h.item('third', { gapBefore: 800, deadline: Date.now() - 1 }))
  await h.queue.drain()
  expect(h.waits).toEqual([800])
  expect(h.pulses).toEqual(['typing'])
  expect(h.order).toEqual(['first', 'second', 'third'])
})
it('lands the idle beat before the next bubble starts', async () => {
  const h = harness()
  h.queue.enqueue(h.item('a'))
  h.queue.enqueue(h.item('b', { gapBefore: 200 }))
  await h.queue.drain()
  expect(h.calls).toEqual(['run:a', 'pulse:typing', 'pause', 'run:b'])
})

it('keeps the queue moving after one item fails', async () => {
  const h = harness()
  const failure = h.queue.enqueue(h.item('boom', {
    run: async () => { h.order.push('boom'); throw new Error('send failed') },
  }))
  const next = h.queue.enqueue(h.item('after'))
  await expect(failure).rejects.toThrow('send failed')
  await next
  expect(h.order).toEqual(['boom', 'after'])
})

it('drops items whose signal was aborted before they start', async () => {
  const h = harness()
  const gate = Promise.withResolvers<void>()
  const first = h.queue.enqueue(h.item('first', { run: async () => { h.order.push('first'); await gate.promise } }))
  const controller = new AbortController()
  const dropped = h.queue.enqueue(h.item('dropped', { signal: controller.signal }))
  controller.abort(new Error('cancelled'))
  gate.resolve()
  await first
  await expect(dropped).rejects.toThrow('cancelled')
  expect(h.order).toEqual(['first'])
})

it('rejects everything still waiting when cancelled', async () => {
  const h = harness()
  const gate = Promise.withResolvers<void>()
  const first = h.queue.enqueue(h.item('first', { run: async () => { await gate.promise } }))
  const waiting = h.queue.enqueue(h.item('waiting'))
  const reason = new Error('stopped')
  h.queue.cancel(reason)
  gate.resolve()
  await first
  await expect(waiting).rejects.toBe(reason)
})

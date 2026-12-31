import { it, expect, vi } from 'vitest'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { createTestSession } from './session-fixture.js'
import { ChannelBridge, type BindingState } from '../src/plugin/bridge.js'
import { registerProactiveTurns } from '../src/plugin/proactive-turns.js'
import type { ChannelMessage } from '../src/channels/types.js'

const tick = () => new Promise(resolve => setTimeout(resolve, 25))

function fixture() {
  const session = createTestSession('channels-proactive-test')
  let state: BindingState = { sessionId: session.id, receipts: [] }
  let handler!: Function
  const send = vi.fn(async () => {})
  const destination = { id: 'scheduled', text: '', send, responding: async (f: any) => f(), sendFile: vi.fn(), sendVoice: vi.fn() } as unknown as ChannelMessage
  const adapter = { scheduledMessage: vi.fn(async (id: string) => ({ ...destination, id })) } as any
  const ctx = { on: vi.fn((_event: string, fn: Function) => { handler = fn; return () => {} }), sessions: { flush: vi.fn(async () => true) } } as any
  const bridge = new ChannelBridge({ open: vi.fn(), inspect: async () => undefined } as any, { read: () => state, write: async value => { state = value } })
  const release = registerProactiveTurns(ctx, { state: () => state, bridge, adapter, signal: new AbortController().signal, channelKind: 'telegram' })
  const appendTurn = (turn: number, kind: string, text: string) => {
    session.append('turn/start', { turn })
    session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'trigger' }], source: { kind } as any }), { surfaceOp: 'append' })
    session.append('assistant/message', { turn, message: { content: [{ type: 'text', text }] } } as any, { surfaceOp: 'append' })
  }
  const end = (turn: number) => handler(session, { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
  return { session, getState: () => state, send, adapter, bridge, ctx, release, appendTurn, end }
}

it.each(['schedule', 'speak-up', 'goal', 'session-auto-resume', 'future-proactive'])('relays a %s turn to the channel as the assistant\'s own words, once', async kind => {
  const f = fixture()
  f.appendTurn(1, kind, 'proactive reply')
  f.end(1)
  await vi.waitFor(() => expect(f.send).toHaveBeenCalledWith('proactive reply'))
  expect(f.adapter.scheduledMessage).toHaveBeenCalledWith('telegram-proactive:channels-proactive-test:1', '')
  expect(f.send).toHaveBeenCalledOnce()
  await vi.waitFor(() => expect(f.getState().receipts[0]).toMatchObject({ id: 'telegram-proactive:channels-proactive-test:1', delivery: 'sent' }))
  // A replayed turn/end must not send the same reply a second time.
  f.end(1)
  await tick()
  expect(f.send).toHaveBeenCalledOnce()
  await f.bridge.close()
})

it('does not mirror desktop prompts, GUI continue, or turns containing channel input', async () => {
  const f = fixture()
  f.appendTurn(1, 'user', 'desktop reply')
  f.end(1)
  f.appendTurn(2, 'retry', 'continue reply')
  f.end(2)
  f.appendTurn(3, 'schedule', 'mixed reply')
  f.session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'channel' }], source: { kind: 'user', via: 'dsh-channels' } as any }), { surfaceOp: 'append' })
  f.end(3)
  await tick()
  expect(f.adapter.scheduledMessage).not.toHaveBeenCalled()
  expect(f.send).not.toHaveBeenCalled()
  expect(f.getState().receipts).toEqual([])
  await f.bridge.close()
})

it('journals proactive media under the caller-supplied receipt id', async () => {
  let state: BindingState = { sessionId: 'channels-proactive-media', receipts: [] }
  const bridge = new ChannelBridge({ open: vi.fn(), inspect: async () => undefined } as any, { read: () => state, write: async value => { state = value } })
  const sendImage = vi.fn(async () => {})
  const message = { id: 'telegram-proactive-media:channels-proactive-media:call-1', text: '', send: vi.fn(), sendImage, sendFile: vi.fn(), sendVoice: vi.fn(), responding: async (f: any) => f() } as unknown as ChannelMessage
  const request = { sessionId: 'channels-proactive-media', inputId: 'proactive:call-1', turn: 3, signal: new AbortController().signal, current: () => true, callId: 'call-1', kind: 'image', media: { name: 'x.png', bytes: { byteLength: 4 } } } as any
  const result = await bridge.deliverExternalMedia(message, request, 'telegram-proactive-media:channels-proactive-media:call-1')
  expect(result).toMatchObject({ delivery: 'sent', name: 'x.png', mode: 'image' })
  expect(sendImage).toHaveBeenCalledOnce()
  expect(state.receipts.find(r => r.id === 'telegram-proactive-media:channels-proactive-media:call-1')).toMatchObject({ inputId: 'proactive:call-1', delivery: 'sent', media: [{ callId: 'call-1', delivery: 'sent' }] })
  await bridge.close()
})

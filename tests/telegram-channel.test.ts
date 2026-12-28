import { afterEach, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, readFile, rm, stat, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TelegramApi, TelegramError, supportsTelegramVoice } from '../src/channels/telegram-api.js'
import { TelegramAdapter, planLineGaps, splitTelegramLines, splitTelegramText, MAX_LINE_PARTS, type TelegramImageOptions } from '../src/channels/telegram.js'
import { sanitizeDetail } from '../src/shared/log.js'
import type { ChannelMessage } from '../src/channels/types.js'
import type { RouteState } from '../src/channels/state.js'
import { opusFixture } from './voice-fixture.js'

const credential = {token:'123:private-token',botId:'123',ownerUserId:'456'}
const channel = {id:'tg',kind:'telegram',botId:'123',ownerUserId:'456'}
const cleanup: Array<()=>Promise<unknown>> = []
afterEach(async()=>{for (const fn of cleanup.splice(0).reverse()) await fn(); vi.restoreAllMocks()})
const inbound = (id:number, extra = {}) => ({update_id:id,message:{message_id:id,from:{id:456,is_bot:false},chat:{id:456,type:'private'},text:'task',...extra}})
function setup(batch: unknown[], receive?: (m: ChannelMessage)=>Promise<void>) {
  const api = new TelegramApi(), messages: ChannelMessage[] = [], events: Array<[string, Record<string, unknown> | undefined]> = []
  const store = {state:{seen:[]} as RouteState,save:vi.fn(async()=>{})}
  let polled = false
  const request = vi.spyOn(api,'request').mockImplementation(async(_token,method,_body,signal)=>{
    if (method === 'getMe') return {id:123,is_bot:true}
    if (method !== 'getUpdates') return true
    if (!polled) { polled=true; return batch }
    return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}))
  })
  const adapter = new TelegramAdapter(credential,store,receive ?? (async m=>{messages.push(m)}),()=>{},api,
    (name,fields)=>events.push([name,fields]))
  cleanup.push(()=>adapter.stop())
  return {api,adapter,store,messages,request,events}
}
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r }); return { promise, resolve } }
async function tempImageDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(),'tg-inbox-'))
  cleanup.push(()=>rm(dir,{recursive:true,force:true}))
  return dir
}
const photoUpdate = (id:number, extra:Record<string,unknown> = {}) =>
  inbound(id,{text:undefined,photo:[{file_id:`file-${id}`,file_size:5,width:90,height:90}],...extra})
function setupImages(batch: unknown[], images: TelegramImageOptions, options: { receive?: (m: ChannelMessage)=>Promise<void>; filePath?: string } = {}) {
  const api = new TelegramApi(), messages: ChannelMessage[] = []
  const store = {state:{seen:[]} as RouteState,save:vi.fn(async()=>{})}
  let polled = false
  const request = vi.spyOn(api,'request').mockImplementation(async(_token,method,_body,signal)=>{
    if (method === 'getMe') return {id:123,is_bot:true}
    if (method !== 'getUpdates') return true
    if (!polled) { polled=true; return batch }
    return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}))
  })
  const getFile = vi.spyOn(api,'getFile').mockResolvedValue({filePath: options.filePath ?? 'photos/file_1.jpg', fileSize: 5})
  const download = vi.spyOn(api,'download').mockImplementation(async(_token,_path,target,_signal)=>{
    await writeFile(target,'image')
    return {size:5,total:5,restarted:false}
  })
  const adapter = new TelegramAdapter(credential,store,options.receive ?? (async m=>{messages.push(m)}),()=>{},api,()=>{},images)
  cleanup.push(()=>adapter.stop())
  return {api,adapter,store,messages,request,getFile,download}
}
it('accepts only owner private text, ignores edited updates, rejects attachment captions and persists offsets',async()=>{  const {adapter,store,messages,request,events} = setup([
    inbound(1,{from:{id:999,is_bot:false}}),inbound(2,{chat:{id:456,type:'group'}}),
    inbound(3,{from:{id:456,is_bot:true}}),inbound(4,{chat:{id:999,type:'private'}}),
    {update_id:5,edited_message:inbound(5).message},
    inbound(6,{text:undefined,photo:[],caption:'do not execute'}),inbound(7),
  ])
  await adapter.start(); await expect.poll(()=>store.state.channelCursor).toBe('8')
  expect(messages.map(m=>m.text)).toEqual(['task'])
  expect(store.state.seen).toContain('telegram:6')
  expect(request.mock.calls.filter(c=>c[1]==='sendMessage')).toHaveLength(1)
  await messages[0]!.send('hello')
  expect(request).toHaveBeenLastCalledWith(credential.token,'sendMessage',{chat_id:'456',text:'hello'},expect.any(AbortSignal))
  expect(events.some(([name,fields])=>name==='outbound'&&fields?.kind==='text'&&fields?.parts===1)).toBe(true)
  const scheduled = await adapter.scheduledMessage('schedule:test','job')
  expect(scheduled.id).toBe('schedule:test')
  await adapter.stop()
  await expect(adapter.scheduledMessage('no','no')).rejects.toThrow('not connected')
})
it('sends each non-empty line as its own chat message', async () => {
  vi.spyOn(Math,'random').mockReturnValue(0)
  const { adapter, messages, request } = setup([inbound(1)])
  await adapter.start(); await expect.poll(()=>messages.length).toBe(1)
  await messages[0]!.send('第一行\n\n  \n第二行\r\n第三行')
  const sent = request.mock.calls.filter(c=>c[1]==='sendMessage').map(c=>(c[2] as {text:string}).text)
  expect(sent).toEqual(['第一行','第二行','第三行'])
  // The gaps between bubbles keep the owner seeing "typing…" instead of silence.
  expect(request.mock.calls.filter(c=>c[1]==='sendChatAction')).toHaveLength(2)
})
it('keeps a wall of lines as one chunked reply instead of many bubbles', () => {
  const wall = Array.from({length: MAX_LINE_PARTS + 1},(_,i)=>`line ${i}`).join('\n')
  expect(splitTelegramLines(wall)).toEqual([wall])
})
it('falls back to the 4096-character chunker for one oversized line', () => {
  const parts = splitTelegramLines('x'.repeat(5000))
  expect(parts).toHaveLength(2)
  expect(parts.join('')).toBe('x'.repeat(5000))
})
it('relays a mid-turn segment through the same line splitter', async () => {
  vi.spyOn(Math,'random').mockReturnValue(0.5)
  const { adapter, messages, request } = setup([inbound(1)])
  await adapter.start(); await expect.poll(()=>messages.length).toBe(1)
  await messages[0]!.relayText!('我先去看看镜头\n马上回来')
  const sent = request.mock.calls.filter(c=>c[1]==='sendMessage').map(c=>(c[2] as {text:string}).text)
  expect(sent).toEqual(['我先去看看镜头','马上回来'])
})
it('paces lines at 600 chars/min under ten characters and 1800 above thirty', () => {
  vi.spyOn(Math,'random').mockReturnValue(0.5) // jitter factor is exactly 1.0
  const gap = (length: number) => planLineGaps(['head','x'.repeat(length)])[0]
  expect(gap(5)).toBe(500)
  expect(gap(10)).toBe(1000)
  expect(gap(20)).toBe(1000) // the shared second keeps the curve monotonic
  expect(gap(30)).toBe(1000)
  expect(gap(40)).toBe(1320)
  expect(gap(60)).toBe(1980)
})
it('normalizes an over-budget batch under the delivery window', () => {
  vi.spyOn(Math,'random').mockReturnValue(0.5)
  const gaps = planLineGaps(Array.from({length: 12},()=>'x'.repeat(200)))
  expect(gaps).toHaveLength(11)
  expect(gaps.reduce((sum,gap)=>sum+gap,0)).toBeLessThanOrEqual(18_000)
  expect(gaps.every(gap=>gap>=150)).toBe(true)
})
it('renders approval buttons and accepts callbacks only from the owner on the bot’s private message', async () => {  const token = 'a-12345678-abcd-4123-9123-123456789abc'
  const click = (update_id: number, fromId = 456, chatType = 'private', authorId = 123, data = `dsh:approve:${token}`) => ({
    update_id,
    callback_query: {
      id: String(update_id), data, from: { id: fromId, is_bot: false },
      message: { chat: { id: 456, type: chatType }, from: { id: authorId, is_bot: true } },
    },
  })
  const { adapter, store, messages, request } = setup([
    inbound(1), click(2, 999), click(3, 456, 'group'), click(4, 456, 'private', 999),
    click(5, 456, 'private', 123, '/approve forged'), click(6),
  ])
  await adapter.start()
  await expect.poll(() => store.state.channelCursor).toBe('7')
  expect(messages.map(({ id, text }) => [id, text])).toEqual([
    ['telegram:1', 'task'], ['telegram-callback:6', `/approve ${token}`],
  ])
  expect(request.mock.calls.filter(c => c[1] === 'answerCallbackQuery').map(c => c[2])).toEqual([
    { callback_query_id: '5' }, { callback_query_id: '6' },
  ])
  request.mockResolvedValueOnce({ message_id: 42 })
  const settle = await messages[0]!.sendApproval!('Approve this one action', token, new AbortController().signal)
  expect(request).toHaveBeenLastCalledWith(credential.token, 'sendMessage', {
    chat_id: '456', text: 'Approve this one action', reply_markup: { inline_keyboard: [[
      { text: '批准一次', callback_data: `dsh:approve:${token}` },
      { text: '拒绝', callback_data: `dsh:deny:${token}` },
    ]] },
  }, expect.any(AbortSignal))
  await settle?.('rejected')
  expect(request).toHaveBeenLastCalledWith(credential.token, 'editMessageText', {
    chat_id: '456', message_id: 42, text: 'Approve this one action\n\n已拒绝',
    reply_markup: { inline_keyboard: [] },
  }, expect.any(AbortSignal))
})

it('acknowledges a verified button before slow durable admission or confirmation', async () => {
  const admission=Promise.withResolvers<void>()
  const receive=vi.fn(()=>admission.promise)
  const {adapter,request,store}=setup([{update_id:1,callback_query:{id:'review',
    from:{id:456,is_bot:false},message:{chat:{id:456,type:'private'},from:{id:123,is_bot:true}},
    data:'dsh:approve:a-12345678-abcd-4123-9123-123456789abc',
  }}],receive)
  await adapter.start()
  await vi.waitFor(()=>expect(receive).toHaveBeenCalledOnce())
  expect(request.mock.calls.some(call=>call[1]==='answerCallbackQuery')).toBe(true)
  expect(store.state.channelCursor).toBeUndefined()
  admission.resolve()
  await expect.poll(()=>store.state.channelCursor).toBe('2')
})

it('keeps all approval context and reserves space for the expiry status', async () => {
  const {adapter,request}=setup([])
  await adapter.start();await expect.poll(()=>adapter.state.phase).toBe('listening')
  request.mockImplementation(async()=>({message_id:42}))
  const prompt=await adapter.approvalMessage(),context='x'.repeat(4096)
  const close=await prompt.sendApproval!(context,'a-12345678-abcd-4123-9123-123456789abc',new AbortController().signal)
  expect(request.mock.calls.filter(c=>c[1]==='sendMessage').map(c=>(c[2] as any).text).join('')).toBe(context)
  await close?.('expired')
  const update=request.mock.calls.at(-1)![2] as any
  expect(update.text).toContain('渠道审批已过期')
  expect(update.text.length).toBeLessThanOrEqual(4096)
  expect(update.reply_markup.inline_keyboard).toEqual([])
})

it('routes image, file and native voice sends for inbound and proactive owner messages',async()=>{
  const {api,adapter,messages,request,events}=setup([inbound(1)])
  const photo=vi.spyOn(api,'photo').mockResolvedValue(undefined),file=vi.spyOn(api,'file').mockResolvedValue(undefined),voice=vi.spyOn(api,'voice').mockResolvedValue(undefined)
  await adapter.start();await expect.poll(()=>messages.length).toBe(1)
  const media={bytes:Buffer.from('image'),name:'result.png',mimeType:'image/png'}
  for (const message of [messages[0]!,await adapter.scheduledMessage('schedule:image','job')]) {
    expect(message.nativeVoice).toBe(true)
    expect(message.supportsNativeVoice!(media)).toBe(false)
    const cancellation=new AbortController()
    await message.sendImage!(media,cancellation.signal)
    expect(photo).toHaveBeenLastCalledWith(credential.token,credential.ownerUserId,media,expect.any(AbortSignal))
    const signal=photo.mock.calls.at(-1)![3]
    cancellation.abort();expect(signal.aborted).toBe(true)
    await message.sendFile(media)
    const audio={bytes:opusFixture(),name:'voice.ogg',mimeType:'audio/ogg'}
    expect(message.supportsNativeVoice!(audio)).toBe(true)
    const voiceCancellation=new AbortController()
    await message.sendVoice(audio,voiceCancellation.signal)
    expect(voice).toHaveBeenLastCalledWith(credential.token,credential.ownerUserId,audio,expect.any(AbortSignal))
    voiceCancellation.abort();expect(voice.mock.calls.at(-1)![3].aborted).toBe(true)
  }
  expect(photo).toHaveBeenCalledTimes(2);expect(file).toHaveBeenCalledTimes(2);expect(voice).toHaveBeenCalledTimes(2)
  // The upload itself has no progress UI, so the voice send announces itself first.
  expect(request.mock.calls.filter(c=>c[1]==='sendChatAction'&&(c[2] as {action:string}).action==='upload_voice')).toHaveLength(2)
  expect(request.mock.calls.filter(c=>c[1]==='sendChatAction'&&(c[2] as {action:string}).action==='upload_photo')).toHaveLength(2)
  expect(request.mock.calls.filter(c=>c[1]==='sendChatAction'&&(c[2] as {action:string}).action==='upload_document')).toHaveLength(2)
  // Both halves of a voice delivery are timed separately, so a slow announce
  // is distinguishable from a slow upload.
  const voiceEntries = events.filter(([name,fields])=>name==='outbound'&&fields?.kind==='voice')
  expect(voiceEntries).toHaveLength(2)
  for (const [, fields] of voiceEntries) {
    expect(typeof fields?.actionMs).toBe('number')
    expect(typeof fields?.uploadMs).toBe('number')
  }
})
it('accepts only compatible Telegram voice formats, not renamed WAV or Vorbis',()=>{
  const mp3={bytes:Buffer.from([0xff,0xfb,0x90,0x00,0x00]),name:'voice.mp3',mimeType:'audio/mpeg'}
  const m4aBytes=Buffer.alloc(24);m4aBytes.writeUInt32BE(24);m4aBytes.write('ftypM4A ',4);m4aBytes.write('isomM4A ',16)
  const m4a={bytes:m4aBytes,name:'voice.m4a',mimeType:'audio/mp4'}
  const ogg={bytes:opusFixture(),name:'voice.ogg',mimeType:'audio/ogg'}
  for (const media of [mp3,m4a,ogg]) expect(supportsTelegramVoice(media)).toBe(true)
  for (const media of [{...mp3,name:'voice.wav'},{...mp3,bytes:Buffer.from('RIFF WAVE')},{...m4a,bytes:Buffer.from('not m4a')},{...ogg,bytes:Buffer.from('OggS Vorbis')},{...ogg,bytes:ogg.bytes.subarray(0,-1)}]) expect(supportsTelegramVoice(media)).toBe(false)
})
it('uploads voice multipart once, rejects incompatible audio and honors cancellation',async()=>{
  const fetcher=vi.fn(async()=>Response.json({ok:true,result:true})),api=new TelegramApi(fetcher as typeof fetch)
  const controller=new AbortController(),media={bytes:opusFixture(),name:'voice.ogg',mimeType:'audio/ogg'}
  await api.voice(credential.token,'456',media,controller.signal)
  const [url,options]=fetcher.mock.calls[0] as unknown as [string,RequestInit],body=options.body as FormData
  expect(url).toBe(`https://api.telegram.org/bot${credential.token}/sendVoice`)
  expect(body.get('chat_id')).toBe('456');expect(body.get('voice')).toMatchObject({name:'voice.ogg',type:'audio/ogg'})
  expect(Buffer.from(await (body.get('voice') as Blob).arrayBuffer())).toEqual(media.bytes)
  await expect(api.voice(credential.token,'456',{...media,name:'voice.wav',mimeType:'audio/wav'},controller.signal)).rejects.toThrow('file delivery')
  fetcher.mockRejectedValueOnce(new Error('private token ambiguous send'))
  await expect(api.voice(credential.token,'456',media,controller.signal)).rejects.toThrow('Telegram request failed')
  expect(fetcher).toHaveBeenCalledTimes(2)
  controller.abort()
  await expect(api.voice(credential.token,'456',media,controller.signal)).rejects.toThrow()
  expect(fetcher).toHaveBeenCalledTimes(2)
})
it('preserves emoji and text while respecting UTF-16 message limits',()=>{
  const value='x'.repeat(4095)+'👨‍👩‍👧‍👦'+'y'.repeat(5000)
  const parts=splitTelegramText(value)
  expect(parts.join('')).toBe(value);expect(parts.every(p=>p.length<=4096)).toBe(true)
})
it('stops promptly during pending backend admission',async()=>{
  let release!:()=>void
  const receive=vi.fn(()=>new Promise<void>(r=>{release=r}))
  const {adapter}=setup([inbound(1)],receive)
  await adapter.start();await expect.poll(()=>receive.mock.calls.length).toBe(1)
  await adapter.stop();expect(adapter.state.phase).toBe('stopped');release()
})
it('distinguishes a DSH admission failure from Telegram polling without exposing the error', async () => {
  const receive = vi.fn(async () => { throw new Error(credential.token) })
  const { adapter, store } = setup([inbound(1)], receive)
  await adapter.start()
  await expect.poll(() => adapter.state.phase).toBe('retrying')
  expect(adapter.state).toMatchObject({ retryReason: 'telegram-admission' })
  expect(JSON.stringify(adapter.state)).not.toContain(credential.token)
  expect(store.state.channelCursor).toBeUndefined()
})

it.each([401,403])('surfaces terminal Telegram error %s without token leakage',async code=>{
  const {adapter,request}=setup([])
  request.mockRejectedValue(new TelegramError(code))
  await adapter.start();await expect.poll(()=>adapter.state.phase).toBe('failed')
  expect(adapter.state).toMatchObject({ phase: 'failed', error: { details: [`telegram-${code}`] } })
  expect(JSON.stringify(adapter.state)).not.toContain(credential.token)
})
it('keeps announcing the upload while a slow voice note is streaming', async () => {
  const { adapter, messages, request, api } = setup([inbound(1)])
  await adapter.start(); await expect.poll(()=>messages.length).toBe(1)
  vi.spyOn(api,'voice').mockImplementation(async () => { await new Promise(resolve => setTimeout(resolve, 4500)) })
  const audio = { bytes: opusFixture(), name: 'voice.ogg', mimeType: 'audio/ogg' }
  await messages[0]!.sendVoice(audio, new AbortController().signal)
  const announces = request.mock.calls.filter(c=>c[1]==='sendChatAction'&&(c[2] as {action:string}).action==='upload_voice')
  expect(announces.length).toBeGreaterThanOrEqual(2)
})
it('retries a media upload once after a short beat', async () => {
  const { adapter, messages, api, events } = setup([inbound(1)])
  await adapter.start(); await expect.poll(()=>messages.length).toBe(1)
  let uploads = 0
  vi.spyOn(api,'voice').mockImplementation(async () => { uploads += 1; if (uploads === 1) throw new TelegramError(0) })
  const audio = { bytes: opusFixture(), name: 'voice.ogg', mimeType: 'audio/ogg' }
  await messages[0]!.sendVoice(audio, new AbortController().signal)
  expect(uploads).toBe(2)
  const entries = events.filter(([name, fields])=>name==='outbound' && fields?.kind==='voice')
  expect(entries.at(-1)![1]).toMatchObject({ attempts: 2 })
}, 10_000)
it('gives up on a media upload after two failed attempts', async () => {
  const { adapter, messages, api } = setup([inbound(1)])
  await adapter.start(); await expect.poll(()=>messages.length).toBe(1)
  let uploads = 0
  vi.spyOn(api,'voice').mockImplementation(async () => { uploads += 1; throw new TelegramError(0) })
  const audio = { bytes: opusFixture(), name: 'voice.ogg', mimeType: 'audio/ogg' }
  await expect(messages[0]!.sendVoice(audio, new AbortController().signal)).rejects.toThrow('Telegram request failed')
  expect(uploads).toBe(2)
}, 10_000)
it('keeps the typing status alive while one bubble is still sending', async () => {
  const { adapter, messages, request } = setup([inbound(1)])
  await adapter.start(); await expect.poll(()=>messages.length).toBe(1)
  const original = request.getMockImplementation()!
  request.mockImplementation(async (token, method, body, signal) => {
    if (method === 'sendMessage') { await new Promise(resolve => setTimeout(resolve, 4500)); return true }
    return original(token, method, body, signal)
  })
  await messages[0]!.send('slow bubble')
  const typing = request.mock.calls.filter(c=>c[1]==='sendChatAction'&&(c[2] as {action:string}).action==='typing')
  expect(typing.length).toBeGreaterThanOrEqual(1)
}, 10_000)
it('ignores a failing status heartbeat while the text still arrives', async () => {
  const { adapter, messages, request, events } = setup([inbound(1)])
  await adapter.start(); await expect.poll(()=>messages.length).toBe(1)
  const original = request.getMockImplementation()!
  request.mockImplementation(async (token, method, body, signal) => {
    if (method === 'sendChatAction') throw new Error('status failed')
    return original(token, method, body, signal)
  })
  await messages[0]!.send('hello')
  expect(events.some(([name,fields]) => name==='outbound' && fields?.kind==='text')).toBe(true)
})
it('treats a 409 poll conflict as recoverable and reconnects instead of dying', async () => {
  const { adapter, request, events } = setup([])
  let polls = 0
  request.mockImplementation(async (_token, method, _body, signal) => {
    if (method === 'getMe') return { id: 123, is_bot: true }
    if (method !== 'getUpdates') return true
    polls += 1
    if (polls === 1) throw new TelegramError(409)
    if (polls === 2) return []
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
  })
  await adapter.start()
  await expect.poll(() => adapter.state.phase).toBe('retrying')
  expect(adapter.state).toMatchObject({ phase: 'retrying', retryReason: 'telegram-conflict' })
  await expect.poll(() => adapter.state.phase, { timeout: 8000 }).toBe('listening')
  expect(events.some(([name, fields]) => name === 'retry' && fields?.code === 409)).toBe(true)
  expect(events.some(([name]) => name === 'connected')).toBe(true)
  expect(JSON.stringify(events)).not.toContain(credential.token)
})
it('summarises one outage instead of logging every retry', async () => {
  const { adapter, request, events } = setup([])
  let polls = 0
  request.mockImplementation(async (_token, method, _body, signal) => {
    if (method === 'getMe') return { id: 123, is_bot: true }
    if (method !== 'getUpdates') return true
    polls += 1
    if (polls <= 2) throw new TelegramError(0)
    if (polls === 3) return []
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
  })
  await adapter.start()
  await expect.poll(() => adapter.state.phase, { timeout: 8000 }).toBe('listening')
  expect(events.filter(([name]) => name === 'retry')).toHaveLength(1)
  const connected = events.filter(([name]) => name === 'connected')
  expect(connected.at(-1)![1]).toMatchObject({ attempts: 2 })
  expect(typeof connected.at(-1)![1]?.outageMs).toBe('number')
  await adapter.stop()
}, 15_000)
it('does not log a batch entry for a single update', async () => {
  const { adapter, store, events } = setup([inbound(1)])
  await adapter.start()
  await expect.poll(() => store.state.channelCursor).toBe('2')
  expect(events.some(([name]) => name === 'batch')).toBe(false)
  await adapter.stop()
})
it('can start again after a terminal error cleared the consumer', async () => {
  const { adapter, request } = setup([])
  let attempts = 0
  request.mockImplementation(async (_token, method) => {
    if (method === 'getMe') return { id: 123, is_bot: true }
    if (method === 'getUpdates') { attempts += 1; throw new TelegramError(401) }
    return true
  })
  await adapter.start(); await expect.poll(() => adapter.state.phase).toBe('failed')
  let resumed = 0
  request.mockImplementation(async (_token, method, _body, signal) => {
    if (method === 'getMe') return { id: 123, is_bot: true }
    if (method === 'getUpdates') {
      if (resumed++ === 0) return []
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    }
    return true
  })
  await adapter.start()
  await expect.poll(() => adapter.state.phase).toBe('listening')
  expect(attempts).toBe(1)
})
it('never retries ambiguous photo delivery and does not fetch for cancelled media sends',async()=>{
  const fetcher=vi.fn(async()=>{throw new Error(credential.token)})
  const api=new TelegramApi(fetcher as typeof fetch),controller=new AbortController()
  const media={bytes:Buffer.from('image'),name:'result.png',mimeType:'image/png'}
  await expect(api.photo(credential.token,'456',media,controller.signal)).rejects.toThrow('Telegram request failed')
  expect(fetcher).toHaveBeenCalledTimes(1)
  controller.abort()
  await expect(api.photo(credential.token,'456',media,controller.signal)).rejects.toThrow()
  await expect(api.file(credential.token,'456',media,controller.signal)).rejects.toThrow()
  expect(fetcher).toHaveBeenCalledTimes(1)
})
it('uses JSON and multipart with a fixed origin, sanitized errors and retry-after',async()=>{
  const fetcher=vi.fn(async()=>Response.json({ok:true,result:true}))
  const api=new TelegramApi(fetcher as typeof fetch),signal=new AbortController().signal
  await api.request(credential.token,'sendMessage',{chat_id:'456',text:'hi'},signal)
  expect(fetcher.mock.calls[0]).toMatchObject([`https://api.telegram.org/bot${credential.token}/sendMessage`,{redirect:'error',method:'POST'}])
  await api.file(credential.token,'456',{bytes:Buffer.from('hello'),name:'test.txt',mimeType:'text/plain'},signal)
  const body=(fetcher.mock.calls[1] as unknown as [string,RequestInit])[1].body as FormData
  expect(body.get('chat_id')).toBe('456');expect(await (body.get('document') as Blob).text()).toBe('hello')
  await api.photo(credential.token,'456',{bytes:Buffer.from('image'),name:'result.png',mimeType:'image/png'},signal)
  const photoCall=fetcher.mock.calls[2] as unknown as [string,RequestInit],photo=photoCall[1].body as FormData
  expect(photoCall[0]).toBe(`https://api.telegram.org/bot${credential.token}/sendPhoto`)
  expect(photoCall[1]).toMatchObject({method:'POST',redirect:'error'})
  expect(photoCall[1].headers).toBeUndefined()
  expect(photo.get('chat_id')).toBe('456');expect(photo.get('document')).toBeNull()
  expect(photo.get('photo')).toMatchObject({name:'result.png',type:'image/png'})
  expect(await (photo.get('photo') as Blob).text()).toBe('image')
  fetcher.mockImplementation(async()=>Response.json({ok:false,error_code:429,description:credential.token,parameters:{retry_after:3}}))
  await expect(api.request(credential.token,'getUpdates',{},signal)).rejects.toMatchObject({code:429,retryAfter:3000,message:'Telegram request failed'})
  fetcher.mockRejectedValue(new Error(credential.token))
  await expect(api.request(credential.token,'getMe',{},signal)).rejects.toThrow('Telegram request failed')
})
it('keeps the underlying transport code on an ambiguous network failure', async () => {
  const fetcher = vi.fn(async () => {
    const failure = new TypeError('fetch failed')
    Object.assign(failure, { cause: { code: 'UND_ERR_SOCKET' } })
    throw failure
  })
  const api = new TelegramApi(fetcher as typeof fetch)
  const failure = await api.request(credential.token, 'getMe', {}, new AbortController().signal).catch(error => error)
  expect(failure).toMatchObject({ code: 0, transportCode: 'UND_ERR_SOCKET' })
  expect(sanitizeDetail(failure)).toBe('TelegramError[0](UND_ERR_SOCKET)')
})
it('retries one failed bubble once and marks it as a retry', async () => {
  const { adapter, messages, request } = setup([inbound(1)])
  await adapter.start(); await expect.poll(()=>messages.length).toBe(1)
  const original = request.getMockImplementation()!
  let sends = 0
  request.mockImplementation(async (token, method, body, signal) => {
    if (method === 'sendMessage') { sends += 1; if (sends === 1) throw new Error('network blip') }
    return original(token, method, body, signal)
  })
  await messages[0]!.send('one bubble')
  const sendCalls = request.mock.calls.filter(c=>c[1]==='sendMessage')
  expect(sendCalls).toHaveLength(2)
  expect((sendCalls[1]![2] as {text:string}).text).toBe('one bubble\n\n<i>本条消息重试发出</i>')
  expect((sendCalls[1]![2] as {parse_mode?:string}).parse_mode).toBe('HTML')
})
it('gives a bubble two recovery chances, waiting for listening before the last', async () => {
  const { adapter, messages, request } = setup([inbound(1)])
  await adapter.start(); await expect.poll(()=>messages.length).toBe(1)
  const original = request.getMockImplementation()!
  let sends = 0
  const times: number[] = []
  request.mockImplementation(async (token, method, body, signal) => {
    if (method === 'sendMessage') { sends += 1; times.push(Date.now()); if (sends <= 2) throw new Error('network blip') }
    return original(token, method, body, signal)
  })
  // Put the poller between attempts so the second retry has to wait for it.
  ;(adapter as unknown as { publish(state: unknown): void }).publish({phase:'retrying', attempt:1, retryAt:0, retryReason:'telegram-poll'})
  const sending = messages[0]!.send('one bubble')
  await vi.waitFor(()=>expect(sends).toBe(2), { timeout: 6000 })
  // First retry waited a fixed beat; the last one is parked until listening.
  expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(1900)
  await new Promise(resolve => setTimeout(resolve, 150))
  expect(sends).toBe(2)
  ;(adapter as unknown as { publish(state: unknown): void }).publish({phase:'listening'})
  await sending
  expect(sends).toBe(3)
}, 15_000)
it('reports one summary per batch and no entry per bubble', async () => {
  const { adapter, messages, events } = setup([inbound(1)])
  await adapter.start(); await expect.poll(()=>messages.length).toBe(1)
  await messages[0]!.send('第一行\n第二行\n第三行')
  const outbound = events.filter(([name])=>name==='outbound')
  expect(outbound).toHaveLength(1)
  expect(outbound[0]![1]).toMatchObject({ kind: 'text', parts: 3, retries: 0 })
  expect(typeof outbound[0]![1]?.maxMs).toBe('number')
  expect(events.some(([name])=>name==='slow-bubble')).toBe(false)
})
it('records one slow-bubble entry when a single bubble outlives five seconds', async () => {
  const { adapter, messages, request, events } = setup([inbound(1)])
  await adapter.start(); await expect.poll(()=>messages.length).toBe(1)
  const original = request.getMockImplementation()!
  let sends = 0
  request.mockImplementation(async (token, method, body, signal) => {
    if (method === 'sendMessage') {
      sends += 1
      if (sends === 1) await new Promise(resolve => setTimeout(resolve, 5500))
    }
    return original(token, method, body, signal)
  })
  await messages[0]!.send('slow one\nfast two')
  const slow = events.filter(([name])=>name==='slow-bubble')
  expect(slow).toHaveLength(1)
  expect(slow[0]![1]).toMatchObject({ index: 0, attempt: 1 })
}, 20_000)

it('keeps a photo and its caption in one message with the file on disk', async () => {
  const cwd = await tempImageDir()
  const { adapter, messages, store } = setupImages([photoUpdate(10,{caption:'看看这个'})], {cwd,softNoticeMs:60_000,splitMs:60_000})
  await adapter.start()
  await expect.poll(()=>messages.length).toBe(1)
  expect(messages[0]!.text).toBe('看看这个')
  expect(messages[0]!.attachments).toEqual([{kind:'image',path:'inbox/telegram-10.jpg'}])
  expect(await readFile(join(cwd,'inbox','telegram-10.jpg'),'utf8')).toBe('image')
  expect(store.state.mediaPaths).toEqual([{messageId:'10',path:'inbox/telegram-10.jpg'}])
})
it('holds the lines sent right after a photo and admits them with the image', async () => {
  const cwd = await tempImageDir()
  const setup = setupImages([photoUpdate(20,{caption:'这张图'}), inbound(21,{text:'是报错'}), inbound(22,{text:'你帮我看看'})],
    {cwd,softNoticeMs:60_000,splitMs:60_000})
  const gate = deferred<boolean>()
  setup.download.mockImplementation(async(_token,_path,target)=>{
    await gate.promise
    await writeFile(target,'image')
    return {size:5,total:5,restarted:false}
  })
  await setup.adapter.start()
  await expect.poll(()=>setup.store.state.pendingImages?.[0]?.supplements.length).toBe(2)
  gate.resolve(true)
  await expect.poll(()=>setup.messages.length).toBe(1)
  expect(setup.messages[0]!.text).toBe('这张图\n是报错\n你帮我看看')
  expect(setup.messages[0]!.attachments).toEqual([{kind:'image',path:'inbox/telegram-20.jpg'}])
})
it('admits a photo alone with no text', async () => {
  const cwd = await tempImageDir()
  const { adapter, messages } = setupImages([photoUpdate(30)], {cwd,softNoticeMs:60_000,splitMs:60_000})
  await adapter.start()
  await expect.poll(()=>messages.length).toBe(1)
  expect(messages[0]!.text).toBe('')
  expect(messages[0]!.attachments).toEqual([{kind:'image',path:'inbox/telegram-30.jpg'}])
})
it('accepts an image document and keeps its extension', async () => {
  const cwd = await tempImageDir()
  const { adapter, messages } = setupImages([
    inbound(40,{text:undefined,document:{file_id:'doc-40',file_name:'shot.png',mime_type:'image/png'}}),
  ], {cwd,softNoticeMs:60_000,splitMs:60_000})
  await adapter.start()
  await expect.poll(()=>messages.length).toBe(1)
  expect(messages[0]!.attachments).toEqual([{kind:'image',path:'inbox/telegram-40.png'}])
})
it('keeps commands out of the image buffer so /status still answers', async () => {
  const cwd = await tempImageDir()
  const setup = setupImages([photoUpdate(50), inbound(51,{text:'/status'})],
    {cwd,softNoticeMs:60_000,splitMs:60_000})
  const gate = deferred<boolean>()
  setup.download.mockImplementation(async(_token,_path,target)=>{
    await gate.promise
    await writeFile(target,'image')
    return {size:5,total:5,restarted:false}
  })
  await setup.adapter.start()
  await expect.poll(()=>setup.messages.some(message => message.text === '/status')).toBe(true)
  expect(setup.store.state.pendingImages?.[0]?.supplements).toEqual([])
  gate.resolve(true)
  await expect.poll(()=>setup.messages.length).toBe(2)
})
it('releases held text at the split deadline and announces the late file', async () => {
  const cwd = await tempImageDir()
  const notices: Array<[string,string]> = []
  const setup = setupImages([photoUpdate(60,{caption:'图'}), inbound(61,{text:'看看'})],
    {cwd,softNoticeMs:60_000,splitMs:40,notifyModel:(account,summary)=>notices.push([account,summary])})
  const gate = deferred<boolean>()
  setup.download.mockImplementation(async(_token,_path,target)=>{
    await gate.promise
    await writeFile(target,'image')
    return {size:5,total:5,restarted:false}
  })
  await setup.adapter.start()
  await expect.poll(()=>setup.messages.length).toBe(1)
  expect(setup.messages[0]!.text).toContain('看看')
  expect(setup.messages[0]!.text).toContain('图片还在下载')
  expect(setup.messages[0]!.attachments).toBeUndefined()
  gate.resolve(true)
  await expect.poll(()=>notices.length).toBe(1)
  expect(notices[0]![0]).toContain('inbox/telegram-60.jpg')
  await new Promise(resolve => setTimeout(resolve, 60))
  expect(setup.messages).toHaveLength(1)
})
it('releases held text and tells ta when a photo cannot be downloaded', async () => {
  const cwd = await tempImageDir()
  const setup = setupImages([photoUpdate(70,{caption:'图'}), inbound(71,{text:'说明'})],
    {cwd,attempts:1,giveUpMs:1,softNoticeMs:60_000,splitMs:60_000})
  const gate = deferred<boolean>()
  setup.download.mockImplementation(async()=>{
    await gate.promise
    throw new TelegramError(0,0,'ECONNRESET')
  })
  await setup.adapter.start()
  await expect.poll(()=>setup.store.state.pendingImages?.[0]?.supplements.length).toBe(1)
  gate.resolve(true)
  await expect.poll(()=>setup.messages.length).toBe(1)
  expect(setup.messages[0]!.text).toContain('说明')
  expect(setup.messages[0]!.text).toContain('图片没下载下来')
  expect(setup.request.mock.calls.some(call => call[1]==='sendMessage'
    && (call[2] as {parse_mode?:string}).parse_mode==='HTML')).toBe(true)
})
it('resumes a pending image left by the previous process', async () => {
  const cwd = await tempImageDir()
  const setup = setupImages([], {cwd,softNoticeMs:60_000,splitMs:60_000})
  setup.store.state.pendingImages = [{messageId:'80',fileId:'file-80',caption:'之前的图',supplements:[],
    phase:'downloading',splitInjected:false,startedAt:Date.now()}]
  await setup.adapter.start()
  await expect.poll(()=>setup.messages.length).toBe(1)
  expect(setup.messages[0]!.text).toBe('之前的图')
  expect(setup.messages[0]!.attachments).toEqual([{kind:'image',path:'inbox/telegram-80.jpg'}])
  expect(setup.store.state.pendingImages).toEqual([])
})
it('puts a quoted message before ta words as context', async () => {
  const { adapter, messages } = setup([inbound(1,{reply_to_message:{message_id:900,from:{id:123,is_bot:true},text:'上次说过的那段'}})])
  await adapter.start(); await expect.poll(()=>messages.length).toBe(1)
  expect(messages[0]!.text).toBe('[对方引用了你之前发的消息]\n上次说过的那段\n\ntask')
})
it('prefers the selected fragment when ta quotes part of a message', async () => {
  const { adapter, messages } = setup([inbound(2,{reply_to_message:{message_id:901,from:{id:456,is_bot:false},text:'整条原文'},quote:{text:'只选中的这句'}})])
  await adapter.start(); await expect.poll(()=>messages.length).toBe(1)
  expect(messages[0]!.text).toContain('[对方引用了自己之前发的消息]\n只选中的这句')
  expect(messages[0]!.text).not.toContain('整条原文')
})
it('names the workspace file of a quoted image when it is known', async () => {
  const { adapter, messages, store } = setup([inbound(3,{reply_to_message:{message_id:902,from:{id:456,is_bot:false},photo:[{file_id:'p1'}]}})])
  store.state.mediaPaths = [{messageId:'902',path:'inbox/telegram-902.jpg'}]
  await adapter.start(); await expect.poll(()=>messages.length).toBe(1)
  expect(messages[0]!.text).toContain('（图片：inbox/telegram-902.jpg）')
})
it('falls back when a quoted voice has no local file', async () => {
  const { adapter, messages } = setup([inbound(4,{reply_to_message:{message_id:903,from:{id:456,is_bot:false},voice:{file_id:'v1',duration:3}}})])
  await adapter.start(); await expect.poll(()=>messages.length).toBe(1)
  expect(messages[0]!.text).toContain('（一条语音，本地没有保存）')
})
it('remembers the workspace file of a sent image for later quotes', async () => {
  const { api, adapter, messages, store } = setup([inbound(1)])
  await adapter.start(); await expect.poll(()=>messages.length).toBe(1)
  vi.spyOn(api,'photo').mockResolvedValue(77)
  await messages[0]!.sendImage!({bytes:Buffer.from('x'),name:'shot.png',mimeType:'image/png',relativePath:'inbox/shot.png'})
  expect(store.state.mediaPaths).toEqual([{messageId:'77',path:'inbox/shot.png'}])
})
it('finds an image downloaded before the map existed', async () => {
  const cwd = await tempImageDir()
  await mkdir(join(cwd,'inbox'),{recursive:true})
  await writeFile(join(cwd,'inbox','telegram-904.jpg'),'old')
  const setup = setupImages([inbound(5,{reply_to_message:{message_id:904,from:{id:456,is_bot:false},photo:[{file_id:'p'}]}})],
    {cwd,softNoticeMs:60_000,splitMs:60_000})
  await setup.adapter.start()
  await expect.poll(()=>setup.messages.length).toBe(1)
  expect(setup.messages[0]!.text).toContain('（图片：inbox/telegram-904.jpg）')
})
it('returns the created message id from a media upload', async () => {
  const fetcher = vi.fn(async()=>Response.json({ok:true,result:{message_id:321}}))
  const api = new TelegramApi(fetcher as unknown as typeof fetch)
  expect(await api.photo(credential.token,'456',{bytes:Buffer.from('x'),name:'a.png',mimeType:'image/png'},new AbortController().signal)).toBe(321)
})


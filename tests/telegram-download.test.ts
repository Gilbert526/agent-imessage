import { afterEach, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TelegramApi, TelegramError, TELEGRAM_DOWNLOAD_LIMIT } from '../src/channels/telegram-api.js'

const credential = {token:'123:private-token',botId:'123',ownerUserId:'456'}
const cleanup: Array<()=>Promise<unknown>> = []
afterEach(async()=>{for (const fn of cleanup.splice(0).reverse()) await fn(); vi.restoreAllMocks()})

async function tempTarget(): Promise<{dir:string,target:string}> {
  const dir = await mkdtemp(join(tmpdir(),'tg-download-'))
  cleanup.push(()=>rm(dir,{recursive:true,force:true}))
  return {dir,target:join(dir,'photo.part')}
}
const abort = () => new AbortController().signal
const bytesOf = (value:string) => new TextEncoder().encode(value)

it('resolves one file id to a download path and its size', async()=>{
  const calls: Array<[string, RequestInit]> = []
  const fetcher = vi.fn(async(url: string, init: RequestInit) => {
    calls.push([url, init])
    return Response.json({ok:true,result:{file_path:'photos/file_1.jpg',file_size:42}})
  })
  const api = new TelegramApi(fetcher as unknown as typeof fetch)
  expect(await api.getFile(credential.token,'file-id',abort())).toEqual({filePath:'photos/file_1.jpg',fileSize:42})
  expect(calls[0]![0]).toBe(`https://api.telegram.org/bot${credential.token}/getFile`)
  expect(JSON.parse(String(calls[0]![1].body))).toEqual({file_id:'file-id'})
})

it('refuses a file path that could address something other than one file', async()=>{
  for (const file_path of ['../secret','photos//x.jpg','photos/./x.jpg','photos\\x.jpg','']) {
    const api = new TelegramApi(vi.fn(async()=>Response.json({ok:true,result:{file_path}})) as unknown as typeof fetch)
    await expect(api.getFile(credential.token,'id',abort())).rejects.toBeInstanceOf(TelegramError)
  }
})

it('streams a whole file to disk and reports its size', async()=>{
  const {target} = await tempTarget()
  const bytes = bytesOf('hello image')
  const fetcher = vi.fn(async(url: string, init: RequestInit) => {
    expect(url).toBe(`https://api.telegram.org/file/bot${credential.token}/photos/file_1.jpg`)
    expect(init).toMatchObject({method:'GET',redirect:'error'})
    expect(init.headers).toBeUndefined()
    return new Response(bytes,{headers:{'content-length':String(bytes.length)}})
  })
  const api = new TelegramApi(fetcher as unknown as typeof fetch)
  expect(await api.download(credential.token,'photos/file_1.jpg',target,abort()))
    .toEqual({size:bytes.length,total:bytes.length,restarted:false})
  expect(new Uint8Array(await readFile(target))).toEqual(bytes)
})

it('resumes a partial file with a Range request', async()=>{
  const {target} = await tempTarget()
  await writeFile(target,'hel')
  const fetcher = vi.fn(async(_url: string, init: RequestInit) => {
    expect(init.headers).toEqual({range:'bytes=3-'})
    return new Response('lo image',{status:206,headers:{'content-length':'8','content-range':'bytes 3-10/11'}})
  })
  const api = new TelegramApi(fetcher as unknown as typeof fetch)
  expect(await api.download(credential.token,'photos/file_1.jpg',target,abort()))
    .toEqual({size:11,total:11,restarted:false})
  expect(await readFile(target,'utf8')).toBe('hello image')
})

it('starts over when the server ignores the Range request', async()=>{
  const {target} = await tempTarget()
  await writeFile(target,'hel')
  const api = new TelegramApi(vi.fn(async()=>new Response('fresh',{status:200,headers:{'content-length':'5'}})) as unknown as typeof fetch)
  expect(await api.download(credential.token,'photos/file_1.jpg',target,abort()))
    .toEqual({size:5,total:5,restarted:true})
  expect(await readFile(target,'utf8')).toBe('fresh')
})

it('rejects a file that is too large before reading it', async()=>{
  const {target} = await tempTarget()
  const api = new TelegramApi(vi.fn(async()=>new Response('hello',{headers:{'content-length':'5'}})) as unknown as typeof fetch)
  const error = await api.download(credential.token,'photos/file_1.jpg',target,abort(),4).catch(cause => cause)
  expect(error).toBeInstanceOf(TelegramError)
  expect((error as TelegramError).code).toBe(413)
  await expect(stat(target)).rejects.toThrow()
})

it('rejects a file that grows past the limit while streaming', async()=>{
  const {target} = await tempTarget()
  const body = new ReadableStream<Uint8Array>({start(controller){controller.enqueue(bytesOf('hello'));controller.close()}})
  const api = new TelegramApi(vi.fn(async()=>new Response(body)) as unknown as typeof fetch)
  const error = await api.download(credential.token,'photos/file_1.jpg',target,abort(),4).catch(cause => cause)
  expect(error).toBeInstanceOf(TelegramError)
  expect((error as TelegramError).code).toBe(413)
  await expect(stat(target)).rejects.toThrow()
})

it('keeps what it received when the socket dies, then resumes from there', async()=>{
  const {target} = await tempTarget()
  const broken = new ReadableStream<Uint8Array>({
    start(controller){controller.enqueue(bytesOf('hello'))},
    pull(controller){controller.error(new Error('socket reset'))},
  })
  const failing = new TelegramApi(vi.fn(async()=>new Response(broken)) as unknown as typeof fetch)
  await expect(failing.download(credential.token,'photos/file_1.jpg',target,abort())).rejects.toBeInstanceOf(TelegramError)
  expect(await readFile(target,'utf8')).toBe('hello')

  const resumed = new TelegramApi(vi.fn(async(_url: string, init: RequestInit) => {
    expect(init.headers).toEqual({range:'bytes=5-'})
    return new Response(' world',{status:206,headers:{'content-length':'6','content-range':'bytes 5-10/11'}})
  }) as unknown as typeof fetch)
  expect(await resumed.download(credential.token,'photos/file_1.jpg',target,abort()))
    .toEqual({size:11,total:11,restarted:false})
  expect(await readFile(target,'utf8')).toBe('hello world')
})

it('keeps the partial file when the server closes the body early', async()=>{
  const {target} = await tempTarget()
  const api = new TelegramApi(vi.fn(async()=>new Response('short',{headers:{'content-length':'10'}})) as unknown as typeof fetch)
  await expect(api.download(credential.token,'photos/file_1.jpg',target,abort())).rejects.toBeInstanceOf(TelegramError)
  expect(await readFile(target,'utf8')).toBe('short')
})

it('never puts the token into a failure', async()=>{
  const {target} = await tempTarget()
  const api = new TelegramApi(vi.fn(async()=>{throw new Error(`socket failed at ${credential.token}`)}) as unknown as typeof fetch)
  const error = await api.download(credential.token,'photos/file_1.jpg',target,abort()).catch(cause => cause)
  expect(error).toBeInstanceOf(TelegramError)
  expect(String((error as Error).message)).not.toContain(credential.token)
})

it('honours the Bot API download ceiling', () => {
  expect(TELEGRAM_DOWNLOAD_LIMIT).toBe(20 * 1024 * 1024)
})

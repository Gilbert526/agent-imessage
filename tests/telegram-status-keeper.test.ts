import { afterEach, expect, it, vi } from 'vitest'
import { ChatActionKeeper } from '../src/channels/telegram.js'

afterEach(() => { vi.restoreAllMocks() })

it('beats immediately, repeats while held and stops after release', async () => {
  const beats: string[] = []
  const keeper = new ChatActionKeeper(async action => { beats.push(action) }, 20)
  const release = keeper.hold('typing', new AbortController().signal, true)
  expect(beats).toEqual(['typing'])
  await vi.waitFor(() => expect(beats.length).toBeGreaterThanOrEqual(3), { timeout: 2000 })
  release()
  const settled = beats.length
  await new Promise(resolve => setTimeout(resolve, 60))
  expect(beats.length).toBe(settled)
})

it('keeps the upload action on the status line while it runs', async () => {
  const beats: string[] = []
  const keeper = new ChatActionKeeper(async action => { beats.push(action) }, 15)
  const signal = new AbortController().signal
  const releaseTyping = keeper.hold('typing', signal)
  const releaseUpload = keeper.hold('upload_voice', signal)
  await vi.waitFor(() => expect(beats.length).toBeGreaterThanOrEqual(2), { timeout: 2000 })
  expect(new Set(beats)).toEqual(new Set(['upload_voice']))
  releaseUpload()
  beats.length = 0
  await vi.waitFor(() => expect(beats.length).toBeGreaterThanOrEqual(1), { timeout: 2000 })
  expect(beats.every(action => action === 'typing')).toBe(true)
  releaseTyping()
})

it('never lets an immediate typing beat overwrite a live upload', () => {
  const beats: string[] = []
  const keeper = new ChatActionKeeper(async action => { beats.push(action) }, 1000)
  const signal = new AbortController().signal
  const releaseUpload = keeper.hold('upload_photo', signal)
  keeper.hold('typing', signal, true)()
  expect(beats).toEqual([])
  releaseUpload()
})

it('releases on abort and stops paying for beats', async () => {
  const beats: string[] = []
  const keeper = new ChatActionKeeper(async action => { beats.push(action) }, 15)
  const controller = new AbortController()
  keeper.hold('typing', controller.signal, true)
  await vi.waitFor(() => expect(beats.length).toBeGreaterThanOrEqual(2), { timeout: 2000 })
  controller.abort()
  const settled = beats.length
  await new Promise(resolve => setTimeout(resolve, 60))
  expect(beats.length).toBe(settled)
})

it('survives a failing status request', async () => {
  const beats: string[] = []
  const keeper = new ChatActionKeeper(async action => {
    beats.push(action)
    throw new Error('status failed')
  }, 15)
  const release = keeper.hold('typing', new AbortController().signal, true)
  await vi.waitFor(() => expect(beats.length).toBeGreaterThanOrEqual(2), { timeout: 2000 })
  release()
})

it('does not fire for an already aborted signal', () => {
  const beats: string[] = []
  const keeper = new ChatActionKeeper(async action => { beats.push(action) }, 15)
  const controller = new AbortController()
  controller.abort()
  const release = keeper.hold('typing', controller.signal, true)
  expect(beats).toEqual([])
  release()
})

import { afterEach, expect, it } from 'vitest'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { VOICE_INBOX_DIRNAME, ensureVoiceInbox, isVoiceInboxFile } from '../src/plugin/voice-inbox.js'

const roots: string[] = []
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }) })
async function workspace() { const root = await mkdtemp(path.join(tmpdir(), 'dsh-voices-')); roots.push(root); return root }

it('creates the inbox inside the workspace and treats its files as drop-ins', async () => {
  const root = await workspace()
  const inbox = await ensureVoiceInbox(root)
  expect(inbox).toBeDefined()
  expect(path.basename(inbox!)).toBe(VOICE_INBOX_DIRNAME)
  await writeFile(path.join(inbox!, 'note.ogg'), 'x')
  expect(await isVoiceInboxFile(root, 'voices/note.ogg')).toBe(true)
  expect(await isVoiceInboxFile(root, path.join(inbox!, 'note.ogg'))).toBe(true)
})

it('keeps the approval gate for files outside the inbox or missing folders', async () => {
  const root = await workspace()
  await ensureVoiceInbox(root)
  await writeFile(path.join(root, 'outside.ogg'), 'x')
  expect(await isVoiceInboxFile(root, 'outside.ogg')).toBe(false)
  expect(await isVoiceInboxFile(root, 'voices/../outside.ogg')).toBe(false)
  expect(await isVoiceInboxFile(root, 'voices/missing.ogg')).toBe(false)
  const other = await workspace()
  expect(await isVoiceInboxFile(other, 'voices/note.ogg')).toBe(false)
  await mkdir(path.join(other, VOICE_INBOX_DIRNAME))
  await writeFile(path.join(other, VOICE_INBOX_DIRNAME, 'note.ogg'), 'x')
  expect(await isVoiceInboxFile(other, 'voices/note.ogg')).toBe(true)
  expect(await isVoiceInboxFile(root, 'voices/note.ogg')).toBe(false)
})

it('refuses a redirected inbox instead of trusting a link', async () => {
  const root = await workspace()
  const outside = await workspace()
  await writeFile(path.join(outside, 'note.ogg'), 'x')
  try { await symlink(outside, path.join(root, VOICE_INBOX_DIRNAME), 'junction') } catch { return }
  expect(await ensureVoiceInbox(root)).toBeUndefined()
  expect(await isVoiceInboxFile(root, 'voices/note.ogg')).toBe(false)
})

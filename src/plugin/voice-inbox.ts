import { lstat, mkdir, realpath } from 'node:fs/promises'
import path from 'node:path'

/**
 * Drop folder the channel plugin owns inside the bound workspace. Voice files
 * placed here are delivered to the configured recipient without a per-send
 * approval, so the folder itself must stay a real directory this plugin created.
 */
export const VOICE_INBOX_DIRNAME = 'voices'

/** Model-facing nudge when a Telegram voice file was sent from outside the inbox. */
export const VOICE_INBOX_HINT = `Chat voice notes go in the workspace ${VOICE_INBOX_DIRNAME}/ folder; files there need no approval.`

/** Owner-facing wording of the same rule, for the approval prompt. */
export const VOICE_INBOX_HINT_ZH = `聊天语音消息放在 ${VOICE_INBOX_DIRNAME}/ 无需审批。`

/**
 * Create the voice inbox and return its canonical path.
 * Returns undefined when the path cannot be a plain directory we own (for
 * example a symlink or a file), so callers fall back to normal approval.
 */
export async function ensureVoiceInbox(cwd: string): Promise<string | undefined> {
  if (!cwd) return undefined
  try {
    const inbox = path.join(cwd, VOICE_INBOX_DIRNAME)
    await mkdir(inbox, { recursive: true })
    const info = await lstat(inbox)
    if (!info.isDirectory() || info.isSymbolicLink()) return undefined
    return await realpath(inbox)
  } catch {
    return undefined
  }
}

/**
 * True only when `rawPath` resolves to a regular file inside `<cwd>/voices/`.
 * Every failure (missing folder, missing file, symlinked folder, path escaping
 * the workspace) answers false so the caller keeps the approval gate.
 */
export async function isVoiceInboxFile(cwd: string, rawPath: string): Promise<boolean> {
  if (!cwd) return false
  const trimmed = rawPath.trim()
  if (!trimmed) return false
  try {
    const root = await realpath(cwd)
    const inbox = path.join(root, VOICE_INBOX_DIRNAME)
    // Inspect the un-followed entry first: realpath would turn a redirected
    // (symlink/junction) folder into a plain directory and defeat this check.
    const info = await lstat(inbox)
    if (!info.isDirectory() || info.isSymbolicLink()) return false
    const canonicalInbox = await realpath(inbox)
    const target = await realpath(path.resolve(root, trimmed))
    return isInside(canonicalInbox, target)
  } catch {
    return false
  }
}

/** Windows-safe containment: never compare string prefixes. */
function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target)
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdir, realpath, rename, rm } from 'node:fs/promises'
import path from 'node:path'

/** Drop folder the plugin owns inside the bound workspace for inbound files. */
export const INBOX_DIRNAME = 'inbox'

/**
 * Create `<cwd>/inbox` and return its canonical path. Returns undefined when
 * the path cannot be a plain directory this plugin owns (for example a
 * symlink), so the caller must not trust it with downloaded bytes.
 */
export async function ensureInbox(cwd: string): Promise<string | undefined> {
  if (!cwd) return undefined
  try {
    const inbox = path.join(cwd, INBOX_DIRNAME)
    await mkdir(inbox, { recursive: true })
    const info = await lstat(inbox)
    if (!info.isDirectory() || info.isSymbolicLink()) return undefined
    return await realpath(inbox)
  } catch {
    return undefined
  }
}

/** A safe file name for one image; only the extension comes from the provider. */
export function imageFileName(messageId: string, extension: string): string {
  const id = messageId.replace(/[^A-Za-z0-9_-]/g, '')
  return `telegram-${id || 'image'}.${extension}`
}

const MIME_EXTENSIONS: Readonly<Record<string, string>> = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'image/bmp': 'bmp',
}

/**
 * Pick the extension from the provider's own names and type. The value never
 * carries a path, only a short alphanumeric suffix.
 */
export function imageExtension(candidates: readonly (string | undefined)[]): string | undefined {
  for (const candidate of candidates) {
    if (!candidate) continue
    const direct = MIME_EXTENSIONS[candidate.trim().toLowerCase()]
    if (direct) return direct
    const match = /\.([A-Za-z0-9]{1,5})$/.exec(candidate)
    if (match) return match[1]!.toLowerCase()
  }
  return undefined
}

/** sha256 of a finished file, streamed so a large image never loads whole. */
export function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    createReadStream(filePath)
      .on('data', chunk => hash.update(chunk))
      .on('error', reject)
      .on('end', () => resolve(hash.digest('hex')))
  })
}

/** Move the completed partial file into its final name. */
export async function finalizeDownload(part: string, target: string): Promise<void> {
  try {
    await rename(part, target)
  } catch {
    // Windows may refuse to replace an existing target with rename alone.
    await rm(target, { force: true })
    await rename(part, target)
  }
}

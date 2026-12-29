/**
 * Host half of the settings panel's "show preferences file" button.
 *
 * The chat-style preferences live outside the repository so an edit takes
 * effect on the next message without a plugin reload. A missing file is the
 * normal first-run state; write an empty template so the button reveals
 * something editable instead of opening an empty folder.
 */
import { spawn } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { DEFAULT_PREFERENCES_FILE } from '../shared/preferences.js'

/** Valid document with both layers empty: reading it changes nothing until filled in. */
const TEMPLATE = `${JSON.stringify({ version: 1, default: { chatStyle: '', voiceRecipe: '' } }, null, 2)}\n`

/** Create the preferences file with an empty template when it does not exist yet. */
export async function ensurePreferencesFile(): Promise<string> {
  const file = DEFAULT_PREFERENCES_FILE()
  await mkdir(dirname(file), { recursive: true })
  try {
    await readFile(file, 'utf8')
  } catch {
    await writeFile(file, TEMPLATE, 'utf8')
  }
  return file
}

/** Ask the platform's file manager to reveal the file; resolves once it is launched. */
function reveal(file: string): Promise<void> {
  let command: string
  let args: string[]
  if (process.platform === 'win32') {
    command = 'explorer.exe'
    // One argv token: explorer parses `/select,<path>` itself, quotes included.
    args = [`/select,${file}`]
  } else if (process.platform === 'darwin') {
    command = 'open'
    args = ['-R', file]
  } else {
    command = 'xdg-open'
    args = [dirname(file)]
  }
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { detached: true, stdio: 'ignore' })
    child.once('error', reject)
    child.once('spawn', () => { child.unref(); resolve() })
  })
}

/** Ensure the preferences file exists, then select it in the file manager. */
export async function revealPreferencesFile(): Promise<string> {
  const file = await ensurePreferencesFile()
  await reveal(file)
  return file
}

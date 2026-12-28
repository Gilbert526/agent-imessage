import type {Context} from '@deepseek-ai/cordis'
import {TYPERT_REMOTE} from '@showin2333/dsh-plugin-channels/remote'
import {installPanel} from './bootstrap.js'
import type {ClientContext} from './contracts.js'

// Keep dotted associated-service keys: DSH 0.3 uses dots and DSH 0.4 normalizes them to ':' for now.
export const inject=['slots','configForms','uiWorkspace','locale','remote','remote.session']
export async function apply(context:Context):Promise<()=>Promise<void>> {
  return installPanel(context as unknown as ClientContext,TYPERT_REMOTE)
}

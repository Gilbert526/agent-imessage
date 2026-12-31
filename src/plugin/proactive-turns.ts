import type {Context} from '@deepseek-ai/cordis'
import type {SessionEvent} from '@deepseek-ai/dsh-session'
import type {ChannelAdapter} from '../channels/types.js'
import type {ChannelBridge,BindingState} from './bridge.js'
import {isChannelOwnedSource,isDesktopInitiatedSource} from './channel-source.js'
import {textOf} from './native.js'
/**
 * Relay a completed turn the model started by itself (schedule wake-up,
 * dsh-speak-up, goal rounds, future proactive sources) to this binding's chat.
 * The blacklist is the desktop's own turns (typed prompts and GUI continue):
 * channel inputs already have their own receipt, and desktop prompts are
 * deliberately not mirrored to non-QQ channels. The text is the assistant's
 * own answer, with no relay envelope.
 */
export function registerProactiveTurns(ctx:Context,input:{state:()=>BindingState;bridge:ChannelBridge;adapter:ChannelAdapter;signal:AbortSignal;channelKind:string}){
  return ctx.on('session/event',(session,event)=>{
    if(event.type!=='turn/end'||input.signal.aborted||session.id!==input.state().sessionId)return
    const events=session.snapshotEvents()
    const start=events.findLastIndex(e=>e.type==='turn/start'&&e.data.turn===event.data.turn)
    if(start<0)return
    const turn=events.slice(start)
    const messages=turn.filter((e):e is Extract<SessionEvent,{type:'user/message'}>=>e.type==='user/message')
    if(messages.some(e=>isChannelOwnedSource(e.data.source)||isDesktopInitiatedSource(e.data.source)))return
    const text=turn.filter((e):e is Extract<SessionEvent,{type:'assistant/message'}>=>e.type==='assistant/message').map(e=>textOf(e.data.message.content)).join('')
    if(!text.trim())return
    void (async()=>{
      if(!await ctx.sessions.flush(session)||input.signal.aborted||session.id!==input.state().sessionId)return
      await input.bridge.deliverExternal(`${input.channelKind}-proactive:${session.id}:${event.data.turn}`,session.id,{text,reason:'completed'},id=>input.adapter.scheduledMessage!(id,''))
    })().catch(()=>{/* Native transcript and delivery receipts remain authoritative. */})
  },{global:true})
}

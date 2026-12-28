import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools'

/** DSH 0.4 installs native tool execution through its root registry plugin. */
export async function installNativeTestExecutor(ctx: Context): Promise<{ dispose(): Promise<void> }> {
  if ('setExecutor' in ctx.tools) {
    // Older SDKs split native execution from the tool registry.
    const packageName = '@deepseek-ai/dsh-tool-executor-native'
    return ctx.plugin(await import(/* @vite-ignore */ packageName))
  }
  const packageName = '@deepseek-ai/dsh-tool-registry-native'
  return ctx.plugin(await import(/* @vite-ignore */ packageName))
}

/** Execute one call through the real batch pipeline. */
export async function executeTestTool(ctx: Context, input: {
  agent: Agent; callId: string; name: string; arguments: unknown; signal: AbortSignal
}): Promise<ToolExecutionResult> {
  const batch = await ctx.tools.execute({ agent: input.agent, signal: input.signal,
    calls: [{ type: 'tool-call', id: input.callId, name: input.name, arguments: JSON.stringify(input.arguments) }] } as never)
  return (batch as unknown as { results: Array<{ result: ToolExecutionResult }> }).results[0]!.result
}

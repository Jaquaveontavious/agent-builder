/**
 * Langfuse tracing. trace = heartbeat run (or PropIQ request), span 'agent' = an agent,
 * generation = one LLM call, span 'tool' = one tool call.
 * Without Langfuse keys nothing is registered and every helper is a cheap pass-through (OTel no-op tracer).
 */
import { LangfuseSpanProcessor } from '@langfuse/otel'
import { propagateAttributes, startActiveObservation } from '@langfuse/tracing'
import type { Message, MessageCreateParams } from '@anthropic-ai/sdk/resources/messages'

export const tracingEnabled = Boolean(process.env.LANGFUSE_PUBLIC_KEY && process.env.LANGFUSE_SECRET_KEY)

// Next can load instrumentation.ts and route code as separate module copies; globalThis keeps one processor.
const g = globalThis as { __langfuseProcessor?: LangfuseSpanProcessor }

export function getSpanProcessor(): LangfuseSpanProcessor {
  g.__langfuseProcessor ??= new LangfuseSpanProcessor({
    baseUrl: process.env.LANGFUSE_BASE_URL || process.env.LANGFUSE_HOST,
    // Local Langfuse can take >5s on its first ingest after idle; the default timeout reported false failures.
    timeout: 30,
  })
  return g.__langfuseProcessor
}

/** Sends buffered spans. Call when a run ends so nothing is lost if the process stops. */
export async function flushTraces(): Promise<void> {
  if (!tracingEnabled || !g.__langfuseProcessor) return
  try {
    await g.__langfuseProcessor.forceFlush()
  } catch (err) {
    console.error('Langfuse flush failed:', err instanceof Error ? err.message : err)
  }
}

export interface TraceTags {
  company: string
  agent: string
  run_id?: string
}

/** Root of a trace. Tags and metadata propagate to every observation inside `fn`. */
export function traceRun<T>(name: string, tags: TraceTags, input: unknown, fn: () => Promise<T>): Promise<T> {
  return startActiveObservation(name, async (root) => {
    root.update({ input })
    const t = Object.entries(tags).filter(([, v]) => v).map(([k, v]) => `${k}:${v}`)
    const out = await propagateAttributes(
      { traceName: name, tags: t, metadata: { ...tags }, sessionId: tags.run_id },
      fn,
    )
    root.update({ output: out })
    return out
  })
}

export function traceAgent<T>(name: string, input: unknown, fn: () => Promise<T>): Promise<T> {
  return startActiveObservation(name, async (span) => {
    span.update({ input })
    const out = await fn()
    span.update({ output: out })
    return out
  }, { asType: 'agent' })
}

export function traceTool(name: string, input: unknown, fn: () => Promise<string>): Promise<string> {
  return startActiveObservation(name, async (span) => {
    span.update({ input })
    const out = await fn()
    span.update({ output: out })
    return out
  }, { asType: 'tool' })
}

/** Wraps one Anthropic call. `run` does the streaming and returns the final message. */
export function traceGeneration(
  params: Pick<MessageCreateParams, 'model' | 'system' | 'messages' | 'max_tokens'>,
  run: () => Promise<Message>,
): Promise<Message> {
  return startActiveObservation(params.model, async (gen) => {
    gen.update({
      model: params.model,
      modelParameters: { max_tokens: params.max_tokens },
      // Copy: callers push onto `messages` after this call returns.
      input: { system: params.system, messages: [...params.messages] },
    })
    const final = await run()
    const u = final.usage
    gen.update({
      output: final.content,
      usageDetails: {
        input: u.input_tokens,
        output: u.output_tokens,
        ...(u.cache_read_input_tokens ? { cache_read_input_tokens: u.cache_read_input_tokens } : {}),
        ...(u.cache_creation_input_tokens ? { cache_creation_input_tokens: u.cache_creation_input_tokens } : {}),
      },
      metadata: { stop_reason: final.stop_reason },
    })
    return final
  }, { asType: 'generation' })
}

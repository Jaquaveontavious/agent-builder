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

type LangfuseModel = { matchPattern: string; inputPrice: number | null; outputPrice: number | null; isLangfuseManaged: boolean }

/**
 * Per-token USD prices for `model` from Langfuse's model table, so Paperclip budgets and Langfuse
 * trace costs use the same numbers. Your own model definitions win over Langfuse-managed ones.
 */
// shortcut: cached for the server's life, so a price edited in Langfuse needs a restart; fine while prices are static.
const priceCache = new Map<string, { input: number; output: number }>()

export async function modelPrice(model: string): Promise<{ input: number; output: number }> {
  const cached = priceCache.get(model)
  if (cached) return cached
  const base = (process.env.LANGFUSE_BASE_URL || process.env.LANGFUSE_HOST || '').replace(/\/$/, '')
  const auth = 'Basic ' + Buffer.from(`${process.env.LANGFUSE_PUBLIC_KEY}:${process.env.LANGFUSE_SECRET_KEY}`).toString('base64')
  const all: LangfuseModel[] = []
  for (let page = 1; ; page++) {
    const r = await fetch(`${base}/api/public/models?limit=100&page=${page}`, { headers: { Authorization: auth } })
    if (!r.ok) throw new Error(`Langfuse models lookup failed: HTTP ${r.status}`)
    const j = (await r.json()) as { data: LangfuseModel[]; meta?: { totalPages?: number } }
    all.push(...j.data)
    if (page >= (j.meta?.totalPages ?? 1)) break
  }
  all.sort((a, b) => Number(a.isLangfuseManaged) - Number(b.isLangfuseManaged))
  for (const m of all) {
    if (m.inputPrice == null || m.outputPrice == null) continue
    // Langfuse patterns start with the inline flag (?i), which JS regex doesn't support.
    const re = new RegExp(m.matchPattern.replace(/^\(\?i\)/, ''), 'i')
    if (re.test(model)) {
      const price = { input: m.inputPrice, output: m.outputPrice }
      priceCache.set(model, price)
      return price
    }
  }
  throw new Error(`Langfuse has no price for model "${model}". Add one in Langfuse Settings > Models.`)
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

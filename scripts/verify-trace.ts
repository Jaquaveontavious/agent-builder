/**
 * Proves Langfuse tracing end to end: one tiny real Claude call through lib/trace.ts,
 * then reads the trace back from the Langfuse API and checks the shape + cost.
 * Run: node --env-file=.env.local scripts/verify-trace.ts
 * Prints ids, counts and cost only, never keys.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import Anthropic from '@anthropic-ai/sdk'
import { NodeSDK } from '@opentelemetry/sdk-node'
import { getActiveTraceId } from '@langfuse/tracing'
import { flushTraces, getSpanProcessor, traceAgent, traceGeneration, traceRun, tracingEnabled } from '../lib/trace.ts'

assert(tracingEnabled, 'LANGFUSE_PUBLIC_KEY / LANGFUSE_SECRET_KEY not set')
const base = (process.env.LANGFUSE_BASE_URL || process.env.LANGFUSE_HOST)!.replace(/\/$/, '')
const auth = 'Basic ' + Buffer.from(`${process.env.LANGFUSE_PUBLIC_KEY}:${process.env.LANGFUSE_SECRET_KEY}`).toString('base64')
const model = process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5'

const sdk = new NodeSDK({ spanProcessors: [getSpanProcessor()] })
sdk.start()

async function main() {
  const runId = `verify-${randomUUID()}`
  const anthropic = new Anthropic()

  let traceId: string | undefined
  await traceRun('verify-trace', { company: 'exovisual', agent: 'verify', run_id: runId }, 'ping', () =>
    traceAgent('verify', 'ping', async () => {
      traceId = getActiveTraceId()
      const params = { model, max_tokens: 16, messages: [{ role: 'user' as const, content: 'Reply with the word ok.' }] }
      // FAKE_LLM=1 checks the Langfuse side without spending API credit.
      const fake = { id: 'msg_fake', type: 'message', role: 'assistant', model, content: [{ type: 'text', text: 'ok', citations: null }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1000, output_tokens: 100 } } as unknown as Anthropic.Message
      return traceGeneration(params, async () => (process.env.FAKE_LLM ? fake : anthropic.messages.create(params)))
    }),
  )
  await flushTraces()
  await sdk.shutdown()
  console.log(`sent run_id=${runId}, waiting for Langfuse ingestion...`)

  async function get(path: string) {
    const r = await fetch(`${base}${path}`, { headers: { Authorization: auth } })
    assert(r.ok, `Langfuse ${path} -> HTTP ${r.status}`)
    return r.json()
  }

  assert(traceId, 'no active trace id')
  // This Langfuse runs in v4 events_only mode: /api/public/traces is gone, read observations instead.
  type Obs = { type: string; model?: string; metadata?: Record<string, unknown>; usageDetails?: Record<string, number>; totalCost?: number }
  let obs: Obs[] = []
  for (let i = 0; i < 30 && obs.length < 3; i++) {
    await new Promise((r) => setTimeout(r, 2000))
    obs = (await get(`/api/public/v2/observations?traceId=${traceId}&fields=core,basic,usage,model,metadata`)).data ?? []
  }
  assert(obs.some((o) => o.type === 'SPAN'), 'no root SPAN (trace) observation')
  assert(obs.some((o) => o.type === 'AGENT'), 'no AGENT observation')
  const gen = obs.find((o) => o.type === 'GENERATION')
  assert(gen, 'no GENERATION observation')
  for (const [k, v] of Object.entries({ company: 'exovisual', agent: 'verify', run_id: runId })) {
    assert.equal(gen.metadata?.[k], v, `generation metadata ${k} missing`)
  }
  assert((gen.usageDetails?.input ?? 0) > 0, 'generation has no input token usage')
  console.log(`trace=${traceId} observations=${obs.length} model=${gen.model} usage=${JSON.stringify(gen.usageDetails)} cost=$${gen.totalCost}`)
  assert((gen.totalCost ?? 0) > 0, `cost is 0: Langfuse has no price for "${gen.model}". Add a model definition in Langfuse Settings > Models.`)
  console.log('PASS')
}

main().catch((err) => {
  console.error('FAIL:', err instanceof Error ? err.message : err)
  process.exit(1)
})

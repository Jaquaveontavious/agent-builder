/**
 * Paperclip http-adapter heartbeat. Paperclip marks the run succeeded when this returns 2xx and
 * failed otherwise, and has no callback, so the brain runs synchronously inside the request.
 * Phase 0: one brain per call, no tools (text in, text out). Cost is reported to Paperclip budgets.
 */
import { after } from 'next/server'
import { MODEL } from '@/lib/anthropic'
import { loadBrain } from '@/lib/brains'
import { runSubAgent } from '@/lib/grid'
import {
  HEARTBEAT_RULES,
  agentKeyVar,
  buildHeartbeatTask,
  costCents,
  isAuthorized,
  parsePayload,
  reportCostOrPause,
} from '@/lib/heartbeat'
import { flushTraces, modelPrice, traceRun } from '@/lib/trace'
import type { Agent } from '@/lib/types'

export const maxDuration = 300

const PAPERCLIP_API = (process.env.PAPERCLIP_API_URL || 'http://localhost:3100/api').replace(/\/$/, '')
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function fail(status: number, error: string) {
  return Response.json({ ok: false, error }, { status })
}

export async function POST(req: Request) {
  if (!isAuthorized(req.headers.get('authorization'), process.env.PAPERCLIP_WEBHOOK_SECRET)) {
    return fail(401, 'Unauthorized')
  }

  const payload = parsePayload(await req.json().catch(() => null))
  if (typeof payload === 'string') return fail(400, payload)
  const { runId, agentId, company, role, context } = payload

  let brain
  try {
    brain = await loadBrain(company, role)
  } catch {
    return fail(400, `Unknown brain ${company}/${role}`)
  }

  // Check the key before spending anything: without it the cost can't reach Paperclip's budget.
  const keyVar = agentKeyVar(company, role)
  const agentKey = process.env[keyVar]
  if (!agentKey) return fail(500, `${keyVar} is not set`)
  const pc = (path: string, init?: RequestInit) =>
    fetch(`${PAPERCLIP_API}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${agentKey}`, 'X-Paperclip-Run-Id': runId, 'Content-Type': 'application/json' },
    })

  const meRes = await pc('/agents/me')
  if (!meRes.ok) return fail(500, `Paperclip /agents/me -> HTTP ${meRes.status}: ${(await meRes.text()).slice(0, 200)}`)
  const me = (await meRes.json()) as { id: string; companyId: string }
  if (me.id !== agentId) return fail(403, `${keyVar} belongs to a different agent`)

  // Untrusted text from Paperclip goes to the brain as data only (see HEARTBEAT_RULES).
  let issue: unknown = null
  if (context.taskId) {
    const r = await pc(`/issues/${encodeURIComponent(context.taskId)}?view=core`)
    if (r.ok) {
      const i = (await r.json()) as Record<string, unknown>
      issue = { title: i.title, description: i.description, status: i.status, priority: i.priority }
    }
  }
  const task = buildHeartbeatTask({
    wakeReason: context.wakeReason ?? null,
    taskId: context.taskId ?? null,
    commentId: context.commentId ?? null,
    issue,
    paperclipNotes: payload.connectionInstructions?.text ?? null,
  })

  const model = brain.model ?? MODEL
  const agent: Agent = {
    id: agentId,
    user_id: 'paperclip',
    name: `${company}/${role}`,
    description: '',
    system_prompt: `${brain.systemPrompt}\n\n${HEARTBEAT_RULES}`,
    tools: [], // Phase 0: no outbound tools.
    status: 'active',
    suggested_use_cases: [],
    created_at: new Date().toISOString(),
    model,
  }

  try {
    const result = await traceRun('heartbeat', { company, agent: role, run_id: runId }, { wakeReason: context.wakeReason, taskId: context.taskId }, () =>
      runSubAgent(agent, task, undefined, () => {}),
    )

    const cents = costCents(result.inputTokens, result.outputTokens, await modelPrice(model))
    const postCost = () => pc(`/companies/${me.companyId}/cost-events`, {
      method: 'POST',
      body: JSON.stringify({
        // Paperclip reserves the 'heartbeat:' key namespace for its own run receipts.
        idempotencyKey: `iron-operative:heartbeat:${runId}`,
        agentId,
        heartbeatRunId: GUID.test(runId) ? runId : null,
        issueId: context.taskId && GUID.test(context.taskId) ? context.taskId : null,
        provider: 'anthropic',
        billingType: 'metered_api',
        costStatus: 'estimated', // computed from Langfuse list prices, not an Anthropic invoice
        model,
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        costCents: cents,
        occurredAt: new Date().toISOString(),
      }),
    })
    // Pausing needs a board actor; an agent key can't. shortcut: unauthenticated localhost calls are the
    // board only in Paperclip's local_trusted mode, so send a board key here before any non-local deploy.
    const pauseAgent = () => fetch(`${PAPERCLIP_API}/agents/${agentId}/pause`, { method: 'POST' })
    // A missed budget charge fails the run (visible in Paperclip) and pauses the agent so it can't repeat.
    const costError = await reportCostOrPause(postCost, pauseAgent, after)
    if (costError) return fail(500, costError)

    return Response.json({ ok: true, model, inputTokens: result.inputTokens, outputTokens: result.outputTokens, costCents: cents })
  } catch (err) {
    console.error('Heartbeat failed:', err)
    return fail(500, err instanceof Error ? err.message : 'Heartbeat failed')
  } finally {
    await flushTraces()
  }
}

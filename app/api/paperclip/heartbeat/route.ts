/**
 * Paperclip http-adapter heartbeat. Paperclip waits only 30s for our response headers and has no
 * async mode or completion callback (checked against paperclipai 2026.1214.0): it marks the run
 * succeeded on any 2xx. So this route claims the run, settles the task's state, answers 202 at
 * once, and runs the brain in the background, reporting the cost and posting the reply through
 * Paperclip's API with the agent's key.
 * Phase 0: one brain per call, no tools (text in, text out).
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
  claimOutcome,
  parsePayload,
  runOrPause,
} from '@/lib/heartbeat'
import { createServiceClient } from '@/lib/supabase/server'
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
  // `live: false` leaves out the run id: after the ack the run may be over (or cancelled by the hand-back),
  // and Paperclip refuses writes that name a cancelled run.
  const pc = (path: string, init?: RequestInit, live = true) =>
    fetch(`${PAPERCLIP_API}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${agentKey}`, ...(live ? { 'X-Paperclip-Run-Id': runId } : {}), 'Content-Type': 'application/json' },
    })

  const meRes = await pc('/agents/me')
  if (!meRes.ok) return fail(500, `Paperclip /agents/me -> HTTP ${meRes.status}: ${(await meRes.text()).slice(0, 200)}`)
  const me = (await meRes.json()) as { id: string; companyId: string }
  if (me.id !== agentId) return fail(403, `${keyVar} belongs to a different agent`)

  // Claim the run id before anything else changes: a second delivery of the same run does nothing.
  const db = createServiceClient()
  const claim = claimOutcome((await db.from('paperclip_heartbeat_runs').insert({ run_id: runId, agent_id: agentId, task_id: context.taskId ?? null })).error)
  if (claim === 'duplicate') return Response.json({ ok: true, duplicate: true })
  if (claim !== 'claimed') return fail(500, `Run claim failed: ${claim.error}`)
  const settle = (status: 'done' | 'failed', error: string | null = null) =>
    db.from('paperclip_heartbeat_runs').update({ status, error, finished_at: new Date().toISOString() }).eq('run_id', runId)

  // Untrusted text from Paperclip goes to the brain as data only (see HEARTBEAT_RULES).
  let issue: unknown = null
  let isChat = false
  let creatorUserId: string | null = null
  if (context.taskId) {
    const r = await pc(`/issues/${encodeURIComponent(context.taskId)}?view=core`)
    // Without the issue we can't tell a chat from a task, so we couldn't settle it safely.
    if (!r.ok) {
      const error = `Paperclip issue -> HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`
      await settle('failed', error)
      return fail(502, error)
    }
    const i = (await r.json()) as Record<string, unknown>
    issue = { title: i.title, description: i.description, status: i.status, priority: i.priority }
    isChat = Boolean(i.conversationAgentId)
    creatorUserId = typeof i.createdByUserId === 'string' ? i.createdByUserId : null
  }
  // A chat message or comment wake: the brain needs the comment's text, not just the issue.
  let comment: unknown = null
  if (context.taskId && context.commentId) {
    const r = await pc(`/issues/${encodeURIComponent(context.taskId)}/comments/${encodeURIComponent(context.commentId)}`)
    if (r.ok) comment = ((await r.json()) as { body?: unknown }).body
  }
  const task = buildHeartbeatTask({
    wakeReason: context.wakeReason ?? null,
    taskId: context.taskId ?? null,
    commentId: context.commentId ?? null,
    issue,
    comment,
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

  // Settle the task before the ack. Once Paperclip sees a 2xx it counts the run as done, and a task
  // still in_progress then gets an immediate recovery run. Handing it back to the human who created it
  // (in_review: brains draft, Jake approves) is a state Paperclip accepts from an agent and won't
  // re-wake. It also cancels this run in Paperclip, which is expected. A chat needs nothing: Paperclip
  // doesn't run recovery on chats. No human creator: mark it done.
  if (context.taskId && !isChat) {
    const r = await pc(`/issues/${encodeURIComponent(context.taskId)}`, {
      method: 'PATCH',
      body: JSON.stringify(creatorUserId ? { status: 'in_review', assigneeAgentId: null, assigneeUserId: creatorUserId } : { status: 'done' }),
    })
    if (!r.ok) {
      const error = `Paperclip hand-back -> HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`
      await settle('failed', error)
      return fail(502, error) // nothing spent yet
    }
  }

  // Pausing needs a board actor; an agent key can't. shortcut: unauthenticated localhost calls are the
  // board only in Paperclip's local_trusted mode, so send a board key here before any non-local deploy.
  const pauseAgent = () => fetch(`${PAPERCLIP_API}/agents/${agentId}/pause`, { method: 'POST' })

  // Paperclip writes its own receipt for every run too. The http adapter hands it no usage, so it lands
  // as unpriced, and with the budget's unpriced-usage policy on "block" that stops the agent. Our cost
  // event is the run's real spend, so mark the receipt priced at $0, pointing at ours. Board-only, same
  // local_trusted shortcut as pauseAgent.
  const priceRunReceipt = async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await new Promise((r) => setTimeout(r, 2000))
      const q = await fetch(`${PAPERCLIP_API}/companies/${me.companyId}/costs/data-quality`)
      if (!q.ok) throw new Error(`Paperclip data-quality -> HTTP ${q.status}`)
      const { events } = (await q.json()) as { events: Array<{ id: string; runId: string | null }> }
      const receipt = events.find((e) => e.runId === runId)
      if (!receipt) continue
      const a = await fetch(`${PAPERCLIP_API}/companies/${me.companyId}/accounting/events/${receipt.id}/adjustments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          idempotencyKey: `iron-operative:price-receipt:${runId}`,
          expectedCents: '0',
          correctedCents: '0',
          reason: `Paperclip run receipt for an http-adapter run carries no usage. The run spend is recorded in cost event iron-operative:heartbeat:${runId}.`,
          pricing: { source: 'operator', evidence: `priced by iron-operative:heartbeat:${runId}` },
        }),
      })
      if (!a.ok) throw new Error(`Paperclip receipt adjustment -> HTTP ${a.status}: ${(await a.text()).slice(0, 200)}`)
      return
    }
    // Not fatal: if an unpriced receipt shows up later, the budget's block policy stops the agent visibly.
    console.warn(`No unpriced Paperclip receipt found for run ${runId}; nothing to price.`)
  }

  after(async () => {
    const error = await runOrPause(async () => {
      const result = await traceRun('heartbeat', { company, agent: role, run_id: runId }, { wakeReason: context.wakeReason, taskId: context.taskId }, () =>
        runSubAgent(agent, task, undefined, () => {}),
      )
      const cents = costCents(result.inputTokens, result.outputTokens, await modelPrice(model))
      const cost = await pc(`/companies/${me.companyId}/cost-events`, {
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
      }, false)
      if (!cost.ok) throw new Error(`Paperclip cost-events -> HTTP ${cost.status}: ${(await cost.text()).slice(0, 200)}`)

      // The reply. On a chat this comment is the chat reply. Our own comment doesn't wake us again.
      if (context.taskId) {
        const r = await pc(`/issues/${encodeURIComponent(context.taskId)}/comments`, {
          method: 'POST', body: JSON.stringify({ body: result.output.trim() || '(no output)' }),
        }, false)
        if (!r.ok) throw new Error(`Paperclip comment -> HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`)
      }
      await priceRunReceipt()
    }, pauseAgent)
    await settle(error ? 'failed' : 'done', error)
    await flushTraces()
  })

  return Response.json({ ok: true, accepted: true }, { status: 202 })
}

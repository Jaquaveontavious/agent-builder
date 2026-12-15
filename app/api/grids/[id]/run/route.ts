import { createAuthClient, createServiceClient } from '@/lib/supabase/server'
import { runCoordinator, buildGridMemberMap } from '@/lib/grid'
import type { Agent, AgentLog, Grid, GridMember, GridSSEEvent } from '@/lib/types'

export const maxDuration = 300

export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params

  const supabase = await createAuthClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return new Response('Unauthorized', { status: 401 })

  const service = createServiceClient()

  const { data: sub } = await service
    .from('user_subscriptions')
    .select('plan')
    .eq('user_id', user.id)
    .single()

  if (sub?.plan !== 'pro') {
    return ssError('The Grid requires a Pro subscription.')
  }

  const body = await req.json() as { input?: string }
  const input = body.input?.trim()
  if (!input) return new Response('Input required.', { status: 400 })

  const { data: gridRow } = await service
    .from('grids')
    .select('*')
    .eq('id', id)
    .eq('user_id', user.id)
    .single()

  if (!gridRow) return new Response('Grid not found.', { status: 404 })

  const grid = gridRow as Grid
  const members = grid.member_agents as GridMember[]
  const memberIds = members.map((m) => m.id)
  const roleMap = buildGridMemberMap(members)

  const { data: agentsData } = await service
    .from('agents')
    .select('*')
    .in('id', memberIds)
    .eq('user_id', user.id)

  const agents = (agentsData ?? []) as Agent[]

  if (agents.length < 2) {
    return ssError('This grid requires at least 2 active agents. Some may have been deleted.')
  }

  const { data: gridRun, error: runErr } = await service
    .from('grid_runs')
    .insert({ grid_id: id, user_id: user.id, input, status: 'running' })
    .select()
    .single()

  if (runErr || !gridRun) return new Response('Failed to create run record.', { status: 500 })

  const readable = new ReadableStream({
    async start(controller) {
      const enc = new TextEncoder()

      const agentLogs: AgentLog[] = []
      const agentStartTimes: Record<string, string> = {}
      const agentTasks: Record<string, string> = {}
      const agentNames: Record<string, string> = {}

      const send = (event: GridSSEEvent) => {
        controller.enqueue(enc.encode(`data: ${JSON.stringify(event)}\n\n`))

        if (event.type === 'agent_start') {
          agentStartTimes[event.agent_id] = new Date().toISOString()
          agentTasks[event.agent_id] = event.task
          agentNames[event.agent_id] = event.agent_name
        }
        if (event.type === 'agent_complete') {
          agentLogs.push({
            agent_id: event.agent_id,
            agent_name: agentNames[event.agent_id] ?? '',
            task: agentTasks[event.agent_id] ?? '',
            output: event.output,
            tokens: event.tokens,
            started_at: agentStartTimes[event.agent_id] ?? new Date().toISOString(),
            completed_at: new Date().toISOString(),
          })
        }
      }

      // Mutated by runCoordinator so the failure path can save partial output.
      const progress = { output: '', tokens: 0 }

      try {
        await runCoordinator({ agents, roleMap, input, send, progress })
        const coordinatorOutput = progress.output
        const totalTokens = progress.tokens

        await service
          .from('grid_runs')
          .update({
            output: coordinatorOutput,
            status: 'complete',
            tokens_used: totalTokens,
            agent_logs: agentLogs,
          })
          .eq('id', gridRun.id)

        send({ type: 'done', tokens_used: totalTokens, run_id: gridRun.id })
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Unknown error'
        console.error('Grid runtime error:', err)
        const coordinatorOutput = progress.output
        const totalTokens = progress.tokens
        await service
          .from('grid_runs')
          .update({
            output: coordinatorOutput || null,
            status: 'failed',
            tokens_used: totalTokens,
            agent_logs: agentLogs,
          })
          .eq('id', gridRun.id)
        send({ type: 'error', message })
      } finally {
        controller.close()
      }
    },
  })

  return new Response(readable, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  })
}

function ssError(message: string) {
  const ev: GridSSEEvent = { type: 'error', message }
  return new Response(`data: ${JSON.stringify(ev)}\n\n`, {
    headers: { 'Content-Type': 'text/event-stream' },
  })
}

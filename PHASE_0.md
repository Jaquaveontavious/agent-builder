# Phase 0: Finish the foundation

Gate: one ExoVisual brain completes a Paperclip heartbeat, and its trace (with cost) shows in Langfuse.

Already running: Paperclip localhost:3100, Langfuse localhost:3002, n8n localhost:5678, Iron Operative localhost:3000.

## Tasks
- [ ] app/api/paperclip/heartbeat/route.ts: receive the Paperclip http adapter webhook, run the Grid coordinator from lib/grid.ts, report back through Paperclip's API (there is no heartbeat callback). Check the payload shape against Paperclip's http adapter docs first.
- [ ] Wrap every anthropic.messages.* call in lib/grid.ts and lib/propiq-agent.ts with Langfuse tracing (trace = heartbeat run, span = agent, generation = LLM call, span = tool call). Tag with company, agent, run_id.
- [ ] Make the model configurable per agent; default to a current Claude model.
- [ ] Scan git history for committed secrets; report results without printing values.

## Rules
- Work on branch phase-0. Never commit to main.
- Never print or log .env.local values.
- Prove each task with a script or test, and report what was verified.
- Stop after Phase 0 for review.
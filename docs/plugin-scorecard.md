# Plugin scorecard

One entry per phase (see NERVE_CENTER_BRIEFING.md section 2b).

## Phase 0: Finish the foundation (2026-12-15 to 2026-12-16)

| Measure | Result |
|---|---|
| Diff (`master..phase-0`, excl. lockfile) | 19 files, +806 / -155, 11 commits |
| Plugins active | Agent Skills, Ponytail (full, not lite as planned), Graphify installed |
| Wall-clock / `/cost` | Not captured this phase (session spanned two days); capture from Phase 1 on |
| Interventions | 4: approve plan; answer callback/budget questions; restart stack (Paperclip had died); top up Anthropic credit |
| Tests | `npm test`: 9/9 pass. `tsc --noEmit` clean. `scripts/verify-trace.ts` PASS (FAKE_LLM) |
| Worked when clicked through? | Gate passed end to end: Paperclip run `b9903a9a` succeeded, cost 1.9114c on a 500c budget, Langfuse trace `efe3674a` with matching $0.019114 |
| Not clicked through | Grid UI run after the `runCoordinator` refactor; PropIQ tools after tracing was added |

### Surprises worth remembering
- Paperclip 2026.1214.0 http adapter has **no callback**: 2xx = run succeeded. Brains run synchronously.
- Paperclip 500s on a non-UUID `X-Paperclip-Run-Id`, and reserves the `heartbeat:` idempotency namespace.
- Langfuse v4 runs in `events_only` mode: read traces via `/api/public/v2/observations`.
- `instrumentation.ts` must import the OTel Node SDK from a separate file behind `NEXT_RUNTIME === 'nodejs'`, or the edge build breaks.
- Ponytail ran at **full**, not lite; it did not visibly fight Agent Skills' test steps.

// Paperclip process-adapter entry point. Paperclip runs this on this PC once per heartbeat:
//   node scripts/paperclip-heartbeat.mjs <company> <role>      (cwd: the repo root)
// It forwards the run id to the local app (localhost:3000), waits for the brain to finish, and
// exits 0 on success, 1 on failure. It reads one value from .env.local and talks to nothing else.
// The app looks up the run in Paperclip itself, so nothing here is trusted beyond the run id.
import { readFileSync } from 'node:fs'
import { request } from 'node:http'

const secret = readFileSync(new URL('../.env.local', import.meta.url), 'utf8')
  .match(/^PAPERCLIP_WEBHOOK_SECRET=(.+)$/m)?.[1].trim()
const { PAPERCLIP_RUN_ID: runId, PAPERCLIP_AGENT_ID: agentId } = process.env
const [company, role] = process.argv.slice(2)
if (!secret || !runId || !agentId || !company || !role) {
  console.error('Need PAPERCLIP_WEBHOOK_SECRET in .env.local, PAPERCLIP_RUN_ID and PAPERCLIP_AGENT_ID from Paperclip, and <company> <role> args')
  process.exit(1)
}

const body = JSON.stringify({ runId, agentId, company, role })
// node:http, not fetch: fetch gives up waiting for headers after 5 minutes. Paperclip's own
// process timeout (10 minutes) is the limit here.
const status = await new Promise((resolve, reject) => {
  const req = request('http://localhost:3000/api/paperclip/heartbeat', {
    method: 'POST',
    headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
  }, (res) => {
    let text = ''
    res.setEncoding('utf8')
    res.on('data', (chunk) => { text += chunk })
    res.on('end', () => {
      console.log(`HTTP ${res.statusCode} ${text.slice(0, 500)}`)
      resolve(res.statusCode ?? 0)
    })
  })
  req.on('error', reject)
  req.end(body)
}).catch((err) => {
  console.error(`Heartbeat request failed: ${err.message}`)
  return 0
})
process.exit(status >= 200 && status < 300 ? 0 : 1)

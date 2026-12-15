// Scans all git history for secret-shaped strings. Prints commit/file/type only, never values.
// Usage: node scripts/scan-secrets.mjs .
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const repo = process.argv[2]
const patterns = {
  'Anthropic API key': /sk-ant-[A-Za-z0-9_-]{20,}/g,
  'Stripe secret/live key': /\b(sk|rk)_(live|test)_[A-Za-z0-9]{16,}/g,
  'Stripe webhook secret': /whsec_[A-Za-z0-9]{16,}/g,
  'Resend API key': /\bre_[A-Za-z0-9]{8,}_[A-Za-z0-9]{16,}/g,
  'Langfuse secret key': /sk-lf-[A-Za-z0-9-]{16,}/g,
  'JWT (e.g. Supabase key)': /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  'Paperclip board key': /pcp_board_[A-Za-z0-9]{16,}/g,
  'GitHub token': /\b(ghp|gho|ghs|github_pat)_[A-Za-z0-9_]{20,}/g,
  'Private key block': /-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
  'Generic secret assignment': /\b[A-Z0-9_]*(SECRET|API_KEY|TOKEN|PASSWORD)[A-Z0-9_]*\s*[=:]\s*['"]?[A-Za-z0-9_\-./+]{16,}/g,
}

// Values in the current .env.local, to tell "live key" from "old/rotated/example".
const live = new Set()
try {
  for (const line of readFileSync(path.join(repo, '.env.local'), 'utf8').split(/\r?\n/)) {
    const v = line.replace(/^[^=]*=/, '').trim().replace(/^['"]|['"]$/g, '')
    if (v.length >= 16) live.add(v)
  }
} catch {}

const log = execFileSync('git', ['-C', repo, 'log', '-p', '--all', '--no-color', '--format=@@COMMIT %h'], { maxBuffer: 1 << 30 }).toString()
const hits = new Map()
let commit = '', file = ''
for (const line of log.split('\n')) {
  if (line.startsWith('@@COMMIT ')) { commit = line.slice(9); continue }
  if (line.startsWith('+++ b/')) { file = line.slice(6); continue }
  if (!line.startsWith('+') || line.startsWith('+++')) continue
  for (const [type, re] of Object.entries(patterns)) {
    for (const m of line.matchAll(re)) {
      const isLive = [...live].some((v) => m[0].includes(v) || v.includes(m[0]))
      const key = `${commit}  ${file}  ${type}`
      const h = hits.get(key) ?? { n: 0, live: false, len: 0 }
      h.n++; h.live ||= isLive; h.len = m[0].length
      hits.set(key, h)
    }
  }
}
console.log(`live values loaded from .env.local: ${live.size}`)
if (!hits.size) console.log('No secret-shaped strings found in any commit.')
for (const [k, h] of hits) console.log(`${k}  x${h.n}  matchLen=${h.len}  matchesCurrentEnv=${h.live}`)

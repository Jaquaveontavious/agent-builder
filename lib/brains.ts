import { readFile } from 'node:fs/promises'
import path from 'node:path'

// Kept free of '@/' and extensionless imports so `node --test` can load it directly.

const BRAINS_DIR = path.join(process.cwd(), 'brains')
const SLUG = /^[a-z0-9-]+$/

export interface Brain {
  company: string
  role: string
  /** From the brain's frontmatter `model:` line; undefined means use the default model. */
  model?: string
  /** RULES.md followed by the role's instructions, frontmatter removed. */
  systemPrompt: string
}

/** Pulls simple `key: value` frontmatter off the top of a markdown file. */
export function parseFrontmatter(md: string): { data: Record<string, string>; body: string } {
  const m = md.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/)
  if (!m) return { data: {}, body: md }
  const data: Record<string, string> = {}
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^\s*([\w-]+)\s*:\s*(.*?)\s*$/)
    if (kv) data[kv[1]] = kv[2].replace(/^['"]|['"]$/g, '')
  }
  return { data, body: md.slice(m[0].length) }
}

/** Loads brains/<company>/<role>.md. Company and role must be plain slugs so nobody can read files outside brains/. */
export async function loadBrain(company: string, role: string, dir = BRAINS_DIR): Promise<Brain> {
  if (!SLUG.test(company) || !SLUG.test(role) || company === 'shared') {
    throw new Error('Invalid brain company or role')
  }
  const [rules, roleMd] = await Promise.all([
    readFile(path.join(dir, 'shared', 'RULES.md'), 'utf8'),
    readFile(path.join(dir, company, `${role}.md`), 'utf8'),
  ])
  const { data, body } = parseFrontmatter(roleMd)
  return {
    company,
    role,
    model: data.model || undefined,
    systemPrompt: `${rules.trim()}\n\n---\n\n${body.trim()}`,
  }
}

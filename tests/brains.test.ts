import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { loadBrain, parseFrontmatter } from '../lib/brains.ts'

async function fixture() {
  const dir = await mkdtemp(path.join(tmpdir(), 'brains-'))
  await mkdir(path.join(dir, 'shared'))
  await mkdir(path.join(dir, 'acme'))
  await writeFile(path.join(dir, 'shared', 'RULES.md'), '# Rules')
  await writeFile(path.join(dir, 'acme', 'plain.md'), '# Plain brain')
  await writeFile(path.join(dir, 'acme', 'fancy.md'), '---\r\nmodel: "claude-opus-5-5"\r\n---\r\n# Fancy brain')
  return dir
}

test('frontmatter model overrides, absent means default (undefined)', async () => {
  const dir = await fixture()
  const plain = await loadBrain('acme', 'plain', dir)
  const fancy = await loadBrain('acme', 'fancy', dir)
  assert.equal(plain.model, undefined)
  assert.equal(fancy.model, 'claude-opus-5-5')
  assert.equal(fancy.systemPrompt, '# Rules\n\n---\n\n# Fancy brain')
})

test('rejects paths outside brains/', async () => {
  const dir = await fixture()
  for (const [c, r] of [['..', 'x'], ['acme', '../shared/RULES'], ['shared', 'RULES'], ['Acme', 'plain']]) {
    await assert.rejects(loadBrain(c, r, dir), /Invalid/)
  }
})

test('no frontmatter leaves body untouched', () => {
  assert.deepEqual(parseFrontmatter('# hi\n---\nx: y'), { data: {}, body: '# hi\n---\nx: y' })
})

test('real brain files load', async () => {
  const b = await loadBrain('exovisual', 'director')
  assert.match(b.systemPrompt, /ExoVisual/)
})

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { recovery } from '../lib/recovery.js'

function fixture(t, callback) {
  const old = process.env.DSH_HOME
  const root = mkdtempSync(join(tmpdir(), 'ui-recovery-'))
  process.env.DSH_HOME = root
  t.after(() => {
    if (old === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = old
    rmSync(root, { recursive: true, force: true })
  })
  let created
  const calls = []
  const api = recovery({ on(type, fn) { assert.equal(type, 'agent/created'); created = fn } }, callback ?? ((_, r) => calls.push(r.name)))
  const restore = (events = []) => created({ agent: { session: { id: 'A', ownEvents: () => events }, followup: msg => calls.push(msg.content[0].text) } })
  return { ...api, calls, restore, root }
}

test('session isolation, upsert, retention and malformed storage', t => {
  const { save, load, root } = fixture(t)
  const r = { name: 'ui', state: 'running' }
  assert.equal(save('', r), false)
  assert.equal(save('../A', r), true)
  save('../A', { ...r, state: 'completed' })
  assert.deepEqual(load('A'), [])
  assert.deepEqual(load('../A'), [{ ...r, state: 'completed' }])
  for (let n = 0; n < 40; n++) save('../A', { ...r, name: String(n) })
  assert.equal(load('../A').length, 32)
  assert.equal(load('../A').at(-1).name, '39')
  const dir = join(root, 'state', 'dsh-visual-review')
  writeFileSync(join(dir, readdirSync(dir)[0]), '{')
  assert.deepEqual(load('../A'), [])
})

test('recover undelivered successes and errors; ignore unrelated mentions and name prefixes', async t => {
  const { save, load, calls, restore } = fixture(t)
  for (const name of ['ui-1', 'ui-10', 'queued', 'sent']) save('A', { name, state: 'completed', notified: name === 'sent' })
  save('A', { name: 'error', state: 'error' })
  save('B', { name: 'other', state: 'completed' })
  const msg = name => ({ source: { kind: 'visual-review' }, content: [{ type: 'text', text: `UI 委派完成：${name}\n正文` }] })
  await restore([
    { type: 'user/message', data: msg('ui-10') },
    { type: 'user/message', data: { ...msg('ui-1'), source: undefined } },
    { type: 'agent/inbox/spliced', data: { inserted: [msg('queued')] } },
  ])
  await restore()
  assert.deepEqual(calls, ['ui-1', 'error'])
  assert.ok(load('A').filter(r => r.state === 'completed').every(r => r.notified))
})

test('interruptions prompt inspection once without inventing a completion', async t => {
  const { save, load, calls, restore } = fixture(t)
  save('A', { name: 'ui-2', state: 'running' })
  await Promise.all([restore(), restore()])
  await restore()
  assert.equal(calls.length, 1)
  assert.match(calls[0], /ui-2.*自动检查/s)
  assert.equal(load('A')[0].state, 'interrupted')
})

test('unavailable log and failed delivery stay retryable', async t => {
  let attempts = 0
  const { save, load, restore } = fixture(t, async () => { if (++attempts === 1) throw Error('offline') })
  save('A', { name: 'ui', state: 'completed', notified: false })
  await restore(null)
  await restore()
  assert.equal(load('A')[0].notified, false)
  await restore()
  assert.equal(load('A')[0].notified, true)
})

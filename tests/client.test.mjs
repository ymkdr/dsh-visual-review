import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
let definition
vm.runInNewContext(readFileSync(new URL('../client.js', import.meta.url), 'utf8'), {
  window: { __ModuleLoader__: { load(value) { definition = value } } },
})
const plugin = definition.factory(() => ({ createElement() {}, useState() {}, useEffect() {} }))
const suggest = plugin.__test.suggestionsFor
const values = draft => Array.from(suggest(draft), x => String(x.value))
test('/ui s exposes subcommands without sending arbitrary text', () => {
  assert.deepEqual(values('/ui s'), ['/ui settings', '/ui status', '/ui standard'])
  assert.deepEqual(values('/ui flow s'), ['/ui flow smart', '/ui flow self', '/ui flow split'])
  assert.deepEqual(values('/ui f'), ['/ui flow '])
  assert.deepEqual(values('/ui t'), ['/ui tokens '])
  assert.deepEqual(values('/ui tokens '), ['/ui tokens default'])
})
test('completed and non-matching commands do not keep a suggestion open', () => {
  assert.deepEqual(values('/ui settings'), [])
  assert.deepEqual(values('/ui flow split'), [])
  assert.deepEqual(values('/ui 重做首页'), [])
  assert.deepEqual(values('/ui design a page'), [])
  assert.deepEqual(values('/ui review inherit'), [])
  assert.deepEqual(values('/ui review '), ['/ui review inherit'])
})
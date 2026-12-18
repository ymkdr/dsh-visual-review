import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
const VALID = JSON.stringify({ verdict: 'pass', summary: '整体已经平衡。', findings: [] })

function fakeLlm(state) {
  return {
    listProviders() { return [{ id: 'mock-vision', name: 'Mock vision' }] },
    async listModels() { return [{ provider: 'mock-vision', id: 'eye', name: 'Eye', inputModalities: ['text', 'image'] }] },
    async prepareCall(options, _signal, configure) {
      state.prepare += 1
      if (options.provider !== 'mock-vision' || options.model === 'missing') throw new Error('UNKNOWN_MODEL')
      const config = configure === undefined ? { ...options } : configure({ ...options }, { reasoning: { efforts: [{ id: 'off' }, { id: 'low' }] } })
      return {
        config,
        inputModalities: ['text', 'image'],
        stream(options) {
          state.stream += 1
          state.options = options
          return (async function* () {
            yield { type: 'text-delta', index: 0, text: VALID }
            yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        },
      }
    },
  }
}

function harness(config = {}) {
  const state = { prepare: 0, stream: 0, options: null, savedImages: null, edits: [] }
  const registeredTools = []
  const registeredCommands = []
  const disposers = []
  const llm = fakeLlm(state)
  const attachments = {
    imageLimits: { maxImageBytes: 1024 * 1024, maxMessageImageBytes: 4 * 1024 * 1024, mediaTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] },
    async saveImages(inputs) {
      state.savedImages = inputs
      return inputs.map((input, index) => ({ attachmentId: `sha256:${index}`, mediaType: input.mediaType, bytes: input.data.length, width: 120, height: 80, name: input.name }))
    },
  }
  const editor = {
    async edit(entry, change) {
      const next = change({ provider: '', model: '', maxOutputTokens: 900, maxImages: 3, maxFindings: 3 }, {})
      state.edits.push({ entry, next })
    },
  }
  const ctx = {
    fiber: { entry: { id: 'visual-review' } },
    effect(fn) { disposers.push(fn()) },
    tools: { register(definition) { registeredTools.push(definition) } },
    inject(names, callback) { callback({ commands: { register(definition) { registeredCommands.push(definition) } } }) },
    get(name) {
      if (name === 'llm') return llm
      if (name === 'attachments') return attachments
      if (name === 'configEditor') return editor
      return undefined
    },
  }
  apply(ctx, config)
  return { state, tools: registeredTools, commands: registeredCommands, disposers }
}

test('registers a plain tool definition and a zero-token config command', () => {
  const { tools, commands, disposers } = harness({})
  assert.equal(tools.length, 1)
  assert.equal(tools[0].name, 'visual_review')
  assert.equal(tools[0].host, 'independent')
  assert.equal(tools[0].parameters.required.length, 2)
  assert.deepEqual(tools[0].parameters.properties.images.items, { type: 'string' })
  assert.equal(tools[0].output.schema.type, 'string')
  assert.equal(typeof tools[0].execute, 'function')
  assert.equal(typeof tools[0].output.render, 'function')
  assert.equal(tools[0].guidance, undefined)
  assert.equal(commands.length, 1)
  assert.equal(commands[0].name, 'visual-review-model')
  assert.equal(disposers.length, 1)
})

test('unconfigured tool rejects before calling any model or saving images', async () => {
  const { state, tools } = harness({})
  await assert.rejects(
    tools[0].execute({ brief: '测试', images: ['C:/x.png'] }, { signal: new AbortController().signal }),
    /尚未配置视觉评审模型/,
  )
  assert.equal(state.prepare, 0)
  assert.equal(state.stream, 0)
  assert.equal(state.savedImages, null)
})

test('valid configured call reads a PNG, calls once, and projects a log-only manifest', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'visual-review-test-'))
  try {
    const file = join(dir, 'screen.png')
    writeFileSync(file, PNG)
    const { state, tools } = harness({ provider: 'mock-vision', model: 'eye' })
    const args = { brief: '安静但清晰的产品首页。', images: [file] }
    const result = await tools[0].execute(args, { signal: new AbortController().signal })
    assert.equal(state.prepare, 1)
    assert.equal(state.stream, 1)
    assert.equal(state.savedImages.length, 1)
    assert.equal(state.savedImages[0].mediaType, 'image/png')
    const value = JSON.parse(result)
    assert.equal(value.calls, 1)
    assert.equal(value.review.verdict, 'pass')
    assert.equal(value.reasoningEffort, 'off')
    assert.equal(state.options.reasoningEffort, 'off')
    assert.equal(state.options.messages.length, 1)
    const meta = tools[0].output.presentationMeta(args, result)
    assert.equal(meta.reviewer.provider, 'mock-vision')
    assert.equal(meta.messages[0].content.find((block) => block.type === 'image').attachment.attachmentId, 'sha256:0')
    assert.equal(tools[0].output.presentationMeta(args, 'other'), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('non-image bytes are rejected after route preflight but before any model stream', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'visual-review-test-'))
  try {
    const file = join(dir, 'screen.png')
    writeFileSync(file, 'not an image')
    const { state, tools } = harness({ provider: 'mock-vision', model: 'eye' })
    await assert.rejects(tools[0].execute({ brief: '测试', images: [file] }, { signal: new AbortController().signal }), /不是受支持的 PNG/)
    assert.equal(state.stream, 0)
    assert.equal(state.savedImages, null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('command views candidates, preflights, and persists route plus optional effort without a model call', async () => {
  const { state, commands } = harness({})
  const command = commands[0]
  const signal = new AbortController().signal
  const info = await command.handler({ rawInput: '   ', signal })
  assert.equal(info.kind, 'success')
  assert.match(info.text, /未配置/)
  assert.match(info.text, /推理档/)
  assert.match(info.text, /\/visual-review-model mock-vision eye/) 
  const bad = await command.handler({ rawInput: 'only-provider', signal })
  assert.equal(bad.kind, 'error')
  const ok = await command.handler({ rawInput: ' mock-vision eye ', signal })
  assert.equal(ok.kind, 'success')
  assert.equal(state.edits.length, 1)
  assert.deepEqual(state.edits[0].entry, { id: 'visual-review' })
  assert.equal(state.edits[0].next.provider, 'mock-vision')
  assert.equal(state.edits[0].next.model, 'eye')
  assert.equal(state.edits[0].next.maxOutputTokens, 900)
  assert.equal(state.edits[0].next.reasoningEffort, '')
  const withEffort = await command.handler({ rawInput: 'mock-vision eye low', signal })
  assert.equal(withEffort.kind, 'success')
  assert.equal(state.edits.length, 2)
  assert.equal(state.edits[1].next.reasoningEffort, 'low')
  const rejected = await command.handler({ rawInput: 'mock-vision missing', signal })
  assert.equal(rejected.kind, 'error')
  assert.match(rejected.text, /未保存/)
  assert.equal(state.edits.length, 2)
  assert.equal(state.stream, 0)
})

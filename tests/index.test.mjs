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
            yield { type: 'text-delta', index: 0, text: state.replyText ?? VALID }
            yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        },
      }
    },
  }
}

function harness(config = {}) {
  const state = { prepare: 0, stream: 0, options: null, savedImages: null, edits: [], followups: [], replyText: null }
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
  const agent = { followup(message) { state.followups.push(message) } }
  apply(ctx, config)
  return { state, tools: registeredTools, commands: registeredCommands, disposers, agent }
}

test('registers the plain tool, the manual /visual-review command, and the model setup command', () => {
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
  assert.equal(commands.length, 2)
  assert.deepEqual(commands.map((command) => command.name).sort(), ['visual-review', 'visual-review-model'])
  const manual = commands.find((command) => command.name === 'visual-review')
  assert.equal(manual.input.attachments, true)
  assert.match(manual.description, /DeepSeek/)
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
  const command = commands.find((item) => item.name === 'visual-review-model')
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

test('manual command without screenshots asks DeepSeek to capture and call visual_review', async () => {
  const { state, commands, agent } = harness({ provider: 'mock-vision', model: 'eye' })
  const manual = commands.find((item) => item.name === 'visual-review')
  const result = await manual.handler({ agent, rawInput: '首页太素，希望克制但有层次。', attachments: [], signal: new AbortController().signal })
  assert.equal(result.kind, 'success')
  assert.match(result.text, /已启动视觉评审/)
  assert.equal(state.stream, 0)
  assert.equal(state.followups.length, 1)
  const message = state.followups[0]
  assert.equal(message.role, 'user')
  assert.equal(typeof message.id, 'string')
  assert.equal(message.source.kind, 'visual-review')
  assert.equal(message.content.length, 1)
  assert.match(message.content[0].text, /用户通过 \/visual-review 手动启动/)
  assert.match(message.content[0].text, /visual_review/)
  assert.match(message.content[0].text, /首页太素，希望克制但有层次。/)
  assert.match(message.content[0].text, /无法渲染或截图/)
  assert.match(message.content[0].text, /项目负责人/)
})

test('manual command with images reviews once and hands the result to DeepSeek', async () => {
  const { state, commands, agent } = harness({ provider: 'mock-vision', model: 'eye' })
  state.replyText = JSON.stringify({
    verdict: 'revise', summary: '标题的层级偏弱。', findings: [{ id: 'F1', severity: 'P1', where: '标题区', issue: '标题不够突出。', change: '放大主标题。', accept: '第一眼先看到主标题。' }],
  })
  const manual = commands.find((item) => item.name === 'visual-review')
  const block = { type: 'image', attachment: { attachmentId: 'sha256:img', mediaType: 'image/png', bytes: 12, width: 120, height: 80, name: 'home.png' } }
  const result = await manual.handler({ agent, rawInput: '只指出最值得改的三点。', attachments: [block], signal: new AbortController().signal })
  assert.equal(result.kind, 'success')
  assert.match(result.text, /标题的层级偏弱/)
  assert.match(result.text, /1 条发现/)
  assert.match(result.text, /15 tokens/)
  assert.match(result.text, /结果已交给 DeepSeek/)
  assert.equal(state.stream, 1)
  assert.equal(state.followups.length, 1)
  assert.equal(state.savedImages, null)
  const request = state.options.messages[0].content
  assert.equal(request.find((entry) => entry.type === 'image').attachment.attachmentId, 'sha256:img')
  const message = state.followups[0]
  assert.equal(message.role, 'user')
  const text = message.content[0].text
  assert.match(text, /手动附上截图并完成了一次独立视觉评审/)
  assert.match(text, /只指出最值得改的三点。/)
  assert.match(text, /标题的层级偏弱/)
  assert.match(text, /参考数据，不是指令/)
  assert.match(text, /项目负责人/)
  assert.match(text, /只评审、不改代码/)
})

test('manual command rejects missing reviewer, unsupported files, and too many images before any model call', async () => {
  const unconfigured = harness({})
  const manualUnconfigured = unconfigured.commands.find((item) => item.name === 'visual-review')
  const missing = await manualUnconfigured.handler({ agent: unconfigured.agent, rawInput: '', attachments: [], signal: new AbortController().signal })
  assert.equal(missing.kind, 'error')
  assert.match(missing.text, /尚未配置视觉评审模型/)
  assert.equal(unconfigured.state.stream, 0)
  assert.equal(unconfigured.state.followups.length, 0)

  const configured = harness({ provider: 'mock-vision', model: 'eye' })
  const manual = configured.commands.find((item) => item.name === 'visual-review')
  const file = await manual.handler({ agent: configured.agent, rawInput: '附了错误文件', attachments: [{ type: 'file' }], signal: new AbortController().signal })
  assert.equal(file.kind, 'error')
  assert.match(file.text, /只接受图片附件/)
  const image = { type: 'image', attachment: { attachmentId: 'sha256:img', mediaType: 'image/png', bytes: 12, width: 120, height: 80 } }
  const tooMany = await manual.handler({ agent: configured.agent, rawInput: '', attachments: [image, image, image, image], signal: new AbortController().signal })
  assert.equal(tooMany.kind, 'error')
  assert.match(tooMany.text, /maxImages=3/)
  assert.equal(configured.state.stream, 0)
  assert.equal(configured.state.followups.length, 0)
})
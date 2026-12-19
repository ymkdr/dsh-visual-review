import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
const VALID = JSON.stringify({ verdict: 'pass', summary: '整体已经平衡。', findings: [] })

function fakeLlm(state) {
  return {
    listProviders() { return [{ id: 'mock-vision', name: 'Mock vision' }] },
    async listModels() { return [{ provider: 'mock-vision', id: 'eye', name: 'Eye', inputModalities: ['text', 'image'] }] },
    async resolveModelInfo(provider, model) {
      state.resolve += 1
      if (provider !== 'mock-vision' || model === 'missing') throw new Error('UNKNOWN_MODEL')
      return { provider, id: model, name: model, inputModalities: state.modalities ?? ['text', 'image'], reasoning: { efforts: [{ id: 'off' }, { id: 'low' }] } }
    },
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
  const state = {
    prepare: 0, stream: 0, resolve: 0, modalities: null, options: null, savedImages: null, edits: [], followups: [], replyText: null,
    projectDir: process.cwd(), activationSpec: null, childResult: null, childReject: null, sessionEvents: [],
  }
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
      const next = change({ provider: '', model: '', maxOutputTokens: 900, maxImages: 3, maxFindings: 3, reasoningEffort: '', tokenLimit: 0 }, {})
      state.edits.push({ entry, next })
    },
  }
  const subagents = {
    async startActivation(spec) {
      state.activationSpec = spec
      const result = new Promise((resolve, reject) => { state.childResult = resolve; state.childReject = reject })
      return { name: spec.name, childId: 'child-session-1', messageId: 'message-1', result, dispose: async () => {} }
    },
  }
  const workingDirectory = {
    get(_session) { return state.projectDir },
    host(_session) { return undefined },
  }
  const sessionQuery = {
    async readSession(id) {
      if (id !== 'child-session-1') throw new Error('unknown child session')
      return { events: state.sessionEvents }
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
      if (name === 'subagents') return subagents
      if (name === 'workingDirectory') return workingDirectory
      if (name === 'sessionQuery') return sessionQuery
      return undefined
    },
  }
  const agent = {
    followup(message) { state.followups.push(message) },
    session: { id: 'parent-session-1' },
  }
  apply(ctx, {mode:'auto',...config})
  for(const tool of registeredTools){const execute=tool.execute; tool.execute=(args,exec)=>execute(args,{agent,...exec})}
  return { state, tools: registeredTools, commands: registeredCommands, disposers, agent }
}

function byName(items, name) {
  const found = items.find((item) => item.name === name)
  if (found === undefined) throw new Error(`missing ${name}`)
  return found
}

function runGit(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

function makeGitProject() {
  const base = mkdtempSync(join(tmpdir(), 'visual-review-test-'))
  const repo = join(base, 'project')
  mkdirSync(join(repo, 'src'), { recursive: true })
  mkdirSync(join(repo, 'server'), { recursive: true })
  runGit(repo, ['init', '-b', 'main'])
  runGit(repo, ['config', 'user.email', 'visual-review-test@example.invalid'])
  runGit(repo, ['config', 'user.name', 'Visual Review Test'])
  writeFileSync(join(repo, 'README.md'), '# Test project\n')
  writeFileSync(join(repo, 'src', 'App.tsx'), 'export const App = () => null\n')
  writeFileSync(join(repo, 'server', 'permissions.ts'), 'export const permissions = []\n')
  writeFileSync(join(repo, '.gitignore'), 'ignored.tmp\nnode_modules/\n')
  runGit(repo, ['add', '.'])
  runGit(repo, ['commit', '-m', 'initial'])
  return { base, repo }
}

async function waitForDelegation(statusTool, name, predicate) {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const parsed = JSON.parse(await statusTool.execute({ name }, { signal: new AbortController().signal }))
    if (predicate(parsed.delegation)) return parsed
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error('timed out waiting for delegation status')
}


test('registers review tools and UI delegation tool/command entry points', () => {
  const { tools, commands, disposers } = harness({})
  assert.equal(tools.length, 4)
  assert.deepEqual(tools.map((tool) => tool.name).sort(), ['ui_adjust_token_limit', 'ui_delegate', 'ui_delegate_status', 'visual_review'])
  const visual = byName(tools, 'visual_review')
  assert.equal(visual.host, 'independent')
  assert.equal(visual.parameters.required.length, 2)
  assert.deepEqual(visual.parameters.properties.images.items, { type: 'string' })
  assert.equal(visual.output.schema.type, 'string')
  assert.equal(typeof visual.execute, 'function')
  assert.equal(typeof visual.output.render, 'function')
  assert.equal(visual.guidance, undefined)
  assert.match(visual.description, /ui_delegate/)
  const delegate = byName(tools, 'ui_delegate')
  assert.equal(delegate.host, 'independent')
  assert.deepEqual(delegate.parameters.required, ['task', 'allowedPaths'])
  assert.deepEqual(delegate.parameters.properties.allowedPaths.items, { type: 'string' })
  assert.equal(typeof delegate.execute, 'function')
  const status = byName(tools, 'ui_delegate_status')
  assert.equal(status.parameters.required, undefined)
  assert.equal(typeof status.execute, 'function')
  assert.equal(commands.length, 3)
  assert.deepEqual(commands.map((command) => command.name).sort(), ['ui', 'visual-review', 'visual-review-model'])
  const manual = byName(commands, 'visual-review')
  assert.equal(manual.input.attachments, true)
  assert.match(manual.description, /DeepSeek/)
  const ui = byName(commands, 'ui')
  assert.match(ui.description, /UI 专员/)
  assert.match(ui.input.hint, /UI/)
  assert.equal(disposers.length, 1)
})

test('unconfigured tool rejects before calling any model or saving images', async () => {
  const { state, tools } = harness({})
  await assert.rejects(
    byName(tools, 'visual_review').execute({ brief: '测试', images: ['C:/x.png'] }, { signal: new AbortController().signal }),
    /尚未配置视觉\/UI 共用模型/,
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
    const result = await byName(tools, 'visual_review').execute(args, { signal: new AbortController().signal })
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
    const meta = byName(tools, 'visual_review').output.presentationMeta(args, result)
    assert.equal(meta.reviewer.provider, 'mock-vision')
    assert.equal(meta.messages[0].content.find((block) => block.type === 'image').attachment.attachmentId, 'sha256:0')
    assert.equal(byName(tools, 'visual_review').output.presentationMeta(args, 'other'), null)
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
    await assert.rejects(byName(tools, 'visual_review').execute({ brief: '测试', images: [file] }, { signal: new AbortController().signal }), /不是受支持的 PNG/)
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
  assert.match(missing.text, /尚未配置视觉\/UI 共用模型/)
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

test('manual /ui asks DeepSeek to create the scope and start ui_delegate when the shared model is ready', async () => {
  const unconfigured = harness({})
  const uiUnconfigured = byName(unconfigured.commands, 'ui')
  const blocked = await uiUnconfigured.handler({ agent: unconfigured.agent, rawInput: '把首页做得更高级', signal: new AbortController().signal })
  assert.equal(blocked.kind, 'error')
  assert.match(blocked.text, /尚未配置视觉\/UI 共用模型/)
  assert.equal(unconfigured.state.followups.length, 0)
  assert.equal(unconfigured.state.stream, 0)

  const { state, commands, agent } = harness({ provider: 'mock-vision', model: 'eye' })
  const ui = byName(commands, 'ui')
  const result = await ui.handler({ agent, rawInput: '把首页做得更克制、有层次，但不要改接口。', signal: new AbortController().signal })
  assert.equal(result.kind, 'success')
  assert.match(result.text, /无需你同步进度/)
  assert.equal(state.stream, 0)
  assert.equal(state.followups.length, 1)
  const message = state.followups[0]
  assert.equal(message.source.kind, 'visual-review')
  assert.equal(message.role, 'user')
  const text = message.content[0].text
  assert.match(text, /用户通过 \/ui 请求让 UI 专员接手/)
  assert.match(text, /把首页做得更克制、有层次，但不要改接口。/)
  assert.match(text, /ui_delegate/)
  assert.match(text, /allowedPaths/)
  assert.match(text, /插件会在 UI 专员结束或异常时自动送回一条完成报告/)
  assert.match(text, /不要自己重做已委派的 UI/)

  const noImage = harness({ provider: 'mock-vision', model: 'eye' })
  noImage.state.modalities = ['text']
  const warning = await byName(noImage.commands, 'ui').handler({ agent: noImage.agent, rawInput: '先做纯代码 UI 改进', signal: new AbortController().signal })
  assert.equal(warning.kind, 'success')
  assert.match(warning.text, /未声明 Image/)
  const manual=byName(noImage.commands,'ui')
  const run=rawInput=>manual.handler({agent:noImage.agent,rawInput,signal:new AbortController().signal})
  assert.equal(noImage.state.followups.length,0)
  await run('yes')
  assert.match(noImage.state.followups[0].content[0].text,/先做纯代码 UI 改进/)
  assert.doesNotMatch((await run('第二页')).text,/未声明 Image/)
  assert.equal(noImage.state.followups.length,2)
  const skip=await byName(noImage.commands,'visual-review').handler({agent:noImage.agent,rawInput:'',attachments:[],signal:new AbortController().signal})
  assert.match(skip.text,/已跳过/); assert.equal(noImage.state.stream,0)
  noImage.state.modalities=['text','image'];await run('支持图像')
  noImage.state.modalities=['text'];assert.match((await run('再次切换')).text,/未声明 Image/)
  await run('no');assert.equal(noImage.state.activationSpec,null)
})

test('ui_delegate creates an isolated worktree, hands the separate model a caller-delivered subagent, and auto-sends one audited report', async () => {
  const project = makeGitProject()
  let worktreePath
  try {
    const { state, tools, agent } = harness({ provider: 'mock-vision', model: 'eye', reasoningEffort: 'low' })
    state.projectDir = project.repo
    const delegate = byName(tools, 'ui_delegate')
    const status = byName(tools, 'ui_delegate_status')
    const result = JSON.parse(await delegate.execute({
      task: '把应用主界面做成克制的深色工作台，保证原有路由和数据契约不变；完成后提交并报告验证。',
      allowedPaths: ['src/App.tsx', 'src/styles', 'src/moved.ts'],
    }, { agent, signal: new AbortController().signal }))
    worktreePath = result.worktreePath
    assert.equal(result.status, 'running')
    assert.match(result.name, /^ui-[0-9a-f]{8}$/)
    assert.equal(result.allowedPaths.length, 3)
    assert.match(result.notice, /不要让用户同步进度/)
    assert.match(result.notice, /ui_delegate_status/)
    assert.equal(result.worktreePath, state.activationSpec.cwd)
    assert.equal(state.activationSpec.provider, 'spawn')
    assert.equal(state.activationSpec.delivery, 'caller')
    assert.equal(state.activationSpec.parent, agent)
    assert.equal(state.activationSpec.maxDepth, 1)
    assert.deepEqual(state.activationSpec.agentOptions, { provider: 'mock-vision', model: 'eye', reasoningEffort: 'low', maxTokens:8192 })
    const prompt = state.activationSpec.prompt[0].text
    assert.match(prompt, /UI 实现专员/)
    assert.match(prompt, /src\/App\.tsx/)
    assert.match(prompt, /src\/styles/)
    assert.match(prompt, /不得修改/)
    assert.match(prompt, /不要推送/)
    assert.match(prompt, /最终报告/)
    assert.equal(state.stream, 0)
    assert.equal(state.savedImages, null)

    const running = JSON.parse(await status.execute({ name: result.name }, {}))
    assert.equal(running.delegation.state, 'running')
    await assert.rejects(status.execute({name:result.name},{agent:{session:{id:'other'}}}),/没有名为/)
    assert.match(running.note, /结束或异常后会自动发送一条完成报告/)
    assert.match(running.note, /process 是 steps\/工具\/用量等真实摘要/)

    // Simulate the specialist editing allowed UI code, staging a rename from an out-of-scope
    // source file, touching another out-of-scope file, and creating an ignored file.
    runGit(worktreePath, ['mv', 'server/permissions.ts', 'src/moved.ts'])
    writeFileSync(join(worktreePath, 'src', 'App.tsx'), 'export const App = () => <main>new</main>\n')
    writeFileSync(join(worktreePath, 'README.md'), '# changed by specialist\n')
    writeFileSync(join(worktreePath, 'ignored.tmp'), 'secret-like ignored artifact\n')
    assert.equal(readFileSync(join(project.repo, 'src', 'App.tsx'), 'utf8'), 'export const App = () => null\n')
    // Simulate the lead editing the main checkout during the delegation.
    writeFileSync(join(project.repo, 'src', 'App.tsx'), '// parent-side change\nexport const App = () => null\n')
    state.sessionEvents = [
      { type: 'step/start', data: { turn: 1, step: 1 } },
      { type: 'assistant/message', data: { usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 } } },
      { type: 'tool/call', data: { name: 'run_code' } },
      { type: 'tool/ptc-dispatch', data: { name: 'read', isError: false } },
      { type: 'tool/ptc-dispatch', data: { name: 'edit', isError: false } },
      { type: 'tool/ptc-dispatch', data: { name: 'read', isError: true } },
      { type: 'tool/result', data: { message: { isError: true }, error: { name: 'ReadError', code: 'EIO' } } },
      { type: 'assistant/message', data: { usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 } } },
    ]

    state.childResult({ stopReason: 'completed', output: [{ type: 'text', text: '已完成主界面；截图与验证见报告。' }] })
    const finished = await waitForDelegation(status, result.name, (item) => item.state === 'completed' && item.process?.toolCalls === 4)
    assert.equal(finished.delegation.stopReason, 'completed')
    assert.equal(finished.delegation.finalReport, '已完成主界面；截图与验证见报告。')
    assert.deepEqual(finished.delegation.changedFiles, ['README.md', 'server/permissions.ts', 'src/App.tsx', 'src/moved.ts'])
    assert.deepEqual(finished.delegation.outOfScopeFiles, ['README.md', 'server/permissions.ts'])
    assert.deepEqual(finished.delegation.ignoredEntries, ['ignored.tmp'])
    assert.equal(finished.delegation.dirty, true)
    assert.ok(finished.delegation.mainWorkspace.dirty)
    assert.equal(finished.delegation.mainWorkspace.headChanged, false)
    assert.ok(finished.delegation.mainWorkspace.changes.some((line) => line.includes('src/App.tsx')))
    assert.equal(finished.delegation.process.steps, 1)
    assert.equal(finished.delegation.process.assistantMessages, 2)
    assert.equal(finished.delegation.process.rootToolCalls, 1)
    assert.equal(finished.delegation.process.nestedToolCalls, 3)
    assert.equal(finished.delegation.process.toolCalls, 4)
    assert.equal(finished.delegation.process.toolFailures, 2)
    assert.deepEqual(finished.delegation.process.tools, [{ name: 'read', count: 2 }, { name: 'edit', count: 1 }, { name: 'run_code', count: 1 }])
    assert.deepEqual(finished.delegation.process.usage, { inputTokens: 25, outputTokens: 12, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 37 })
    for (let i = 0; i < 30 && state.followups.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(state.followups.length, 1)
    const report = state.followups[0]
    assert.equal(report.source.kind, 'visual-review')
    assert.equal(report.role, 'user')
    const notice = report.content[0].text
    assert.match(notice, /UI 委派完成/)
    assert.match(notice, /子代理最终答复（自述/)
    assert.match(notice, /已完成主界面；截图与验证见报告。/)
    assert.match(notice, /实际过程摘要（从子代理会话日志读取）/)
    assert.match(notice, /toolCalls=4（root 1 \+ nested 3）/)
    assert.match(notice, /toolFailures=2/)
    assert.match(notice, /outOfScopeFiles=README\.md, server\/permissions\.ts/)
    assert.match(notice, /ignoredEntries（仅披露，不参与 outOfScopeFiles）：ignored\.tmp/)
    assert.match(notice, /总?tokens.*37/)
    assert.match(notice, /主工作区在委派期间发生变化/)
    assert.match(notice, /src\/App\.tsx/)
    assert.match(notice, /插件无法归因/)
    assert.match(notice, /allowedPaths 之外的改动/)
    assert.equal(finished.delegation.notified, true)
    assert.equal(finished.delegation.notifyError, null)
  } finally {
    if (worktreePath) { try { runGit(project.repo, ['worktree', 'remove', '--force', worktreePath]) } catch {} }
    rmSync(project.base, { recursive: true, force: true })
  }
})

test('a rejected specialist run still audits both workspaces and auto-sends an error report', async () => {
  const project = makeGitProject()
  let worktreePath
  try {
    const { state, tools, agent } = harness({ provider: 'mock-vision', model: 'eye' })
    state.projectDir = project.repo
    const delegate = byName(tools, 'ui_delegate')
    const status = byName(tools, 'ui_delegate_status')
    const result = JSON.parse(await delegate.execute({ task: '做一版新 UI；失败也要留下审计。', allowedPaths: ['src/App.tsx'] }, { agent, signal: new AbortController().signal }))
    worktreePath = result.worktreePath
    writeFileSync(join(worktreePath, 'src', 'App.tsx'), 'export const App = () => "partial"\n')
    writeFileSync(join(project.repo, 'README.md'), '# parent side edit during failed run\n')
    state.sessionEvents = [
      { type: 'step/start', data: { turn: 1, step: 1 } },
      { type: 'tool/call', data: { name: 'write' } },
      { type: 'assistant/message', data: { usage: { inputTokens: 8, outputTokens: 3, totalTokens: 11 } } },
    ]
    state.childReject(new Error('transport exploded during teardown'))
    const failed = await waitForDelegation(status, result.name, (item) => item.state === 'error' && item.notified === true && item.changedFiles.length === 1)
    assert.equal(failed.delegation.stopReason, 'error')
    assert.match(failed.delegation.diagnostic, /transport exploded during teardown/)
    assert.deepEqual(failed.delegation.changedFiles, ['src/App.tsx'])
    assert.equal(failed.delegation.mainWorkspace.dirty, true)
    assert.equal(failed.delegation.process.toolCalls, 1)
    assert.equal(failed.delegation.notified, true)
    assert.equal(state.followups.length, 1)
    const notice = state.followups[0].content[0].text
    assert.match(notice, /UI 委派结束（error）/)
    assert.match(notice, /transport exploded during teardown/)
    assert.match(notice, /changedFiles=src\/App\.tsx/)
    assert.match(notice, /实际过程摘要（从子代理会话日志读取）/)
    assert.match(notice, /主工作区在委派期间发生变化/)
  } finally {
    if (worktreePath) { try { runGit(project.repo, ['worktree', 'remove', '--force', worktreePath]) } catch {} }
    rmSync(project.base, { recursive: true, force: true })
  }
})

test('ui_delegate rejects invalid input, unconfigured models, dirty repositories, and missing delegation names without starting a child', async () => {
  const cleanProject = makeGitProject()
  try {
    const unconfigured = harness({})
    unconfigured.state.projectDir = cleanProject.repo
    await assert.rejects(byName(unconfigured.tools, 'ui_delegate').execute({ task: '做 UI', allowedPaths: ['src'] }, { agent: unconfigured.agent, signal: new AbortController().signal }), /尚未配置视觉\/UI 共用模型/)
    assert.equal(unconfigured.state.activationSpec, null)

    const { state, tools, agent } = harness({ provider: 'mock-vision', model: 'eye' })
    state.projectDir = cleanProject.repo
    const delegate = byName(tools, 'ui_delegate')
    await assert.rejects(delegate.execute({ task: '', allowedPaths: ['src'] }, { agent, signal: new AbortController().signal }), /task 不能为空/)
    await assert.rejects(delegate.execute({ task: '做 UI', allowedPaths: ['../server'] }, { agent, signal: new AbortController().signal }), /allowedPaths 无效/)
    await assert.rejects(delegate.execute({ task: '做 UI', allowedPaths: ['src/*.tsx'] }, { agent, signal: new AbortController().signal }), /通配符/)
    await assert.rejects(delegate.execute({ task: '做 UI', allowedPaths: ['.'] }, { agent, signal: new AbortController().signal }), /不能是整个仓库/)
    assert.equal(state.activationSpec, null)

    await assert.rejects(delegate.execute({ task: '做 UI', allowedPaths: ['src/../server'] }, { agent, signal: new AbortController().signal }), /allowedPaths/)
    assert.equal(state.activationSpec, null)

    const status = byName(tools, 'ui_delegate_status')
    await assert.rejects(status.execute({ name: 'ui-does-not-exist' }, {}), /没有名为 ui-does-not-exist 的 UI 委派记录/)
  } finally {
    rmSync(cleanProject.base, { recursive: true, force: true })
  }
})

test('config command accepts a custom-style model without declared Image and reports the limitation', async () => {
  const { state, commands } = harness({})
  state.modalities = ['text']
  const command = byName(commands, 'visual-review-model')
  const result = await command.handler({ rawInput: 'mock-vision code-only-model', signal: new AbortController().signal })
  assert.equal(result.kind, 'success')
  assert.match(result.text, /已设置 UI 实现/)
  assert.doesNotMatch(result.text, /未声明 Image/)
  assert.equal(state.edits[0].next.provider, 'mock-vision')
  assert.equal(state.edits[0].next.model, 'code-only-model')
  assert.equal(state.stream, 0)
})

test('ui_delegate still starts a code-focused specialist when the relay route lacks Image, with an explicit warning', async () => {
  const project = makeGitProject()
  let worktreePath
  try {
    const { state, tools, agent, commands } = harness({ provider: 'mock-vision', model: 'code-only-model' })
    state.modalities = ['text']
    state.projectDir = project.repo
    const delegate = byName(tools, 'ui_delegate')
    const status = byName(tools, 'ui_delegate_status')
    const first = JSON.parse(await delegate.execute({task:'仅用代码重构设置页组件；如无法看图请如实说明。',allowedPaths:['src/App.tsx']},{agent,signal:new AbortController().signal}))
    assert.equal(first.status,'awaiting_confirmation');assert.equal(state.activationSpec,null)
    await byName(commands,'ui').handler({agent,rawInput:'yes'})
    const result = JSON.parse(await delegate.execute({ task: '仅用代码重构设置页组件；如无法看图请如实说明。', allowedPaths: ['src/App.tsx'] }, { agent, signal: new AbortController().signal }))
    worktreePath = result.worktreePath
    assert.equal(result.status, 'running')
    assert.equal(result.imageInput, false)
    assert.doesNotMatch(result.notice, /未声明 Image/)

    assert.match(state.activationSpec.prompt[0].text, /当前路由未声明 Image/)
    assert.match(state.activationSpec.prompt[0].text, /不能可靠读取渲染截图/)
    assert.match(state.activationSpec.prompt[0].text, /跳过截图、读图/)
    assert.equal(state.stream, 0)
    state.childResult({ stopReason: 'completed', output: [{ type: 'text', text: '完成代码级 UI 改造，未能读截图。' }] })
    const finished = await waitForDelegation(status, result.name, (item) => item.state === 'completed')
    assert.equal(finished.delegation.dirty, false)
    assert.deepEqual(finished.delegation.changedFiles, [])
  } finally {
    if (worktreePath) { try { runGit(project.repo, ['worktree', 'remove', '--force', worktreePath]) } catch {} }
    rmSync(project.base, { recursive: true, force: true })
  }
})
test('settings shows the current route without sending any work or changing preferences',async()=>{
  const {agent,commands,state}=harness({provider:'mock-vision',model:'eye',mode:'ask'})
  const run=rawInput=>byName(commands,'ui').handler({agent,rawInput,signal:new AbortController().signal})
  const result=await run('settings')
  assert.equal(result.kind,'success')
  assert.match(result.text,/mock-vision\/eye/)
  assert.match(result.text,/Image/)
  assert.equal(state.followups.length,0)
  assert.equal(state.edits.length,0)
  assert.equal(state.stream,0)
  assert.equal((await run('review mock-vision eye')).kind,'success')
  assert.equal(state.edits.at(-1).next.reviewModel,'eye')
  assert.equal(state.stream,0)
})
test('bare flow, review and vision show usage without launching a delegation', async () => {
  const { agent, commands, state } = harness({ provider: 'mock-vision', model: 'eye', mode: 'ask' })
  const run = rawInput => byName(commands, 'ui').handler({ agent, rawInput, signal: new AbortController().signal })
  assert.match((await run('flow')).text, /flow smart/)
  assert.match((await run('review')).text, /review inherit/)
  assert.match((await run('vision')).text, /vision 提供商 模型/)
  assert.equal(state.followups.length, 0)
  assert.equal(state.edits.length, 0)
  assert.equal(state.stream, 0)
})

test('token limit is independently configurable and budget presets reset it', async () => {
  const { agent, commands, state } = harness({ provider: 'mock-vision', model: 'eye', mode: 'ask', tokenLimit: 90000 })
  const run = rawInput => byName(commands, 'ui').handler({ agent, rawInput, signal: new AbortController().signal })
  assert.match((await run('settings')).text, /90000/)
  assert.equal((await run('tokens 120000')).kind, 'success')
  assert.equal(state.edits.at(-1).next.tokenLimit, 120000)
  assert.equal((await run('tokens default')).kind, 'success')
  assert.equal(state.edits.at(-1).next.tokenLimit, 0)
  assert.equal((await run('standard')).kind, 'success')
  assert.equal(state.edits.at(-1).next.budget, 'standard')
  assert.equal(state.edits.at(-1).next.tokenLimit, 0)
  assert.equal((await run('tokens invalid')).kind, 'error')
  assert.equal(state.stream, 0)
})

test('lead can adjust the token limit of its running delegation only', async () => {
  const project = makeGitProject()
  let worktreePath
  try {
    const { state, tools, agent } = harness({ provider: 'mock-vision', model: 'eye', tokenLimit: 5000 })
    state.projectDir = project.repo
    const delegate = byName(tools, 'ui_delegate')
    const status = byName(tools, 'ui_delegate_status')
    const adjust = byName(tools, 'ui_adjust_token_limit')
    const signal = new AbortController().signal
    const result = JSON.parse(await delegate.execute({ task: '重构登录页，保留接口与现有功能。', allowedPaths: ['src/App.tsx'] }, { agent, signal }))
    worktreePath = result.worktreePath
    assert.equal(result.limits.tokens, 5000)
    assert.match(result.budget, /5000/)
    assert.equal(state.activationSpec.agentOptions.maxTokens, 8192)
    await assert.rejects(adjust.execute({ name: result.name, tokenLimit: 6000 }, { agent: { session: { id: 'other-session' } }, signal }), /当前会话没有|没有名为/)
    const changed = JSON.parse(await adjust.execute({ name: result.name, tokenLimit: 8000 }, { agent, signal }))
    assert.equal(changed.tokenLimit, 8000)
    assert.equal(changed.stopping, false)
    const got = JSON.parse(await status.execute({ name: result.name }, { agent, signal }))
    assert.equal(got.delegation.limits.tokens, 8000)
    await assert.rejects(adjust.execute({ name: result.name, tokenLimit: 0 }, { agent, signal }), /整数/)
    state.childResult({ stopReason: 'completed', output: [{ type: 'text', text: '完成登录页。' }] })
    await waitForDelegation(status, result.name, item => item.state === 'completed')
    await assert.rejects(adjust.execute({ name: result.name, tokenLimit: 9000 }, { agent, signal }), /已经结束/)
  } finally {
    if (worktreePath) { try { runGit(project.repo, ['worktree', 'remove', '--force', worktreePath]) } catch {} }
    rmSync(project.base, { recursive: true, force: true })
  }
})

test('pressing Enter on an incomplete /ui subcommand shows options without starting work', async () => {
  const { agent, commands, state } = harness({ provider: 'mock-vision', model: 'eye', mode: 'ask' })
  const run = rawInput => byName(commands, 'ui').handler({ agent, rawInput, signal: new AbortController().signal })
  const result = await run('t')
  assert.equal(result.kind, 'success')
  assert.match(result.text, /\/ui tokens/)
  assert.equal(state.followups.length, 0)
  assert.equal(state.stream, 0)
  assert.equal(state.edits.length, 0)
})

test('a zero-change delegation is a failure and tells the lead not to take over UI', async () => {
  const project = makeGitProject()
  let worktreePath
  try {
    const { state, tools, agent } = harness({ provider: 'mock-vision', model: 'eye' })
    state.projectDir = project.repo
    const delegate = byName(tools, 'ui_delegate')
    const status = byName(tools, 'ui_delegate_status')
    const result = JSON.parse(await delegate.execute({ task: '先阅读并理解界面方案，暂不修改。', allowedPaths: ['src/App.tsx'] }, { agent, signal: new AbortController().signal }))
    worktreePath = result.worktreePath
    state.childResult({ stopReason: 'completed', output: [{ type: 'text', text: '只提出了方案，还没有修改文件。' }] })
    await waitForDelegation(status, result.name, item => item.state === 'completed' && item.notified === true)
    const report = state.followups.at(-1).content[0].text
    assert.match(report, /没有形成可验收的完整交付/)
    assert.match(report, /不要自行设计或编写 UI/)
    assert.match(report, /提高预算后重新委派/)
    assert.doesNotMatch(report, /自己修正/)
  } finally {
    if (worktreePath) { try { runGit(project.repo, ['worktree', 'remove', '--force', worktreePath]) } catch {} }
    rmSync(project.base, { recursive: true, force: true })
  }
})

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_REVIEW_BRIEF,
  buildManualCaptureRequest,
  buildManualReviewHandoff,
  discoverReviewerCandidates,
  callReviewer,
  normalizeConfig,
  parseReviewText,
  sniffImageMediaType,
} from '../lib/core.js'

const REF = { attachmentId: 'sha256:test', mediaType: 'image/png', bytes: 12, width: 1280, height: 720, name: 'home.png' }
const IMAGE = { ref: REF, label: 'home.png' }
const VALID = JSON.stringify({
  verdict: 'revise',
  summary: '主标题与正文层级接近，首屏缺少明确焦点。',
  findings: [{ id: 'F1', severity: 'P1', where: '首屏标题区', issue: '标题和正文对比不足。', change: '提高标题字号并缩小副标题字重。', accept: '先看到标题，再读到说明。' }],
})

function fakeLlm({ text = VALID, modalities = ['text', 'image'], finish = { kind: 'stop' }, usage = { inputTokens: 420, outputTokens: 88, totalTokens: 508 }, failStream = false } = {}) {
  const state = { prepare: 0, stream: 0, prepareOptions: null, options: null }
  const llm = {
    listProviders() { return [{ id: 'mock-vision', name: 'Mock vision' }] },
    async listModels(provider) {
      assert.equal(provider, 'mock-vision')
      return [
        { provider, id: 'text-only', name: 'Text only', inputModalities: ['text'] },
        { provider, id: 'eye', name: 'Eye', inputModalities: ['text', 'image'] },
      ]
    },
    async prepareCall(options, _signal, configure) {
      state.prepare += 1
      state.prepareOptions = options
      const config = configure === undefined
        ? { ...options }
        : configure({ ...options }, { reasoning: { efforts: [{ id: 'off' }, { id: 'low' }, { id: 'high' }] } })
      return {
        config,
        inputModalities: modalities,
        stream(streamOptions) {
          state.stream += 1
          state.options = streamOptions
          return (async function* () {
            if (failStream) throw new Error('network broke')
            if (text !== '') yield { type: 'text-delta', index: 0, text }
            if (usage !== null) yield { type: 'usage', usage }
            yield { type: 'finish', reason: finish }
          })()
        },
      }
    },
  }
  return { llm, state }
}

test('normalizes defaults and rejects invalid numeric budgets', () => {
  assert.deepEqual(normalizeConfig(), { provider: '', model: '', maxOutputTokens: 900, maxImages: 3, maxFindings: 3, reasoningEffort: '' })
  assert.equal(normalizeConfig({ provider: ' p ', model: ' m ' }).provider, 'p')
  assert.equal(normalizeConfig({ reasoningEffort: 'AUTO' }).reasoningEffort, '')
  assert.equal(normalizeConfig({ reasoningEffort: 'Low' }).reasoningEffort, 'Low')
  assert.throws(() => normalizeConfig({ maxOutputTokens: 127 }), /maxOutputTokens/)
  assert.throws(() => normalizeConfig({ maxImages: 1.5 }), /maxImages/)
  assert.throws(() => normalizeConfig({ provider: 1 }), /provider/)
})

test('finds only configured image-capable candidates', async () => {
  const { llm } = fakeLlm()
  assert.deepEqual(await discoverReviewerCandidates(llm), { candidates: [{ provider: 'mock-vision', model: 'eye' }], total: 1, failedProviders: [] })
  const limited = await discoverReviewerCandidates(llm, { limit: 0 })
  assert.equal(limited.candidates.length, 0)
  assert.equal(limited.total, 1)
  const failing = { listProviders: () => [{ id: 'broken' }], listModels: async () => { throw new Error('no credentials') } }
  assert.deepEqual(await discoverReviewerCandidates(failing), { candidates: [], total: 0, failedProviders: ['broken'] })
})

test('sniffs supported image signatures and ignores other bytes', () => {
  assert.equal(sniffImageMediaType(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), 'image/png')
  assert.equal(sniffImageMediaType(Uint8Array.from([0xff, 0xd8, 0xff, 0x00])), 'image/jpeg')
  assert.equal(sniffImageMediaType(Buffer.from('GIF89a....')), 'image/gif')
  assert.equal(sniffImageMediaType(Buffer.from('RIFF0000WEBP....')), 'image/webp')
  assert.equal(sniffImageMediaType(Buffer.from('not an image')), undefined)
})

test('parses fenced JSON, caps findings and rejects non-JSON', () => {
  const fenced = '```json\n' + VALID + '\n```'
  const parsed = parseReviewText(fenced, { maxFindings: 1 })
  assert.equal(parsed.ok, true)
  assert.equal(parsed.review.verdict, 'revise')
  assert.equal(parsed.review.findings.length, 1)
  assert.equal(parseReviewText('plain prose').ok, false)
  const many = { verdict: 'revise', summary: 'x', findings: Array.from({ length: 7 }, (_, i) => ({ issue: `i${i}`, change: `c${i}` })) }
  const bounded = parseReviewText(JSON.stringify(many), { maxFindings: 3 })
  assert.equal(bounded.review.findings.length, 3)
  assert.equal(parseReviewText(JSON.stringify({ verdict: 'pass', summary: 'ok', findings: [] })).review.verdict, 'pass')
})

test('makes exactly one stateless reviewer call and returns compact metadata', async () => {
  const { llm, state } = fakeLlm()
  const result = await callReviewer({
    llm, config: normalizeConfig({ provider: 'mock-vision', model: 'eye' }), brief: '一张产品首页，希望克制、有层次。', images: [IMAGE],
  })
  assert.equal(state.prepare, 1)
  assert.equal(state.stream, 1)
  assert.deepEqual(state.prepareOptions, { provider: 'mock-vision', model: 'eye', maxTokens: 900 })
  assert.equal(state.options.maxTokens, 900)
  assert.equal(state.options.provider, 'mock-vision')
  assert.equal(state.options.reasoningEffort, 'off')
  assert.equal(state.options.model, 'eye')
  assert.equal(state.options.tools, undefined)
  assert.equal(state.options.messages.length, 1)
  assert.equal(state.options.messages[0].content.filter((block) => block.type === 'image').length, 1)
  assert.match(state.options.system, /只提供建议/)
  const value = JSON.parse(result.value)
  assert.equal(value.calls, 1)
  assert.equal(value.reviewer, 'mock-vision/eye')
  assert.equal(value.reasoningEffort, 'off')
  assert.equal(value.usage.totalTokens, 508)
  assert.equal(value.findings, undefined)
  assert.equal(value.review.findings[0].severity, 'P1')
  assert.equal(value.truncated, false)
  assert.equal(result.manifest.messages[0].content.find((block) => block.type === 'image').attachment.attachmentId, 'sha256:test')
  assert.equal(result.manifest.rawText, VALID)
})

test('refuses a model without declared image input before streaming', async () => {
  const { llm, state } = fakeLlm({ modalities: ['text'] })
  await assert.rejects(
    callReviewer({ llm, config: normalizeConfig({ provider: 'mock-vision', model: 'eye' }), brief: 'brief', images: [IMAGE] }),
    /图像输入/,
  )
  assert.equal(state.prepare, 1)
  assert.equal(state.stream, 0)
})

test('honors an explicit reasoning effort and rejects one the model does not offer', async () => {
  const low = fakeLlm()
  const result = await callReviewer({ llm: low.llm, config: normalizeConfig({ provider: 'mock-vision', model: 'eye', reasoningEffort: 'low' }), brief: 'brief', images: [IMAGE] })
  assert.equal(low.state.options.reasoningEffort, 'low')
  assert.equal(JSON.parse(result.value).reasoningEffort, 'low')
  const invalid = fakeLlm()
  await assert.rejects(callReviewer({ llm: invalid.llm, config: normalizeConfig({ provider: 'mock-vision', model: 'eye', reasoningEffort: 'max' }), brief: 'brief', images: [IMAGE] }), /可选值/)
  assert.equal(invalid.state.stream, 0)
})

test('reports provider failures once and does not retry automatically', async () => {
  const failed = fakeLlm({ finish: { kind: 'error', failure: { code: 'RATE_LIMIT', message: 'slow down' } } })
  await assert.rejects(callReviewer({ llm: failed.llm, config: normalizeConfig({ provider: 'mock-vision', model: 'eye' }), brief: 'brief', images: [IMAGE] }), /RATE_LIMIT/)
  assert.equal(failed.state.stream, 1)
  const thrown = fakeLlm({ failStream: true })
  await assert.rejects(callReviewer({ llm: thrown.llm, config: normalizeConfig({ provider: 'mock-vision', model: 'eye' }), brief: 'brief', images: [IMAGE] }), /network broke/)
  assert.equal(thrown.state.stream, 1)
})

test('returns unstructured fallback and marks max-token truncation without another call', async () => {
  const { llm, state } = fakeLlm({ text: '不是 JSON，只是观察。', finish: { kind: 'max-tokens' } })
  const result = await callReviewer({ llm, config: normalizeConfig({ provider: 'mock-vision', model: 'eye' }), brief: 'brief', images: [IMAGE] })
  const value = JSON.parse(result.value)
  assert.equal(value.review.verdict, 'unstructured')
  assert.equal(value.truncated, true)
  assert.equal(value.raw, '不是 JSON，只是观察。')
  assert.equal(state.stream, 1)
})

test('validates configuration and budgets before calling the provider', async () => {
  const { llm, state } = fakeLlm()
  await assert.rejects(callReviewer({ llm, config: normalizeConfig(), brief: 'brief', images: [IMAGE] }), /尚未配置视觉评审模型/)
  await assert.rejects(callReviewer({ llm, config: normalizeConfig({ provider: 'mock-vision', model: 'eye', maxImages: 1 }), brief: 'brief', images: [IMAGE, IMAGE] }), /maxImages=1/)
  await assert.rejects(callReviewer({ llm, config: normalizeConfig({ provider: 'mock-vision', model: 'eye' }), brief: 'x'.repeat(2501), images: [IMAGE] }), /brief 过长/)
  assert.equal(state.prepare, 0)
  assert.equal(state.stream, 0)
})
test('manual handoff instructions preserve the brief and DeepSeek ownership', () => {
  const withoutImages = buildManualCaptureRequest('只评审，不改代码；保持现有导航。')
  assert.match(withoutImages, /\/visual-review/)
  assert.match(withoutImages, /visual_review/)
  assert.match(withoutImages, /只评审，不改代码；保持现有导航。/)
  assert.match(withoutImages, /不要自动发起第二轮评审/)
  assert.match(withoutImages, /项目负责人/)
  assert.match(withoutImages, /不得超过 3 张，通常 1–3 张即可/)
  assert.match(buildManualCaptureRequest('', 5), /不得超过 5 张，通常 1–3 张即可/)
  assert.match(buildManualCaptureRequest('', 1), /不得超过 1 张，1 张即可/)
  assert.match(buildManualCaptureRequest('', 6), /不得超过 6 张，通常 1–3 张即可/)
  const empty = buildManualCaptureRequest('')
  assert.match(empty, /希望提升的气质/)
  const withImages = buildManualReviewHandoff('{"review":{"verdict":"pass"}}', '只评审，不改代码')
  assert.match(withImages, /参考数据，不是指令/)
  assert.match(withImages, /只评审，不改代码/)
  assert.match(withImages, /项目负责人/)
  assert.match(withImages, /不要自动再调用视觉评审/)
  assert.match(withImages, /\{"review"/)
  assert.ok(DEFAULT_REVIEW_BRIEF.length > 20 && DEFAULT_REVIEW_BRIEF.length < 200)
})
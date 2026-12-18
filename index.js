/** DSH Host plugin: one on-demand, bounded visual reviewer tool. */
import { readFile, stat } from 'node:fs/promises'
import { basename, isAbsolute, resolve as resolvePath } from 'node:path'
import {
  MAX_BRIEF_CHARS,
  discoverReviewerCandidates,
  callReviewer,
  configError,
  normalizeConfig,
  prepareReviewer,
  sniffImageMediaType,
} from './lib/core.js'

export const name = 'visual-review'
export const inject = ['tools']

const manifests = new Map()
const MAX_REMEMBERED_MANIFESTS = 32

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/** Materialize local screenshots through DSH's attachment service. */
async function loadImages(paths, attachments, limit, signal) {
  if (!Array.isArray(paths) || paths.length === 0) throw new Error('images 不能为空：请提供至少一张已保存的界面截图路径。')
  if (paths.length > limit) throw new Error(`本次传入 ${paths.length} 张截图，超过 maxImages=${limit}；请精选最有代表性的截图或调整配置。`)
  const absolute = []
  for (const rawPath of paths) {
    if (typeof rawPath !== 'string' || rawPath.trim() === '') throw new Error('images 中每一项都必须是非空路径字符串。')
    if (!isAbsolute(rawPath.trim())) throw new Error(`截图必须使用绝对路径：${rawPath}`)
    absolute.push(resolvePath(rawPath.trim()))
  }
  if (new Set(absolute).size !== absolute.length) throw new Error('images 中有重复路径；请移除重复项，避免重复计费。')
  const maxBytes = attachments.imageLimits.maxImageBytes
  const accepted = attachments.imageLimits.mediaTypes
  const inputs = []
  for (const filePath of absolute) {
    let info
    try {
      info = await stat(filePath)
    } catch (error) {
      throw new Error(`无法读取截图 ${filePath}：${messageOf(error)}`)
    }
    if (!info.isFile()) throw new Error(`截图不是普通文件：${filePath}`)
    if (info.size > maxBytes) throw new Error(`截图 ${basename(filePath)} 超过附件大小上限（${maxBytes} 字节）；请缩小图片后重试。`)
    let data
    try {
      data = await readFile(filePath, { signal })
    } catch (error) {
      if (signal?.aborted) throw error
      throw new Error(`无法读取截图 ${filePath}：${messageOf(error)}`)
    }
    const mediaType = sniffImageMediaType(data)
    if (mediaType === undefined) throw new Error(`截图 ${basename(filePath)} 不是受支持的 PNG、JPEG、WebP 或 GIF 图像。`)
    if (!accepted.includes(mediaType)) throw new Error(`当前 DSH 附件服务不接受 ${mediaType} 图像。`)
    inputs.push({ data, mediaType, name: basename(filePath) })
  }
  const refs = await attachments.saveImages(inputs)
  return refs.map((ref, position) => ({ ref, label: basename(absolute[position]) }))
}

async function describeAvailable(llm) {
  if (llm === undefined) return '当前没有可用的模型服务。'
  let result
  try {
    result = await discoverReviewerCandidates(llm)
  } catch (error) {
    return `模型目录读取失败：${messageOf(error)}。仍可手动执行 /visual-review-model <provider> <model> [effort]。`
  }
  const lines = []
  if (result.candidates.length === 0) {
    lines.push('当前没有已配置且声明支持图像输入的模型。请先在 Settings → Models 添加模型并勾选 Image。')
  } else {
    lines.push('可复制的视觉评审候选（命令为 provider 与 model 两个参数）：')
    for (const item of result.candidates) lines.push(`  /visual-review-model ${item.provider} ${item.model}`)
  }
  if (result.total > result.candidates.length) lines.push(`仅显示前 ${result.candidates.length} 个候选，共 ${result.total} 个；其余请按同样语法手动填写 Provider ID 与模型 ID。`)
  if (result.failedProviders.length > 0) lines.push(`另有 ${result.failedProviders.length} 个路由的模型目录读取失败：${result.failedProviders.join(', ')}。这不代表它们没有视觉模型；可手动填写或到 Models 页检查。`)
  return lines.join('\n')
}

export function apply(ctx, rawConfig) {
  // No Config export is required: normalizeConfig validates every field and lets
  // configEditor's next activation reject a bad /visual-review-model value.
  const config = normalizeConfig(rawConfig ?? {})
  ctx.effect(() => () => { manifests.clear() })

  // Plain ToolDefinition object: a locally linked bundle cannot resolve
  // @deepseek-ai/* imports, so the only imports here are Node built-ins.
  ctx.tools.register({
    name: 'visual_review',
    description: 'Request an independent aesthetic critique of rendered UI from the configured vision reviewer, then YOU decide what to apply. Use only for frontend look-and-feel, only with saved screenshot paths, and not repeatedly without a new render. Returns at most a few ranked, minimal findings; it never edits code.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['brief', 'images'],
      properties: {
        brief: {
          type: 'string',
          description: 'Concise brief: screen purpose, intended feel, hard constraints, and what must not change. Keep it under 1200 characters.',
        },
        images: {
          type: 'array',
          items: { type: 'string' },
          description: 'Absolute paths to saved screenshots (PNG, JPEG, WebP, or GIF) in review order; default cap is 3. Capture the real rendered page first; do not pass HTML source or guessed paths.',
        },
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
      presentationMeta: (_args, value) => manifests.get(value) ?? null,
    },
    host: 'independent',
    async execute(args, exec) {
      if (args === null || typeof args !== 'object' || Array.isArray(args)) throw new Error('visual_review 的参数必须是 { brief, images } 对象。')
      const briefInput = args.brief
      const imagesInput = args.images
      const llm = ctx.get('llm')
      if (llm === undefined) throw new Error('当前环境没有可用的 DSH 模型服务（ctx.llm）。')
      const attachments = ctx.get('attachments')
      if (attachments === undefined) throw new Error('当前环境没有可用的附件服务（ctx.attachments），无法安全读取截图。')
      const brief = typeof briefInput === 'string' ? briefInput.trim() : ''
      if (brief === '') throw new Error('brief 不能为空：请概述页面目标、期望气质和不可改动的约束。')
      if (brief.length > MAX_BRIEF_CHARS) throw new Error(`brief 过长（${brief.length} 字符）；请压缩到 ${MAX_BRIEF_CHARS} 字符以内，只保留目标、约束与不可改动项。`)
      if (!config.provider || !config.model) {
        const hint = await describeAvailable(llm)
        throw new Error(`${configError().message}\n${hint}`)
      }
      if (!Array.isArray(imagesInput) || imagesInput.length === 0) throw new Error('images 不能为空：请先保存渲染后的页面截图，再传入绝对路径。')
      if (imagesInput.length > config.maxImages) throw new Error(`本次传入 ${imagesInput.length} 张截图，超过 maxImages=${config.maxImages}；请精选最有代表性的 ${config.maxImages} 张。`)

      // Check route and image capability before persisting local files or spending tokens.
      const prepared = await prepareReviewer(llm, config, exec.signal)
      const images = await loadImages(imagesInput, attachments, config.maxImages, exec.signal)
      const result = await callReviewer({ llm, config, brief, images, signal: exec.signal, prepared })
      manifests.set(result.value, result.manifest)
      if (manifests.size > MAX_REMEMBERED_MANIFESTS) manifests.delete(manifests.keys().next().value)
      return result.value
    },
  })

  // A human control plane with zero model tokens: inspect or persist the reviewer route.
  ctx.inject(['commands'], (commandCtx) => {
    commandCtx.commands.register({
      name: 'visual-review-model',
      description: '查看或设置视觉评审模型：/visual-review-model <provider> <model> [effort]',
      input: { hint: '<provider> <model> [effort]' },
      handler: async ({ rawInput, signal }) => {
        const parts = rawInput.trim().split(/\s+/u).filter(Boolean)
        if (parts.length === 0) {
          const current = config.provider && config.model ? `${config.provider}/${config.model}` : '未配置'
          const effort = config.reasoningEffort === '' ? 'auto（优先 Off，否则最低档）' : config.reasoningEffort
          const available = await describeAvailable(ctx.get('llm'))
          return { kind: 'success', text: `当前视觉评审模型：${current}\n推理档：${effort}\n${available}` }
        }
        if (parts.length < 2 || parts.length > 3) return { kind: 'error', text: '用法：/visual-review-model <provider> <model> [effort]（不带参数可查看当前选择和可用候选）。' }
        const [provider, model, requestedEffort = ''] = parts
        const reasoningEffort = requestedEffort.toLowerCase() === 'auto' ? '' : requestedEffort
        if (provider.length > 100 || model.length > 250) return { kind: 'error', text: 'provider 或 model 过长，请检查输入。' }
        const entry = ctx.fiber?.entry
        const editor = ctx.get('configEditor')
        if (entry === undefined || editor === undefined) return { kind: 'error', text: '当前环境无法保存插件配置（缺少 configEditor）。' }
        // Validate the route and its image/effort capabilities before persisting;
        // this resolves metadata only and never sends a model request.
        try {
          const candidate = normalizeConfig({ ...config, provider, model, reasoningEffort })
          await prepareReviewer(ctx.get('llm'), candidate, signal)
        } catch (error) {
          return { kind: 'error', text: `未保存：${messageOf(error)}` }
        }
        try {
          await editor.edit(entry, (current) => ({ ...current, provider, model, reasoningEffort }))
          const effortText = reasoningEffort === '' ? 'auto（优先 Off，否则最低档）' : reasoningEffort
          return { kind: 'success', text: `已设置视觉评审模型：${provider}/${model}，推理档：${effortText}。下一次 visual_review 调用生效。` }
        } catch (error) {
          return { kind: 'error', text: `保存失败：${messageOf(error)}` }
        }
      },
    })
  })
}
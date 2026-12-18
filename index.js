/** DSH Host plugin: read-only visual critique plus isolated UI work delegation. */
import { randomUUID } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { basename, isAbsolute, resolve as resolvePath } from 'node:path'
import {
  DEFAULT_REVIEW_BRIEF,
  MAX_BRIEF_CHARS,
  buildUiCommandRequest,
  buildUiSpecialistPrompt,
  buildManualCaptureRequest,
  buildManualReviewHandoff,
  discoverReviewerCandidates,
  callReviewer,
  configError,
  normalizeConfig,
  prepareReviewer,
  resolveConfiguredModel,
  supportsImageInput,
  sniffImageMediaType,
} from './lib/core.js'
import {
  collectWorktreeStatus,
  createIsolatedWorktree,
  inspectMainWorkspace,
  normalizeAllowedPaths,
  summarizeProcess,
} from './lib/delegate.js'

export const name = 'visual-review'
export const inject = ['tools']

const manifests = new Map()
const MAX_REMEMBERED_MANIFESTS = 32
/** In-process records for ui_delegate tasks; DSH itself owns the child sessions and completion notices. */
const delegations = new Map()
const MAX_UI_TASK_CHARS = 8000

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function clipText(value, max) {
  return String(value ?? '').replace(/\s+/gu, ' ').trim().slice(0, max)
}

function outputText(output) {
  if (!Array.isArray(output)) return ''
  return output.filter((block) => block?.type === 'text' && typeof block.text === 'string').map((block) => block.text).join('\n').trim()
}

function delegationView(record) {
  return {
    name: record.name,
    childId: record.childId,
    state: record.state,
    taskPreview: record.taskPreview,
    allowedPaths: record.allowedPaths,
    repoRoot: record.repoRoot,
    worktreePath: record.worktreePath,
    branch: record.branch,
    baseCommit: record.baseCommit,
    startedAt: record.startedAt,
    finishedAt: record.finishedAt,
    stopReason: record.stopReason,
    diagnostic: record.diagnostic,
    headCommit: record.headCommit,
    dirty: record.dirty,
    changedFiles: record.changedFiles,
    outOfScopeFiles: record.outOfScopeFiles,
    changeCheckError: record.changeCheckError,
    notified: record.notified,
    notifyError: record.notifyError,
    ignoredEntries: record.ignoredEntries,
    mainWorkspace: record.mainWorkspace,
    mainAuditError: record.mainAuditError,
    process: record.process,
    processAt: record.processAt,
    processError: record.processError,
    finalReport: record.finalReport,
  }
}

/** A user-role context message produced by this plugin. A non-user source keeps
 * it out of human input history while still delivering it to the model. */
function pluginNotice(text) {
  return { id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: 'visual-review' } }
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
    lines.push('可复制为共用模型的视觉候选（已声明 Image；命令为 provider 与 model 两个参数）：')
    for (const item of result.candidates) lines.push(`  /visual-review-model ${item.provider} ${item.model}`)
  }
  if (result.withoutDeclaredImage.length > 0) {
    lines.push('已配置但尚未声明 Image 的模型（可先用于纯代码 UI 委派；若要截图评审或视觉自检，请到 Settings → Models 编辑对应模型并勾选 Image）：')
    for (const item of result.withoutDeclaredImage) lines.push(`  /visual-review-model ${item.provider} ${item.model}`)
    if (result.withoutDeclaredImageTotal > result.withoutDeclaredImage.length) lines.push(`  …另有 ${result.withoutDeclaredImageTotal - result.withoutDeclaredImage.length} 个未列出。`)
  }
  if (result.total > result.candidates.length) lines.push(`已声明 Image 的模型共 ${result.total} 个，仅显示前 ${result.candidates.length} 个；其余请按同样语法手动填写 Provider ID 与模型 ID。`)
  if (result.failedProviders.length > 0) lines.push(`另有 ${result.failedProviders.length} 个路由的模型目录读取失败：${result.failedProviders.join(', ')}。这不代表它们没有视觉模型；可手动填写或到 Models 页检查。`)
  return lines.join('\n')
}

async function attachProcessEvidence(ctx, record) {
  const query = ctx.get('sessionQuery')
  if (query === undefined || typeof query.readSession !== 'function') {
    record.processError = '当前环境没有 sessionQuery，无法读取子代理会话日志。'
    return
  }
  try {
    const snapshot = await query.readSession(record.childId)
    record.process = summarizeProcess(snapshot.events)
    record.processAt = new Date().toISOString()
    record.processError = null
  } catch (error) {
    record.processError = messageOf(error)
  }
}


async function auditDelegation(ctx, record) {
  try {
    const facts = await collectWorktreeStatus(record)
    record.headCommit = facts.headCommit
    record.dirty = facts.dirty
    record.changedFiles = facts.changedFiles
    record.outOfScopeFiles = facts.outOfScopeFiles
    record.ignoredEntries = facts.ignoredEntries
    record.changeCheckError = null
  } catch (error) {
    record.changeCheckError = messageOf(error)
  }
  try {
    record.mainWorkspace = await inspectMainWorkspace(record.repoRoot, record.baseCommit)
    record.mainAuditError = null
  } catch (error) {
    record.mainAuditError = messageOf(error)
  }
  await attachProcessEvidence(ctx, record)
}

function renderLimited(items, max = 20) {
  if (!Array.isArray(items) || items.length === 0) return '（无）'
  const shown = items.slice(0, max).join(', ')
  return items.length > max ? `${shown} …（共 ${items.length} 项）` : shown
}

/** One automatic, consolidated owner report: child self-report + actual process + audit facts. */
function buildDelegationNotice(record) {
  const kind = record.state === 'completed' ? '完成' : `结束（${record.state}）`
  const lines = [`UI 委派${kind}：${record.name}`, `工作区：${record.worktreePath}；分支：${record.branch}`]
  if (record.diagnostic) lines.push(`运行诊断：${typeof record.diagnostic === 'string' ? record.diagnostic : JSON.stringify(record.diagnostic)}`)
  lines.push(`子代理最终答复（自述，不是经核验的完整 transcript）：\n${record.finalReport || '（没有最终文本）'}`)
  if (record.process) {
    const p = record.process
    const usage = p.usage ? `；累计 tokens：input ${p.usage.inputTokens} / output ${p.usage.outputTokens} / cacheRead ${p.usage.cacheReadTokens} / cacheWrite ${p.usage.cacheWriteTokens} / total ${p.usage.totalTokens}` : '；token 用量：模型未回报'
    const tools = p.tools.length > 0 ? `；工具：${p.tools.slice(0, 12).map((t) => `${t.name}×${t.count}`).join(', ')}` : ''
    lines.push(`实际过程摘要（从子代理会话日志读取）：steps=${p.steps}，assistantMessages=${p.assistantMessages}，toolCalls=${p.toolCalls}（root ${p.rootToolCalls} + nested ${p.nestedToolCalls}），toolFailures=${p.toolFailures}${tools}${usage}`)
  } else {
    lines.push(`实际过程摘要不可用：${record.processError ?? '尚未读取'}`)
  }
  lines.push(`Worktree Git 审计：changedFiles=${renderLimited(record.changedFiles)}`)
  lines.push(`outOfScopeFiles=${renderLimited(record.outOfScopeFiles)}${record.changeCheckError ? `（审计错误：${record.changeCheckError}）` : ''}`)
  if (record.ignoredEntries?.length) lines.push(`ignoredEntries（仅披露，不参与 outOfScopeFiles）：${renderLimited(record.ignoredEntries, 10)}`)
  if (record.mainWorkspace) {
    const m = record.mainWorkspace
    if (m.dirty || m.headChanged) lines.push(`⚠ 主工作区在委派期间发生变化：HEAD ${m.headChanged ? `已变为 ${m.head}` : '未变'}；status 条目：${renderLimited(m.changes, 8)}。这可能来自你的并行操作，也可能是越界；插件无法归因，且上述 changedFiles/outOfScopeFiles 只审计隔离 worktree。`)
    else lines.push('主工作区检查：相对基线 HEAD 未变，无未提交条目。')
  } else if (record.mainAuditError) lines.push(`主工作区变化检查失败：${record.mainAuditError}`)
  if (record.outOfScopeFiles?.length) lines.push(`⚠ 隔离 worktree 中发现 ${record.outOfScopeFiles.length} 个 allowedPaths 之外的改动，不要先合并；请审查原因后决定保留或丢弃。`)
  lines.push('你仍是项目负责人：请依据实际 diff、测试和以上审计结果验收，再决定合并、返工或自己修正；不要只凭自述直接合并。')
  return lines.join('\n')
}

async function finalizeDelegation(ctx, record, parentAgent, result, fatalError) {
  record.finishedAt = new Date().toISOString()
  let finalState = 'error'
  if (fatalError !== undefined) {
    record.state = 'error'
    record.stopReason = 'error'
    record.diagnostic = messageOf(fatalError)
  } else {
    record.stopReason = String(result.stopReason)
    record.diagnostic = result.diagnostic ?? null
    record.finalReport = outputText(result.output).slice(0, 8000)
    finalState = result.stopReason === 'completed' ? 'completed' : String(result.stopReason)
    record.state = 'auditing'
  }
  await auditDelegation(ctx, record)
  record.state = finalState
  const notice = buildDelegationNotice(record)
  try {
    parentAgent.followup(pluginNotice(notice))
    record.notified = true
    record.notifyError = null
  } catch (error) {
    record.notified = false
    record.notifyError = messageOf(error)
  }
}

export function apply(ctx, rawConfig) {
  // No Config export is required: normalizeConfig validates every field and lets
  // configEditor's next activation reject a bad /visual-review-model value.
  const config = normalizeConfig(rawConfig ?? {})
  ctx.effect(() => () => { manifests.clear(); delegations.clear() })

  // Plain ToolDefinition object: a locally linked bundle cannot resolve
  // @deepseek-ai/* imports, so the only imports here are Node built-ins.
  ctx.tools.register({
    name: 'visual_review',
    description: 'Lightweight read-only aesthetic critique of rendered UI from the configured vision reviewer. Use for quick feedback or a second opinion; for substantial frontend UI work where visual quality matters, prefer ui_delegate so the specialist actually implements and self-checks the UI. YOU decide what to apply. Only with saved screenshot paths and not repeatedly without a new render; returns a few ranked minimal findings and never edits code.',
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

  // Delegate a complete UI work package to a separate-model specialist in an isolated worktree.
  ctx.tools.register({
    name: 'ui_delegate',
    description: 'Delegate a substantial frontend UI implementation to the configured visual UI specialist subagent in a separate Git worktree. It is instructed to edit only allowed UI paths and, when its model declares Image, render/screenshot and self-check. When the specialist settles, the plugin automatically sends ONE completion report containing its final reply, actual process metrics read from the child session log, and Git audit facts; you can also query ui_delegate_status while it runs. YOU remain the lead: define the self-contained task and acceptance criteria, audit scope, review the branch diff, and merge. allowedPaths is instruction-guided plus post-hoc audit, not a hard sandbox. Use for real UI ownership when design quality matters; visual_review is the quick read-only alternative. Requires a clean Git repo at the session directory.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['task', 'allowedPaths'],
      properties: {
        task: {
          type: 'string',
          description: 'Self-contained UI work package for a fresh specialist: what to implement or redesign, intended feel, hard product constraints, acceptance criteria, and how to self-check. The child sees no parent conversation.',
        },
        allowedPaths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Repository-relative UI files or directories the specialist may modify. Use concrete paths (no globs, no absolute paths, no "."). Never include backend, API, data-model, dependency, or unrelated config paths.',
        },
      },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    host: 'independent',
    async execute(args, exec) {
      if (args === null || typeof args !== 'object' || Array.isArray(args)) throw new Error('ui_delegate 的参数必须是 { task, allowedPaths } 对象。')
      const task = typeof args.task === 'string' ? args.task.trim() : ''
      if (task === '') throw new Error('task 不能为空：请给 UI 专员一份自包含的工作包，包含目标、期望气质、硬约束与验收标准。')
      if (task.length > MAX_UI_TASK_CHARS) throw new Error(`task 过长（${task.length} 字符）；请压缩到 ${MAX_UI_TASK_CHARS} 字符以内，把详细背景留在项目文档中。`)
      let allowedPaths
      try {
        allowedPaths = normalizeAllowedPaths(args.allowedPaths)
      } catch (error) {
        throw new Error(`allowedPaths 无效：${messageOf(error)}`)
      }
      const llm = ctx.get('llm')
      if (llm === undefined) throw new Error('当前环境没有可用的 DSH 模型服务（ctx.llm）。')
      if (!config.provider || !config.model) {
        const hint = await describeAvailable(llm)
        throw new Error(`${configError().message}\n${hint}`)
      }
      // Resolve the shared DSH route before creating anything; this sends no model request.
      // UI delegation can still run as a code-only specialist when Image is not declared.
      const modelInfo = await resolveConfiguredModel(llm, config, exec.signal)
      const supportsImages = supportsImageInput(modelInfo)
      const subagents = ctx.get('subagents')
      if (subagents === undefined || typeof subagents.startActivation !== 'function') throw new Error('当前环境未启用 DSH 子代理服务（ctx.subagents），无法启动 UI 专员。')
      const workingDirectory = ctx.get('workingDirectory')
      if (workingDirectory === undefined || typeof workingDirectory.get !== 'function') throw new Error('当前环境无法读取会话的项目目录（ctx.workingDirectory）。')
      if (typeof exec.agent?.session?.id !== 'string') throw new Error('ui_delegate 必须由主代理在项目会话中调用。')
      if (workingDirectory.host?.(exec.agent.session) !== undefined) throw new Error('UI 委派目前只支持本地工作区；当前会话指向远程执行主机。')
      const cwd = workingDirectory.get(exec.agent.session)
      let worktree
      try {
        worktree = await createIsolatedWorktree(cwd, { signal: exec.signal })
      } catch (error) {
        throw new Error(`无法创建 UI 隔离工作区：${messageOf(error)}`)
      }
      const prompt = buildUiSpecialistPrompt({
        task, allowedPaths, repoRoot: worktree.repoRoot, worktreePath: worktree.worktreePath, branch: worktree.branch, baseCommit: worktree.baseCommit, supportsImages,
      })
      const agentOptions = { provider: config.provider, model: config.model }
      if (config.reasoningEffort !== '') agentOptions.reasoningEffort = config.reasoningEffort
      let activation
      try {
        activation = await subagents.startActivation({
          provider: 'spawn',
          label: `UI: ${clipText(task, 72)}`,
          name: worktree.id,
          prompt: [{ type: 'text', text: prompt }],
          parent: exec.agent,
          signal: exec.signal,
          delivery: 'caller',
          agentOptions,
          cwd: worktree.worktreePath,
          maxDepth: 1,
        })
      } catch (error) {
        throw new Error(`UI 专员启动失败：${messageOf(error)}。隔离工作区已创建但未使用：${worktree.worktreePath}（分支 ${worktree.branch}）；请检查后清理或重试。`)
      }
      const name = activation.name || worktree.id
      const record = {
        name,
        childId: String(activation.childId),
        state: 'running',
        taskPreview: clipText(task, 320),
        allowedPaths,
        repoRoot: worktree.repoRoot,
        worktreePath: worktree.worktreePath,
        branch: worktree.branch,
        baseCommit: worktree.baseCommit,
        startedAt: new Date().toISOString(),
        finishedAt: null,
        stopReason: null,
        diagnostic: null,
        headCommit: null,
        dirty: null,
        changedFiles: [],
        outOfScopeFiles: [],
        changeCheckError: null,
        notified: false,
        notifyError: null,
        ignoredEntries: [],
        mainWorkspace: null,
        mainAuditError: null,
        process: null,
        processAt: null,
        processError: null,
        finalReport: null,
      }
      delegations.set(name, record)
      // Caller delivery: this plugin owns one consolidated completion report
      // (child final reply + process metrics from the session log + Git audit).
      activation.result.then(
        (result) => finalizeDelegation(ctx, record, exec.agent, result, undefined).catch((error) => {
          record.state = 'error'
          record.diagnostic = messageOf(error)
          record.finishedAt ??= new Date().toISOString()
        }),
        (error) => finalizeDelegation(ctx, record, exec.agent, undefined, error).catch((error2) => {
          record.state = 'error'
          record.diagnostic = messageOf(error2)
          record.finishedAt ??= new Date().toISOString()
        }),
      )
      return JSON.stringify({
        status: 'running',
        name,
        childId: String(activation.childId),
        worktreePath: worktree.worktreePath,
        branch: worktree.branch,
        baseCommit: worktree.baseCommit,
        allowedPaths,
        imageInput: supportsImages,
        notice: `UI 专员正在独立 worktree 中工作。期间不要直接修改 allowedPaths 内的文件，也不要让用户同步进度。完成后插件会自动把最终答复、真实过程摘要与 Git 审计作为一条完成报告发回本会话；运行中可用 ui_delegate_status 按需查看。请审查报告与分支 diff，再决定合并、返工或重试。${supportsImages ? '' : ' 注意：该模型未声明 Image，DSH 不会把截图内容交给它，只能做纯代码实现；如需视觉自检，请到 Settings → Models 为该模型勾选 Image 后重新委派。'}`,
      })
    },
  })

  // Pull-style status for the lead; completion reports arrive automatically through DSH.
  ctx.tools.register({
    name: 'ui_delegate_status',
    description: 'Inspect UI delegations started by ui_delegate in this session: live/finished state, worktree/branch, actual step/tool/token process summary read from the child session log, allowed paths, ignored entries, main-workspace changes, and factual changed/out-of-scope checks. A consolidated completion report is sent automatically when the specialist settles; use this to inspect details and verify scope before merging.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        name: { type: 'string', description: 'Optional UI delegation name returned by ui_delegate; omit to list all records in this plugin lifetime.' },
      },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    host: 'independent',
    async execute(args) {
      const name = typeof args?.name === 'string' ? args.name.trim() : ''
      const note = '插件在 UI 专员结束或异常后会自动发送一条完成报告（子代理最终答复 + 会话日志的实际过程摘要 + Git 审计）并唤醒 DeepSeek；无需用户转述。process 是 steps/工具/用量等真实摘要（运行中也可按需查询），finalReport 是子代理自己写的最终陈述，未逐句验证。changedFiles/outOfScopeFiles 来自隔离 worktree 的 Git 审计，不覆盖主仓库或 ignored 文件；ignoredEntries 仅披露。合并前请核对 outOfScopeFiles、mainWorkspace 与实际 diff。若 state 为 auditing，表示正在核对 worktree 改动，请稍后再查。'
      if (name !== '') {
        const record = delegations.get(name)
        if (record === undefined) {
          const known = [...delegations.keys()]
          throw new Error(`没有名为 ${name} 的 UI 委派记录。${known.length > 0 ? `当前记录：${known.join(', ')}` : '本插件进程内暂无记录；若插件刚被重载，请以会话中的完成通知或 git worktree list 为准。'}`)
        }
        await attachProcessEvidence(ctx, record)
        return JSON.stringify({ delegation: delegationView(record), note })
      }
      for (const record of delegations.values()) await attachProcessEvidence(ctx, record)
      const list = [...delegations.values()].map(delegationView)
      return JSON.stringify({ delegations: list, note })
    },
  })

  // A human control plane with zero model tokens: inspect or persist the reviewer route.
  ctx.inject(['commands'], (commandCtx) => {
    // Manual trigger for full UI delegation. The lead turns the brief into a scoped work package.
    commandCtx.commands.register({
      name: 'ui',
      description: '让 UI 专员接手当前项目前端界面：DeepSeek 定工作包与边界，审美模型在隔离分支实现并自检，过程自动回传',
      input: { hint: '[想做的 UI 工作或期望气质]' },
      handler: async ({ agent, rawInput, signal }) => {
        const brief = rawInput.trim()
        if (brief.length > MAX_BRIEF_CHARS) return { kind: 'error', text: `UI 要求过长（${brief.length} 字符）；请压缩到 ${MAX_BRIEF_CHARS} 字符以内。` }
        const llm = ctx.get('llm')
        if (llm === undefined) return { kind: 'error', text: '当前环境没有可用的 DSH 模型服务（ctx.llm）。' }
        if (!config.provider || !config.model) {
          const hint = await describeAvailable(llm)
          return { kind: 'error', text: `${configError().message}\n${hint}` }
        }
        let modelInfo
        try {
          modelInfo = await resolveConfiguredModel(llm, config, signal)
        } catch (error) {
          return { kind: 'error', text: messageOf(error) }
        }
        const supportsImages = supportsImageInput(modelInfo)
        if (typeof agent?.followup !== 'function') return { kind: 'error', text: '当前环境无法把 UI 接手请求交给 DeepSeek（缺少 agent.followup）。' }
        try {
          agent.followup(pluginNotice(buildUiCommandRequest(brief)))
        } catch (error) {
          return { kind: 'error', text: `无法启动 UI 委派流程：${messageOf(error)}` }
        }
        const imageWarning = supportsImages ? '' : '\n注意：当前模型未声明 Image，UI 专员只能做纯代码 UI 实现，不能读取截图；若要视觉自检，请到 Settings → Models 给该模型勾选 Image 后再运行 /ui。'
        return { kind: 'success', text: `已把 UI 接手请求交给 DeepSeek：它会明确工作包、授权路径和验收标准，再启动 UI 专员。UI 专员的最终答复与过程摘要会自动回到当前会话，无需你同步进度。${imageWarning}` }
      },
    })
    // One manual entry for the whole loop. With screenshots it reviews now and hands
    // the result to DeepSeek; without screenshots it asks DeepSeek to capture and call the tool.
    commandCtx.commands.register({
      name: 'visual-review',
      description: '手动视觉评审：附截图直接评审并交给 DeepSeek，不附截图则由 DeepSeek 自行截图并调用 visual_review',
      input: { hint: '[评审重点或约束]（可选；截图可随命令附加）', attachments: true },
      handler: async ({ agent, rawInput, attachments, signal }) => {
        const brief = rawInput.trim()
        if (brief.length > MAX_BRIEF_CHARS) return { kind: 'error', text: `评审简报过长（${brief.length} 字符）；请压缩到 ${MAX_BRIEF_CHARS} 字符以内。` }
        const llm = ctx.get('llm')
        if (llm === undefined) return { kind: 'error', text: '当前环境没有可用的 DSH 模型服务（ctx.llm）。' }
        if (!config.provider || !config.model) {
          const hint = await describeAvailable(llm)
          return { kind: 'error', text: `${configError().message}\n${hint}` }
        }
        const blocks = Array.isArray(attachments) ? attachments : []
        if (blocks.some((block) => block?.type !== 'image')) return { kind: 'error', text: '/visual-review 只接受图片附件；请移除其他文件后重试。' }
        if (blocks.length > config.maxImages) return { kind: 'error', text: `本次附图有 ${blocks.length} 张，超过 maxImages=${config.maxImages}；请精选最有代表性的 ${config.maxImages} 张。` }
        if (typeof agent?.followup !== 'function') return { kind: 'error', text: '当前环境无法把评审请求交回 DeepSeek（缺少 agent.followup）。' }
        let prepared
        try {
          prepared = await prepareReviewer(llm, config, signal)
        } catch (error) {
          return { kind: 'error', text: messageOf(error) }
        }
        if (blocks.length === 0) {
          try {
            agent.followup(pluginNotice(buildManualCaptureRequest(brief, config.maxImages)))
          } catch (error) {
            return { kind: 'error', text: `无法启动 DeepSeek 完成视觉评审：${messageOf(error)}` }
          }
          return { kind: 'success', text: '已启动视觉评审：DeepSeek 会先准备真实页面截图、调用 visual_review，并在拿到结果后自行取舍。' }
        }
        let images
        try {
          images = blocks.map((block, index) => {
            if (block.offloaded === true) throw new Error('截图附件已被卸载，请重新附加原始截图。')
            const ref = block.attachment
            if (!ref || typeof ref.attachmentId !== 'string' || typeof ref.width !== 'number' || typeof ref.height !== 'number') throw new Error('截图附件无效，请重新附加。')
            return { ref, label: ref.name || `截图 ${index + 1}` }
          })
        } catch (error) {
          return { kind: 'error', text: messageOf(error) }
        }
        let result
        try {
          result = await callReviewer({ llm, config, brief: brief || DEFAULT_REVIEW_BRIEF, images, signal, prepared })
        } catch (error) {
          return { kind: 'error', text: `视觉评审失败：${messageOf(error)}` }
        }
        try {
          agent.followup(pluginNotice(buildManualReviewHandoff(result.value, brief)))
        } catch (error) {
          return { kind: 'error', text: `视觉评审已完成，但交给 DeepSeek 失败：${messageOf(error)}。评审结果：\n${result.value}` }
        }
        let payload
        try { payload = JSON.parse(result.value) } catch { payload = undefined }
        const summary = typeof payload?.review?.summary === 'string' ? payload.review.summary : '已完成，但返回结构无法解析。'
        const count = Array.isArray(payload?.review?.findings) ? payload.review.findings.length : 0
        const usage = payload?.usage?.totalTokens
        const warning = payload?.truncated === true ? '\n注意：输出达到上限，结论可能不完整；可提高 maxOutputTokens 或换用更适合的模型。' : ''
        return { kind: 'success', text: `独立视觉评审完成：${summary}（${count} 条发现${typeof usage === 'number' ? `，${usage} tokens` : ''}）。结果已交给 DeepSeek，由其决定是否采纳。${warning}` }
      },
    })
    // Machine-only setup entry: inspect or persist the reviewer route without calling a model.
    commandCtx.commands.register({
      name: 'visual-review-model',
      description: '查看或设置视觉评审与 UI 专员共用模型：/visual-review-model <provider> <model> [effort]',
      input: { hint: '<provider> <model> [effort]' },
      handler: async ({ rawInput, signal }) => {
        const parts = rawInput.trim().split(/\s+/u).filter(Boolean)
        if (parts.length === 0) {
          const current = config.provider && config.model ? `${config.provider}/${config.model}` : '未配置'
          const effort = config.reasoningEffort === '' ? 'auto（评审优先 Off；UI 专员通常沿用模型默认档）' : config.reasoningEffort
          const available = await describeAvailable(ctx.get('llm'))
          return { kind: 'success', text: `当前共用模型：${current}\n推理档：${effort}\n${available}` }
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
        let modelInfo
        try {
          const candidate = normalizeConfig({ ...config, provider, model, reasoningEffort })
          modelInfo = await resolveConfiguredModel(ctx.get('llm'), candidate, signal)
        } catch (error) {
          return { kind: 'error', text: `未保存：${messageOf(error)}` }
        }
        try {
          await editor.edit(entry, (current) => ({ ...current, provider, model, reasoningEffort }))
          const effortText = reasoningEffort === '' ? 'auto（评审优先 Off；UI 专员通常沿用模型默认档，同路由时可能继承父代理当前档）' : reasoningEffort
          const imageNote = supportsImageInput(modelInfo) ? '' : '\n提示：该模型未声明 Image。可用于纯代码 UI 委派，但不能做截图评审或视觉自检；请到 Settings → Models 勾选 Image 后使用 /visual-review。'
          return { kind: 'success', text: `已设置共用模型：${provider}/${model}，推理档：${effortText}。下一次评审或 UI 委派生效。${imageNote}` }
        } catch (error) {
          return { kind: 'error', text: `保存失败：${messageOf(error)}` }
        }
      },
    })
  })
}
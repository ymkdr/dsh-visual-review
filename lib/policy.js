export const budgets = {
  light: { steps: 5, tokens: 20000, minutes: 8 },
  standard: { steps: 12, tokens: 60000, minutes: 20 },
  deep: { steps: 25, tokens: 150000, minutes: 40 },
}
export const route = c => c?.provider && c?.model ? `${c.provider}/${c.model}` : '未设置'
export function settings(raw, base) {
  const mode = raw.mode ?? 'ask', budget = raw.budget ?? 'standard'
  if (!['ask','auto','manual'].includes(mode) || !Object.hasOwn(budgets,budget)) throw Error('模式或预算不正确')
  const {reviewProvider='',reviewModel=''} = raw
  if (!!reviewProvider !== !!reviewModel) throw Error('请同时指定评审提供商与模型')
  return { ...base, flow:raw.flow??'smart', mode, budget, reviewProvider, reviewModel }
}
export function gate(ctx, config) {
  const pending = new WeakMap(), permits = new WeakMap()
  const preset = budgets[config.budget]
  const limits = { ...preset, ...(Number.isInteger(config.tokenLimit) && config.tokenLimit > 0 ? { tokens: config.tokenLimit } : {}) }
  const target = route(config)
  const cost = `${config.budget}${limits.tokens === preset.tokens ? '' : '（自定义 token 上限）'}：${limits.steps} 步 / ${limits.tokens} tokens / ${limits.minutes} 分钟（触发停止，可能超出）`
  function check(agent, c=config) {
    if (!agent?.session?.id) throw Error('缺少父会话')
    const svc = ctx.get('subagents')
    if (svc?.rootOf && svc.rootOf(agent) !== agent) throw Error('仅主会话能启动外部模型')
    const lead = agent.model?.current?.()
    if (lead && lead.provider===c.provider && lead.model===c.model) throw Error(`主模型与目标均为 ${route(c)}，已跳过；请切换主模型或专员。`)
    return route(lead)
  }
  const alive = item => item && Date.now() < item.until
  function reviewChoice(agent,image) {
    if(image) return
    if(accepted.has(agent.session))return '已跳过图片阶段，不要重试或再次提醒。'
    pending.set(agent,{action:'skip',noImage:true,until:Date.now()+600000})
    return '评审模型未声明 Image，无法看图。/ui yes 跳过本会话图片阶段并继续原任务，/ui no 取消。'
  }
  function allow(agent,action,signature) { permits.set(agent,{action,signature,until:Date.now()+600000}) }
  const key = Symbol.for('@local/dsh-visual-review.no-image')
  const accepted = globalThis[key] ??= new WeakSet()
  function needsChoice(agent, image) {
    if (image) accepted.delete(agent.session)
    return !image && !accepted.has(agent.session)
  }
  function manualChoice(agent, brief, image) {
    if (!needsChoice(agent,image)) return
    pending.set(agent,{action:'ui',brief,noImage:true,until:Date.now()+600000})
    return `${target} 未声明 Image。继续将跳过截图和读图，保留代码实现和测试。当前会话记住选择，切回看图模型时重置。${cost}。/ui yes 继续，/ui no 取消。`
  }
  function authorize(agent,action,reason,paths=[],c=config,image=true,detail='') {
    const lead = check(agent,c)
    const signature = JSON.stringify([action,route(c),reason,paths,detail])
    const noImage = action==='ui' && needsChoice(agent,image)
    const permit = permits.get(agent)
    if (alive(permit) && permit.action===action) { permits.delete(agent); if(!noImage && (!permit.signature || permit.signature===signature)) return }
    if (config.mode==='manual') throw Error('仅手动模式，请使用 /ui 或 /visual-review')
    if (config.mode==='auto' && !noImage) return
    const command=action==='ui'?'/ui':'/visual-review'
    pending.set(agent,{action,signature,noImage,until:Date.now()+600000})
    return JSON.stringify({status:'awaiting_confirmation',message:`请向用户展示本次建议并停下等待，勿自行重试。主模型 ${lead} → ${action==='ui'?'UI 实现':'截图评审'} ${route(c)}；原因：${reason.slice(0,240)}；${action==='ui'?`可改 ${paths.join(', ')}，项目代码可被该模型读取。${cost}。${detail}`:`将发送截图与简报，单次输出上限 ${config.maxOutputTokens}`}。${noImage?'模型未声明 Image，继续将在本会话跳过截图与读图，仅做代码和测试，切回看图模型时重置。':''}确认请发 /ui yes，跳过请发 /ui no。也可直接 ${command} 加新要求。`})
  }
  function reply(agent,answer,resume) {
    const item=pending.get(agent)
    pending.delete(agent)
    if (!alive(item)) throw Error('当前没有待确认建议，或已超过十分钟。')
    if(answer==='yes'){
      if(item.noImage) accepted.add(agent.session)
      if(item.action==='skip')return '已跳过图片阶段，继续原任务，不要重新截图、上传或提示。'
      allow(agent,item.action,item.signature)
      if(item.brief!==undefined) return resume(item.brief)
    }else permits.delete(agent)
    return answer==='yes'?`用户确认刚才的${item.action==='ui'?'UI 委派，用完全相同的 task 和 allowedPaths 调用 ui_delegate':'截图评审，使用完全相同的简报和路径调用 visual_review'}一次。`:'用户跳过外部模型，请主代理自行继续，不再询问本次任务。'
  }
  const approvals=new WeakMap()
  function allowReview(agent,name,reviewer){
    approvals.set(agent,{name,reviewer,until:Date.now()+600000})
  }
  function consumeReview(agent,name,reviewer){
    const ticket=approvals.get(agent)
    if(!alive(ticket)||ticket.name!==name||ticket.reviewer!==reviewer)throw Error('该委派没有有效的一次性复核授权，请勿重试。')
    approvals.delete(agent)
  }
  return {allowReview,consumeReview,reviewChoice,authorize,check,allow,reply,cost,limits,target,manualChoice,confirmed:agent=>accepted.has(agent.session)}
}

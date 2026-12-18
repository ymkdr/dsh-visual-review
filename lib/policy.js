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
  return { ...base, mode, budget, reviewProvider, reviewModel }
}
export function gate(ctx, config) {
  const pending = new WeakMap(), permits = new WeakMap()
  const limits = budgets[config.budget]
  const target = route(config)
  const cost = `${config.budget}：${limits.steps} 步 / ${limits.tokens} tokens / ${limits.minutes} 分钟（触发停止，可能超出）`
  function check(agent, c=config) {
    if (!agent?.session?.id) throw Error('缺少父会话')
    const svc = ctx.get('subagents')
    if (svc?.rootOf && svc.rootOf(agent) !== agent) throw Error('仅主会话能启动外部模型')
    const lead = agent.model?.current?.()
    if (lead && lead.provider===c.provider && lead.model===c.model) throw Error(`主模型与目标均为 ${route(c)}，已跳过；请切换主模型或专员。`)
    return route(lead)
  }
  const alive = item => item && Date.now() < item.until
  function allow(agent,action,signature) { permits.set(agent,{action,signature,until:Date.now()+600000}) }
  function authorize(agent,action,reason,paths=[],c=config) {
    const lead = check(agent,c)
    const signature = JSON.stringify([action,route(c),reason,paths])
    const permit = permits.get(agent)
    if (alive(permit) && permit.action===action) { permits.delete(agent); if(!permit.signature || permit.signature===signature) return }
    if (config.mode==='manual') throw Error('仅手动模式，请使用 /ui 或 /visual-review')
    if (config.mode==='auto') return
    const command=action==='ui'?'/ui':'/visual-review'
    pending.set(agent,{action,signature,until:Date.now()+600000})
    return JSON.stringify({status:'awaiting_confirmation',message:`请向用户展示本次建议并停下等待，勿自行重试。主模型 ${lead} → ${action==='ui'?'UI 实现':'截图评审'} ${route(c)}；原因：${reason.slice(0,240)}；${action==='ui'?`可改 ${paths.join(', ')}，项目代码可被该模型读取。${cost}`:`将发送截图与简报，单次输出上限 ${config.maxOutputTokens}`}。确认请发 /ui yes，跳过请发 /ui no。也可直接 ${command} 加新要求。`})
  }
  function reply(agent,answer) {
    const item=pending.get(agent)
    pending.delete(agent)
    if (!alive(item)) throw Error('当前没有待确认建议，或已超过十分钟。')
    if(answer==='yes') allow(agent,item.action,item.signature)
    return answer==='yes'?`用户确认刚才的${item.action==='ui'?'UI 委派，用完全相同的 task 和 allowedPaths 调用 ui_delegate':'截图评审，使用完全相同的简报和路径调用 visual_review'}一次。`:'用户跳过外部模型，请主代理自行继续，不再询问本次任务。'
  }
  return {authorize,check,allow,reply,cost,limits,target}
}

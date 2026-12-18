import {randomUUID} from 'node:crypto'
export function monitor(ctx,r,parent,activation,limits){
  let closed=false, stopping=false, steps=0, tokens=0, errors=0
  const sent=new Set()
  function notice(key,text){
    if(sent.has(key)) return
    sent.add(key)
    queueMicrotask(()=>{try{parent.inject?.({id:randomUUID(),role:'user',source:{kind:'visual-review'},content:[{type:'text',text:`${r.name} · ${r.route}：${text}（${steps} 步，已回报 ${tokens} tokens）`}]})}catch{}})
  }
  function stop(reason){
    if(closed||stopping)return
    stopping=true; r.budgetReason=reason
    queueMicrotask(async()=>{try{await activation.dispose()}catch{r.budgetReason+='；中断未确认'}})
  }
  const timer=setTimeout(()=>stop('时间预算已到'),limits.minutes*60000)
  timer.unref?.()
  function event(session,{type,data}){
    if(closed||stopping||session.id!==r.childId)return
    if(type==='step/start') steps++
    if(type==='assistant/message'){
      const u=data.usage??{}; tokens+=Number(u.totalTokens || ((u.inputTokens||0)+(u.outputTokens||0)))
      if(tokens>=limits.tokens) stop('达到 token 预算')
      else if(tokens*5>=limits.tokens*4) notice('near-token','已接近 Token 上限；如剩余工作仍有价值，可用 ui_delegate_status 查看，再调用 ui_adjust_token_limit 调整上限，或让专员收尾')
      if(steps===1) notice('start','已完成首次模型响应')
    }
    if(type==='tool/ptc-dispatch'||type==='tool/call'){
      if(['edit','write','apply_patch'].includes(data.name)) notice('edit','已进入界面修改阶段')
      if(data.name==='read_image')notice('check','正在查看界面图像')
      if(data.isError && ++errors>=2)notice('errors','工具多次失败，请检查是否需要介入')
    }
    if(type==='step/end'&&steps>=limits.steps)stop('达到步骤预算')
    r.progress={steps,tokens}
  }
  function setTokenLimit(value){
    if(closed||stopping)return false
    limits.tokens=value
    sent.delete('near-token')
    if(tokens>=value) stop('达到调整后的 token 预算')
    else if(tokens*5>=value*4) notice('near-token','已接近调整后的 Token 上限；如需扩大工作范围可再次调整')
    return true
  }
  const off=ctx.on?.('session/event',event)
  const dispose=()=>{closed=true;clearTimeout(timer);if(typeof off==='function')off()}
  dispose.setTokenLimit=setTokenLimit
  return dispose
}

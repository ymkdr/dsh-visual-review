import {route} from './policy.js'
import {supportsImageInput,resolveConfiguredModel} from './core.js'
export const flows=['smart','lead','self','split']
export async function plan(llm,ui,review,agent,signal){
  const lead=route(agent.model?.current?.()), target=route(ui), reviewer=route(review)
  const flow=ui.flow??'smart'
  const local=flow==='lead'||(flow==='smart'&&(lead===target||!ui.model))
  const vision=async c=>supportsImageInput(await resolveConfiguredModel(llm,c,signal))
  const own=!local && await vision(ui)
  const canSplit=flow!=='self' && reviewer!==lead && (local||target!==reviewer) && !!review.model
  let external=false
  if(canSplit && (flow!=='smart'||!own)){
    external=await vision(review)
  }
  if(flow==='split'&&!external)throw Error('分工模式需要独立且声明 Image 的评审模型。请用 /ui vision 提供商 模型 检查，或 /ui flow smart 自动选择。')
  const detail=external?`将由 ${reviewer} 复核一次，发送本次界面截图和简报，最多 ${review.maxImages} 张，输出上限 ${review.maxOutputTokens} tokens。`:own?'实现模型自行看图。':'无可用图像声明。'
  return {local,own:own&&!external,external,reviewer,detail}
}
export function instructions(p){
  return p.external?`必须在交付前用本地渲染工具生成不含敏感内容的真实界面截图，调用 visual_review 一次（${p.reviewer}）。收到评审意见后，把需要实质修改的内容作为 UI 专员的整改工作包重新委派（重新委派前按当前调用策略确认）；只有不改变设计方案的极小修正才可主代理自行处理，不要自己重做 UI。不要循环评审。无法截图时说明未评审，不要让用户传话。`:'按验收标准完成测试。'
}

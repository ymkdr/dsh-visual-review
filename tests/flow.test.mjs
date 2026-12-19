import test from 'node:test'
import assert from 'node:assert/strict'
import {plan,instructions} from '../lib/flow.js'
const agent={model:{current:()=>({provider:'x',model:'main'})}}
const run=(flow,model='text',review='image')=>plan({resolveModelInfo:async(p,m)=>({id:m,inputModalities:m.startsWith('image')?['image','text']:['text']})},{flow,reasoningEffort:'',provider:'x',model},{provider:'x',reasoningEffort:'',model:review,maxImages:3,maxOutputTokens:900},agent)
test('smart routes by capability and avoids paying twice',async()=>{
  assert.equal((await run('smart','image2')).external,false)
  assert.match(instructions(await run('smart')),/visual_review/)
  assert.match(instructions(await run('smart')),/重新委派/)
  assert.equal((await run('smart','main')).local,true)
})
test('explicit strategies respect role selection and fail closed',async()=>{
  assert.equal((await run('self')).external,false)
  assert.equal((await run('lead')).local,true)
  assert.equal((await run('split','image2')).external,true)
  await assert.rejects(run('split','text','text'),/独立/)
})
import {gate} from '../lib/policy.js'
test('review authorization is scoped and consumed once',()=>{
  const policy=gate({},{budget:'light'})
  policy.allowReview(agent,'ui-one','x/image')
  assert.throws(()=>policy.consumeReview(agent,'ui-two','x/image'))
  assert.throws(()=>policy.consumeReview({},'ui-one','x/image'))
  policy.consumeReview(agent,'ui-one','x/image')
  assert.throws(()=>policy.consumeReview(agent,'ui-one','x/image'))
})

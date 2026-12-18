import {test} from 'node:test'
import assert from 'node:assert/strict'
import {gate,settings} from '../lib/policy.js'
const lead = () => ({session:{id:'a'},model:{current:()=>({provider:'deepseek-account',model:'flash'})}})
const ctx={get:()=>undefined}
const c=settings({}, {provider:'relay',model:'vendor/ui'})
test('proposal is scoped to agent, task and allowed paths, and consumed once',()=>{
  const a=lead(), b=lead(), g=gate(ctx,c)
  const begin=(who,paths=['home'])=>g.authorize(who,'ui','redesign',paths)
  assert.match(begin(a),/relay\/vendor\/ui/)
  assert.throws(()=>g.reply(b,'yes'))
  g.reply(a,'yes')
  assert.match(begin(a,['other']),/awaiting_confirmation/)
  g.reply(a,'yes')
  assert.equal(begin(a,['other']),undefined)
  assert.match(begin(a,['other']),/awaiting_confirmation/)
})
test('manual, auto and same-route policies',()=>{
  const a=lead(), m=gate(ctx,{...c,mode:'manual'})
  assert.throws(()=>m.authorize(a,'ui','x'))
  m.allow(a,'ui'); assert.equal(m.authorize(a,'ui','x'),undefined)
  assert.throws(()=>m.authorize(a,'ui','x'))
  assert.equal(gate(ctx,{...c,mode:'auto'}).authorize(a,'ui','x'),undefined)
  assert.throws(()=>gate(ctx,{...c,...a.model.current()}).check(a),/已跳过/)
})

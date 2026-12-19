import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,readFileSync,existsSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {execFileSync} from 'node:child_process'
import {createIsolatedWorktree,collectWorktreeStatus} from '../lib/delegate.js'
import {monitor} from '../lib/monitor.js'
for(const git of [true,false]) test('snapshot preserves current state, git='+git, async()=>{
 const root=mkdtempSync(join(tmpdir(),'ui-case-')),src=join(root,'app.js')
 try{
  writeFileSync(src,'old')
  if(git){const g=(...a)=>execFileSync('git',['-C',root,...a]);g('init','-q');g('add','.');g('-c','user.name=test','-c','user.email=a@example.org','commit','-qm','base')}
  writeFileSync(src,'new');writeFileSync(join(root,'.env'),'ignored')
  const rec=await createIsolatedWorktree(root,{worktreeParent:join(root,'.pool')})
  assert.equal(rec.snapshot,true);assert.equal(existsSync(join(rec.worktreePath,'.env')),false)
  const dst=join(rec.worktreePath,'app.js');assert.equal(readFileSync(dst,'utf8'),'new');writeFileSync(dst,'edit')
  assert.deepEqual((await collectWorktreeStatus({...rec,allowedPaths:['app.js']})).changedFiles,['app.js']);assert.equal(readFileSync(src,'utf8'),'new')
 }finally{rmSync(root,{recursive:true,force:true})}
})
test('budget monitors only the specialist, emits once per stage and stops once',async()=>{
 let emit,stops=0,notices=0
 const stop=monitor({on:(_,fn)=>{emit=fn}},{childId:'a'},{inject(){notices++}},{dispose(){stops++}},{steps:5,tokens:100,minutes:1})
 for(const id of ['other','a','a','a']){emit({id},{type:'step/start',data:{}});emit({id},{type:'assistant/message',data:{usage:{totalTokens:55}}})}
 await Promise.resolve();stop();assert.equal(stops,1);assert.equal(notices,1)
})

test('a running delegation token limit can be raised or lowered immediately', async () => {
  let emit, stops = 0
  const limits = { steps: 5, tokens: 100, minutes: 1 }
  const record = { childId: 'a' }
  const stop = monitor({ on: (_, fn) => { emit = fn } }, record, { inject() {} }, { dispose() { stops += 1 } }, limits)
  emit({ id: 'a' }, { type: 'assistant/message', data: { usage: { totalTokens: 60 } } })
  assert.equal(stops, 0)
  assert.equal(stop.setTokenLimit(200), true)
  emit({ id: 'a' }, { type: 'assistant/message', data: { usage: { totalTokens: 60 } } })
  assert.equal(stops, 0)
  assert.equal(stop.setTokenLimit(100), true)
  await Promise.resolve()
  assert.equal(stops, 1)
  assert.match(record.budgetReason, /调整后的 token/)
  assert.equal(stop.setTokenLimit(500), false)
  stop()
})

test('near-token warning wakes the lead before the limit stops the specialist', async () => {
  let emit
  const wake = [], injects = []
  let stopped = 0
  const stop = monitor({ on: (_, fn) => { emit = fn } }, { childId: 'a', name: 'ui-a', route: 'x' }, { inject: m => injects.push(m), followup: m => wake.push(m) }, { dispose() { stopped += 1 } }, { steps: 5, tokens: 100, minutes: 1 })
  emit({ id: 'a' }, { type: 'assistant/message', data: { usage: { totalTokens: 80 } } })
  await Promise.resolve()
  assert.equal(wake.length, 1)
  assert.equal(injects.length, 0)
  assert.match(wake[0].content[0].text, /尚未检测到文件修改/)
  assert.match(wake[0].content[0].text, /ui_adjust_token_limit/)
  assert.equal(stopped, 0)
  stop()
})

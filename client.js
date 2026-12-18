window.__ModuleLoader__.load({
  id:'@local/dsh-visual-review',
  factory(require){
    const React=require('react'), h=React.createElement
    function Routes({execute}){
      const [catalog,setCatalog]=React.useState(null),[message,show]=React.useState(''),[busy,lock]=React.useState(false)
      async function run(line){
        lock(true)
        try {
          const reply=await execute(line), result=reply.result??reply
          if(result.kind==='error') throw Error(result.text)
          if(line==='/ui catalog'){setCatalog(JSON.parse(result.text));show('')}else{show(result.text);setCatalog(null)}
        }catch(e){show(e.message)}finally{lock(false)}
      }
      const button=(title,cmd)=>h('button',{type:'button',disabled:busy,onClick:()=>run(cmd),style:{color:'inherit',padding:'4px 8px',border:'1px solid currentColor',borderRadius:6,background:'transparent'}},title)
      function select(label,value,opts,prefix){return h('label',{style:{display:'grid',gap:3}},label,h('select',{disabled:busy,value,onChange:e=>run(prefix+e.target.value),style:{maxWidth:'100%',minWidth:0,padding:5,borderRadius:5}},opts.map(([v,t])=>h('option',{key:v,value:v,disabled:!v},t))))}
      const c=catalog, rows=c?.items.map(x=>[x.provider+' '+x.model,x.provider+' / '+x.model+(x.image?' · 图像':' · 代码')])??[]
      return h('div',{onClick:e=>e.stopPropagation(),style:{display:'grid',gap:8,padding:8,fontSize:12,maxWidth:330,overflowWrap:'anywhere'}},
        !c&&button(busy?'读取中…':'UI 分工与预算','/ui catalog'),message&&h('span',{role:'status'},message),
        c&&h(React.Fragment,null,h('strong',null,'主模型 · '+c.lead),
          select('UI 实现',c.ui,[['','请选择'],...rows],'/visual-review-model '),
          select('截图评审',c.review,[['inherit','跟随实现模型'],...rows.filter(x=>x[1].endsWith('· 图像'))],'/ui review '),
          select('调用方式 · 对当前配置所有会话生效',c.mode,[['ask','建议并等确认'],['auto','自动调用（可能产生费用）'],['manual','仅手动']],'/ui '),
          select('每次 UI 委派预算',c.budget,[['light','轻量 · 5 步'],['standard','标准 · 12 步'],['deep','深度 · 25 步']],'/ui '),
          h('small',null,'选择即保存。实现模型可能收到项目代码；评审会发送截图。')))
    }
    return {inject:['slots','remote','remote.commands'],apply(ctx){
      ctx.slots.inject('conversation.input.model.options',()=>ctx.slots.register({
        name:'conversation.input.model.options',id:'ui-specialist-picker',order:55,
        inject:sessionId=>({sessionId,execute:line=>ctx.remote.commands.execute(sessionId,line,[])})
      },Routes))
    }}
  }
})

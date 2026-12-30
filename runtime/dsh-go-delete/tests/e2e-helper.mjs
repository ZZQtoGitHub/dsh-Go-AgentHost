// Only used in the throwaway profile, never mounted by the launcher.
export const inject = ['webServer','typertGateway','connection','commands','sessionController','agents'];
function send(res,status,body){res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(body))}
export function apply(ctx){
  async function handler(req,res,peer){
    if(peer?.principal?.kind!=='owner' || req.method!=='POST'){send(res,403,{error:'owner'});return}
    const chunks=[]; for await(const part of req) chunks.push(part)
    try {
      const {resume,sessionId,probe,reload}=JSON.parse(Buffer.concat(chunks).toString())
      if(probe){
        const hmr=ctx.get('hmr')
        if(!hmr) throw Error('HMR inactive')
        const result=reload ? await hmr.runExclusive(()=>hmr.reconcileProfile([])) : null
        send(res,200,{pid:process.pid,generation:globalThis.__bcTestGeneration??0,pending:Boolean(result?.restartReason || result?.pending?.length)})
        return
      }
      const request=sessionId ? {sessionId} : {}
      const value=resume ? sessionId : await ctx.typertGateway.invoke({namespace:'session',method:'create',args:{request},peer})
      const id=typeof value==='string'?value:value.id??value.sessionId
      const {agent}=await ctx.sessionController.resolveAgent(id)
      const command=ctx.commands.find(agent,'handoff')
      const result=command && await ctx.commands.execute(agent,'/handoff status',[],AbortSignal.timeout(5000))
      send(res,200,{id,attached:ctx.agents.get(id)===agent,status:result?.result?.kind,reported:result?.result?.text?.includes('本会话模型请求')})
    } catch(error){send(res,500,{error:String(error).slice(0,200),code:error?.code})}
  }
  ctx.effect(()=>ctx.webServer.register({kind:'exact',path:'/__e2e/session',auth:'required',handler}))
}

// Exercise the actual SSH launchers and stock Web on an isolated loopback port.
// The helper only runs in a temporary profile. No production configuration,
// session, credential, model provider, or endpoint is used by the test server.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, stat, writeFile, readFile, realpath, cp, appendFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { once, on } from 'node:events';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawn } from 'node:child_process';
import { bc, root, pkg } from './paths.mjs';
const {BcHandoffOperations} = await import(join(bc,'operations.js'));
const {newRelayState,RelayStateStore} = await import(join(bc,'relay-state.js'));
const dsh = '/usr/local/lib/node_modules/@deepseek-ai/dsh';
const WebSocket = createRequire(join(dsh, 'package.json'))('ws');
const params = 'locale=zh-CN&surfaces=chat.panel,session.tab,plugin,composer.strip&components=form,number,toggle,select,collapsible';
const api = '/dsh-go/v1/';
const deletePath = api + 'sessions/delete';
const sha = s => createHash('sha256').update(s).digest('hex');
const safe = text => text.replace(/token=\S+/ig,'token=[redacted]').slice(-3500);

async function fixture() {
  const tmp = await realpath(tmpdir());
  const dir = await mkdtemp(join(tmp,'go-bc-web-'));
  assert.equal(dirname(await realpath(dir)),tmp);
  const user = join(dir,'user'), home = join(user,'.dsh'), work = join(dir,'work');
  const profile = join(home,'profiles/web');
  const state = join(user,'.local/state/dsh-bc-handoff');
  await mkdir(join(home,'sessions'),{recursive:true});
  await mkdir(join(profile,'node_modules/@local'),{recursive:true});
  await mkdir(work);
  const copy = join(dir,'bc');
  await cp(bc,copy,{recursive:true,filter:path=>!['.git','.tmp','node_modules','tests'].includes(path.split('/').at(-1))});
  await symlink(join(bc,'node_modules'),join(copy,'node_modules'));
  await symlink(copy,join(profile,'node_modules',pkg));
  const bundles = ['@deepseek-ai/dsh-base','@deepseek-ai/dsh-web-app',pkg];
  await writeFile(join(profile,'package.json'), JSON.stringify({name:'dsh-profile-web',private:true,
    dependencies:{[pkg]:'link:'+copy},dsh:{profile:{bundles}}}));
  await writeFile(join(profile,'cordis.yml'),'[]\n');
  await writeFile(join(profile,'cordis.patch.yml'), JSON.stringify([{insert:[
    {id:'bc-e2e-fixture',name:join(import.meta.dirname,'e2e-helper.mjs')},
  ]}]));
  const aliases = [join(dir,'dsh'),join(dir,'dsh-go-web')];
  for(const name of aliases) await symlink(join(root,'dsh-go-web'),name);
  const env = {LANG:'C.UTF-8',HOME:user,DSH_HOME:home,TMPDIR:dir,XDG_STATE_HOME:join(dir,'state'),
    XDG_CONFIG_HOME:join(dir,'config'),XDG_CACHE_HOME:join(dir,'cache'),PATH:'/usr/bin:/bin'};
  return {dir, home, work, state, aliases, env, async close(){
    assert.equal(await realpath(dir),dir); assert.equal(dirname(dir),tmp);
    await rm(dir,{recursive:true,force:true});
  }};
}

async function launch(f,launcher) {
  const args = ['web','--host','127.0.0.1','--port','0','--no-open'];
  const child = spawn(launcher,args,{cwd:f.work,env:f.env,stdio:['ignore','pipe','pipe']});
  let output = '';
  const exit = once(child,'exit');
  async function close(){
    if(child.exitCode!==null || child.signalCode!==null) return;
    child.kill('SIGTERM');
    const timer=setTimeout(()=>child.kill('SIGKILL'),7000); timer.unref();
    try { await exit; } finally { clearTimeout(timer); }
  }
  let timer;
  try {
    const start = await new Promise((ok,no)=>{
      timer=setTimeout(()=>no(Error('Web startup timeout')),75000);timer.unref();
      const inspect=chunk=>{
        output=(output+chunk).slice(-26000);
        const match=output.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=[^\s]+)/);
        if(match) ok(match[1]);
      };
      child.stdout.on('data',inspect);child.stderr.on('data',inspect);
      child.once('error',no);
      exit.then(([code])=>no(Error('Web exited before ready: '+code)),no);
    });
    const url=new URL(start);
    assert.equal(url.hostname,'127.0.0.1'); assert.ok(url.port && url.port!=='3080');
    // Web prints its origin before a cold profile has finished mounting.
    const landing=await fetch(url,{redirect:'manual',signal:AbortSignal.timeout(30000)});
    const cookie=landing.headers.get('set-cookie')?.split(';',1)[0];
    await landing.body?.cancel(); assert.ok(cookie,'temporary owner login');
    const call=async(path,body,expected=200,anonymous=false)=>{
      const response=await fetch(url.origin+path,{method:body===undefined?'GET':'POST',redirect:'manual',
        headers:{...(!anonymous && {cookie}),'content-type':'application/json'},
        body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(20000)});
      const value=await response.json().catch(()=>null);
      assert.equal(response.status,expected,`${path.split('?')[0]}: HTTP ${response.status} ${safe(JSON.stringify(value)).slice(0,250)}`);
      return value;
    };
    return {close,call,origin:url.origin,cookie,logs:()=>safe(output)};
  } catch(error){ await close(); throw new Error(safe(`${error.name}: ${error.message}\n${output}`)); }
  finally { clearTimeout(timer); }
}

async function status(web,sessionId){
  const value=await web.call('/__e2e/session',sessionId?{sessionId,resume:true}:{});
  assert.ok(value.id && value.attached && value.reported && value.status==='success',JSON.stringify(value));
  if(sessionId) assert.equal(value.id,sessionId);
  return value.id;
}
async function native(web,id){
  const caps=await web.call(api+'capabilities');
  assert.equal(caps.bridge,'0.5.0'); assert.ok(caps.capabilities.includes('session-deletion'));
  const rows=await web.call(api+'contributions?'+params);
  const plugins=rows.plugins.filter(r=>r.pkg===pkg);
  assert.equal(plugins.length,1); const [row]=plugins;
  assert.equal(row.version,'0.5.2'); assert.equal(row.state,'ok'); assert.deepEqual(row.issues,[]);
  const surfaces=[...row.contributes.panels,...row.contributes['composer.strip']];
  assert.deepEqual(surfaces.map(p=>p.id).sort(),['bc-count','bc-help','bc-session']);
  assert.ok(surfaces.every(p=>p.ready));
  const guide=await web.call(api+`views/${pkg}/bc-help?`+params);
  assert.match(JSON.stringify(guide.view),/BC Handoff · 0\.5\.2/);
  const panel=await web.call(api+`views/${pkg}/bc-session?${params}&sessionId=${id}`);
  assert.equal(panel.live,true);assert.equal(panel.view.v,2);assert.deepEqual(panel.issues,[]);
  assert.match(panel.data.count,/^0(?:\/\d+)?$/);
  return panel;
}

async function liveUpdate(web,sessionId,panel){
  const ws = new WebSocket(web.origin.replace(/^http/,'ws')+api+'stream',{headers:{cookie:web.cookie},handshakeTimeout:5000});
  const signal = AbortSignal.timeout(10000), messages = on(ws,'message',{signal});
  const send = value => ws.send(JSON.stringify(value));
  const next = async () => {
    for (;;) {
      const {value} = await messages.next(); const item=JSON.parse(value[0]);
      if(!['changed','ping','refresh'].includes(item.t)) return item;
    }
  };
  try {
    await once(ws,'open',{signal}); send({t:'hello',v:[1],locale:'zh-CN',features:['open-params']});
    const welcome=await next();assert.equal(welcome.t,'welcome');
    const scope={sessionId}; send({t:'sub',sub:'counter',pkg,id:'bc-count',scope});
    const first=await next(); assert.match(first.data.text,/^0/);
    const rule=Object.keys(panel.data).find(k=>k.startsWith('rule_'));
    const stamp=rule.slice(5), original=panel.data[rule];assert.equal(original.master,true);
    const values=Object.fromEntries(Object.entries({...original,master:false}).map(([k,v])=>[`data.${rule}.${k}`,v]));
    const request={v:1,pkg,id:'bc-session',surface:'panel',scope,stream:welcome.conn,action:'save',value:{stamp,values}};
    const result=await web.call(api+'invoke',request);
    assert.deepEqual(result.effects.map(e=>e.type),['toast','refresh']);
    const patch=await next();assert.equal(patch.base,first.rev);
    assert.ok(patch.merge?.text && patch.merge.text!==first.data.text);
    const again=await native(web,sessionId);
    assert.equal(Object.entries(again.data).find(([k])=>k.startsWith('rule_'))[1].master,false);
    send({t:'unsub',sub:'counter'});
    console.log('WebSocket live counter (isolated profile):',first.data.text,'→',patch.merge.text);
  } finally { await messages.return(); ws.terminate(); }
}

async function proveProtection(f,web,source,target){
  const handoff=new BcHandoffOperations({}, {stateDirectory:f.state});
  const check=async(id,code='session-active',http=409)=>{
    const refused=await web.call(deletePath,{sessionId:id},http);
    assert.equal(refused.error.code,code);
    assert.doesNotMatch(JSON.stringify(refused),/\.dsh|\.json|stack|PRIVATE/);
    await assert.rejects(stat(join(f.home,'sessions/.dsh-go-lifecycle',sha(id),'deleted.json')),{code:'ENOENT'});
  };
  const release=await handoff.acquireLifecycle(target);
  try {await check(target,'writer-held');} finally {await release();}
  const store=new RelayStateStore(join(f.state,'auto-relay'));
  const state={...newRelayState(source),phase:'paused',workPending:true,internalRecoveryVersion:1,recoveryTargetId:target};
  await store.save(state);
  await check(source);await check(target);
  await store.save({...state,targetSessionId:target});await check(target);
  await store.save({...state,targetSessionId:target,phase:'continued',workPending:false});
  const receiptFile=join(f.state,sha(JSON.stringify([source,'fixture']))+'.json');
  const receipt={sourceSessionId:source,sessionId:target,requestKey:'fixture',stage:'importing'};
  await writeFile(receiptFile,JSON.stringify(receipt));await check(source);await check(target);
  await writeFile(receiptFile,JSON.stringify({...receipt,stage:'imported',continuation:{workPending:true,phase:'paused'}}));
  await check(source);await check(target);
  await writeFile(receiptFile,'{');await check(target,'unavailable',503);
  await rm(receiptFile);
  await status(web,source);await status(web,target);
  console.log('Deletion refused: lifecycle lock, pending source, regular/recovery target, partial import, explicit continuation, invalid receipt. Both sessions remain usable.');
}

test('real SSH aliases: BC 0.5.2 native panel, status, live counter and guarded idempotent deletion across restart',async()=>{
  const f=await fixture();let web;
  const launchers=process.env.CHECK_INSTALLED_LINKS==='1'?['/usr/local/sbin/dsh','/root/.local/bin/dsh-go-web']:f.aliases;
  const snapshot=join(f.home,'dsh-go-delete-precutover-0.0.2.tar.gz');
  try {
    for(const launcher of launchers) assert.equal(await realpath(launcher),join(root,'dsh-go-web'));
    web=await launch(f,launchers[0]);
    const first=await stat(snapshot);assert.equal(first.mode&0o777,0o600);
    assert.deepEqual(await web.call(api+'sessions/deletion'),{supported:true,version:1});
    await web.call(api+'capabilities',undefined,401,true);
    await web.call(api+'sessions/deletion',undefined,401,true);
    // A default DSH conversation has a session- prefix. BC-generated cold
    // targets use bare UUIDs, including for the recoveryTargetId contract.
    const source=await status(web),target=randomUUID();
    const created=await web.call('/__e2e/session',{sessionId:target});
    assert.equal(created.id,target);assert.equal(created.status,'success');
    await web.call(deletePath,{sessionId:source},401,true);
    await web.call(deletePath,{sessionId:source,extra:true},400);
    const before=await web.call('/__e2e/session',{probe:true});
    assert.equal(before.generation,0);
    for(const generation of [1,2]) {
      await appendFile(join(f.dir,'bc/index.js'),`\nglobalThis.__bcTestGeneration=${generation};\n`);
      const after=await web.call('/__e2e/session',{probe:true,reload:true});
      assert.deepEqual(after,{pid:before.pid,generation,pending:false});
      await status(web,source);
      await native(web,source);
      console.log('BC reloaded in same PID, generation',generation);
    }
    const panel=await native(web,source);await liveUpdate(web,source,panel);
    const settings=JSON.parse(await readFile(join(f.state,'endpoint-settings.json')));
    assert.equal(settings.settings.enabled,false);
    await proveProtection(f,web,source,target);
    const remove=async()=>assert.deepEqual(await web.call(deletePath,{sessionId:target}),{deleted:true,sessionId:target});
    await remove();await remove();
    await stopAndCheck();
    async function stopAndCheck(){await web.close();web=undefined;}
    web=await launch(f,launchers[1]);
    const again=await stat(snapshot);assert.equal(again.ino,first.ino);assert.equal(again.mtimeMs,first.mtimeMs);
    assert.deepEqual(await web.call(api+'sessions/deletion'),{supported:true,version:1});
    await remove();
    const resurrect=await web.call('/__e2e/session',{sessionId:target},500);
    assert.match(resurrect.error,/SessionPersistenceNotFoundError/);
    await status(web,source);const after=await native(web,source);
    assert.equal(Object.entries(after.data).find(([k])=>k.startsWith('rule_'))[1].master,false);
    console.log('Both aliases: bridge 0.5.0, BC 0.5.2 ready, /handoff status OK, owner-only, backup reused, deleted ID fenced and survivor restored.');
    if(process.env.PREVIOUS_LAUNCHER){
      await stopAndCheck();
      web=await launch(f,process.env.PREVIOUS_LAUNCHER);
      assert.deepEqual(await web.call(api+'sessions/deletion'),{supported:true,version:1});
      await web.call(api+'capabilities',undefined,404);
      await status(web,source);
      await stopAndCheck();
      web=await launch(f,launchers[0]);
      await status(web,source);await native(web,source);await remove();
      console.log('Isolated rollback and re-upgrade: 0.0.3 → 0.0.1 → 0.0.3 successful.');
    }
  } catch(error){console.error(web?.logs()??''); throw error;}
  finally { if(web) await web.close(); await f.close(); }
});

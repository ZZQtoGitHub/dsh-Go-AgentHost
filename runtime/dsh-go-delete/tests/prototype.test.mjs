import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, writeFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {protectHandoff, acquireHandoffLifecycle} from '../guard.mjs';
import {prepare} from '../loader.mjs';
import {readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {bc} from './paths.mjs';
const {BcHandoffOperations}=await import(join(bc,'operations.js'));
const {newRelayState,RelayStateStore}=await import(join(bc,'relay-state.js'));

const sid='session-4ae777fa-1111-4222-8333-123456789abc';
async function temp(fn) {
  const root=await mkdtemp(join(tmpdir(),'dsh-go-delete-'));
  try { await fn(root); } finally { await rm(root,{recursive:true,force:true}); }
}
test('Handoff state fails closed on pending source and target',()=>temp(async root=>{
  const dir=join(root,'auto-relay'); await mkdir(dir);
  await writeFile(join(dir,sid+'.json'),JSON.stringify({sourceSessionId:sid,workPending:true}));
  await assert.rejects(protectHandoff(sid,root),e=>e.code==='session-active');
}));
test('importing receipt protects both source and target',()=>temp(async root=>{
  const {createHash}=await import('node:crypto');
  const source=sid, target='session-55555555-1111-4222-8333-123456789abc';
  const receipt={sourceSessionId:source,sessionId:target,stage:'importing'};
  const key=createHash('sha256').update(JSON.stringify([source,'rk'])).digest('hex');
  await writeFile(join(root,key+'.json'),JSON.stringify(receipt));
  await assert.rejects(protectHandoff(source,root),e=>e.code==='session-active');
  await assert.rejects(protectHandoff(target,root),e=>e.code==='session-active');
}));
test('completed receipt permits deletion preflight',()=>temp(async root=>{
  const {createHash}=await import('node:crypto');
  const receipt={sourceSessionId:sid,sessionId:'session-55555555-1111-4222-8333-123456789abc',stage:'imported'};
  const key=createHash('sha256').update(JSON.stringify([sid,'rk'])).digest('hex');
  await writeFile(join(root,key+'.json'),JSON.stringify(receipt));
  await assert.doesNotReject(protectHandoff(sid,root));
}));
test('unknown Handoff state fails closed',()=>temp(async root=>{
  const dir=join(root,'auto-relay'); await mkdir(dir);
  await writeFile(join(dir,sid+'.json'),'{');
  await assert.rejects(protectHandoff(sid,root));
}));
test('real Handoff and deletion adapters mutually exclude one lifecycle lock',()=>temp(async root=>{
  const handoff=new BcHandoffOperations({}, {stateDirectory:root});
  const releaseDelete=await acquireHandoffLifecycle(sid,root);
  await assert.rejects(handoff.acquireLifecycle(sid),e=>e.code==='locked');
  await releaseDelete();
  const releaseHandoff=await handoff.acquireLifecycle(sid);
  await assert.rejects(acquireHandoffLifecycle(sid,root),e=>e.code==='writer-held');
  await releaseHandoff();
}));

test('real BC stores protect unverified recovery targets and reject target saves during deletion',()=>temp(async root=>{
  const store=new RelayStateStore(join(root,'auto-relay'));
  const pending=new Set();
  const handoff=new BcHandoffOperations({sessionPersistence:{dshGoDeletion:{deleted:()=>false,pending}}},{stateDirectory:root});
  const target=randomUUID();
  const state={...newRelayState(sid),phase:'paused',workPending:true,internalRecoveryVersion:1,recoveryTargetId:target};
  const save=()=>handoff.saveRelay(state,()=>store.save(state));
  const release=await acquireHandoffLifecycle(target,root);
  await assert.rejects(save(),{code:'locked'});
  await release();
  pending.add(target);
  await assert.rejects(save(),{code:'locked'});
  pending.clear();
  await save();
  for (const node of [sid,target]) await assert.rejects(protectHandoff(node,root),{code:'session-active'});
  await store.saveProtections({['c'.repeat(64)]:1});
  await assert.doesNotReject(protectHandoff(randomUUID(),root));
}));

test('imported automatic receipt protects target even before relay publishes its id',()=>temp(async root=>{
  const store=new RelayStateStore(join(root,'auto-relay'));
  const state={...newRelayState(sid),phase:'pending',workPending:true};
  const target=randomUUID();
  const receipt={stage:'imported',sourceSessionId:sid,sessionId:target,requestKey:state.requestKey};
  await store.save(state);
  await writeFile(join(root,'a'.repeat(64)+'.json'),JSON.stringify(receipt));
  await assert.rejects(protectHandoff(target,root),{code:'session-active'});
  await store.save({...state,phase:'continued',workPending:false,targetSessionId:target});
  await assert.doesNotReject(protectHandoff(target,root));
}));

test('pending explicit continuation, replaced and actual targets prevent deletion',()=>temp(async root=>{
  const receipt={stage:'imported',sourceSessionId:sid,sessionId:randomUUID(),previousSessionId:randomUUID(),actualSessionId:randomUUID(),
    continuation:{phase:'paused',workPending:true,recoveryTargetId:randomUUID()}};
  await writeFile(join(root,'c'.repeat(64)+'.json'),JSON.stringify(receipt));
  for(const node of [sid,receipt.sessionId,receipt.previousSessionId,receipt.actualSessionId,receipt.continuation.recoveryTargetId]) {
    await assert.rejects(protectHandoff(node,root),{code:'session-active'});
  }
}));

test('preload refuses drift in DSH or bridge and never installs an incomplete plan',()=>{
  const plan=()=>JSON.parse(readFileSync(new URL('../plan.json',import.meta.url)));
  const check=m=>prepare('/usr/local/bin/dsh',m);
  assert.equal(check(plan()).count,10);
  for(const change of [m=>m.version='unknown',m=>m.bridge='unverified',m=>delete m.modules.schedule,
    m=>m.modules.schedule.before='wrong',m=>m.files['guard.mjs']='wrong',m=>delete m.files['vendor/core.mjs'],
    m=>m.files['vendor/dsh-go-bridge/lib/index.js']='wrong',m=>m.files['vendor/dsh-go-bridge/lib/companion/request-admission.js']='wrong']) {
    const m=plan(); change(m); assert.throws(()=>check(m),/GO_DELETE_INCOMPATIBLE/);
  }
});

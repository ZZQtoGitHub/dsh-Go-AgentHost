// All modules are prepared together, before loading the CLI. No disk cache.
import { createRequire, registerHooks } from 'node:module';
import { readFileSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const base=import.meta.dirname;
const sha = value=>createHash('sha256').update(value).digest('hex');
const requireThat=(ok,what)=>{ if(!ok) throw new Error('GO_DELETE_INCOMPATIBLE: '+what); };
export function prepare(bin, manifest=JSON.parse(readFileSync(join(base,'plan.json')))) {
  const cli=realpathSync(bin), root=dirname(dirname(cli));
  const pkg=JSON.parse(readFileSync(join(root,'package.json')));
  requireThat(process.platform==='linux' && Number(process.versions.node.split('.')[0])>=24,'Linux + Node 24 required');
  requireThat(pkg.name==='@deepseek-ai/dsh' && pkg.version===manifest.version && cli===join(root,'lib/bin.js'), 'DSH '+pkg.version);
  const sources=new Map(), required=new Set(), seen=new Set();
  const guard=pathToFileURL(join(base,'guard.mjs')).href;
  const bridge='vendor/dsh-go-bridge/';
  requireThat(manifest.bridge==='9a2c6fe1f1323c2e1cf013cd44e453a0ef8190f2','bridge revision');
  for (const rel of ['guard.mjs','vendor/core.mjs','web.yml',bridge+'lib/index.js',
    bridge+'lib/companion/request-admission.js',bridge+'lib/session-deletion.js',bridge+'node_modules/pdfjs-dist/package.json']) {
    requireThat(Object.hasOwn(manifest.files,rel),'missing pin: '+rel);
  }
  requireThat(realpathSync(join(base,'vendor/node_modules'))===join(root,'node_modules'),'host dependencies');
  const fromBridge=createRequire(join(base,bridge,'lib/index.js')), fromHost=createRequire(join(root,'package.json'));
  for (const pkg of ['@js-temporal/polyfill','zod','ws','@deepseek-ai/dsh-session']) {
    requireThat(fromBridge.resolve(pkg)===fromHost.resolve(pkg),'dependency: '+pkg);
  }
  requireThat(fromBridge.resolve('pdfjs-dist/package.json')===join(base,bridge,'node_modules/pdfjs-dist/package.json'),'PDF dependency');
  for(const [rel,hash] of Object.entries(manifest.files)) {
    const path=join(base,rel);
    requireThat(realpathSync(path)===path,rel+' layout');
    const bytes=readFileSync(path);
    requireThat(sha(bytes)===hash,rel);
    if(rel==='guard.mjs' || rel==='vendor/core.mjs') sources.set(path,bytes.toString());
  }
  for(const [name,plan] of Object.entries(manifest.modules)) {
    requireThat(/^[a-z-]+$/.test(name),'invalid module');
    const path=join(root,'node_modules','@deepseek-ai','dsh-'+name,'lib/index.js');
    requireThat(realpathSync(path)===path,name+' layout');
    let text=readFileSync(path,'utf8');
    requireThat(sha(text)===plan.before,name+' source');
    for(const [a,b] of plan.edits) {
      const offset=text.indexOf(a);
      requireThat(offset>=0 && offset===text.lastIndexOf(a),name+' context');
      text=text.slice(0,offset)+b+text.slice(offset+a.length);
    }
    requireThat(sha(text)===plan.after,name+' result');
    if(name==='session-persistence-jsonl') {
      requireThat(text.split('"./dsh-go-deletion.mjs"').length===2,'guard import');
      text=text.replace('"./dsh-go-deletion.mjs"',()=>JSON.stringify(guard));
    }
    sources.set(path,text); required.add(path);
  }
  requireThat(required.size===10,'incomplete plan');
  return {version:pkg.version,count:required.size,files:Object.keys(manifest.files).length,install(){
    registerHooks({load(url,context,next){
      if(url.startsWith('file:')) {
        const path=fileURLToPath(url);
        if(sources.has(path)) {
          if(required.has(path))seen.add(path);
          return {format:'module',source:sources.get(path),shortCircuit:true};
        }
      }
      return next(url,context);
    }});
    Object.defineProperty(globalThis, Symbol.for('local.go.deletion.ready'), {value:()=>seen.size===required.size});
  }};
}

"""Build a small, audited edit list. Never modify the engine. AGPL-3.0."""
import hashlib, json, pathlib, subprocess

here = pathlib.Path(__file__).resolve().parent
# The first dsh on PATH may be our own root-only Web dispatcher.
root = pathlib.Path('/usr/local/bin/dsh').resolve(strict=True).parent.parent
version = '0.3.0-rc.2'
assert json.loads((root/'package.json').read_bytes())['version'] == version
pins = json.loads((here/'vendor/pins.json').read_bytes())['patches']
sha = lambda b: hashlib.sha256(b).hexdigest()

# Only deletion hunks from the pinned upstream revision. Keys are original line
# numbers, never offsets into a running instance. No mobile paths or Inbox ABI.
selection = {
    'session-persistence-jsonl': [1,204,402,442,2501,2557,2564,2592,2676,2738,3067,3077,3324,3561],
    'agent-loop': [597,622,654,1299,1369,1412],
    'session-store':[1273], 'session-projection-cache':[172,204,295],
    'session-query':[1115], 'session-query-sqlite':[645],
    'workspace':[442,725], 'storage-json':[278,651,671],
    'schedule':[12,2634,2711,2766,2775], 'api-session-controller':[992],
}

def hunks(text):
    path = None
    lines = iter(text.splitlines(True))
    for line in lines:
        if line.startswith('+++ '): path = line[6:].strip()
        if not line.startswith('@@ ') or not path.endswith('/lib/index.js'): continue
        a,b = line.split('@@')[1].split()
        start = int(a.split(',')[0][1:])
        def count(s): return int(s.split(',')[1]) if ',' in s else 1
        old,new = [],[]
        while len(old)<count(a) or len(new)<count(b):
            l = next(lines)
            assert l[0] in ' +-'
            if l[0] != '+': old.append(l[1:])
            if l[0] != '-': new.append(l[1:])
        yield path,start,''.join(old),''.join(new)

def generate(module):
    name = 'dsh-'+module
    path = 'node_modules/@deepseek-ai/'+name+'/lib/index.js'
    source = (root/path).read_bytes()
    before = pins[name+'.diff'][version][path]['before']
    assert sha(source)==before, name
    text = source.decode()
    edits = []
    def edit(old,new):
        nonlocal text
        assert text.count(old)==1, (name,old[:90],text.count(old))
        text = text.replace(old,new,1)
        edits.append([old,new])
    used = []
    for f,start,old,new in hunks((here/'vendor/diffs'/(name+'.diff')).read_text()):
        if f != path or start not in selection[module]: continue
        if module=='agent-loop' and start==597:
            new = new.replace('\t\tif (wakeup && this.phase.kind === "idle") this.inbox.restoreInterrupted();\n','')
        if module=='session-query-sqlite':
            # Keep the original fingerprinting / observation method.
            old=old.split('\t\tassertNotAborted(signal);')[0]+'\t\tassertNotAborted(signal);\n'
            new=new.split('\t\tassertNotAborted(signal);')[0]+'\t\tassertNotAborted(signal);\n'
        if module=='session-persistence-jsonl' and start==1:
            new='import { createDeletionSeam } from "./dsh-go-deletion.mjs";\n'+old
        edit(old,new);used.append(start)
    assert used==selection[module], (module,used)
    if module=='session-persistence-jsonl':
        old='if (identity === void 0 || metadata === void 0) continue;'
        edit(old,old.replace(') continue;', ' || this.dshGoDeletion.deleted(metadata.header.id)) continue;'))
    if module=='schedule':
        # Retain stock authorization and timing semantics. Task admission and
        # durable put must share the deletion mutation lease, otherwise a task
        # can pass assertAdmit just before a tombstone and commit just after it.
        for stmt in ['await domain.table("tasks").put(id, task);','await tasks.put(request.id, task);']:
            seam='this.ctx.sessionPersistence.dshGoDeletion'
            edit(stmt, f'const deletion = {seam};\n\t\t\t\tif (deletion) await deletion.withMutation(async () => {{\n\t\t\t\t\tfor (const sid of task.involvedSessionIds) deletion.assertAdmit(sid);\n\t\t\t\t\t{stmt}\n\t\t\t\t}});\n\t\t\t\telse {stmt}')
    subprocess.run(['/usr/local/bin/node','--input-type=module','--check'],input=text.encode(),check=True)
    return dict(before=before,after=sha(text.encode()),edits=edits)

def runtime_files():
    # Git's tracked tree is the source of truth for the unmodified bridge;
    # a local change cannot silently become a new accepted pin during rebuild.
    tree = here/'vendor/bridge-tree.txt'
    assert sha(tree.read_bytes()) == 'fe60dce9fb5c4db19220eb06f119a94cca97f91d2b439fde300eec5d7501efee'
    bridge = here/'vendor/dsh-go-bridge'
    paths = [here/name for name in ('guard.mjs','vendor/core.mjs','web.yml','boot.mjs','loader.mjs',
                                    'dsh-go-web','backup.py','check.mjs','install-launchers.py')]
    tracked = set()
    for line in tree.read_text().splitlines():
        descriptor, rel = line.split('\t')
        mode, kind, oid = descriptor.split()
        assert kind == 'blob' and mode in ('100644', '100755')
        path = bridge/pathlib.Path(rel).relative_to('runtime/bridge/dsh-go-bridge')
        data = path.read_bytes()
        assert hashlib.sha1(b'blob %d\0' % len(data) + data).hexdigest() == oid, rel
        tracked.add(path)
    assert len(tracked) == 137
    pdf = bridge/'node_modules/pdfjs-dist'
    assert json.loads((pdf/'package.json').read_bytes())['version'] == '6.5.438'
    pinned = json.loads((bridge/'package-lock.json').read_bytes())['packages']['node_modules/pdfjs-dist']
    installed = json.loads((pdf.parent/'.package-lock.json').read_bytes())['packages']['node_modules/pdfjs-dist']
    assert installed['integrity'] == pinned['integrity'] and installed['version'] == pinned['version']
    for path in sorted(bridge.rglob('*')):
        assert not path.is_symlink(), path
        if path.is_dir(): continue
        assert path in tracked or pdf in path.parents or path == pdf.parent/'.package-lock.json', path
        paths.append(path)
    modules = here/'vendor/node_modules'
    if not modules.is_symlink(): modules.symlink_to(root/'node_modules', target_is_directory=True)
    assert modules.resolve(strict=True) == root/'node_modules'
    return {str(f.relative_to(here)):sha(f.read_bytes()) for f in paths}

if __name__=='__main__':
    if not __debug__: raise SystemExit('Build checks require Python assertions')
    manifest = dict(version=version,upstream='85a757fc22078ab03baac0739eade9dda28bb1eb',
        bridge='9a2c6fe1f1323c2e1cf013cd44e453a0ef8190f2',
        modules={k:generate(k) for k in selection},
        files=runtime_files())
    (here/'plan.json').write_text(json.dumps(manifest,indent=2)+'\n')
    print(version,len(manifest['modules']),'modules',sum(len(m['edits']) for m in manifest['modules'].values()),'edits,',len(manifest['files']),'runtime files')

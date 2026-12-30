import { realpathSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
export const root = resolve(import.meta.dirname,'..');
export const bc = realpathSync(process.env.BC_DIR ?? '/root/.dsh/profiles/web/node_modules/@local/dsh-bc-handoff');
const manifest = JSON.parse(readFileSync(join(bc,'package.json')));
assert.equal(manifest.name,'@local/dsh-bc-handoff');
assert.equal(manifest.version,'0.5.2');
export const pkg = manifest.name;

import { prepare } from './loader.mjs';
const plan=prepare(process.argv[2]);
console.log(`DSH ${plan.version}: ${plan.count} deletion modules verified, dsh-go-bridge 0.5.0 + BC guard, ${plan.files} runtime files verified, no changes written`);

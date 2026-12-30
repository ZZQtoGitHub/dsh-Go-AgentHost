import {prepare} from './loader.mjs';
import {isMainThread} from 'node:worker_threads';
if(isMainThread) {
  prepare(process.argv[1]).install();
  // Do not propagate this preload into tools or forked Node processes.
  const index=process.execArgv.indexOf('--import');
  if(index>=0 && process.execArgv[index+1]===import.meta.filename) process.execArgv.splice(index,2);
}

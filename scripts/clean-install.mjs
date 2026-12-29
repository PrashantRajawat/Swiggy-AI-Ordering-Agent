import { mkdtemp, cp, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
const dir=await mkdtemp(path.join(tmpdir(),'crave-clean-'));
const npm=process.platform==='win32'?'npm.cmd':'npm';
async function run(cmd,args){await new Promise((resolve,reject)=>{const p=spawn(cmd,args,{cwd:dir,stdio:'inherit',env:{...process.env,OPENAI_API_KEY:'',USE_MOCK_MCP:'true'}});p.on('error',reject);p.on('exit',code=>code===0?resolve():reject(new Error(`${cmd} exited ${code}`)));});}
try{
  for(const name of ['src','public','scripts','tests','package.json','package-lock.json','tsconfig.json','.env.example','.nvmrc'])await cp(name,path.join(dir,name),{recursive:true});
  const files=await readdir(dir);if(files.includes('.env') || files.some(f=>f.endsWith('.db')))throw new Error('Clean directory contains local state');
  await run(npm,['ci']);await run(npm,['run','check']);await run(npm,['test']);await run(npm,['run','build']);await run(process.execPath,['scripts/browser-smoke.mjs']);
  console.log('Clean ZIP-style install verified without .env, credentials or an existing database.');
}finally{await rm(dir,{recursive:true,force:true});}

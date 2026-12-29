import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

test('privacy guard detects private files in current tree and deleted historical files',()=>{
 const dir=mkdtempSync(path.join(tmpdir(),'crave-privacy-'));
 const script=path.resolve('scripts/privacy-check.mjs');
 const git=(...args:string[])=>execFileSync('git',args,{cwd:dir,stdio:'pipe'});
 const check=(history=false)=>spawnSync(process.execPath,[script,...(history?['--history']:[])],{cwd:dir,encoding:'utf8'});
 const commit=()=>git('-c','user.name=Crave Contributors','-c','user.email=contributors@crave.invalid','-c','commit.gpgsign=false','commit','-m','Fixture change');
 try{
  git('init','-b','main');writeFileSync(path.join(dir,'README.md'),'Shared project\n');git('add','README.md');commit();
  assert.equal(check().status,0);assert.equal(check(true).status,0);
  writeFileSync(path.join(dir,'.env'),'FIXTURE_PRIVATE_VALUE=not-a-real-credential\n');git('add','.env');commit();
  const current=check();assert.equal(current.status,1);assert.match(current.stderr,/\.env/);assert.doesNotMatch(current.stderr,/not-a-real-credential/);
  git('rm','.env');commit();assert.equal(check().status,0);
  const historical=check(true);assert.equal(historical.status,1);assert.match(historical.stderr,/exists in history/);assert.doesNotMatch(historical.stderr,/not-a-real-credential/);
 }finally{rmSync(dir,{recursive:true,force:true});}
});

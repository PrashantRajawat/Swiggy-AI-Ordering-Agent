import assert from 'node:assert/strict';
import {test} from 'node:test';
import Database from 'better-sqlite3';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {validateConfig} from '../src/config';
test('additive migrations preserve an old preferences database and are restart-safe',()=>{
 const dir=mkdtempSync(path.join(tmpdir(),'crave-migrate-'));const file=path.join(dir,'old.db');
 try{
  const old=new Database(file);old.exec('CREATE TABLE preferences(id INTEGER PRIMARY KEY,budget INTEGER,favoriteCuisine TEXT); INSERT INTO preferences VALUES(1,500,\'test cuisine\')');old.close();
  for(let n=0;n<2;n++){
   const child=spawnSync(process.execPath,['--import','tsx','-e',`const {db}=require('./src/memory/sqlite.ts');db.close()`],{env:{...process.env,SQLITE_DB_PATH:file},encoding:'utf8'});
   assert.equal(child.status,0,child.stderr);
  }
  const upgraded=new Database(file);
  assert.equal((upgraded.prepare('SELECT budget FROM preferences WHERE id=1').get() as any).budget,500);
  assert.equal((upgraded.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get() as any).n,4);
  assert.ok(upgraded.prepare("SELECT name FROM sqlite_master WHERE name='checkout_attempts'").get());upgraded.close();
 }finally{rmSync(dir,{recursive:true,force:true});}
});
test('invalid config reports field names without secret values',()=>{
 assert.throws(()=>validateConfig({PORT:'secret-not-a-port',USE_MOCK_MCP:'maybe'}),error=>{
  assert.match(String(error),/PORT/);assert.doesNotMatch(String(error),/secret-not-a-port/);return true;
 });
});

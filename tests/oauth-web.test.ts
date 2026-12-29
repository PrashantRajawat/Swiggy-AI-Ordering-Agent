import { navigationRequest } from "./helpers/navigation";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { createServer as createSocketServer } from "node:net";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

// A local auth fixture exercises the HTTP middleware and browser-bound state
// together. No Swiggy service, real account, cart or order is contacted.
test("cross-site OAuth navigation completes sign-in while forged state and cross-site API calls remain blocked", async () => {
  let tokenExchanges = 0;
  const provider = createServer(async (req,res)=>{
    let raw="";for await(const chunk of req)raw+=chunk;
    const input=JSON.parse(raw || "{}");
    res.setHeader("Content-Type","application/json");
    if(req.url==="/auth/register"){res.end(JSON.stringify({client_id:"fixture-public-client"}));return;}
    if(req.url==="/auth/token"){
      assert.equal(input.code,"fixture-authorized-code");assert.equal(input.client_id,"fixture-public-client");assert.ok(input.code_verifier);
      tokenExchanges++;res.end(JSON.stringify({access_token:"fixture-token",expires_in:300}));return;
    }
    res.writeHead(404).end("{}");
  });
  await new Promise<void>(resolve=>provider.listen(0,"127.0.0.1",resolve));
  const providerPort=(provider.address() as {port:number}).port;
  const reservation=createSocketServer();await new Promise<void>(resolve=>reservation.listen(0,"127.0.0.1",resolve));
  const port=(reservation.address() as {port:number}).port;await new Promise<void>(resolve=>reservation.close(()=>resolve()));
  const dir=await mkdtemp(path.join(tmpdir(),"crave-oauth-web-"));
  const child=spawn(process.execPath,["--import","tsx","src/web/server.ts"],{env:{...process.env,PORT:String(port),SQLITE_DB_PATH:path.join(dir,"fixture.db"),OPENAI_API_KEY:"",USE_MOCK_MCP:"false",SWIGGY_MCP_ACCESS_TOKEN:"",SWIGGY_MCP_CLIENT_ID:"",SWIGGY_MCP_URL:`http://127.0.0.1:${providerPort}/food`,SWIGGY_MCP_REDIRECT_URI:`http://127.0.0.1:${port}/api/mcp/auth/callback`},stdio:["ignore","pipe","pipe"]});
  let logs="";child.stdout.on("data",b=>logs+=b);child.stderr.on("data",b=>logs+=b);
  const base=`http://127.0.0.1:${port}`;
  try{
    let ready=false;
    for(let i=0;i<100;i++){
      if(child.exitCode!==null)throw new Error(logs);
      try{if((await fetch(base+"/health")).ok){ready=true;break;}}catch{/* starting */}
      await new Promise(resolve=>setTimeout(resolve,30));
    }
    assert.ok(ready,logs);
    const status=await fetch(base+"/api/mcp/status");
    const session=status.headers.getSetCookie().find(c=>c.startsWith("food_session="))!.split(";")[0];
    const start=await fetch(base+"/api/mcp/auth/start",{method:"POST",headers:{Cookie:session,"Content-Type":"application/json",Origin:base},body:"{}"});
    assert.equal(start.status,200);
    const {authorizeUrl}=await start.json() as {authorizeUrl:string};
    const state=new URL(authorizeUrl).searchParams.get("state")!;
    const stateCookie=start.headers.getSetCookie().find(c=>c.startsWith("swiggy_oauth_state="))!.split(";")[0];
    const navigation={Cookie:`${session}; ${stateCookie}`,"Sec-Fetch-Site":"cross-site","Sec-Fetch-Mode":"navigate","Sec-Fetch-Dest":"document",Origin:`http://localhost:${providerPort}`};
    const forged=await navigationRequest(base+"/api/mcp/auth/callback?code=fixture-authorized-code&state=forged",{headers:navigation,redirect:"manual"});
    assert.notEqual(forged.status,302);assert.notEqual(forged.status,403);assert.equal(tokenExchanges,0);
    const callback=await navigationRequest(`${base}/api/mcp/auth/callback?code=fixture-authorized-code&state=${state}`,{headers:navigation,redirect:"manual"});
    assert.equal(callback.status,302);assert.equal(callback.headers.get("location"),"/?connected=1");assert.equal(tokenExchanges,1);
    assert.equal(callback.headers.get("cache-control"),"no-store");
    const connected=await (await fetch(base+"/api/mcp/status",{headers:{Cookie:session}})).json() as {authenticated:boolean};
    assert.equal(connected.authenticated,true);
    assert.equal((await navigationRequest(base+"/api/profile",{headers:navigation})).status,403);
    const replay=await navigationRequest(`${base}/api/mcp/auth/callback?code=fixture-authorized-code&state=${state}`,{headers:navigation,redirect:"manual"});
    assert.notEqual(replay.status,302);assert.equal(tokenExchanges,1);
  }finally{
    if(child.exitCode===null){const stopped=once(child,"exit");child.kill("SIGTERM");await stopped;}
    provider.closeAllConnections();await new Promise<void>(resolve=>provider.close(()=>resolve()));
    await rm(dir,{recursive:true,force:true});
  }
});

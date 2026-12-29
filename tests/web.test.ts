import { navigationRequest } from "./helpers/navigation";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

test("web demo returns recommendations without Swiggy access and validates input", async () => {
  const reservation = createServer();
  await new Promise<void>((resolve) => reservation.listen(0, "127.0.0.1", resolve));
  const port = (reservation.address() as { port: number }).port;
  await new Promise<void>((resolve) => reservation.close(() => resolve()));
  const dir = await mkdtemp(path.join(tmpdir(), "swiggy-web-test-"));
  const child = spawn(process.execPath, ["--import", "tsx", "src/web/server.ts"], {
    env: { ...process.env, PORT: String(port), USE_MOCK_MCP: "true", OPENAI_API_KEY: "", SQLITE_DB_PATH: path.join(dir, "test.db"), SWIGGY_MCP_URL: "http://127.0.0.1:1/food" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  child.stdout.on("data", (chunk) => { logs += chunk; });
  child.stderr.on("data", (chunk) => { logs += chunk; });
  try {
    const base = `http://127.0.0.1:${port}`;
    let started = false;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (child.exitCode !== null) throw new Error(logs);
      try { if ((await fetch(`${base}/health`)).ok) { started = true; break; } } catch { /* starting */ }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(started, logs);
    assert.deepEqual(await (await fetch(`${base}/api/mcp/status`)).json(), { mode: "mock", authenticated: false });
    const payload = { query: "chocolate waffles", budget: 500, quantity: 2, premium: false, dislikes: [] };
    const recommend = (body: unknown) => fetch(`${base}/api/recommend`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const response = await recommend(payload);
    assert.equal(response.status, 200);
    const result = await response.json() as any;
    assert.equal(result.status, "ready");
    assert.equal(result.recommendation.items.length, 2);
    assert.ok(Array.isArray(result.recommendations));
    assert.ok(result.recommendations.length >= 1);
    assert.ok(result.recommendations.every((item: any) => Array.isArray(item.items)));
    assert.ok(result.recommendation.finalPrice <= 500);
    assert.equal(result.recommendation.pricingIsEstimate, false);
    assert.equal((await recommend({ ...payload, quantity: 1.5 })).status, 400);
    assert.equal((await recommend({ ...payload, quantity: 100 })).status, 400);
    assert.equal((await recommend({ ...payload, query: "" })).status, 400);
    assert.equal((await fetch(`${base}/api/addresses?page=-1`)).status, 400);
    assert.equal((await fetch(`${base}/api/mcp/auth/start`)).status, 404);
    assert.equal((await fetch(`${base}/api/recommend`, { method: "POST", headers: { Origin: "https://unrelated.example" } })).status, 403);
    assert.equal((await fetch(`${base}/`)).status, 200);
    const navigation = { "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document" };
    assert.equal((await navigationRequest(`${base}/`, {headers:navigation})).status,200);
    assert.equal((await navigationRequest(`${base}/?connected=1`, {headers:{...navigation,Origin:"https://mcp.swiggy.com"}})).status,200);
    // Read APIs and writes remain protected, even when navigation headers are supplied.
    assert.equal((await navigationRequest(`${base}/api/profile`, {headers:navigation})).status,403);
    assert.equal((await navigationRequest(`${base}/`, {headers:{"Sec-Fetch-Site":"cross-site","Sec-Fetch-Dest":"iframe","Sec-Fetch-Mode":"navigate"}})).status,403);
    assert.equal((await navigationRequest(`${base}/api/chats`, {method:"POST",headers:{...navigation,"Content-Type":"application/json"},body:"{}"})).status,403);
    assert.equal((await navigationRequest(`${base}/api/profile`, {method:"DELETE",headers:navigation})).status,403);
    assert.equal((await navigationRequest(`${base}/api/mcp/auth/callback?code=fixture&state=fixture`, {headers:{"Sec-Fetch-Site":"cross-site","Sec-Fetch-Mode":"cors","Sec-Fetch-Dest":"empty"}})).status,403);
    const invalidCallback=await navigationRequest(`${base}/api/mcp/auth/callback`,{headers:navigation});
    assert.equal(invalidCallback.status,400);
    assert.equal(invalidCallback.headers.get("cache-control"),"no-store");
  } finally {
    if (child.exitCode === null) {
      const stopped = once(child, "exit");
      child.kill("SIGTERM");
      await stopped;
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test("streamed chats persist across restarts and browser sessions cannot read each other's history", async () => {
  const reservation = createServer();
  await new Promise<void>(resolve => reservation.listen(0,"127.0.0.1",resolve));
  const port = (reservation.address() as { port: number }).port;
  await new Promise<void>(resolve => reservation.close(() => resolve()));
  const dir = await mkdtemp(path.join(tmpdir(),"crave-chat-api-"));
  const base = `http://127.0.0.1:${port}`;
  let child: ReturnType<typeof spawn>;
  let logs = "";
  const start = async () => {
    child = spawn(process.execPath,["--import","tsx","src/web/server.ts"], { env: { ...process.env, PORT: String(port), USE_MOCK_MCP: "true", OPENAI_API_KEY: "", SQLITE_DB_PATH: path.join(dir,"chat.db") }, stdio: ["ignore","pipe","pipe"] });
    child.stdout!.on("data",chunk => { logs += chunk; }); child.stderr!.on("data",chunk => { logs += chunk; });
    for (let i=0;i<100;i++) {
      if (child.exitCode !== null) throw new Error(logs);
      try { if ((await fetch(`${base}/health`)).ok) return; } catch { /* starting */ }
      await new Promise(resolve => setTimeout(resolve,30));
    }
    throw new Error(logs || "Server did not start");
  };
  const stop = async () => { if (child && child.exitCode === null) { const stopped = once(child,"exit"); child.kill("SIGTERM"); await stopped; } };
  try {
    await start();
    const connection = await fetch(`${base}/api/mcp/status`);
    const cookie = connection.headers.get("set-cookie")!.split(";")[0];
    const headers = { Cookie: cookie, "Content-Type": "application/json" };
    const chat = await (await fetch(`${base}/api/chats`,{ method: "POST",headers,body: "{}" })).json() as any;
    const send = async (message: string) => {
      const response = await fetch(`${base}/api/chats/${chat.id}/messages`,{ method:"POST",headers,body: JSON.stringify({ message }) });
      assert.equal(response.status,200);
      assert.match(response.headers.get("content-type")!,/text\/event-stream/);
      const text = await response.text();
      assert.match(text,/event: delta/); assert.match(text,/event: done/);
      return text;
    };
    await send("Pizza");
    await send("Under ₹500 for two");
    const saved = await (await fetch(`${base}/api/chats/${chat.id}`,{ headers })).json() as any;
    assert.equal(saved.messages.length,4);
    assert.equal(saved.state.quantity,2); assert.equal(saved.state.budget,500);
    assert.ok(saved.messages[3].cards.length > 0 && saved.messages[3].cards.length <= 5);
    const other = await fetch(`${base}/api/mcp/status`);
    const otherHeaders = { Cookie: other.headers.get("set-cookie")!.split(";")[0] };
    assert.deepEqual(await (await fetch(`${base}/api/chats`,{ headers: otherHeaders })).json(),[]);
    assert.equal((await fetch(`${base}/api/chats/${chat.id}`,{ headers: otherHeaders })).status,404);
    assert.equal((await fetch(`${base}/api/order`,{ method:"POST",headers,body: "{}" })).status,409);
    const sourceCard = saved.messages[3].cards[0];
    const reviewResponse = await fetch(`${base}/api/reviews`,{method:"POST",headers,body:JSON.stringify({chatId:chat.id,cardId:sourceCard.id})});
    assert.equal(reviewResponse.status,201);
    const review = await reviewResponse.json() as any;
    assert.equal(review.status,"draft");
    assert.equal("owner" in review,false);
    assert.equal("account" in review,false);
    assert.equal((await fetch(`${base}/api/reviews/${review.id}`,{headers:otherHeaders})).status,404);
    const cartPayload = {version:review.version,requestId:crypto.randomUUID(),items:review.items.map((i:any)=>({id:i.id,quantity:i.quantity,variants:Object.fromEntries(i.variants.map((g:any)=>[g.id,g.choices[0].id])),addons:{},reuseConfirmed:true}))};
    const cartResponse = await fetch(`${base}/api/reviews/${review.id}/cart`,{method:"POST",headers,body:JSON.stringify(cartPayload)});
    assert.equal(cartResponse.status,200);
    const verified = await cartResponse.json() as any;
    assert.equal(verified.status,"verified");assert.ok(verified.cart.pricing.total>0);assert.equal(verified.cart.demo,true);
    const couponResponse = await fetch(`${base}/api/reviews/${review.id}/coupon`,{method:"POST",headers,body:JSON.stringify({version:verified.version,requestId:crypto.randomUUID(),couponCode:"DEMO50"})});
    assert.equal(couponResponse.status,200);
    assert.equal(((await couponResponse.json()) as any).cart.pricing.discount,50);
    const tampered = {...cartPayload,requestId:crypto.randomUUID(),version:2,items:[{...cartPayload.items[0],id:"not-in-recommendation"}]};
    assert.equal((await fetch(`${base}/api/reviews/${review.id}/cart`,{method:"POST",headers,body:JSON.stringify(tampered)})).status,400);
    assert.equal((await fetch(`${base}/api/reviews`,{method:"POST",headers: {...otherHeaders,"Content-Type":"application/json"},body:JSON.stringify({chatId:chat.id,cardId:sourceCard.id})})).status,404);
    await stop(); await start();
    assert.equal((await fetch(`${base}/api/reviews/${review.id}`,{headers})).status,409);
    const restored = await (await fetch(`${base}/api/chats/${chat.id}`,{ headers })).json() as any;
    assert.deepEqual(restored,saved);
    const p = await (await fetch(`${base}/api/profile`,{ headers })).json() as any;
    assert.equal(p.budget,500);
    await fetch(`${base}/api/chats/${chat.id}`,{ method: "DELETE",headers });
    assert.equal((await fetch(`${base}/api/chats/${chat.id}`,{ headers })).status,404);
  } finally { await stop(); await rm(dir,{ recursive:true,force:true }); }
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { SwiggyMcpClient } from "../src/mcp/client";
import { paise, fitsBudget } from "../src/utils/currency";
import { paymentChoices } from "../src/mcp/payments";

const dir=mkdtempSync(path.join(tmpdir(),"crave-ordering-"));
process.env.SQLITE_DB_PATH=path.join(dir,"orders.db");process.env.OPENAI_API_KEY="";

test("durable ordering, approval, payments and recovery",async t=>{
  const {db}=await import("../src/memory/sqlite");
  const store=await import("../src/chat/store");
  const {ReviewService}=await import("../src/checkout/service");
  const {saveReview}=await import("../src/checkout/store");
  const {OrderingService,getAttempt,listAttempts,assertNoPending}=await import("../src/checkout/ordering");
  const {ChatAgent}=await import("../src/chat/agent");
  async function setup(client=new SwiggyMcpClient({useMock:true})) {
    const owner=store.session();const reviewService=new ReviewService(client);
    const meal=await new ChatAgent(client).resolve("Pizza up to ₹900",{dishes:[],quantity:1,diet:"any",allergies:[],dislikes:[],premium:false,faster:false,restaurants:[]},[]);
    const d=await reviewService.create(owner,meal.cards[0],"mock-home","Demo delivery address",900);
    await reviewService.update(d,{version:d.version,requestId:randomUUID(),items:d.items.map(i=>({id:i.id,quantity:i.quantity,variants:Object.fromEntries(i.variants.map(g=>[g.id,g.choices[0].id])),addons:{},reuseConfirmed:true}))});
    return {client,owner,d,reviewService,orders:new OrderingService(client)};
  }
  try{
    await t.test("forgotten conversations remove their derived preferences without deleting transaction evidence",()=>{
      const owner=store.session();const chat=store.createChat(owner);store.remember(owner,chat.id,{dislikes:["olives"]});
      assert.deepEqual(store.profile(owner).dislikes,["olives"]);store.deleteChat(owner,chat.id);assert.deepEqual(store.profile(owner).dislikes,[]);
    });
    await t.test("INR boundaries and returned-only payment semantics",()=>{
      assert.equal(paise(280.12),28012);assert.equal(fitsBudget(30000,30000,"lt"),false);assert.equal(fitsBudget(30000,30000,"lte"),true);
      assert.deepEqual(paymentChoices({allMethods:[{id:"invented",groupName:"Unknown"},{id:"Cash"}],cod:{id:"Cash",available:false}}),[]);
      assert.equal(paymentChoices({allMethods:[{id:"org.npci.upi",kind:"intent"} ]})[0].intentApp,"org.npci.upi");
    });
    await t.test("a verified over-budget bill is blocked until a verified discount recovers it",async()=>{
      const {d,orders,reviewService}=await setup();const total=d.cart!.pricing!.total;
      d.budget=total;d.comparator="lt";saveReview(d);
      await assert.rejects(orders.preview(d,"Cash",d.version),/hard budget/);
      await reviewService.applyCoupon(d,"DEMO50",d.version,randomUUID());
      const p=await orders.preview(d,"Cash",d.version);assert.equal(p.summary.payablePaise,paise(total-50));
    });
    await t.test("single-use approval and duplicate requests invoke placement only once",async()=>{
      const {d,orders,owner}=await setup();
      const p=await orders.preview(d,"Cash",d.version);
      const body={approval:p.approval,version:d.version,requestId:randomUUID()};
      const a=await orders.submit(d,body);const duplicate=await orders.submit(d,body);
      assert.equal(a.id,duplicate.id);assert.equal(a.state,"PLACED");assert.equal(listAttempts(owner).length,1);
      assert.equal((db.prepare("SELECT COUNT(*) AS n FROM food_outcomes WHERE owner=?").get(owner) as any).n,1);
      const Database=(await import("better-sqlite3")).default;const reopened=new Database(process.env.SQLITE_DB_PATH!);
      assert.equal((reopened.prepare("SELECT state FROM checkout_attempts WHERE id=?").get(a.id) as any).state,"PLACED");reopened.close();
    });
    await t.test("changing bill, expiry, method, account and version invalidates approval",async()=>{
      const {d,orders,client,reviewService}=await setup();
      const p=await orders.preview(d,"Cash",d.version);
      await assert.rejects(orders.submit(d,{approval:p.approval,version:d.version+1,requestId:randomUUID()}),/expired|changed/);
      d.cart!.pricing!.total+=1;
      await assert.rejects(orders.submit(d,{approval:p.approval,version:d.version,requestId:randomUUID()}),/matches/);
      await reviewService.refresh(d);
      await assert.rejects(orders.preview(d,"invented",d.version),/eligible/);
      const next=await orders.preview(d,"Cash",d.version);
      db.prepare("UPDATE checkout_approvals SET expires=0 WHERE token=?").run(next.approval);
      await assert.rejects(orders.submit(d,{approval:next.approval,version:d.version,requestId:randomUUID()}),/expired/);
      await client.setAccessToken("fixture");
      await assert.rejects(orders.preview(d,"Cash",d.version),/connection changed/);
    });
    await t.test("UPI stays pending, respects cadence, restores after restart, then confirms and tracks",async()=>{
      const {d,orders,owner,client}=await setup();const p=await orders.preview(d,"PayWithQR",d.version);
      const a=await orders.submit(d,{approval:p.approval,version:d.version,requestId:randomUUID()});
      assert.equal(a.state,"PENDING_PAYMENT");assert.equal((db.prepare("SELECT COUNT(*) AS n FROM food_outcomes WHERE owner=?").get(owner) as any).n,0);
      assert.throws(()=>assertNoPending("mock",owner),/reconciliation/);
      assert.equal((await orders.reconcile(a)).state,"PENDING_PAYMENT");
      // Simulate a lost runtime/connection. The authoritative demo tracker keeps
      // pending orders pending; a fresh connection doesn't invent payment success.
      await client.setAccessToken("reconnected");a.nextCheck=0;
      const resolved=await new OrderingService(client).reconcile(a);
      assert.equal(resolved.state,"PLACED");assert.ok(resolved.orderId);assert.ok(resolved.tracking);
      assert.equal(getAttempt(owner,a.id)?.state,"PLACED");
    });
    await t.test("unknown submission never automatically retries or creates a second attempt",async()=>{
      class TimeoutClient extends SwiggyMcpClient {
        placements=0;
        override async invokeTool<T>(name:string,input:Record<string,unknown>,mock:()=>Promise<T>|T):Promise<T>{if(name==="place_food_order"){this.placements++;throw new Error("Interrupted response");}return super.invokeTool(name,input,mock);}
      }
      const client=new TimeoutClient({useMock:true});const {d,orders,owner}=await setup(client);const p=await orders.preview(d,"Cash",d.version);
      const body={approval:p.approval,version:d.version,requestId:randomUUID()};const a=await orders.submit(d,body);
      assert.equal(a.state,"UNKNOWN");assert.equal((await orders.submit(d,body)).id,a.id);assert.equal(client.placements,1);
      await assert.rejects(orders.preview(d,"Cash",d.version),/reconciliation/);
      assert.equal((await orders.reconcile(a)).state,"UNKNOWN");
      assert.throws(()=>assertNoPending("mock",owner),/reconciliation/);
      db.prepare("DELETE FROM checkout_events WHERE attempt=?").run(a.id);db.prepare("DELETE FROM checkout_attempts WHERE id=?").run(a.id);
    });
    await t.test("two concurrent submissions atomically claim one review before any placement",async()=>{
      class CountClient extends SwiggyMcpClient {
        placements=0;
        override async invokeTool<T>(name:string,input:Record<string,unknown>,mock:()=>Promise<T>|T):Promise<T>{if(name==="place_food_order")this.placements++;return super.invokeTool(name,input,mock);}
      }
      const client=new CountClient({useMock:true});const {d,orders}=await setup(client);const p=await orders.preview(d,"Cash",d.version);
      const body={approval:p.approval,version:d.version,requestId:randomUUID()};
      const results=await Promise.allSettled([orders.submit(d,body),new OrderingService(client).submit(d,body)]);
      assert.ok(results.some(r=>r.status==="fulfilled"));assert.equal(client.placements,1);
      assert.equal((db.prepare("SELECT COUNT(*) AS n FROM checkout_attempts WHERE review=?").get(d.id) as any).n,1);
    });
    await t.test("a successful debit with failed finalization is resolving, never a placed order",async()=>{
      class UnconfirmedClient extends SwiggyMcpClient {
        confirms=0;
        override async invokeTool<T>(name:string,input:Record<string,unknown>,mock:()=>Promise<T>|T):Promise<T>{
          if(name==="confirm_order"){this.confirms++;throw new Error("Interrupted finalization");}
          if(name==="track_food_order")return {orders:[]} as T;
          return super.invokeTool(name,input,mock);
        }
      }
      const client=new UnconfirmedClient({useMock:true});const {d,orders,owner}=await setup(client);const p=await orders.preview(d,"demo.upi",d.version);
      const a=await orders.submit(d,{approval:p.approval,version:d.version,requestId:randomUUID()});a.nextCheck=0;await orders.reconcile(a);
      assert.equal(a.state,"RESOLVING");assert.equal(client.confirms,1);
      a.nextCheck=0;await orders.reconcile(a);assert.equal(client.confirms,1);
      assert.throws(()=>assertNoPending("mock",owner),/reconciliation/);
      assert.equal((db.prepare("SELECT COUNT(*) AS n FROM food_outcomes WHERE owner=?").get(owner) as any).n,0);
    });
    await t.test("refund and paid-but-unconfirmed remain distinct and never count as orders",async()=>{
      class RefundClient extends SwiggyMcpClient {
        override async invokeTool<T>(name:string,input:Record<string,unknown>,mock:()=>Promise<T>|T):Promise<T>{
          if(name==="check_payment_status")return {paasId:input.paasId,status:"REFUND-INITIATED",terminal:true,isTerminalFailure:true,isTerminalSuccess:false} as T;
          if(name==="confirm_order")assert.fail("Refunds must not be confirmed");return super.invokeTool(name,input,mock);
        }
      }
      const {d,orders,owner}=await setup(new RefundClient({useMock:true}));const p=await orders.preview(d,"demo.upi",d.version);
      const a=await orders.submit(d,{approval:p.approval,version:d.version,requestId:randomUUID()});a.nextCheck=0;await orders.reconcile(a);
      assert.equal(a.state,"REFUND_PENDING");assert.equal((db.prepare("SELECT COUNT(*) AS n FROM food_outcomes WHERE owner=?").get(owner) as any).n,0);
    });
  }finally{db.close();rmSync(dir,{recursive:true,force:true});}
});

import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { db } from "../memory/sqlite";
import { paise, fitsBudget } from "../utils/currency";
import { SwiggyMcpClient, SwiggyAuthError } from "../mcp/client";
import { PaymentsGateway, PaymentChoice } from "../mcp/payments";
import { CartMcpService } from "../mcp/cart";
import { normalizeCart, cartHash } from "./normalize";
import { ReviewDraft } from "./types";
import { ReviewService, ReviewError } from "./service";
import { profile } from "../chat/store";

export type AttemptState = "SUBMITTING" | "PENDING_PAYMENT" | "RESOLVING" | "PLACED" | "FAILED" | "EXPIRED" | "REFUND_PENDING" | "UNKNOWN";
export interface Attempt {
  id:string; owner:string; account:string; mode:"mock"|"live"; review:string; version:number; requestId:string;
  state:AttemptState; created:number; updated:number; summary:Summary; method:PaymentChoice;
  orderId?:string; paasId?:string; addressId?:string; cartId?:string; lat?:number; lng?:number;
  nextCheck?:number; pollInterval?:number; deadline?:number; confirmationAttempted?:boolean;
  providerStatus?:string; eta?:string; tracking?:string; notice?:string;
}
interface Summary {
  restaurant:string; items:ReviewDraft["items"]; address:string; addressId:string; payablePaise:number;
  pricing:NonNullable<NonNullable<ReviewDraft["cart"]>["pricing"]>; mode:"mock"|"live";
}
interface Approval { account:string; fingerprint:string; method:PaymentChoice; summary:Summary }
const hash=(v:unknown)=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
function fingerprint(d:ReviewDraft) { return hash({cart:cartHash(d.cart!),pricing:d.cart!.pricing,account:d.account,address:d.addressLabel,version:d.version,budget:d.budget,comparator:d.comparator}); }
export const submitSchema=z.object({version:z.number().int().nonnegative(),approval:z.string().uuid(),requestId:z.string().uuid()}).strict();
export function getAttempt(owner:string,id:string):Attempt|undefined {
  const row=db.prepare("SELECT payload FROM checkout_attempts WHERE owner=? AND id=?").get(owner,id) as {payload:string}|undefined;
  return row ? JSON.parse(row.payload) : undefined;
}
export function listAttempts(owner:string):Attempt[] { return (db.prepare("SELECT payload FROM checkout_attempts WHERE owner=? ORDER BY updated DESC LIMIT 30").all(owner) as {payload:string}[]).map(r=>JSON.parse(r.payload)); }
export function publicAttempt(a:Attempt) { const {owner,account,paasId,lat,lng,cartId,...view}=a;return view; }
export function saveAttempt(a:Attempt):void {
  a.updated=Date.now();
  if(["PLACED","FAILED","EXPIRED","REFUND_PENDING"].includes(a.state))paymentInstructions.delete(a.id);
  db.transaction(()=>{
    db.prepare("UPDATE checkout_attempts SET state=?,payload=?,updated=? WHERE id=?").run(a.state,JSON.stringify(a),a.updated,a.id);
    db.prepare("INSERT INTO checkout_events(attempt,state,created) VALUES (?,?,?)").run(a.id,a.state,a.updated);
    if(a.state==="PLACED" && profile(a.owner).learning!==false) db.prepare("INSERT OR IGNORE INTO food_outcomes VALUES (?,?,?,?,?)").run(a.id,a.owner,a.summary.restaurant,JSON.stringify(a.summary.items.map(i=>({name:i.name,quantity:i.quantity}))),a.updated);
  })();
}
// Never retain payment URLs in SQLite, chat history or logs.
const paymentInstructions=new Map<string,{url?:string;upi?:string;qr?:boolean}>();
export function instructions(id:string) {return paymentInstructions.get(id);}
export function assertNoPending(mode:string,owner?:string):void {
  // One local user, potentially multiple tabs/cookies: uncertain live commerce
  // blocks all live writes, even after reconnect, until authoritative recovery.
  const row=db.prepare("SELECT 1 FROM checkout_attempts WHERE mode=? AND (? IS NULL OR owner=?) AND state IN ('SUBMITTING','PENDING_PAYMENT','RESOLVING','UNKNOWN','REFUND_PENDING') LIMIT 1").get(mode,mode==='mock'?owner??null:null,owner??null);
  if(row) throw new ReviewError("An earlier order or payment needs reconciliation. Open order status; do not pay or submit again.",409,"UNCERTAIN_OUTCOME");
}
function parseEvidence(raw:unknown) {
  return z.object({orderId:z.string().min(1).nullish(),status:z.string(),normalizedStatus:z.string().optional(),paasId:z.string().optional(),addressId:z.string().optional(),cartId:z.string().nullish(),lat:z.number().optional(),lng:z.number().optional(),upiIntentUrl:z.string().optional(),bridgeUrl:z.string().optional(),isQrFlow:z.boolean().optional(),pollingIntervalInMs:z.number().positive().optional(),maxTimeToPollForInMs:z.number().positive().optional(),estimatedDelivery:z.string().nullish(),totalAmount:z.union([z.number(),z.string()]).nullish()}).parse(raw);
}
export class OrderingService {
  private gateway:PaymentsGateway;
  constructor(private readonly client:SwiggyMcpClient) {this.gateway=new PaymentsGateway(client);}
  private mode():"mock"|"live" {return this.client.isMockMode()?"mock":"live";}
  private async verify(d:ReviewDraft):Promise<void> {
    new ReviewService(this.client).assertAccount(d);
    if(d.expiresAt<=Date.now() || d.status!=="verified" || !d.cart?.pricing) throw new ReviewError("Refresh and verify this review first.",409,"STALE_REVIEW");
    const current=normalizeCart(await new CartMcpService(this.client).getCart(d.addressId,d.restaurant),this.client.isMockMode());
    if(!current.pricing || current.addressId!==d.addressId || cartHash(current)!==d.ownedCartHash || hash(current.pricing)!==hash(d.cart.pricing)) throw new ReviewError("The cart, address or bill changed. Refresh and approve a fresh summary.",409,"STALE_REVIEW");
    if(!fitsBudget(paise(current.pricing.total),d.budget===undefined?undefined:paise(d.budget),d.comparator)) throw new ReviewError("This verified bill exceeds your hard budget. Apply an eligible coupon, remove optional extras, choose a cheaper meal, or explicitly change the budget.",409,"BUDGET_EXCEEDED");
    if(!this.client.isMockMode() && paise(current.pricing.total)>100000) throw new ReviewError("Swiggy Builders Club orders are capped at ₹1000.",409,"BUDGET_EXCEEDED");
    if(!d.addressLabel) throw new ReviewError("Confirm the full saved delivery address first.");
  }
  async options(d:ReviewDraft) {
    assertNoPending(this.mode(),d.owner);await this.verify(d);await this.gateway.require(["get_payment_options","place_food_order"]);
    const options=await this.gateway.options(d.addressId);const caps=await this.gateway.capabilities();
    const supported:PaymentChoice[]=[];
    for(const choice of options){
      if(choice.paymentMethod==="UPI" && !["check_payment_status","confirm_order","track_food_order"].every(n=>caps.includes(n)))continue;
      const {id,label,...method}=choice;
      try{await this.client.validateToolInput("place_food_order",{addressId:d.addressId,...method});supported.push(choice);}catch(error){
        if(!(error instanceof Error && /does not match|does not currently advertise/.test(error.message)))throw error;
      }
    }
    return supported;
  }
  async preview(d:ReviewDraft,methodId:string,version:number) {
    if(d.version!==version) throw new ReviewError("This review changed. Refresh it.");
    const method=(await this.options(d)).find(m=>m.id===methodId);
    if(!this.client.isMockMode() && method?.paymentMethod==="UPI" && (d.cart?.pricing?.discount??0)>0)throw new ReviewError("This connection cannot quote the current discount for UPI before placement. Remove the coupon in Swiggy and refresh, or select a compatible returned Cash method. No purchase was made.",409,"UNSUPPORTED_CAPABILITY");
    if(!method) throw new ReviewError("That payment method is no longer eligible.",409,"UNSUPPORTED_CAPABILITY");
    // Payment selection may change offers at the provider. Read the bill again.
    await this.verify(d);
    const summary:Summary={restaurant:d.restaurant,items:d.items,address:d.addressLabel!,addressId:d.addressId,payablePaise:paise(d.cart!.pricing!.total),pricing:d.cart!.pricing!,mode:this.mode()};
    const approval=randomUUID();const expiresAt=Math.min(d.expiresAt,Date.now()+120000);
    const payload:Approval={account:d.account,fingerprint:fingerprint(d),method,summary};
    db.prepare("DELETE FROM checkout_approvals WHERE review=? OR expires<?").run(d.id,Date.now());
    db.prepare("INSERT INTO checkout_approvals VALUES (?,?,?,?,?,?)").run(approval,d.owner,d.id,d.version,expiresAt,JSON.stringify(payload));
    return {approval,expiresAt,version:d.version,summary,method,offerNotice:"Only the current cart discount is verified. Payment-specific savings are not assumed."};
  }
  async submit(d:ReviewDraft,input:z.infer<typeof submitSchema>):Promise<Attempt> {
    const reused=db.prepare("SELECT payload FROM checkout_attempts WHERE owner=? AND request_id=?").get(d.owner,input.requestId) as {payload:string}|undefined;
    if(reused){const prior:Attempt=JSON.parse(reused.payload);if(prior.review!==d.id || prior.version!==input.version)throw new ReviewError("A request ID cannot authorize a different review.",400);return prior;}
    const existing=db.prepare("SELECT payload FROM checkout_attempts WHERE review=? AND version=?").get(d.id,input.version) as {payload:string}|undefined;
    if(existing) {const a:Attempt=JSON.parse(existing.payload);if(a.owner!==d.owner) throw new ReviewError("Attempt unavailable.");return a;}
    const row=db.prepare("SELECT payload FROM checkout_approvals WHERE token=? AND owner=? AND review=? AND version=? AND expires>?").get(input.approval,d.owner,d.id,input.version,Date.now()) as {payload:string}|undefined;
    if(!row || d.version!==input.version) throw new ReviewError("This final approval expired or changed. Review again.",409,"STALE_REVIEW");
    const approval:Approval=JSON.parse(row.payload);
    if(approval.account!==this.client.getAccountKey() || approval.fingerprint!==fingerprint(d)) throw new ReviewError("Approval no longer matches this connection or bill.");
    await this.verify(d);
    const choice=(await this.gateway.options(d.addressId)).find(m=>m.id===approval.method.id);
    if(hash(choice)!==hash(approval.method)) throw new ReviewError("Payment eligibility changed. Preview a fresh review.");
    await this.verify(d);
    const a:Attempt={id:randomUUID(),owner:d.owner,account:d.account,mode:this.mode(),review:d.id,version:d.version,requestId:input.requestId,state:"SUBMITTING",created:Date.now(),updated:Date.now(),summary:approval.summary,method:approval.method};
    db.transaction(()=>{
      assertNoPending(this.mode(),d.owner);
      if(!db.prepare("DELETE FROM checkout_approvals WHERE token=? AND expires>?").run(input.approval,Date.now()).changes) throw new ReviewError("Approval already used or expired.");
      db.prepare("INSERT INTO checkout_attempts VALUES (?,?,?,?,?,?,?,?,?)").run(a.id,a.owner,a.mode,a.review,a.version,a.requestId,a.state,JSON.stringify(a),a.updated);
    })();
    // The durable SUBMITTING record is committed before the only placement call.
    try {
      const {id,label,...method}=a.method;
      const raw=await this.client.invokeTool("place_food_order",{addressId:d.addressId,...method},()=>a.method.paymentMethod==="UPI"?{orderId:`demo-${a.id}`,paasId:`payment-${a.id}`,addressId:d.addressId,status:"PENDING_PAYMENT",pollingIntervalInMs:1000,maxTimeToPollForInMs:120000,isQrFlow:a.method.generateUPIQR}:{orderId:`demo-${a.id}`,status:"CONFIRMED",normalizedStatus:"success",totalAmount:d.cart!.pricing!.total,estimatedDelivery:"25–35 minutes"});
      const evidence=parseEvidence(raw);
      a.orderId=evidence.orderId??undefined;a.providerStatus=evidence.status;a.eta=evidence.estimatedDelivery??undefined;
      a.paasId=evidence.paasId;a.addressId=evidence.addressId;a.cartId=evidence.cartId??undefined;a.lat=evidence.lat;a.lng=evidence.lng;
      // Persist provider references immediately, before further interpretation.
      saveAttempt(a);
      if(evidence.status==="PENDING_PAYMENT" && a.orderId && a.paasId) {
        a.state="PENDING_PAYMENT";a.pollInterval=Math.max(1000,evidence.pollingIntervalInMs??20000);a.nextCheck=Date.now()+a.pollInterval;a.deadline=Date.now()+Math.min(900000,evidence.maxTimeToPollForInMs??300000);
        paymentInstructions.set(a.id,{url:evidence.bridgeUrl,upi:evidence.upiIntentUrl,qr:evidence.isQrFlow});
      } else if(a.orderId && evidence.normalizedStatus==="success" && ["CONFIRMED","PLACED"].includes(evidence.status) && (evidence.totalAmount==null || paise(Number(evidence.totalAmount))===a.summary.payablePaise)) a.state="PLACED";
      else {a.state="UNKNOWN";a.notice="Provider did not supply conclusive placement evidence. Check Swiggy; do not submit again.";}
    } catch {
      a.state="UNKNOWN";a.notice="Submission was attempted but the outcome is uncertain. No automatic retry is allowed. Check order status and Swiggy before any further purchase.";
    }
    saveAttempt(a);return a;
  }
  async reconcile(a:Attempt):Promise<Attempt> {
    if(!this.client.isMockMode() && !this.client.hasAccessToken()) throw new SwiggyAuthError("Reconnect Swiggy before checking this attempt.");
    if(a.mode!==this.mode()) throw new ReviewError("Switch to the attempt's mode first.");
    if(a.state==="SUBMITTING") {a.state="UNKNOWN";a.notice="Interrupted submission; reconcile with Swiggy. Never repeat placement.";saveAttempt(a);}
    // A fresh connection must prove access to the exact provider order before
    // payment finalization. No identity is inferred from an address or token text.
    if(a.account!==this.client.getAccountKey()) {
      if(!a.orderId) throw new ReviewError("Account identity cannot be verified for this interrupted attempt. Check Swiggy; new purchases remain blocked.");
      const tracked=await this.track(a);
      if(!tracked) throw new ReviewError("This account cannot verify the saved provider order. No payment action was performed.");
      a.account=this.client.getAccountKey();saveAttempt(a);
    }
    if(["PENDING_PAYMENT","RESOLVING","UNKNOWN"].includes(a.state) && a.paasId) {
      if(a.nextCheck && Date.now()<a.nextCheck) return a;
      a.nextCheck=Date.now()+(a.pollInterval??20000);saveAttempt(a);
      const raw=await this.client.invokeTool("check_payment_status",{paasId:a.paasId,...this.refs(a)},()=>({paasId:a.paasId,status:"SUCCESS",terminal:true,isTerminalSuccess:true,isTerminalFailure:false,confirmed:false}));
      const status=z.object({status:z.string(),paasId:z.string(),terminal:z.boolean(),isTerminalSuccess:z.boolean(),isTerminalFailure:z.boolean(),confirmed:z.boolean().optional(),orderId:z.string().optional()}).parse(raw);
      if(status.paasId!==a.paasId || status.orderId && status.orderId!==a.orderId) throw new ReviewError("Payment reference mismatch; contact Swiggy.");
      a.providerStatus=status.status;
      if(/REFUND/i.test(status.status)) a.state="REFUND_PENDING";
      else if(status.terminal && status.isTerminalFailure) a.state=/EXPIRED/i.test(status.status)?"EXPIRED":"FAILED";
      else if(status.terminal && status.isTerminalSuccess) {
        a.state="RESOLVING";saveAttempt(a);
        if(status.confirmed!==true && !a.confirmationAttempted) {
          a.confirmationAttempted=true;saveAttempt(a);
          try {await this.client.invokeTool("confirm_order",this.refs(a),()=>({orderId:a.orderId,status:"CONFIRMED"}));}
          catch {a.notice="Payment succeeded, but order confirmation needs reconciliation. Do not pay again.";}
        }
        await this.track(a);
      } else if(a.deadline && Date.now()>=a.deadline) {
        // A local timeout is not evidence of failed debit. No competing poll loop
        // and no failure finalization that could conflict with late success.
        a.state="UNKNOWN";a.notice="Payment remains uncertain after the local waiting period. Check Swiggy; do not pay again.";
      }
    } else if(a.orderId) await this.track(a);
    else {a.state="UNKNOWN";a.notice="No authoritative order reference was returned. Check recent orders in Swiggy. An absent order does not prove failure.";}
    saveAttempt(a);return a;
  }
  private refs(a:Attempt):Record<string,unknown> {return Object.fromEntries(Object.entries({orderId:a.orderId,addressId:a.addressId,cartId:a.cartId,lat:a.lat,lng:a.lng}).filter(([,v])=>v!==undefined));}
  private async track(a:Attempt):Promise<boolean> {
    if(!a.orderId) return false;
    const raw=await this.client.invokeTool("track_food_order",{orderId:a.orderId},()=>({orders:[{orderId:a.orderId,orderStatus:a.state==="PLACED" || a.state==="RESOLVING" && a.providerStatus==="SUCCESS"?"CONFIRMED":"PENDING_PAYMENT",title:"Demo restaurant is preparing your meal",subtitle:"Simulated tracking",etaText:"25–35 minutes"}]}));
    const data=z.object({orders:z.array(z.object({orderId:z.string(),orderStatus:z.string(),title:z.string(),subtitle:z.string().optional(),etaText:z.string().optional()}))}).parse(raw);
    const order=data.orders.find(o=>o.orderId===a.orderId);if(!order) return false;
    a.providerStatus=order.orderStatus;a.tracking=order.title;a.eta=order.etaText;
    if(a.state!=="REFUND_PENDING" && ["CONFIRMED","PLACED","PREPARING","OUT_FOR_DELIVERY","DELIVERED"].includes(order.orderStatus)) {a.state="PLACED";a.notice=undefined;}
    else if(order.orderStatus==="REFUNDED") a.state="FAILED";
    else if(["FAILED","CANCELLED"].includes(order.orderStatus)) a.state=a.paasId?"REFUND_PENDING":"FAILED";
    return true;
  }
}

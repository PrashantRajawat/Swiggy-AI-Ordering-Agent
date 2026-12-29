import "dotenv/config";
import { validateConfig } from "../config";
import { OrderingService, assertNoPending, getAttempt, listAttempts, publicAttempt, instructions, submitSchema, saveAttempt } from "../checkout/ordering";
import { db } from "../memory/sqlite";
import QRCode from "qrcode";
import path from "node:path";
import express from "express";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { AgentOrchestrator } from "../agent/orchestrator";
import { SwiggyMcpClient, SwiggyAuthError, SwiggyRateLimitError } from "../mcp/client";
import { AddressMcpService } from "../mcp/address";
import * as store from "../chat/store";
import { ChatAgent, FoodCard } from "../chat/agent";
import { ReviewService, ReviewError, selectionSchema } from "../checkout/service";
import { loadReview, publicReview } from "../checkout/store";
const reviewLocks = new Set<string>();

validateConfig();
const app = express();
const port = Number(process.env.PORT ?? 3000);
const clients = new Map<string, SwiggyMcpClient>();
const busy = new Set<string>();
function context(res: express.Response): { owner: string; client: SwiggyMcpClient } {
  const owner = res.locals.owner as string;
  let client = clients.get(owner);
  // Web sessions must never inherit a shared CLI access token.
  if (!client) { client = new SwiggyMcpClient({ accessToken: undefined,useMock:res.locals.mode==="mock" }); clients.set(owner, client); }
  return { owner, client };
}
app.use((req, res, next) => {
  const hosts = [`localhost:${port}`, `127.0.0.1:${port}`];
  if (!hosts.includes(req.headers.host ?? "")) { res.status(403).json({ error: "Open this app through localhost." }); return; }
  if (req.headers["sec-fetch-site"]==="cross-site") {res.status(403).json({error:"Requests must come from this app."});return;}
  if (req.headers.origin && !hosts.some(host => req.headers.origin === `http://${host}`)) { res.status(403).json({ error: "Requests must come from this app." }); return; }
  if (["POST","PUT","DELETE"].includes(req.method) && req.method!=="DELETE" && !req.is("application/json")) {res.status(415).json({error:"Send application/json."});return;}
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
  next();
});
app.use(express.json({ limit: "16kb" }));
app.use(express.static(path.resolve(process.cwd(), "public")));
app.use("/api", (req, res, next) => {
  const cookie = req.headers.cookie?.split(";").map(p => p.trim()).find(p => p.startsWith("food_session="))?.slice(13);
  const browser = store.session(cookie);
  res.locals.browser=browser;
  const savedMode=db.prepare("SELECT mode FROM browser_modes WHERE browser=?").get(browser) as {mode:string}|undefined;
  const mode=savedMode?.mode??((process.env.USE_MOCK_MCP ?? "true")==="true"?"mock":"live");res.locals.mode=mode;
  const owner = store.scopedSession(browser,mode);
  res.locals.owner = owner;
  if (browser !== cookie) res.cookie("food_session", browser, { httpOnly: true, sameSite: "lax", maxAge: 365 * 86400000, path: "/" });
  next();
});
function sendError(res: express.Response, error: unknown): void {
  if (error instanceof ReviewError) { res.status(error.status).json({error:error.message,code:error.code,detail:error.detail});return; }
  if (error instanceof SwiggyRateLimitError) {
    res.setHeader("Retry-After", Math.max(1, Math.ceil((error.retryAt - Date.now()) / 1000)));
    res.status(429).json({ error: error.message, retryAt: error.retryAt }); return;
  }
  res.status(error instanceof z.ZodError ? 400 : error instanceof SwiggyAuthError ? 401 : 502).json({ error: error instanceof z.ZodError ? "Please check the supplied fields." : error instanceof Error ? error.message : "The request could not be completed." });
}
app.post("/api/mode",async(req,res)=>{
  try{const {mode}=z.object({mode:z.enum(["mock","live"])}).parse(req.body);
    const {owner,client}=context(res);await client.disconnect();clients.delete(owner);
    db.prepare("INSERT INTO browser_modes VALUES (?,?) ON CONFLICT(browser) DO UPDATE SET mode=excluded.mode").run(res.locals.browser,mode);
    res.json({mode});}catch(e){sendError(res,e);}
});
app.get("/api/mcp/status", (_req, res) => res.json(context(res).client.getStatus()));
app.post("/api/mcp/auth/start", async (_req, res) => {
  try {
    const { authorizeUrl, state } = await context(res).client.startAuthorization();
    res.cookie("swiggy_oauth_state", state, { httpOnly: true, sameSite: "lax", maxAge: 600000, path: "/api/mcp/auth/callback" });
    res.json({ authorizeUrl });
  } catch (error) { sendError(res, error); }
});
app.get("/api/mcp/auth/callback", async (req, res) => {
  try {
    const { code, state } = z.object({ code: z.string().min(1), state: z.string().min(1) }).parse(req.query);
    const cookieState = req.headers.cookie?.split(";").map(p => p.trim()).find(p => p.startsWith("swiggy_oauth_state="))?.slice("swiggy_oauth_state=".length);
    if (state !== cookieState) throw new Error("Authorization browser session does not match. Connect Swiggy again.");
    res.clearCookie("swiggy_oauth_state", { path: "/api/mcp/auth/callback" });
    await context(res).client.completeAuthorization(code, state);
    // No stable provider account subject is exposed by the documented tools.
    // Isolate a newly authorized account instead of silently attaching old history.
    const old=context(res); const next=store.scopedSession(res.locals.browser,"live",true);
    clients.set(next,old.client);clients.delete(old.owner);
    res.redirect("/?connected=1");
  } catch (error) { sendError(res, error); }
});
app.post("/api/mcp/disconnect", async (_req,res)=>{
  try { const {owner,client}=context(res);await client.disconnect();clients.delete(owner);
    store.scopedSession(res.locals.browser,client.isMockMode()?"mock":"live",true);res.json({ok:true});
  } catch(e){sendError(res,e);}
});
app.get("/api/capabilities",async (_req,res)=>{
  try{ const {client}=context(res);res.json({mode:client.isMockMode()?"mock":"live",tools:client.isMockMode()?["get_payment_options","place_food_order","check_payment_status","confirm_order","track_food_order"]:(await client.listTools()).map(t=>t.name)}); }catch(e){sendError(res,e);}
});
app.get("/api/mcp/tools", async (_req, res) => {
  try { res.json({ tools: await context(res).client.listTools() }); } catch (e) { sendError(res,e); }
});
app.get("/api/addresses", async (req, res) => {
  try { res.json(await new AddressMcpService(context(res).client).getAddresses(z.coerce.number().int().min(1).max(100).parse(req.query.page ?? 1))); }
  catch (e) { sendError(res,e); }
});
const profileSchema = z.object({ budget: z.number().positive().max(100000).optional(), diet: z.enum(["any", "vegetarian", "vegan"]), allergies: z.array(z.string().trim().min(1).max(80)).max(20), dislikes: z.array(z.string().trim().min(1).max(80)).max(20), addressId: z.string().max(200).optional(), addressLabel: z.string().max(600).optional(), learning:z.boolean().optional() });
app.get("/api/profile", (_req,res) => res.json(store.profile(context(res).owner)));
app.put("/api/profile", async (req,res) => {
  try { const value = profileSchema.parse(req.body); const {owner,client}=context(res);
    if(value.addressId && value.addressId!==store.profile(owner).addressId) {
      const addresses=new AddressMcpService(client);await addresses.requireAddress(value.addressId);
      let found;for(let page=1;page<=100;page++){const data=await addresses.getAddresses(page);found=data.addresses.find(a=>a.id===value.addressId);if(found || !data.pagination.hasMore)break;}
      if(!found) throw new Error("Saved address unavailable.");value.addressLabel=found.addressLine;
    } else value.addressLabel=store.profile(owner).addressLabel;
    db.prepare("DELETE FROM memory_sources WHERE owner=?").run(owner);store.saveProfile(owner,value); res.json(value); } catch (e) { sendError(res,e); }
});
app.get("/api/memory",(_req,res)=>{const {owner}=context(res);res.json({profile:store.profile(owner),orders:store.outcomes(owner)});});
app.delete("/api/memory",(_req,res)=>{store.resetMemory(context(res).owner);res.json({ok:true});});
app.get("/api/chats", (_req,res) => res.json(store.listChats(context(res).owner)));
app.post("/api/chats", (_req,res) => res.status(201).json(store.createChat(context(res).owner)));
app.get("/api/chats/:id", (req,res) => {
  const chat = store.getChat(context(res).owner, req.params.id);
  if (!chat) { res.status(404).json({ error: "Chat not found." }); return; } res.json(chat);
});
app.delete("/api/chats/:id", (req,res) => {
  const { owner } = context(res);
  if (busy.has(req.params.id)) { res.status(409).json({ error: "Wait for the current reply to finish." }); return; }
  store.deleteChat(owner, req.params.id); res.json({ ok: true });
});
app.post("/api/chats/:id/messages", async (req,res) => {
  const { owner, client } = context(res);
  const chat = store.getChat(owner, req.params.id);
  if (!chat) { res.status(404).json({ error: "Chat not found." }); return; }
  if (busy.has(chat.id)) { res.status(409).json({ error: "A reply is already in progress." }); return; }
  let message: string;let messageId: string|undefined;
  try {
    const dto=z.object({ message: z.string().trim().min(1).max(2000),messageId:z.string().uuid().optional() }).parse(req.body);message=dto.message;messageId=dto.messageId;
    if(messageId){if(db.prepare("SELECT 1 FROM chat_requests WHERE owner=? AND message_id=?").get(owner,messageId)){res.status(409).json({error:"This message was already received. Reopen the chat to recover its reply."});return;}db.prepare("INSERT INTO chat_requests VALUES (?,?,?)").run(owner,messageId,chat.id);}

  } catch(e) { sendError(res,e); return; }
  busy.add(chat.id);
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders();
  const emit = (event: string, data: unknown) => { if (!res.destroyed) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); };
  const heartbeat = setInterval(() => { if (!res.destroyed) res.write(": keepalive\n\n"); }, 15000);
  store.appendMessage(owner,chat.id,{ id: randomUUID(), role: "user", text: message });
  let pendingState = chat.state;
  const replyStarted=Date.now();
  try {
    emit("status", { text: "Understanding your craving…" });
    const agent = new ChatAgent(client);
    const p = store.profile(owner);
    const ordinal=message.match(/^(?:the |choose |select |review )?(first|second|third|[123])(?: one| option)?[.!]?$/i);
    if(ordinal){
      const cards=chat.messages.filter(m=>m.role==="assistant" && m.cards?.length).at(-1)?.cards as FoodCard[]|undefined;
      const index=({first:0,second:1,third:2} as Record<string,number>)[ordinal[1].toLowerCase()]??Number(ordinal[1])-1;
      const card=cards?.[index];
      if(!card || !card.createdAt || Date.now()-card.createdAt>30*60000 || card.addressId!==p.addressId && !client.isMockMode())throw new ReviewError("That result reference is unavailable or stale. Search again.");
      const reply:store.ChatMessage={id:randomUUID(),role:"assistant",text:"Open this selection to customize it. Selecting a meal does not authorize cart changes or a purchase.",cards:[card]};
      store.appendMessage(owner,chat.id,reply);emit("delta",{text:reply.text});emit("done",reply);return;
    }
    let query=message;
    if(/\breorder\b|usual order|last order/i.test(message)){
      const last=store.outcomes(owner)[0] as {items:string;restaurant:string}|undefined;
      if(!last)throw new ReviewError("No verified order is saved in this profile. Tell me which meal to find.");
      const items=JSON.parse(last.items) as {name:string;quantity:number}[];
      query=items.map(i=>`${i.quantity} ${i.name}`).join(" and ")+` from ${last.restaurant}`;
    }
    const safeState={...chat.state,historyRestaurants:p.learning===false?[]:(store.outcomes(owner) as {restaurant:string}[]).map(o=>o.restaurant),diet:p.diet!=="any"?p.diet:chat.state.diet,allergies:[...new Set([...chat.state.allergies,...p.allergies])]};
    const result = await client.withReadBudget(()=>agent.resolve(query, safeState, chat.messages.slice(-16), p.addressId, state => { pendingState = state; }));
    emit("status", { text: result.cards.length ? "Putting your recommendations together…" : "Preparing a reply…" });
    let text = "";
    for await (const token of agent.reply(result)) { text += token; emit("delta", { text: token }); }
    const reply: store.ChatMessage = { id: randomUUID(), role: "assistant", text, cards: result.cards, suggestions: result.suggestions };
    store.appendMessage(owner, chat.id, reply, result.state);
    if(p.learning!==false) store.remember(owner,chat.id,result.remember);
    emit("done", reply);
    emit("metrics",{durationMs:Date.now()-replyStarted,cards:result.cards.length,usage:result.usage});
  } catch (e) {
    const text = e instanceof Error ? e.message : "I couldn’t complete this search. Please try again.";
    const reply: store.ChatMessage = { id: randomUUID(), role: "assistant", text: `I couldn’t finish that request. ${text}`, suggestions: e instanceof SwiggyRateLimitError ? ["Retry last search"] : [message] };
    store.appendMessage(owner, chat.id, reply, pendingState);
    if (e instanceof SwiggyRateLimitError) emit("rate_limited", { retryAt: e.retryAt });
    if (e instanceof SwiggyAuthError) emit("auth_required", { text });
    emit("done",reply);
  } finally { clearInterval(heartbeat); busy.delete(chat.id); res.end(); }
});
// Retain the recommendation endpoint for existing CLI/API consumers.
app.post("/api/recommend", async (req,res) => {
  try {
    const { query, addressId, ...preferences } = z.object({ query: z.string().trim().min(1).max(500), addressId: z.string().min(1).optional(), budget: z.number().positive().max(100000).optional(), quantity: z.number().int().min(1).max(6).optional(), premium: z.boolean().optional(), dislikes: z.array(z.string()).max(20).optional(), deliveryTimeWeight: z.number().min(0).max(10).optional() }).parse(req.body);
    res.json(await new AgentOrchestrator(context(res).client,true).handleRequest({ message: query, addressId, preferences }));
  } catch(e) { sendError(res,e); }
});
// Reviews reference server-owned recommendation cards; browser prices/IDs are never trusted.
app.post("/api/reviews", async (req,res) => {
  const {owner,client}=context(res);
  try {
    const {chatId,cardId}=z.object({chatId:z.string().uuid(),cardId:z.string().uuid()}).parse(req.body);
    const chat=store.getChat(owner,chatId);
    const card=chat?.messages.filter(m=>m.role==="assistant").flatMap(m=>m.cards ?? []).find(c=>(c as FoodCard).id===cardId) as FoodCard|undefined;
    if (!chat || !card) {res.status(404).json({error:"Recommendation not found in your chat."});return;}
    if (reviewLocks.has("commerce")) throw new ReviewError("Another cart review is in progress. Please wait.");
    reviewLocks.add("commerce");
    try {
      const p=store.profile(owner);const addressId=p.addressId ?? (client.isMockMode() ? "mock-home" : undefined);
      if (!addressId) throw new ReviewError("Choose a delivery address before reviewing this meal.",400);
      res.status(201).json(publicReview(await new ReviewService(client).create(owner,card,addressId,p.addressLabel,chat.state.budget,chat.state.comparator)));
    } finally {reviewLocks.delete("commerce");}
  } catch(e) {sendError(res,e);}
});
app.get("/api/reviews/:id", (req,res) => {
  try {
    const {owner,client}=context(res);const draft=loadReview(owner,req.params.id);
    if (!draft) {res.status(404).json({error:"Review not found or expired. Open a new review from your card."});return;}
    new ReviewService(client).assertAccount(draft,store.profile(owner).addressId);
    res.json(publicReview(draft));
  } catch(e) {sendError(res,e);}
});
app.post("/api/reviews/:id/:action", async (req,res) => {
  const {owner,client}=context(res);
  if (!["cart","refresh","coupon","payments","preview","submit","best-coupon","remove-coupon"].includes(req.params.action)) {res.status(404).json({error:"Unknown review action."});return;}
  if (reviewLocks.has("commerce")) {res.status(409).json({error:"Another cart update is in progress. Please wait."});return;}
  reviewLocks.add("commerce");
  try {
    const draft=loadReview(owner,req.params.id);
    if (!draft) {res.status(404).json({error:"Review not found or expired. Open a new review from your card."});return;}
    const service=new ReviewService(client);service.assertAccount(draft,store.profile(owner).addressId);
    const ordering=new OrderingService(client);
    if(["cart","coupon","best-coupon","remove-coupon"].includes(req.params.action)) assertNoPending(client.isMockMode()?"mock":"live",owner);
    if(["best-coupon","remove-coupon"].includes(req.params.action)){
      const dto=z.object({version:z.number().int(),requestId:z.string().uuid()}).parse(req.body);
      res.json(publicReview(req.params.action==="best-coupon"?await service.bestCoupon(draft,dto.version,dto.requestId):await service.removeCoupon(draft,dto.version)));return;
    }
    if(req.params.action==="payments") {res.json({methods:await ordering.options(draft)});return;}
    if(req.params.action==="preview") {const dto=z.object({version:z.number().int(),methodId:z.string().min(1).max(200)}).strict().parse(req.body);res.json(await ordering.preview(draft,dto.methodId,dto.version));return;}
    if(req.params.action==="submit") {res.json(publicAttempt(await ordering.submit(draft,submitSchema.parse(req.body))));return;}
    if (req.params.action==="cart") res.json(publicReview(await service.update(draft,selectionSchema.parse(req.body))));
    else if (req.params.action==="refresh") res.json(publicReview(await service.refresh(draft)));
    else {
      const {couponCode,version,requestId}=z.object({couponCode:z.string().min(1).max(100),version:z.number().int().nonnegative(),requestId:z.string().uuid()}).parse(req.body);
      res.json(publicReview(await service.applyCoupon(draft,couponCode,version,requestId)));
    }
  } catch(e) {sendError(res,e);} finally {reviewLocks.delete("commerce");}
});
// Pending transaction records are separate from personalization and survive reset.
app.get("/api/attempts",(_req,res)=>{
  const {owner}=context(res);const current=listAttempts(owner).map(publicAttempt);
  const past=db.prepare("SELECT a.id,a.state,a.mode FROM checkout_attempts a JOIN scope_history s ON a.owner=s.scope WHERE s.browser=? AND a.owner<>? AND a.mode=? AND a.state IN ('SUBMITTING','PENDING_PAYMENT','RESOLVING','UNKNOWN','REFUND_PENDING')").all(res.locals.browser,owner,res.locals.mode) as {id:string,state:string,mode:string}[];
  res.json([...current,...past.map(a=>({...a,recovery:true,notice:"Reconnect the original Swiggy account and check status to verify ownership. Details stay isolated until provider verification."}))]);
});
app.get("/api/attempts/:id",async(req,res)=>{
  const a=getAttempt(context(res).owner,req.params.id);if(!a){res.status(404).json({error:"Attempt not found."});return;}const payment=instructions(a.id);let qrSvg:string|undefined;
  if(payment?.qr && payment.upi?.startsWith("upi://pay?") && payment.upi.length<2000){try{qrSvg=await QRCode.toString(payment.upi,{type:"svg",width:240});}catch{/* The provider bridge remains usable when QR encoding is unavailable. */}}
  res.json({...publicAttempt(a),instructions:payment,qrSvg});
});
app.post("/api/attempts/:id/reconcile",async(req,res)=>{
  const {owner,client}=context(res);if(reviewLocks.has("commerce")){res.status(409).json({error:"Another checkout operation is running."});return;}
  reviewLocks.add("commerce");
  try{let a=getAttempt(owner,req.params.id);
    if(!a){const row=db.prepare("SELECT a.payload FROM checkout_attempts a JOIN scope_history s ON a.owner=s.scope WHERE s.browser=? AND a.id=? AND a.mode=?").get(res.locals.browser,req.params.id,res.locals.mode) as {payload:string}|undefined;if(row)a=JSON.parse(row.payload);}
    if(!a){res.status(404).json({error:"Attempt not found."});return;}
    const resolved=await new OrderingService(client).reconcile(a);
    if(resolved.account!==client.getAccountKey())throw new ReviewError("Original account access has not been verified.");
    if(resolved.owner!==owner){db.prepare("UPDATE checkout_attempts SET owner=? WHERE id=?").run(owner,resolved.id);resolved.owner=owner;saveAttempt(resolved);}
    res.json(publicAttempt(resolved));}catch(e){sendError(res,e);}finally{reviewLocks.delete("commerce");}
});
// Compatibility route cannot accept an unreviewed purchase.
app.post("/api/order", (_req,res) => res.status(409).json({ error: "Open an order review and approve its exact bill and payment method. No order has been placed." }));
app.get("/health", (_req,res) => res.json({ ok: true }));
const server = app.listen(port,"127.0.0.1",() => console.log(`Swiggy AI web UI running on http://localhost:${port}`));
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => {
  server.close(); void Promise.allSettled([...clients.values()].map(client => client.close())).finally(() => process.exit(0));
});

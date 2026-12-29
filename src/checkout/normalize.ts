import { createHash } from "node:crypto";
import { z } from "zod";
import { SwiggyResponseError } from "../mcp/validation";
import { CartView, ChoiceGroup, CheckoutCoupon, ReviewItem } from "./types";

const record = z.record(z.string(), z.unknown());
const identifier = z.union([z.string().min(1), z.number()]).transform(String);
const amount = z.union([z.number(), z.string().regex(/^\d+(\.\d+)?$/).transform(Number)]).pipe(z.number().finite().nonnegative());
const optionalAmount = amount.nullish().transform(value => value ?? undefined);
const choiceSchema = z.object({ id: identifier, name: z.string(), price: optionalAmount,
  inStock: z.union([z.number(),z.boolean()]).optional(), dependsOn: z.object({ groupId: identifier, variationId: identifier }).optional() });
const groupSchema = z.object({ groupId: identifier, name: z.string(), variations: z.array(choiceSchema) });
const legacySchema = choiceSchema.extend({ groupId: identifier });
function field<T extends z.ZodTypeAny>(schema: T, value: unknown, path: Array<string|number>): z.infer<T> {
  const parsed = schema.safeParse(value,{reportInput:true});
  if (parsed.success) return parsed.data;
  throw new z.ZodError(parsed.error.issues.map(issue => ({...issue,path:[...path,...issue.path]})));
}
export class SwiggyCartRequestError extends Error {
  constructor(readonly tool: string, readonly serviceCode: number | undefined, readonly reason: string) {
    super(`Swiggy ${tool} rejected the request${serviceCode === undefined ? "" : ` (service code ${serviceCode})`}. ${reason}`);
    this.name = "SwiggyCartRequestError";
  }
}
function explicitEmptyCart(value: Record<string,unknown>): boolean {
  if (value.error != null || value.isError === true) return false;
  const status = value.statusCode;
  if (status !== undefined && ![0,1,2,200].includes(status as number)) return false;
  const text = [value.statusMessage,value.message,value.result].filter(v=>typeof v === "string");
  const emptyMessage = text.some(v=>/^(?:your )?(?:cart is empty|cart is not present|cart does not exist|no cart found|cart not found|no items in (?:your |the )?cart)[.!]?$/i.test((v as string).trim()));
  if (!emptyMessage) return false;
  // No contradictory cart, restaurant, bill, count or populated payload may be discarded.
  for (const node of [value,value.data]) {
    if (node == null) continue;
    if (typeof node !== "object" || Array.isArray(node)) return false;
    const data = node as Record<string,unknown>;
    if (data.items != null && (!Array.isArray(data.items) || data.items.length)) return false;
    if (data.item_count != null && data.item_count !== 0) return false;
    if (data.restaurant != null || data.pricing != null || data.cart_id) return false;
    if (node === value.data && Object.keys(data).some(k=>!["items","item_count","result","message","statusMessage"].includes(k))) return false;
  }
  return true;
}
function checkEnvelope(value: Record<string,unknown>, tool: string): void {
  const status = value.statusCode;
  if (value.success === false || value.successful === false || value.isError === true || value.error != null || typeof status === "number" && ![0,200,201].includes(status)) {
    const error = value.error && typeof value.error === "object" ? value.error as Record<string,unknown> : {};
    const text = [value.statusMessage,value.message,value.result,error.message].filter(v=>typeof v === "string").join(" ");
    const reason = /address|location|serviceab|deliver.*area/i.test(text) ? "Swiggy could not use this delivery location. Check your selected address."
      : /variant|variation|addon|add-on|modifier|customiz/i.test(text) ? "Swiggy rejected an item customization. Review its variants and add-ons."
      : /auth|token|unauthor|session.*expir/i.test(text) ? "Swiggy reported an authentication problem. Reconnect your account."
      : /stock|unavailable|closed|not available/i.test(text) ? "An item or restaurant is unavailable. Search again for a fresh recommendation."
      : "Swiggy did not confirm this operation. No automatic retry was made; refresh the cart before another update.";
    // Classify the reason; never echo raw response bodies or account identifiers.
    throw new SwiggyCartRequestError(tool,typeof status === "number" && Number.isFinite(status) ? status : undefined,reason);
  }
  if (value.modifier_issue) throw new SwiggyCartRequestError(tool,undefined,"Swiggy could not apply these item customizations. Refresh the cart and review the choices.");
}
export function unwrap(raw: unknown, tool = "cart", allowEmptyCart = false): Record<string, unknown> {
  let value = record.parse(raw);
  for (let i=0;i<=4;i++) {
    if (allowEmptyCart && explicitEmptyCart(value)) return {items:[],item_count:0};
    checkEnvelope(value,tool);
    if (i === 4 || !value.data || typeof value.data !== "object" || Array.isArray(value.data)) return value;
    value = record.parse(value.data);
  }
  return value;
}
export function checkMutation(raw: unknown, tool = "cart"): void { unwrap(raw,tool); }
function parseDetails(raw: unknown, item: { id: string; name: string; quantity: number; unitPrice: number }, restaurantId: string): ReviewItem {
  const data = unwrap(raw,"search_menu");
  const entries = z.array(record).parse(data.items);
  const entry = entries.find(i => String(i.menu_item_id ?? i.id) === item.id && (!i.restaurant_id || String(i.restaurant_id) === restaurantId));
  if (!entry) throw new Error(`${item.name} is no longer available. Search again for a fresh recommendation.`);
  if (entry.inStock === 0 || entry.inStock === false) throw new Error(`${item.name} is out of stock.`);
  const result: ReviewItem = { ...item, unitPrice: entry.price === undefined ? item.unitPrice : amount.parse(entry.price), format: "none", variants: [], addons: [], selectedVariants: {}, selectedAddons: {}, reuseConfirmed: false };
  if (entry.variations && entry.variantsV2) { result.blocked = "This item has an unsupported mixed customization format."; return result; }
  if (Array.isArray(entry.variantsV2) && entry.variantsV2.length) {
    result.format = "variantsV2";
    result.variants = z.array(groupSchema).parse(entry.variantsV2).map(g => ({ id: g.groupId, name: g.name, min: 1, max: 1,
      choices: g.variations.filter(c => c.inStock !== 0 && c.inStock !== false).map(c => ({ id:c.id,name:c.name,price:c.price,dependsOn:c.dependsOn })) }));
  } else if (Array.isArray(entry.variations) && entry.variations.length) {
    result.format = "variants";
    for (const c of z.array(legacySchema).parse(entry.variations)) {
      let group = result.variants.find(g => g.id === c.groupId);
      if (!group) { group = { id: c.groupId, name: "Choose a variant", min:1,max:1,choices:[] }; result.variants.push(group); }
      if (c.inStock !== 0 && c.inStock !== false) group.choices.push({ id:c.id,name:c.name,price:c.price });
    }
  } else if (entry.hasVariants) result.blocked = "Swiggy did not return the required variant choices. Refresh this review.";
  if (result.variants.some(g => !g.choices.length)) result.blocked = "A required variant has no available choices.";
  // Add-ons are offered only from get_food_cart.valid_addons after variants are applied.
  return result;
}
export function normalizeAddonGroups(raw: unknown, path: Array<string|number> = []): ChoiceGroup[] {
  if (raw == null) return [];
  const groups = field(z.array(record),raw,path);
  return groups.map((g,index) => {
    const id = field(identifier,g.group_id ?? g.groupId,[...path,index,"group_id"]);
    const choices = field(z.array(record),g.choices ?? g.addons ?? [],[...path,index,"choices"]).map((c,choiceIndex) => ({
      id: field(identifier,c.id ?? c.choice_id,[...path,index,"choices",choiceIndex,"id"]),
      name: field(z.string(),c.name,[...path,index,"choices",choiceIndex,"name"]),
      price: field(optionalAmount,c.price,[...path,index,"choices",choiceIndex,"price"]),
    }));
    const min = g.minAddons === undefined ? 0 : z.number().int().nonnegative().parse(g.minAddons);
    const max = typeof g.maxAddons === "number" && g.maxAddons > 0 ? g.maxAddons : undefined;
    return { id, name: z.string().parse(g.name ?? g.groupName ?? "Add-ons"), min, max, choices };
  });
}
function parseCart(raw: unknown, demo = false): CartView {
  const root = field(record,raw,["cart"]);
  const addresses = new Set<string>();
  let envelope: unknown = root;
  for (let depth=0;depth<=4 && envelope && typeof envelope === "object" && !Array.isArray(envelope);depth++) {
    const current = envelope as Record<string,unknown>;
    if (typeof current.addressId === "string" && current.addressId) addresses.add(current.addressId);
    envelope = current.data;
  }
  if (addresses.size>1) throw new SwiggyResponseError("get_food_cart",["cart.addressId conflicts across response envelopes"]);
  const addressId = [...addresses][0];
  const data = unwrap(root,"get_food_cart",true);
  // Only explicit empty-cart signals permit replacing a missing/null item list.
  // A successful status alone, a missing payload, or an unknown object is not enough.
  const emptyEnvelope = data.statusCode === 0 && data.successful === true && Object.hasOwn(data,"data") && data.data === null;
  const empty = data.item_count === 0 || emptyEnvelope;
  const entries = field(z.array(record),data.items ?? (empty ? [] : undefined),["cart","items"]);
  if (typeof data.item_count === "number" && data.item_count > 0 && !entries.length) throw new SwiggyResponseError("get_food_cart",["cart.items is empty but cart.item_count is positive"]);
  if (empty && entries.length) throw new SwiggyResponseError("get_food_cart",["cart.items conflicts with the empty-cart indicator"]);
  const restaurant = data.restaurant == null ? {} : field(record,data.restaurant,["cart","restaurant"]);
  const quantity = z.union([z.number(),z.string().regex(/^[1-9]\d*$/).transform(Number)]).pipe(z.number().int().positive());
  const items = entries.map((i,index) => {
    const path: Array<string|number> = ["cart","items",index];
    const variants: Record<string,string> = {};
    for (const [selectionIndex,s] of field(z.array(record),i.variants ?? i.variantsV2 ?? [],[...path,"variants"]).entries()) {
      variants[field(identifier,s.group_id ?? s.groupId,[...path,"variants",selectionIndex,"group_id"])] = field(identifier,s.variation_id ?? s.variationId ?? s.id,[...path,"variants",selectionIndex,"variation_id"]);
    }
    const addons: Record<string,string[]> = {};
    for (const [selectionIndex,s] of field(z.array(record),i.addons ?? [],[...path,"addons"]).entries()) {
      const group = field(identifier,s.group_id ?? s.groupId,[...path,"addons",selectionIndex,"group_id"]);
      (addons[group] ??= []).push(field(identifier,s.choice_id ?? s.id,[...path,"addons",selectionIndex,"choice_id"]));
    }
    return { id: field(identifier,i.menu_item_id ?? i.id,[...path,"menu_item_id"]), name: field(z.string(),i.name,[...path,"name"]),
      quantity: field(quantity,i.quantity,[...path,"quantity"]),total:field(optionalAmount,i.total ?? i.final_price,[...path,"total"]),
      variants,addons,validAddons:normalizeAddonGroups(i.valid_addons,[...path,"valid_addons"]) };
  });
  const cart: CartView = { id: data.cart_id ? field(identifier,data.cart_id,["cart","cart_id"]) : undefined,
    restaurantId: restaurant.id ? field(identifier,restaurant.id,["cart","restaurant","id"]) : undefined,
    restaurant: typeof restaurant.name === "string" ? restaurant.name : undefined,
    addressId,
    items,demo,checkedAt:Date.now() };
  if (data.pricing != null) {
    const p = field(record,data.pricing,["cart","pricing"]);
    const offers = data.offers == null ? {} : field(record,data.offers,["cart","offers"]);
    const combined = p.taxes_and_charges !== undefined;
    const price = (value: unknown,name: string) => field(amount,value,["cart","pricing",name]);
    const discount = price(offers.coupon_discount ?? p.coupon_discount ?? 0,"coupon_discount");
    cart.pricing = {subtotal:price(p.item_total,"item_total"),delivery:price(p.delivery_charge ?? p.delivery_fee,"delivery_charge"),
      taxesAndCharges:price(combined ? p.taxes_and_charges : p.taxes,combined ? "taxes_and_charges" : "taxes"),
      packaging:combined ? undefined : field(optionalAmount,p.packaging_fee,["cart","pricing","packaging_fee"]),
      total:price(p.to_pay,"to_pay"),discount,coupon:discount>0 && typeof offers.coupon_applied === "string" ? offers.coupon_applied : undefined};
  }
  return cart;
}
export function cartHash(cart: CartView): string {
  const sort = (value: unknown): unknown => Array.isArray(value) ? value.map(sort).sort((a,b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
    : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).sort(([a],[b]) => a.localeCompare(b)).map(([k,v]) => [k,sort(v)])) : value;
  return createHash("sha256").update(JSON.stringify(sort({ restaurantId:cart.restaurantId,addressId:cart.addressId,
    items:cart.items.map(i => ({ id:i.id,quantity:i.quantity,variants:i.variants,addons:i.addons })) }))).digest("hex");
}
function parseCheckoutCoupons(raw: unknown): CheckoutCoupon[] {
  const data = unwrap(raw,"fetch_food_coupons");
  const sections = z.array(record).parse(data.coupon_sections);
  return sections.flatMap(s => z.array(record).parse(s.coupons ?? []).map(c => {
    const terms = c.terms_and_conditions && typeof c.terms_and_conditions === "object" ? record.parse(c.terms_and_conditions) : {};
    const description = [c.subtitle,c.description,...(Array.isArray(terms.bullet_texts) ? terms.bullet_texts : [])].filter(x => typeof x === "string").join(" · ");
    const title = typeof c.title === "string" ? c.title : "Coupon";
    const onlineOnly = /\b(?:payment|bank|credit|debit|card|upi|online|wallet)\b/i.test(String(s.type ?? "")+" "+String(s.title ?? "")+" "+title+" "+description);
    return { code:identifier.parse(c.id ?? c.couponCode), title, description, eligible:c.applicable === true && !onlineOnly,
      reason:onlineOnly ? "Payment-specific offer; not enabled in this cart-review phase." : c.applicable !== true ? "Not applicable to this cart." : undefined };
  }));
}


function upstream<T>(tool: string, parse: () => T): T {
  try { return parse(); }
  catch (error) {
    if (error instanceof z.ZodError) throw new SwiggyResponseError(tool,error.issues.slice(0,8).map(issue => issue.code === "invalid_type" ? `${issue.path.join(".") || "response"} (expected ${issue.expected}, received ${typeof issue.input})` : `${issue.path.join(".") || "response"} (${issue.code})`));
    throw error;
  }
}
export function normalizeDetails(...args: Parameters<typeof parseDetails>): ReturnType<typeof parseDetails> {
  return upstream("search_menu",()=>parseDetails(...args));
}
export function normalizeCart(...args: Parameters<typeof parseCart>): ReturnType<typeof parseCart> {
  return upstream("get_food_cart",()=>parseCart(...args));
}
export function normalizeCheckoutCoupons(...args: Parameters<typeof parseCheckoutCoupons>): ReturnType<typeof parseCheckoutCoupons> {
  return upstream("fetch_food_coupons",()=>parseCheckoutCoupons(...args));
}

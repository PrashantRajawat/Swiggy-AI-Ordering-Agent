import { createHash } from "node:crypto";
import { z } from "zod";
import { SwiggyResponseError } from "../mcp/validation";
import { CartView, ChoiceGroup, CheckoutCoupon, ReviewItem } from "./types";

const record = z.record(z.unknown());
const identifier = z.union([z.string().min(1), z.number()]).transform(String);
const amount = z.union([z.number(), z.string().regex(/^\d+(\.\d+)?$/).transform(Number)]).pipe(z.number().finite().nonnegative());
const optionalAmount = amount.optional();
const choiceSchema = z.object({ id: identifier, name: z.string(), price: optionalAmount,
  inStock: z.union([z.number(),z.boolean()]).optional(), dependsOn: z.object({ groupId: identifier, variationId: identifier }).optional() });
const groupSchema = z.object({ groupId: identifier, name: z.string(), variations: z.array(choiceSchema) });
const legacySchema = choiceSchema.extend({ groupId: identifier });
export function unwrap(raw: unknown): Record<string, unknown> {
  let value = record.parse(raw);
  for (let i=0;i<4 && value.data && typeof value.data === "object" && !Array.isArray(value.data);i++) value = record.parse(value.data);
  return value;
}
export function checkMutation(raw: unknown): void {
  const value = record.parse(raw);
  const status = value.statusCode;
  if (typeof status === "number" && ![0,200,201].includes(status)) throw new Error("Swiggy did not accept the cart change. Refresh the cart before trying again.");
  if (value.success === false || value.modifier_issue || unwrap(raw).modifier_issue) throw new Error("Swiggy could not apply these item customizations. Refresh the cart and review the choices.");
}
function parseDetails(raw: unknown, item: { id: string; name: string; quantity: number; unitPrice: number }, restaurantId: string): ReviewItem {
  const data = unwrap(raw);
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
export function normalizeAddonGroups(raw: unknown): ChoiceGroup[] {
  if (raw === undefined) return [];
  const groups = z.array(record).parse(raw);
  return groups.map(g => {
    const id = identifier.parse(g.group_id ?? g.groupId);
    const choices = z.array(record).parse(g.choices ?? g.addons ?? []).map(c => ({
      id: identifier.parse(c.id ?? c.choice_id), name: z.string().parse(c.name), price: optionalAmount.parse(c.price),
    }));
    const min = g.minAddons === undefined ? 0 : z.number().int().nonnegative().parse(g.minAddons);
    const max = typeof g.maxAddons === "number" && g.maxAddons > 0 ? g.maxAddons : undefined;
    return { id, name: z.string().parse(g.name ?? g.groupName ?? "Add-ons"), min, max, choices };
  });
}
function parseCart(raw: unknown, demo = false): CartView {
  checkMutation(raw);
  const root = record.parse(raw);
  const data = unwrap(raw);
  // Missing data is never treated as an empty cart: replacement decisions depend on this.
  const entries = z.array(record).parse(data.items ?? (data.item_count === 0 ? [] : undefined));
  const restaurant = data.restaurant ? record.parse(data.restaurant) : {};
  const items = entries.map(i => {
    const variants: Record<string,string> = {};
    for (const s of z.array(record).parse(i.variants ?? i.variantsV2 ?? [])) variants[identifier.parse(s.group_id ?? s.groupId)] = identifier.parse(s.variation_id ?? s.variationId ?? s.id);
    const addons: Record<string,string[]> = {};
    for (const s of z.array(record).parse(i.addons ?? [])) {
      const group = identifier.parse(s.group_id ?? s.groupId);
      (addons[group] ??= []).push(identifier.parse(s.choice_id ?? s.id));
    }
    return { id: identifier.parse(i.menu_item_id ?? i.id), name: z.string().parse(i.name), quantity: z.number().int().positive().parse(i.quantity),
      total: optionalAmount.parse(i.total ?? i.final_price), variants, addons, validAddons: normalizeAddonGroups(i.valid_addons) };
  });
  const cart: CartView = { id: data.cart_id ? identifier.parse(data.cart_id) : undefined,
    restaurantId: restaurant.id ? identifier.parse(restaurant.id) : undefined,
    restaurant: typeof restaurant.name === "string" ? restaurant.name : undefined,
    addressId: typeof root.addressId === "string" ? root.addressId : typeof data.addressId === "string" ? data.addressId : undefined, items, demo, checkedAt: Date.now() };
  if (data.pricing) {
    const p = record.parse(data.pricing); const offers = data.offers ? record.parse(data.offers) : {};
    const combined = p.taxes_and_charges !== undefined;
    const discount = amount.parse(offers.coupon_discount ?? p.coupon_discount ?? 0);
    cart.pricing = { subtotal:amount.parse(p.item_total), delivery:amount.parse(p.delivery_charge ?? p.delivery_fee),
      taxesAndCharges:amount.parse(combined ? p.taxes_and_charges : p.taxes), packaging:combined ? undefined : optionalAmount.parse(p.packaging_fee),
      total:amount.parse(p.to_pay), discount, coupon:discount > 0 && typeof offers.coupon_applied === "string" ? offers.coupon_applied : undefined };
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
  const data = unwrap(raw);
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
    if (error instanceof z.ZodError) throw new SwiggyResponseError(tool,error.issues.slice(0,8).map(issue => `${issue.path.join(".") || "response"} (${issue.code})`));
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

import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { SwiggyMcpClient, SwiggyAuthError } from "../mcp/client";
import { CartMcpService } from "../mcp/cart";
import { FoodCard } from "../chat/agent";
import { CartView, ReviewDraft, ItemSelection } from "./types";
import { normalizeCart, normalizeDetails, normalizeCheckoutCoupons, cartHash } from "./normalize";
import { saveReview } from "./store";

export class ReviewError extends Error {
  constructor(message: string, readonly status = 409, readonly code = "REVIEW_CONFLICT", readonly detail?: unknown) { super(message); }
}
export const selectionSchema = z.object({
  version:z.number().int().nonnegative(), requestId:z.string().uuid(), replaceToken:z.string().uuid().optional(),
  items:z.array(z.object({id:z.string().min(1).max(200),quantity:z.number().int().min(1).max(6),
    variants:z.record(z.string(), z.string().max(200)).default({}),addons:z.record(z.string(), z.array(z.string().max(200)).max(30)).default({}),reuseConfirmed:z.boolean().default(false)})).min(1).max(6),
});
type Update = z.infer<typeof selectionSchema>;
function requestHash(value: unknown): string { return createHash("sha256").update(JSON.stringify(value)).digest("hex"); }
export class ReviewService {
  private readonly cart: CartMcpService;
  constructor(private readonly client: SwiggyMcpClient) { this.cart = new CartMcpService(client); }
  assertAccount(draft: ReviewDraft, addressId?: string): void {
    if(draft.expiresAt<=Date.now()) throw new ReviewError("This review expired. Open a new review.",409,"STALE_REVIEW");
    if (!this.client.isMockMode() && !this.client.hasAccessToken()) throw new SwiggyAuthError("Connect Swiggy before reviewing a live cart.");
    if (draft.account !== this.client.getAccountKey()) throw new ReviewError("Your Swiggy connection changed. Open a fresh review from the card.");
    if (addressId && addressId !== draft.addressId) throw new ReviewError("Your delivery address changed. Open a fresh review to recalculate the bill.");
  }
  async create(owner: string, card: FoodCard, addressId: string, addressLabel?: string, budget?: number, comparator?: "lt" | "lte"): Promise<ReviewDraft> {
    if(card.createdAt && Date.now()-card.createdAt>30*60000) throw new ReviewError("This recommendation expired. Search again.");
    if (!card.restaurantId || card.items.some(i => !i.id)) throw new ReviewError("This older recommendation has no cart item IDs. Search again for a fresh card.");
    if (card.addressId && card.addressId !== addressId) throw new ReviewError("This card was recommended for a different address. Search again at your selected address.");
    const draft: ReviewDraft = { id:randomUUID(),version:0,expiresAt:Date.now()+30*60000,owner,account:this.client.getAccountKey(),
      addressId,addressLabel,restaurantId:card.restaurantId,restaurant:card.restaurant,budget,comparator,items:[],status:"draft",coupons:[],couponState:"not_loaded" };
    this.assertAccount(draft,addressId);
    for (const item of card.items) {
      const raw = await this.cart.details(card.restaurantId,addressId,item.id!,item.name);
      draft.items.push(normalizeDetails(raw,{id:item.id!,name:item.name,quantity:item.quantity,unitPrice:item.unitPrice},card.restaurantId));
    }
    saveReview(draft); return draft;
  }
  private select(draft: ReviewDraft, selections: ItemSelection[]): ReviewDraft["items"] {
    if (new Set(selections.map(i=>i.id)).size !== selections.length || selections.reduce((n,i)=>n+i.quantity,0)>6) throw new ReviewError("Choose at most six items with no duplicate rows.",400);
    return selections.map(s => {
      const item = draft.items.find(i=>i.id === s.id);
      if (!item) throw new ReviewError("This item does not belong to the selected recommendation.",400);
      if (item.blocked) throw new ReviewError(item.blocked,400);
      if (Object.keys(s.variants).some(id=>!item.variants.some(g=>g.id===id))) throw new ReviewError("Unknown variant group.",400);
      for (const group of item.variants) {
        const choice = group.choices.find(c=>c.id===s.variants[group.id]);
        if (!choice) throw new ReviewError(`Choose ${group.name} for ${item.name}.`,400);
        if (choice.dependsOn && s.variants[choice.dependsOn.groupId] !== choice.dependsOn.variationId) throw new ReviewError("These variant choices cannot be combined.",400);
      }
      const variantsChanged = JSON.stringify(s.variants) !== JSON.stringify(item.selectedVariants);
      const selectedAddons = Object.entries(s.addons).filter(([,ids])=>ids.length);
      if (variantsChanged && selectedAddons.length) throw new ReviewError("Update the cart with your new variants first, then choose its available add-ons.",400);
      if (selectedAddons.some(([id])=>!item.addons.some(g=>g.id===id))) throw new ReviewError("Add-ons must come from the current cart’s allowed choices.",400);
      for (const group of item.addons) {
        const ids = s.addons[group.id] ?? [];
        if (new Set(ids).size !== ids.length || ids.some(id=>!group.choices.some(c=>c.id===id)) || group.max && ids.length>group.max || !variantsChanged && ids.length<group.min) throw new ReviewError(`Review the allowed choices for ${group.name}.`,400);
      }
      if (s.quantity>1 && (item.variants.length || selectedAddons.length) && !s.reuseConfirmed) throw new ReviewError(`Confirm the same customizations for all ${s.quantity} units of ${item.name}.`,400);
      return {...item,quantity:s.quantity,selectedVariants:s.variants,selectedAddons:s.addons,reuseConfirmed:s.reuseConfirmed,addons:variantsChanged ? [] : item.addons};
    });
  }
  private payload(items: ReviewDraft["items"]): Array<Record<string,unknown>> {
    return items.map(i=>({ menu_item_id:i.id,quantity:i.quantity,
      ...(i.format!=="none" ? {[i.format]:Object.entries(i.selectedVariants).map(([group_id,variation_id])=>({group_id,variation_id}))} : {}),
      ...(Object.values(i.selectedAddons).some(ids=>ids.length) ? {addons:Object.entries(i.selectedAddons).flatMap(([group_id,ids])=>ids.map(choice_id=>({group_id,choice_id})))} : {}),
    }));
  }
  private matches(draft: ReviewDraft, cart: CartView): boolean {
    if (cart.restaurantId !== draft.restaurantId || cart.addressId && cart.addressId !== draft.addressId || cart.items.length !== draft.items.length) return false;
    return draft.items.every(i => {
      const line = cart.items.find(c=>c.id===i.id);
      return line && line.quantity===i.quantity && requestHash(Object.entries(line.variants).sort())===requestHash(Object.entries(i.selectedVariants).sort())
        && requestHash(Object.entries(line.addons).map(([k,v])=>[k,[...v].sort()]).sort())===requestHash(Object.entries(i.selectedAddons).filter(([,v])=>v.length).map(([k,v])=>[k,[...v].sort()]).sort());
    });
  }
  private async read(draft: ReviewDraft): Promise<CartView> { return normalizeCart(await this.cart.getCart(draft.addressId,draft.restaurant),this.client.isMockMode()); }
  private async finish(draft: ReviewDraft, cart: CartView, fetchCoupons = true): Promise<ReviewDraft> {
    draft.cart = cart;
    if (cart.restaurantId===draft.restaurantId) draft.items=draft.items.map(i=>({...i,addons:cart.items.find(c=>c.id===i.id && requestHash(Object.entries(c.variants).sort())===requestHash(Object.entries(i.selectedVariants).sort()))?.validAddons ?? []}));
    if (!this.matches(draft,cart)) {
      draft.status="draft"; draft.ownedCartHash=undefined; draft.warning=cart.addressId && cart.addressId!==draft.addressId
        ? "Swiggy returned a cart for a different delivery address. Check your delivery address and refresh the cart before applying coupons."
        : "The live cart differs from your selection. Review it before updating again.";
    } else {
      draft.ownedCartHash=cartHash(cart);
      draft.items = draft.items.map(i=>({...i,addons:cart.items.find(c=>c.id===i.id)?.validAddons ?? []}));
      const missingAddons = draft.items.some(i=>i.addons.some(g=>(i.selectedAddons[g.id]??[]).length<g.min));
      draft.status=cart.pricing && !missingAddons ? "verified" : "draft";
      draft.warning=missingAddons ? "Choose the required add-ons and update the cart again." : !cart.pricing ? "Swiggy has not returned a complete bill. Refresh the cart before proceeding." : undefined;
      if (cart.pricing && draft.budget && cart.pricing.total>draft.budget) draft.warning=`The cart total exceeds your ₹${draft.budget} budget. Change the items or review the higher total.`;
    }
    // Offers belong to the returned cart. A mismatch blocks application, not
    // visibility: do not hide available offers just because verification failed.
    if (fetchCoupons && cart.items.length && cart.restaurantId===draft.restaurantId) {
      try {
        draft.coupons=normalizeCheckoutCoupons(await this.cart.coupons(cart.restaurantId,cart.addressId ?? draft.addressId));
        draft.couponState="loaded";draft.couponError=undefined;
      } catch (error) {
        draft.coupons=[];draft.couponState="failed";
        draft.couponError=error instanceof Error ? error.message : "Coupons could not be loaded. Please retry.";
      }
    } else {
      draft.coupons=[];draft.couponState="not_loaded";draft.couponError=undefined;
    }
    draft.pendingReplacement=undefined; draft.version++; saveReview(draft); return draft;
  }
  async update(draft: ReviewDraft, body: Update): Promise<ReviewDraft> {
    this.assertAccount(draft);
    if (draft.lastRequestId===body.requestId) {
      if (draft.lastRequestHash!==requestHash(body.items)) throw new ReviewError("A request ID cannot be reused for different cart changes.",400);
      if (draft.status==="uncertain") throw new ReviewError("The previous cart update may have succeeded. Refresh the cart before updating again.");
      return draft;
    }
    if (draft.status==="uncertain") throw new ReviewError("Refresh the cart first. The previous update outcome is not yet verified.");
    if (body.version!==draft.version) throw new ReviewError("This review changed in another tab. Reopen it before updating.");
    const selected = this.select(draft,body.items);
    const current = await this.read(draft);
    const hash = cartHash(current); const selectionHash=requestHash(body.items);
    if (current.items.length && hash!==draft.ownedCartHash) {
      const pending = draft.pendingReplacement;
      if (!pending || body.replaceToken!==pending.token || hash!==pending.cartHash || selectionHash!==pending.requestHash) {
        draft.pendingReplacement={token:randomUUID(),cartHash:hash,requestHash:selectionHash}; saveReview(draft);
        throw new ReviewError("Your Swiggy cart already contains items. Replace them with this meal?",409,"REPLACE_CART",{token:draft.pendingReplacement.token,cart:current});
      }
    }
    // Persist before the first write. A disconnect must not cause an automatic replay.
    draft.status="uncertain";draft.lastRequestId=body.requestId;draft.lastRequestHash=requestHash(body.items);draft.items=selected;draft.cart=undefined;draft.coupons=[];draft.couponState="not_loaded";draft.couponError=undefined;saveReview(draft);
    try {
      if (current.items.length) await this.cart.flush();
      await this.cart.updateCart({restaurantId:draft.restaurantId,restaurantName:draft.restaurant,addressId:draft.addressId,cartItems:this.payload(selected)});
      return await this.finish(draft,await this.read(draft));
    } catch (error) {
      draft.warning="A cart update was attempted. Refresh the cart to check what Swiggy saved before trying again."; saveReview(draft); throw error;
    }
  }
  async refresh(draft: ReviewDraft): Promise<ReviewDraft> {
    this.assertAccount(draft); return this.finish(draft,await this.read(draft));
  }
  async removeCoupon(draft:ReviewDraft,version:number):Promise<ReviewDraft>{
    this.assertAccount(draft);
    if(draft.version!==version || draft.status!=="verified")throw new ReviewError("Refresh this review first.");
    const current=await this.read(draft);if(cartHash(current)!==draft.ownedCartHash)throw new ReviewError("Cart changed. Refresh before removing a coupon.");
    draft.status="uncertain";saveReview(draft);
    try{await this.cart.removeCoupon(draft.addressId,current.id);return await this.finish(draft,await this.read(draft));}
    catch(error){draft.warning="Coupon removal was requested. Refresh to reconcile the cart; if unsupported, remove it in Swiggy.";saveReview(draft);throw error;}
  }
  async bestCoupon(draft:ReviewDraft,version:number,requestId:string):Promise<ReviewDraft>{
    this.assertAccount(draft);
    if(!this.client.isMockMode())throw new ReviewError("Exact coupon comparison is unavailable for this connection. Only the current cart discount is verified. Choose an eligible returned coupon explicitly; the app will not churn your cart to compare offers.",409,"UNSUPPORTED_CAPABILITY");
    const subtotal=draft.cart?.pricing?.subtotal??0;
    const scores=draft.coupons.filter(c=>c.eligible).map(c=>({code:c.code,saving:c.code==="DEMO50"?50:c.code==="DEMO10"?Math.min(100,Math.round(subtotal*.1)):0})).sort((a,b)=>b.saving-a.saving);
    const best=scores[0];if(!best || best.saving<=(draft.cart?.pricing?.discount??0))return draft;
    return this.applyCoupon(draft,best.code,version,requestId);
  }
  async applyCoupon(draft: ReviewDraft, code: string, version: number, requestId: string): Promise<ReviewDraft> {
    this.assertAccount(draft);
    if (draft.lastRequestId===requestId && draft.status!=="uncertain") {
      if (draft.lastRequestHash!==requestHash({code})) throw new ReviewError("A request ID cannot be reused for a different coupon.",400);
      return draft;
    }
    if (draft.version!==version || draft.status!=="verified") throw new ReviewError("Refresh and verify this cart before applying a coupon.");
    if (!draft.coupons.some(c=>c.code===code && c.eligible)) throw new ReviewError("Choose an applicable coupon returned for this cart.",400);
    const current=await this.read(draft);
    if (cartHash(current)!==draft.ownedCartHash) throw new ReviewError("Your Swiggy cart changed. Refresh it before applying a coupon.");
    draft.status="uncertain";draft.lastRequestId=requestId;draft.lastRequestHash=requestHash({code});draft.cart=undefined;saveReview(draft);
    try {
      await this.cart.applyCoupon(code,draft.addressId,current.id);
      const finished = await this.finish(draft,await this.read(draft));
      if (!finished.cart?.pricing?.discount || finished.cart.pricing.coupon!==code) { draft.warning="Swiggy did not confirm a saving for that coupon. The displayed total is unchanged unless the bill shows a discount.";saveReview(draft); }
      return draft;
    } catch(error) { draft.warning="Coupon application was attempted. Refresh the cart to verify the result.";saveReview(draft);throw error; }
  }
}

import { randomUUID } from "node:crypto";
import { FoodCard } from "../chat/agent";
import { ChatState } from "../chat/store";
import { Restaurant } from "../models/restaurant";
import { Coupon } from "../models/coupon";
import { dishRelevance } from "./relevance";
import { generateCombinations } from "./combinations";
import { bestCouponForSubtotal } from "./coupon";
import { paise, fitsBudget } from "../utils/currency";
export function rankMeals(restaurants:Restaurant[],state:ChatState,coupons:Coupon[],addressId?:string,demo=false) {
    const candidates: { card: FoodCard; score: number }[] = [];
    for (const restaurant of restaurants) {
      const restricted = [...state.dislikes, ...state.allergies];
      const items = restaurant.items.filter(item => {
        const text = `${item.name} ${item.category}`.toLowerCase();
        if (restricted.some(word => text.includes(word.toLowerCase()))) return false;
        if (state.diet !== "any" && /chicken|mutton|fish|prawn|beef|pork|pepperoni|non.?veg|\begg\b/.test(text)) return false;
        if (state.diet === "vegan" && /cheese|paneer|butter|cream|milk|nutella|chocolate|yogurt|ghee/.test(text)) return false;
        return state.dishes.some(d => dishRelevance(item, d) > 0) && item.available !== false;
      }).sort((a,b) => a.price - b.price);
      const count = Object.keys(state.counts??{}).length ? state.dishes.reduce((n,d)=>n+(state.counts?.[d]??1),0) : Math.max(state.quantity, state.dishes.length);
      if (count > 6) continue;
      for (const combo of generateCombinations(items, count)) {
        if (!state.dishes.every(d => combo.items.filter(i => dishRelevance(i,d)>0).length >= (state.counts?.[d]??1))) continue;
        const discount = bestCouponForSubtotal(combo.subtotal + restaurant.deliveryFee, restaurant.pricingIsEstimate ? [] : restaurant.coupons?.length ? restaurant.coupons : coupons);
        const grouped = new Map<string, FoodCard["items"][number]>();
        for (const item of combo.items) {
          const itemKey = item.id ?? item.name;
          const existing = grouped.get(itemKey);
          if (existing) existing.quantity++;
          else grouped.set(itemKey, { id: item.id, name: item.name, quantity: 1, unitPrice: item.price, requiresCustomization: Boolean(item.requiresCustomization) });
        }
        const card: FoodCard = { id: randomUUID(), restaurantId: restaurant.id, addressId: addressId ?? (demo ? "mock-home" : undefined), restaurant: restaurant.name, rating: restaurant.rating || undefined, eta: restaurant.deliveryTime || undefined,
          items: [...grouped.values()], subtotal: combo.subtotal, deliveryFee: restaurant.deliveryFee, total: discount.finalPrice,
          savings: discount.savings, coupon: discount.coupon?.couponCode, estimate: Boolean(restaurant.pricingIsEstimate), overBudget: !fitsBudget(paise(discount.finalPrice),state.budget===undefined?undefined:paise(state.budget),state.comparator),createdAt:Date.now(),budgetComparator:state.comparator };
        // Balance affordability and rating; faster delivery is an explicit refinement.
        const frequency=(state.historyRestaurants??[]).filter(name=>name===restaurant.name).length;
        const recency=(state.historyRestaurants??[])[0]===restaurant.name?.15:0;
        const score = Math.min(.5,frequency*.1)+recency+(restaurant.rating || 3) * (state.premium ? 2 : 1) - card.total / (state.budget??500) * (state.cheaper?8:3) - restaurant.deliveryTime * (state.faster ? .12 : .01);
        card.reason=`Matches all required items. Ranked by ${state.cheaper?"lower estimated price":state.faster?"faster delivery":"price and rating"}. Covers the menus checked; fees and ingredients require checkout/restaurant verification.`;
        candidates.push({ card, score });
      }
    }
    return candidates;
}

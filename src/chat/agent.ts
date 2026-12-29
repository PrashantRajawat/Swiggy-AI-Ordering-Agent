import OpenAI from "openai";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { ToolOrchestrator } from "../agent/toolOrchestrator";
import { SwiggyMcpClient } from "../mcp/client";
import { extractDishQuery, dishRelevance } from "../recommendation/relevance";
import { generateCombinations } from "../recommendation/combinations";
import { bestCouponForSubtotal } from "../recommendation/coupon";
import { parseBudgetFromText, parseQuantityFromText } from "../utils/parser";
import { rankMeals } from "../recommendation/service";
import { paise, fitsBudget } from "../utils/currency";
import { ChatState, ChatMessage, Profile } from "./store";

const turnSchema = z.object({
  dishes: z.array(z.string().min(1)).max(5).optional(), budget: z.number().positive().max(100000).optional(),
  quantity: z.number().int().min(1).max(6).optional(), diet: z.enum(["any", "vegetarian", "vegan"]).optional(),
  dislikes: z.array(z.string()).max(20).optional(), allergies: z.array(z.string()).max(20).optional(),
  premium: z.boolean().optional(), faster: z.boolean().optional(), restaurants: z.array(z.string()).max(10).optional(),
  clear:z.array(z.enum(["budget","dishes","restaurants","dislikes","allergies"])).optional(), decision:z.enum(["one","options"]).optional(), comparator:z.enum(["lt","lte"]).optional(), counts:z.record(z.string(), z.number().int().min(1).max(6)).optional(),
  anything: z.boolean().optional(), cheaper: z.boolean().optional(), addressChange: z.boolean().optional(),
});
export interface FoodCard {
  id: string; restaurantId?: string; addressId?: string; restaurant: string; rating?: number; eta?: number; items: { id?: string; name: string; quantity: number; unitPrice: number; requiresCustomization: boolean }[];
  subtotal: number; deliveryFee: number; total: number; savings: number; coupon?: string; estimate: boolean; overBudget: boolean; reason?: string; createdAt?:number; budgetComparator?: "lt"|"lte";
}
export interface TurnResult { state: ChatState; text: string; cards: FoodCard[]; suggestions: string[]; remember: Partial<Profile>; usage?:{inputTokens:number;outputTokens:number} }
export class ChatAgent {
  private readonly ai = process.env.OPENAI_API_KEY ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY, timeout: 30000, maxRetries: 0 }) : undefined;
  private readonly model = process.env.OPENAI_MODEL || "gpt-4.1-mini";
  constructor(private readonly client: SwiggyMcpClient) {}

  async resolve(message: string, previous: ChatState, history: ChatMessage[], addressId?: string, onState?: (state: ChatState) => void): Promise<TurnResult> {
    const lower = message.toLowerCase();
    let usage:TurnResult["usage"];
    let turn: z.infer<typeof turnSchema> = {};
    const budget = parseBudgetFromText(message);
    if (budget) turn.budget = budget;
    const words: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6 };
    const wordQuantity = lower.match(/\bfor\s+(one|two|three|four|five|six)\b/);
    const quantity = parseQuantityFromText(message) ?? (wordQuantity ? words[wordQuantity[1]] : undefined);
    if (quantity && quantity <= 6) turn.quantity = quantity;
    if (/vegetarian|\bveg\b/.test(lower) && !/non[ -]?veg/.test(lower)) turn.diet = "vegetarian";
    if (/\bvegan\b/.test(lower)) turn.diet = "vegan";
    if (/non[ -]?veg|any diet|no dietary/.test(lower)) turn.diet = "any";
    const avoid = [...lower.matchAll(/(?:no|without|avoid)\s+([a-z]+)(?![a-z])/g)].map(m => m[1]).filter(w => !["preference", "restrictions", "dietary"].includes(w));
    if (avoid.length) turn.dislikes = [...new Set([...previous.dislikes, ...avoid])];
    const allergy = lower.match(/allerg(?:ic to|y to|ies?:?)\s+([a-z]+(?:\s+and\s+[a-z]+)?)/);
    if (allergy) turn.allergies = [...new Set([...previous.allergies, ...allergy[1].split(/\s+and\s+/)])];
    turn.anything = /anything|you choose|you decide|surprise me|whatever/.test(lower);
    turn.cheaper = /cheaper|less expensive|lower cost/.test(lower);
    turn.faster = /faster|quick|fast delivery/.test(lower) || previous.faster;
    turn.addressChange = /change.*address|deliver.*(?:elsewhere|another address)/.test(lower);
    const restaurantMatch = message.match(/\b(?:from|at)\s+(.+?)(?=,|\s+(?:under|below|for|with)\b|$)/i);
    if (restaurantMatch) turn.restaurants = restaurantMatch[1].split(/\s+or\s+/i).map(name => name.trim());
    if (/try another dish/i.test(message)) turn.dishes = [];
    const remove=lower.match(/(?:actually )?(?:remove|drop) (.+?)(?: please)?$/);
    if(remove) turn.dishes=previous.dishes.filter(d=>!d.includes(remove[1]));
    if(/no budget|without a budget|clear budget|any budget/.test(lower)) turn.clear=["budget"];
    if(/you decide|you choose|surprise me|pick one/.test(lower)) turn.decision="one";
    if(/show options|more (?:options|alternatives)|show alternatives/.test(lower)) turn.decision="options";
    if(budget) turn.comparator=/\bunder\b|\bbelow\b|less than/.test(lower)?"lt":"lte";
    const counts:Record<string,number>={};
    const quantityWords:Record<string,number>={one:1,two:2,three:3,four:4,five:5,six:6};
    const cleaned=message.replace(/\b(one|two|three|four|five|six|[1-6])\s+(?!people\b|persons?\b)([a-z][a-z ]*?)(?=\s+(?:and|plus|under|below|up to|for|from)\b|$)/gi,(_m,n,d)=>{counts[extractDishQuery(d)]=quantityWords[n.toLowerCase()]??Number(n);return d;});
    if(Object.keys(counts).length)turn.counts=counts;
    const isRefinement = /^(?:actually remove|remove|drop|make it|show options|more options|more alternatives|show alternatives|you decide|under|below|₹|rs\b|for\b|no\b|without\b|avoid\b|cheaper|faster|same|retry last search|from\b|only from|search again|show cheaper|find faster|try another dish|anything|you choose|surprise|whatever|yes|okay|ok\b|increase|raise|vegetarian|vegan|non.veg|i am allergic|i'm allergic|allerg|change.*address)/i.test(message.trim());
    if ((!isRefinement || /\b(?:pizza|waffles?|burger|biryani|naan|butter chicken|pasta|rolls?|dosa|salad|sandwich|brownie)\b/i.test(message) && !/^(?:actually remove|remove|drop|no|without|avoid)\b/i.test(message)) && !/^(hi|hello|hey)[!. ]*$/i.test(message.trim())) {
      const dishes = cleaned.replace(/^(?:you decide|you choose|pick one|show options)[:.,]?\s*/i, "").replace(/[,;]?\s*(?:i am |i\'m )?allerg(?:ic to|y to|ies?:?)\s+[a-z]+(?:\s+and\s+[a-z]+)?/gi, " ").replace(/\bfor\s+(?:one|two|three|four|five|six)\b/gi, " ").replace(/^try\s+/i, "").replace(/\b(?:today|tonight|this time|this order|for now|vegetarian|vegan)\b/gi, " ").split(/\s+(?:with|and|plus)\s+|\s*\+\s*/i).map(extractDishQuery).filter(Boolean);
      if (dishes.length) turn.dishes = dishes.slice(0, 5);
    }
    if (this.ai) {
      try {
        const completion = await this.ai.chat.completions.create({ model: this.model, temperature: 0, response_format: { type: "json_object" }, messages: [
          { role: "system", content: `You extract updates for a food-ordering conversation. Return JSON with ONLY changed fields: dishes (array of separate dish searches, e.g. ["butter chicken","naan"]), budget (INR number), quantity (1-6 menu items, default unchanged), diet (any/vegetarian/vegan), dislikes (full merged list), allergies (full merged list), premium (bool), faster (bool), restaurants (array), anything (bool), cheaper (bool), addressChange (bool). Preserve explicit proteins. Refinements like cheaper or no chicken must preserve existing dishes unless a replacement is requested; remove chicken from the dish query if explicitly excluded. Do not invent a budget from unrelated numbers. Do not raise a budget without an explicit new amount. Anything is fine permits choosing missing details. Use clear:[field] to explicitly clear a field; omitted means unchanged. decision is one or options. Never authorize writes. Current state: ${JSON.stringify(previous)}` },
          ...history.slice(-8).map(m => ({ role: m.role, content: m.text })), { role: "user", content: message },
        ] });
        if(completion.usage)usage={inputTokens:completion.usage.prompt_tokens,outputTokens:completion.usage.completion_tokens};
        const parsed = turnSchema.safeParse(JSON.parse(completion.choices[0]?.message.content || "{}"));
        if (parsed.success) turn = { ...turn, ...parsed.data };
      } catch { /* deterministic extraction keeps demo and API failures usable */ }
    }
    // The model may propose a patch, but cannot change a hard cap unless a
    // concrete amount or explicit clearing instruction is present in this turn.
    if(!budget)delete turn.budget;else turn.budget=budget;
    if(turn.clear?.includes("budget") && !/no budget|without a budget|clear budget|any budget/.test(lower)) turn.clear=turn.clear.filter(k=>k!=="budget");
    if(previous.diet!=="any" && turn.diet && turn.diet!==previous.diet){
      return {state:previous,text:"This conflicts with your saved dietary restriction. Confirm the change in Preferences before I search.",cards:[],suggestions:[],remember:{}};
    }
    const { anything, cheaper, addressChange, clear, ...updates } = turn;
    const state: ChatState = { ...previous, ...updates };
    for(const field of clear??[]) {if(field==="budget") delete state.budget;else state[field]=[];}
    if(turn.dishes) state.counts=Object.fromEntries(Object.entries(turn.counts??previous.counts??{}).filter(([dish])=>state.dishes.includes(dish)));
    state.cheaper=Boolean(cheaper);
    // Preserve the dish category when a protein is removed in a refinement.
    if (avoid.length && !turn.dishes) state.dishes = state.dishes.map(d => d.split(/\s+/).filter(w => !avoid.includes(w)).join(" ")).filter(Boolean);
    if (anything) { if (!state.dishes.length) state.dishes = ["pizza"];  }
    // Cheaper changes ranking; an explicit hard cap is never silently revised.
    const remember: Partial<Profile> = {};
    if (!/today|this time|tonight|for now|this order/i.test(message)) {
      if (turn.budget) remember.budget = turn.budget;
      if (turn.diet) remember.diet = state.diet;
      if (turn.allergies) remember.allergies = state.allergies;
      if (turn.dislikes) remember.dislikes = state.dislikes;
    }
    const result = (text: string, suggestions: string[] = [], cards: FoodCard[] = []): TurnResult => ({ state, text, suggestions, cards, remember, usage });
    if ((parseQuantityFromText(message) ?? 1) > 6) return result("I can compare up to six menu items at a time. How many items should I look for?", ["For two", "For four", "For six"]);
    if (addressChange) return result("Use the delivery address selector at the top to choose another saved address, then ask me to search again.", ["Search again"]);
    if (!state.dishes.length) return result("What are you craving? Tell me a dish, or ask me to choose. A budget is optional; quantities mean menu items, not servings.", ["Pizza under ₹350", "Chocolate waffles for two under ₹500", "Anything is fine"]);
    onState?.(state);
    if (!this.client.isMockMode() && !this.client.hasAccessToken()) return result("Your request is ready. Connect Swiggy using the button above when you want me to search live restaurants.");
    if (!this.client.isMockMode() && !addressId) return result("Choose a saved delivery address at the top before I search.");
    const tools = new ToolOrchestrator(this.client);
    const restaurantMap = new Map<string, Awaited<ReturnType<typeof tools.searchRestaurantsWithMenus>>[number]>();
    for (const dish of state.dishes) {
      for (const r of await tools.searchRestaurantsWithMenus(dish, addressId, state.restaurants)) restaurantMap.set(r.id, r);
    }
    const candidates=rankMeals([...restaurantMap.values()],state,await tools.getAvailableCoupons(),addressId,this.client.isMockMode());
    const within = candidates.filter(c => !c.card.overBudget).sort((a,b) => b.score-a.score || a.card.total-b.card.total || a.card.restaurant.localeCompare(b.card.restaurant) || JSON.stringify(a.card.items).localeCompare(JSON.stringify(b.card.items)));
    const unique = (list: typeof candidates) => [...new Map(list.map(c => [c.card.restaurant + JSON.stringify(c.card.items), c.card])).values()].slice(0,state.decision==="one"?1:3);
    if (!within.length) {
      const nearest = unique(candidates.sort((a,b) => a.card.total-b.card.total)).slice(0,2);
      if (!nearest.length) return result(`I couldn’t find available ${state.dishes.join(" and ")} matching your preferences in the menus checked. Would you like to try another dish?`, ["Try pizza", "Try chocolate waffles"]);
      const minimum = nearest[0].total;
      return result(`Nothing I checked fits ₹${state.budget}. The nearest matching option is ${nearest[0].estimate ? "estimated at " : ""}₹${minimum}. Would you like to increase your budget, or try another dish?`, [`Increase budget to ₹${Math.ceil(minimum)}`, "Try another dish"], nearest);
    }
    const cards = unique(within);
    const allergyNote = state.allergies.length ? " Menu names cannot verify allergens or cross-contamination; confirm directly with the restaurant before ordering." : "";
    return result(`Here ${cards.length === 1 ? "is one option" : `are ${cards.length} options`} for ${state.dishes.join(" and ")} ${state.budget?`within ₹${state.budget}`:"with no budget cap"}, balanced by price and restaurant rating.${" Quantities are menu items, not serving counts."}${state.diet !== "any" ? " Dietary filtering uses menu names and needs restaurant confirmation." : ""}${allergyNote}`, ["Show cheaper options", "Find faster delivery", "Try another dish"], cards);
  }

  async *reply(result: TurnResult): AsyncGenerator<string> {
    // Stream real model deltas where configured; deterministic text remains available offline.
    if (this.ai) {
      let emitted = false;
      try {
        const stream = await this.ai.chat.completions.create({ model: this.model, stream: true, temperature: .3, messages: [
          { role: "system", content: "Write a concise, friendly food assistant response in English, at most 3 sentences. Paraphrase the supplied verified response. Preserve every price, question, constraint, and allergy warning. Do not invent details, claim checkout works, or claim that menu estimates include fees. Cards are displayed separately. Return plain text." },
          { role: "user", content: result.text },
        ] });
        for await (const chunk of stream) { const token = chunk.choices[0]?.delta.content; if (token) { emitted = true; yield token; } }
        if (emitted) return;
      } catch { if (emitted) { yield "\n" + result.text; return; } }
    }
    for (const chunk of result.text.match(/\S+\s*/g) || []) yield chunk;
  }
}

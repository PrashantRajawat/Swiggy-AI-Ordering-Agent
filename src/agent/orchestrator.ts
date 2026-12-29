import { mcpClient } from "../mcp/runtime";
import { SwiggyMcpClient } from "../mcp/client";
import { ChatAgent } from "../chat/agent";
import { ChatState } from "../chat/store";
import { UserRequest } from "../models/user";
import { getLatestProfile, saveProfile } from "../memory/preferences";
export interface RecommendationSummary {
  restaurant: string;
  items: string[];
  subtotal: number;
  finalPrice: number;
  coupon: string | null;
  explanation: string;
  pricingIsEstimate?: boolean;
  distanceKm?: number;
  deliveryTimeMinutes?: number;
}

export interface AgentResponse {
  status: "need_more_info" | "ready";
  followUpQuestions?: string[];
  recommendation?: RecommendationSummary;
  recommendations?: RecommendationSummary[];
}

// CLI and legacy HTTP keep their response DTO through this adapter. Intent,
// matching, constraints and ranking are the same pipeline used by web chat.
export class AgentOrchestrator {
  constructor(private readonly client:SwiggyMcpClient=mcpClient,private readonly isolated=false) {}
  async handleRequest(request:UserRequest):Promise<AgentResponse> {
    const saved=this.isolated?null:getLatestProfile();const p=request.preferences;
    const state:ChatState={dishes:[],quantity:p?.quantity??1,budget:p?.budget??saved?.usualBudget,diet:"any",allergies:[],dislikes:p?.dislikes??saved?.dislikes??[],premium:p?.premium??false,faster:(p?.deliveryTimeWeight??1)>1,restaurants:p?.preferredRestaurants??[]};
    const result=await new ChatAgent(this.client).resolve(request.message,state,[],request.addressId);
    const recommendations=result.cards.map(c=>({restaurant:c.restaurant,items:c.items.flatMap(i=>Array(i.quantity).fill(i.name)),subtotal:c.subtotal,finalPrice:c.total,coupon:c.coupon??null,explanation:c.reason??result.text,pricingIsEstimate:c.estimate,deliveryTimeMinutes:c.eta}));
    if(!this.isolated && result.remember.budget) saveProfile({usualBudget:result.remember.budget,dislikes:result.remember.dislikes});
    return recommendations.length?{status:"ready",recommendation:recommendations[0],recommendations}:{status:"need_more_info",followUpQuestions:[result.text]};
  }
}

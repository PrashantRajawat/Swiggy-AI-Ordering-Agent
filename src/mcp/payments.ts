import { z } from "zod";
import { SwiggyMcpClient } from "./client";
export interface PaymentChoice { id: string; label: string; paymentMethod: string; intentApp?: string; generateUPIQR?: boolean }
const method = z.object({id:z.string().min(1),displayName:z.string().optional(),groupName:z.string().optional(),kind:z.enum(["intent","qr"]).optional(),enabled:z.boolean().optional()});
export function paymentChoices(raw: unknown): PaymentChoice[] {
  const data = z.object({allMethods:z.array(method),cod:z.object({id:z.string(),available:z.boolean()}).optional(),swiggyMoney:z.object({id:z.string(),available:z.boolean()}).optional()}).parse(raw);
  return data.allMethods.filter(m=>m.enabled!==false).flatMap(m=>{
    const base={id:m.id,label:m.displayName || m.id};
    if (data.cod?.available && m.id===data.cod.id) return [{...base,paymentMethod:m.id}];
    if (data.swiggyMoney?.available && m.id===data.swiggyMoney.id) return [{...base,paymentMethod:"SwiggyPay"}];
    if(m.kind==="qr") return [{...base,paymentMethod:"UPI",generateUPIQR:true}];
    if(m.kind==="intent") return [{...base,paymentMethod:"UPI",intentApp:m.id}];
    return []; // Unknown payment semantics must not become a purchase.
  });
}
export class PaymentsGateway {
  constructor(readonly client: SwiggyMcpClient) {}
  async options(addressId: string): Promise<PaymentChoice[]> {
    return paymentChoices(await this.client.invokeTool("get_payment_options",{addressId},()=>({cod:{id:"Cash",available:true},allMethods:[{id:"Cash",displayName:"Pay on delivery"},{id:"demo.upi",displayName:"Demo UPI app",kind:"intent"},{id:"PayWithQR",displayName:"Demo scan QR",kind:"qr"}]})));
  }
  async capabilities(): Promise<string[]> {
    if(this.client.isMockMode()) return ["get_payment_options","place_food_order","check_payment_status","confirm_order","track_food_order"];
    return (await this.client.listTools()).map(t=>t.name);
  }
  async require(names: string[]) {
    const capabilities=await this.capabilities();
    const missing=names.filter(n=>!capabilities.includes(n));
    if(missing.length) throw new Error(`Unsupported Swiggy capability: ${missing.join(", ")}. Use Swiggy to complete this action.`);
  }
}

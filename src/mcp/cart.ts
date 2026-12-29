import { SwiggyMcpClient } from "./client";
import { mockMenu } from "./menu";
import { MOCK_RESTAURANTS } from "./food";
import { checkMutation } from "../checkout/normalize";

interface DemoCart { restaurantId: string; restaurantName: string; addressId: string; items: Array<Record<string, any>>; coupon?: string }
const demoCarts = new WeakMap<SwiggyMcpClient, DemoCart>();
export class CartMcpService {
  constructor(private readonly client: SwiggyMcpClient) {}
  private demoView(addressId: string): unknown {
    const cart = demoCarts.get(this.client);
    if (!cart) return { addressId, data: { items: [] } };
    let subtotal = 0;
    const items = cart.items.map(i => {
      const menu = mockMenu(cart.restaurantId).find(m => m.id === i.menu_item_id);
      if (!menu) throw new Error("Demo menu item not found.");
      const variants = i.variantsV2 ?? i.variants ?? [];
      const addons = i.addons ?? [];
      const large = variants.some((s: any) => s.variation_id === "large");
      const total = (menu.price + (large ? 80 : 0) + addons.length * 30) * i.quantity;
      subtotal += total;
      return { menu_item_id:menu.id,name:menu.name,quantity:i.quantity,total, variants,addons,
        valid_addons:/pizza/i.test(menu.name) ? [{ group_id:"extras",name:"Make it yours",minAddons:0,maxAddons:2,choices:[{id:"cheese",name:"Extra cheese",price:30},{id:"olives",name:"Olives",price:30}] }] : [] };
    });
    const delivery = MOCK_RESTAURANTS.find(r => r.id === cart.restaurantId)?.deliveryFee ?? 25;
    const taxes = Math.round(subtotal * 5) / 100;
    const discount = cart.coupon === "DEMO50" && subtotal >= 199 ? 50 : cart.coupon === "DEMO10" && subtotal >= 399 ? Math.min(100,Math.round(subtotal*.1)) : 0;
    return { addressId:cart.addressId,data:{ cart_id:"demo-cart",restaurant:{id:cart.restaurantId,name:cart.restaurantName},items,
      pricing:{item_total:subtotal,delivery_charge:delivery,taxes_and_charges:taxes+20,to_pay:Math.round((subtotal+delivery+taxes+20-discount)*100)/100},
      offers:{coupon_applied:cart.coupon,coupon_discount:discount} } };
  }
  async getCart(addressId: string, restaurantName?: string): Promise<unknown> {
    return this.client.invokeTool("get_food_cart", { addressId, ...(restaurantName ? { restaurantName } : {}) }, () => this.demoView(addressId));
  }
  async details(restaurantId: string, addressId: string, id: string, name: string): Promise<unknown> {
    return this.client.invokeTool("search_menu", { query:name,addressId,restaurantIdOfAddedItem:restaurantId }, () => {
      const item = mockMenu(restaurantId).find(i => i.id === id);
      if (!item) return { items:[] };
      return { items:[{ menu_item_id:item.id,restaurant_id:restaurantId,name:item.name,price:item.price,inStock:1,
        hasVariants:item.requiresCustomization, ...(item.requiresCustomization ? {variantsV2:[{groupId:"size",name:"Size",variations:[{id:"regular",name:"Regular",price:0,inStock:1},{id:"large",name:"Large",price:80,inStock:1}]}]} : {}) }] };
    });
  }
  async updateCart(input: { restaurantId: string; restaurantName: string; addressId: string; cartItems: Array<Record<string, unknown>> }): Promise<unknown> {
    const value = await this.client.invokeTool("update_food_cart", input, () => {
      demoCarts.set(this.client,{ restaurantId:input.restaurantId,restaurantName:input.restaurantName,addressId:input.addressId,items:input.cartItems });
      return this.demoView(input.addressId);
    });
    checkMutation(value,"update_food_cart"); return value;
  }
  async flush(): Promise<void> {
    checkMutation(await this.client.invokeTool("flush_food_cart",{},() => { demoCarts.delete(this.client); return {}; }),"flush_food_cart");
  }
  async coupons(restaurantId: string, addressId: string): Promise<unknown> {
    return this.client.invokeTool("fetch_food_coupons",{restaurantId,addressId},() => {
      const view = this.demoView(addressId) as { data: { pricing?: { item_total: number } } };
      const subtotal = view.data.pricing?.item_total ?? 0;
      return {coupon_sections:[{title:"Demo offers",coupons:[
        {id:"DEMO50",title:"₹50 off",subtitle:"On item totals of ₹199 or more",applicable:subtotal>=199},
        {id:"DEMO10",title:"10% off, up to ₹100",subtitle:"On item totals of ₹399 or more",applicable:subtotal>=399},
      ]}]};
    });
  }
  async removeCoupon(addressId:string,cartId?:string):Promise<void> {
    if(this.client.isMockMode()){const cart=demoCarts.get(this.client);if(cart)delete cart.coupon;return;}
    const tools=await this.client.listTools();
    if(!tools.some(t=>t.name==="remove_food_coupon"))throw new Error("Swiggy does not advertise coupon removal for this connection. Remove it in Swiggy, then refresh this review.");
    checkMutation(await this.client.invokeTool("remove_food_coupon",{addressId,...(cartId?{cartId}:{})},()=>({})),"remove_food_coupon");
  }
  async applyCoupon(couponCode: string, addressId: string, cartId?: string): Promise<void> {
    const value = await this.client.invokeTool("apply_food_coupon",{couponCode,addressId,...(cartId ? {cartId} : {})},() => {
      const cart = demoCarts.get(this.client);
      if (!cart) throw new Error("Build a demo cart first.");
      cart.coupon = couponCode;
      return this.demoView(addressId);
    });
    checkMutation(value,"apply_food_coupon");
  }
}

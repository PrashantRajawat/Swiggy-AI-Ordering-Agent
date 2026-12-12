import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { SwiggyMcpClient } from "../src/mcp/client";
import { decodeToolResult } from "../src/mcp/client";
import { mockMenu } from "../src/mcp/menu";
import type { FoodCard } from "../src/chat/agent";
import type { ReviewDraft } from "../src/checkout/types";

test("cart review, customization and reconciliation",async t=>{
  const directory=mkdtempSync(path.join(tmpdir(),"crave-review-"));
  process.env.SQLITE_DB_PATH=path.join(directory,"review.db");
  const {ReviewService,ReviewError}=await import("../src/checkout/service");
  const {normalizeCart,normalizeDetails,normalizeCheckoutCoupons,checkMutation}=await import("../src/checkout/normalize");
  const {loadReview,publicReview}=await import("../src/checkout/store");
  const {db}=await import("../src/memory/sqlite");
  class Client extends SwiggyMcpClient {
    calls:string[]=[];payloads:Array<{name:string;input:Record<string,unknown>}>=[];detailsOverride?:unknown;nextCartRead?:unknown;failAfterWrite=false;failCoupons=false;
    override async invokeTool<T>(name:string,input:Record<string,unknown>,mock:()=>T|Promise<T>):Promise<T>{
      this.calls.push(name);this.payloads.push({name,input:structuredClone(input)});
      if(name==="fetch_food_coupons" && this.failCoupons) throw new Error("Coupon service temporarily unavailable");
      if(name==="get_food_cart" && this.nextCartRead!==undefined){const raw=this.nextCartRead;this.nextCartRead=undefined;return raw as T;}
      const value=await super.invokeTool(name,input,name==="search_menu" && this.detailsOverride ? (()=>this.detailsOverride as T) : mock);
      if(this.failAfterWrite && name==="update_food_cart"){this.failAfterWrite=false;throw new Error("Connection interrupted after cart write");}
      return value;
    }
  }
  const createClient=()=>new Client({useMock:true});
  const card=(restaurantId="pizza-palace",quantity=1):FoodCard=>{
    const item=mockMenu(restaurantId)[0];
    return {id:randomUUID(),restaurantId,addressId:"mock-home",restaurant:restaurantId,items:[{id:item.id,name:item.name,quantity,unitPrice:item.price,requiresCustomization:Boolean(item.requiresCustomization)}],subtotal:item.price,total:item.price,deliveryFee:0,savings:0,estimate:false,overBudget:false};
  };
  const update=(draft:ReviewDraft,quantity=draft.items[0].quantity)=>({version:draft.version,requestId:randomUUID(),items:draft.items.map(i=>({id:i.id,quantity,variants:i.format!=="none" ? {size:"regular"} : {},addons:{},reuseConfirmed:quantity>1}))});
  try{
    await t.test("opening a review never writes a cart and uses server item IDs",async()=>{
      const client=createClient(),service=new ReviewService(client);const draft=await service.create("owner",card(),"mock-home");
      assert.deepEqual(client.calls,["search_menu"]);assert.equal(draft.status,"draft");
      assert.equal(draft.items[0].variants[0].choices.length,2);
      assert.equal(loadReview("other",draft.id),undefined);
      const view=publicReview(draft);assert.equal("account" in view,false);assert.equal("owner" in view,false);
      await assert.rejects(service.create("owner",{...card(),restaurantId:undefined},"mock-home"),/older recommendation/);
    });
    await t.test("cart writes validate variants, quantities and immutable item IDs",async()=>{
      const client=createClient(),service=new ReviewService(client);const draft=await service.create("owner",card(),"mock-home");
      const missing=update(draft);missing.items[0].variants={};
      await assert.rejects(service.update(draft,missing),/Choose Size/);
      const unknown=update(draft);unknown.items[0].id="invented";
      await assert.rejects(service.update(draft,unknown),/does not belong/);
      const reuse=update(draft,2);reuse.items[0].reuseConfirmed=false;
      await assert.rejects(service.update(draft,reuse),/Confirm the same/);
      assert.equal(client.calls.includes("update_food_cart"),false);
    });
    await t.test("verified bills come from cart reads and variant-specific add-ons are available afterward",async()=>{
      const client=createClient(),service=new ReviewService(client);let draft=await service.create("owner",card(),"mock-home");
      const body=update(draft);draft=await service.update(draft,body);
      assert.equal(draft.status,"verified");assert.ok(draft.cart!.pricing!.total>draft.items[0].unitPrice);
      assert.equal(draft.items[0].addons[0].choices[0].id,"cheese");
      const at=client.calls.indexOf("update_food_cart");assert.equal(client.calls[at+1],"get_food_cart");
      const writes=client.calls.filter(n=>n==="update_food_cart").length;
      await service.update(draft,body);assert.equal(client.calls.filter(n=>n==="update_food_cart").length,writes);
      const addon=update(draft);addon.items[0].addons={extras:["cheese"]};
      const old=draft.cart!.pricing!.total;draft=await service.update(draft,addon);
      assert.ok(draft.cart!.pricing!.total>old);assert.equal(draft.status,"verified");
      const invalid=update(draft);invalid.items[0].addons={extras:["invented"]};
      await assert.rejects(service.update(draft,invalid),/allowed choices/);
      assert.equal(client.calls.some(n=>n.includes("order")),false);
    });
    await t.test("existing carts require confirmation tied to the observed contents and selection",async()=>{
      const client=createClient(),service=new ReviewService(client);let first=await service.create("owner",card(),"mock-home");
      first=await service.update(first,update(first));
      const draft=await service.create("owner",card("oven-story-lite"),"mock-home");const body=update(draft);
      const before=client.calls.filter(n=>n==="flush_food_cart").length;
      let token="";
      await assert.rejects(service.update(draft,body),error=>{
        assert.ok(error instanceof ReviewError);assert.equal(error.code,"REPLACE_CART");token=(error.detail as any).token;return true;
      });
      assert.equal(client.calls.filter(n=>n==="flush_food_cart").length,before);
      const result=await service.update(draft,{...body,replaceToken:token});
      assert.equal(result.status,"verified");assert.equal(result.cart!.restaurantId,"oven-story-lite");
    });
    await t.test("replacement confirmation expires when the existing cart changes",async()=>{
      const client=createClient(),service=new ReviewService(client);let first=await service.create("owner",card(),"mock-home");
      first=await service.update(first,update(first));
      const next=await service.create("owner",card("oven-story-lite"),"mock-home");const body=update(next);let token="";
      await assert.rejects(service.update(next,body),error=>{token=(error as any).detail.token;return true;});
      first=await service.update(first,update(first,2));
      const writes=client.calls.filter(n=>n==="flush_food_cart").length;
      await assert.rejects(service.update(next,{...body,replaceToken:token}),error=>{
        assert.equal((error as any).code,"REPLACE_CART");assert.notEqual((error as any).detail.token,token);return true;
      });
      assert.equal(client.calls.filter(n=>n==="flush_food_cart").length,writes);
    });
    await t.test("legacy variants keep their wire format and V2 dependencies are enforced",async()=>{
      const client=createClient(),service=new ReviewService(client);const source=card();const item=source.items[0];
      client.detailsOverride={items:[{menu_item_id:item.id,name:item.name,inStock:1,variations:[{id:"regular",groupId:"portion",name:"Regular",inStock:1}]}]};
      let draft=await service.create("owner",source,"mock-home");
      const body=update(draft);body.items[0].variants={portion:"regular"} as any;
      draft=await service.update(draft,body);
      const payload=(client.payloads.find(p=>p.name==="update_food_cart")!.input.cartItems as any[])[0];
      assert.deepEqual(payload.variants,[{group_id:"portion",variation_id:"regular"}]);assert.equal(payload.variantsV2,undefined);
      client.detailsOverride={items:[{menu_item_id:item.id,name:item.name,inStock:1,variantsV2:[
        {groupId:"size",name:"Size",variations:[{id:"regular",name:"Regular"},{id:"large",name:"Large"}]},
        {groupId:"crust",name:"Crust",variations:[{id:"thin",name:"Thin",dependsOn:{groupId:"size",variationId:"large"}}]},
      ]}]};
      draft=await service.create("owner",source,"mock-home");const invalid=update(draft);invalid.items[0].variants={size:"regular",crust:"thin"} as any;
      await assert.rejects(service.update(draft,invalid),/cannot be combined/);
    });
    await t.test("an uncertain write cannot be replayed before a read reconciles its result",async()=>{
      const client=createClient(),service=new ReviewService(client);let draft=await service.create("owner",card(),"mock-home");const body=update(draft);
      client.failAfterWrite=true;
      await assert.rejects(service.update(draft,body),/interrupted/);assert.equal(draft.status,"uncertain");
      await assert.rejects(service.update(draft,body),/Refresh the cart/);
      assert.equal(client.calls.filter(n=>n==="update_food_cart").length,1);
      draft=await service.refresh(draft);assert.equal(draft.status,"verified");
      await service.update(draft,body);assert.equal(client.calls.filter(n=>n==="update_food_cart").length,1);
    });
    await t.test("coupon savings require a positive discount on the refreshed bill",async()=>{
      const client=createClient(),service=new ReviewService(client);let draft=await service.create("owner",card(),"mock-home");draft=await service.update(draft,update(draft));
      const total=draft.cart!.pricing!.total;
      await assert.rejects(service.applyCoupon(draft,"INVENTED",draft.version,randomUUID()),/applicable coupon/);
      draft=await service.applyCoupon(draft,"DEMO50",draft.version,randomUUID());
      assert.equal(draft.cart!.pricing!.discount,50);assert.equal(draft.cart!.pricing!.coupon,"DEMO50");assert.equal(draft.cart!.pricing!.total,total-50);
      const raw={addressId:"home",data:{restaurant:{id:"r"},items:[],pricing:{item_total:200,delivery_charge:20,taxes_and_charges:10,to_pay:230},offers:{coupon_applied:"SUGGESTED",coupon_discount:0}}};
      assert.equal(normalizeCart(raw).pricing!.coupon,undefined);
    });
    await t.test("coupon failures preserve verified pricing and can be retried",async()=>{
      const client=createClient(),service=new ReviewService(client);let draft=await service.create("owner",card(),"mock-home");
      client.failCoupons=true;draft=await service.update(draft,update(draft));
      assert.equal(draft.status,"verified");assert.ok(draft.cart!.pricing);assert.equal(draft.couponState,"failed");
      assert.match(draft.couponError!,/temporarily unavailable/);
      client.failCoupons=false;draft=await service.refresh(draft);
      assert.equal(draft.couponState,"loaded");assert.ok(draft.coupons.length);assert.equal(draft.couponError,undefined);
    });
    await t.test("address mismatches show returned-cart coupons but block applying them",async()=>{
      const client=createClient(),service=new ReviewService(client);let draft=await service.create("owner",card(),"mock-home");
      draft=await service.update(draft,update(draft));
      const item=draft.items[0];
      client.nextCartRead={addressId:"another-address",data:{restaurant:{id:draft.restaurantId},items:[{
        menu_item_id:item.id,name:item.name,quantity:item.quantity,variants:Object.entries(item.selectedVariants).map(([group_id,variation_id])=>({group_id,variation_id})),
      }],pricing:{item_total:249,delivery_charge:25,taxes_and_charges:20,to_pay:294}}};
      draft=await service.refresh(draft);
      assert.equal(draft.status,"draft");assert.match(draft.warning!,/different delivery address/);
      assert.equal(draft.couponState,"loaded");assert.ok(draft.coupons.length);
      assert.equal(client.payloads.filter(p=>p.name==="fetch_food_coupons").at(-1)!.input.addressId,"another-address");
      await assert.rejects(service.applyCoupon(draft,"DEMO50",draft.version,randomUUID()),/verify this cart/);
      assert.equal(client.calls.includes("apply_food_coupon"),false);
    });
    await t.test("changed addresses, credentials and stale revisions invalidate reviews",async()=>{
      const client=createClient(),service=new ReviewService(client);const draft=await service.create("owner",card(),"mock-home");
      assert.throws(()=>service.assertAccount(draft,"another-address"),/address changed/);
      await assert.rejects(service.update(draft,{...update(draft),version:99}),/another tab/);
      await client.setAccessToken("different-account");assert.throws(()=>service.assertAccount(draft),/connection changed/);
    });
    await t.test("explicit null-data empty-cart envelopes unblock preflight without fabricating a bill",async()=>{
      const raw=decodeToolResult({structuredContent:{data:{statusCode:0,successful:true,data:null},addressId:"mock-home"}});
      const cart=normalizeCart(raw);
      assert.deepEqual(cart.items,[]);assert.equal(cart.pricing,undefined);assert.equal(cart.addressId,"mock-home");
      assert.deepEqual(normalizeCart({data:{item_count:0,items:null},addressId:"mock-home"}).items,[]);
      const client=createClient(),service=new ReviewService(client);const draft=await service.create("owner",card(),"mock-home");
      client.nextCartRead=raw;
      const result=await service.update(draft,update(draft));
      assert.equal(result.status,"verified");
      assert.equal(client.calls.filter(n=>n==="update_food_cart").length,1);
      assert.equal(client.calls.includes("flush_food_cart"),false);
    });
    await t.test("explicit empty service replies are allowed only for reads, not cart writes",async()=>{
      const empty={success:false,successful:false,statusCode:1,statusMessage:"Cart is empty",data:null};
      assert.throws(()=>decodeToolResult({structuredContent:empty}),/tool error/);
      const preserved=decodeToolResult({structuredContent:empty},{tool:"get_food_cart"});
      assert.deepEqual(normalizeCart(preserved).items,[]);
      assert.throws(()=>checkMutation(empty,"update_food_cart"),/update_food_cart.*service code 1/);
      const client=createClient(),service=new ReviewService(client);const draft=await service.create("owner",card(),"mock-home");
      client.nextCartRead={success:true,data:{addressId:"mock-home",data:empty}};
      const result=await service.update(draft,update(draft));assert.equal(result.status,"verified");
      assert.equal(client.calls.includes("flush_food_cart"),false);
    });
    await t.test("service rejections identify the operation and code without echoing account data",()=>{
      assert.throws(()=>normalizeCart({statusCode:7,successful:false,statusMessage:"Address private-address-id is not serviceable"}),error=>{
        assert.match((error as Error).message,/get_food_cart.*service code 7/);
        assert.match((error as Error).message,/delivery location/);
        assert.doesNotMatch((error as Error).message,/private-address-id/);return true;
      });
      for(const reply of [
        {statusCode:401,successful:false,statusMessage:"Cart is empty",data:null},
        {statusCode:1,successful:false,statusMessage:"Cart is empty",items:[{}]},
        {statusCode:1,successful:false,statusMessage:"Cart is empty",data:{unknown:"private"}},
        {statusCode:1,successful:false,statusMessage:"Cart is empty",pricing:{to_pay:100}},
        {statusCode:1,successful:false,statusMessage:"Cart is empty",error:{message:"Address rejected"}},
      ])assert.throws(()=>normalizeCart(reply));
      const nested=normalizeCart({success:true,data:{addressId:"nested-address",data:{items:[]}}});
      assert.equal(nested.addressId,"nested-address");
      assert.throws(()=>normalizeCart({addressId:"one",data:{addressId:"two",items:[]}}),/addressId conflicts/);
    });
    await t.test("optional null cart fields and numeric-string quantities are normalized",()=>{
      const result=normalizeCart({addressId:"home",data:{restaurant:{id:"r"},items:[{menu_item_id:"i",name:"Meal",quantity:"2",total:null,variants:null,addons:null,valid_addons:null}]}});
      assert.equal(result.items[0].quantity,2);assert.deepEqual(result.items[0].validAddons,[]);
      assert.equal(result.items[0].total,undefined);assert.equal(result.pricing,undefined);
    });
    await t.test("unknown, failed and contradictory cart responses block writes with safe field paths",async()=>{
      for(const raw of [{successful:true,statusCode:0}, {data:{statusCode:1,successful:false,data:null}}, {data:{item_count:1,items:[]}}, {data:{statusCode:0,successful:true,data:null,items:[{}]}}, {items:null}]) assert.throws(()=>normalizeCart(raw));
      assert.throws(()=>normalizeCart({items:[{menu_item_id:"private-id",name:"Private meal",quantity:1,valid_addons:{secret:"do-not-print"}}]}),error=>{
        assert.match((error as Error).message,/cart.items.0.valid_addons.*expected array, received object/);
        assert.doesNotMatch((error as Error).message,/private-id|Private meal|do-not-print/);return true;
      });
      assert.throws(()=>normalizeCart({items:[],pricing:{item_total:200}}),/cart.pricing.delivery_charge/);
      const client=createClient(),service=new ReviewService(client);const draft=await service.create("owner",card(),"mock-home");
      client.nextCartRead={addressId:"private-address",data:{unknown:true}};
      await assert.rejects(service.update(draft,update(draft)),/cart.items.*expected array, received undefined/);
      assert.equal(client.calls.includes("update_food_cart"),false);assert.equal(client.calls.includes("flush_food_cart"),false);
    });
    await t.test("missing cart fields never become an empty cart or a fabricated bill",()=>{
      assert.throws(()=>normalizeCart({message:"unexpected"}));
      assert.throws(()=>normalizeCart({items:[],pricing:{item_total:200}}));
      const coupons=normalizeCheckoutCoupons({coupon_sections:[{coupons:[{id:"CARD",title:"Credit card discount",applicable:true}]}]});
      assert.equal(coupons[0].eligible,false);
      const details=normalizeDetails({items:[{menu_item_id:"a",restaurant_id:"r",name:"Meal",inStock:1,hasVariants:true}]},{id:"a",name:"Meal",quantity:1,unitPrice:100},"r");
      assert.match(details.blocked!,/required variant/);
    });
  }finally{db.close();rmSync(directory,{recursive:true,force:true});}
});

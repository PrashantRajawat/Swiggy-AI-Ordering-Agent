import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import vm from "node:vm";

test("review UI opens without writing, confirms replacement, and displays a server bill",async()=>{
  class Element {
    hidden=false;disabled=false;open=false;value:any="";textContent="";className="";checked=false;
    children:Element[]=[];options:Element[]=[];style={};scrollHeight=0;
    handlers=new Map<string,Function>();
    classList={contains:()=>false,add(){},remove(){},toggle(){}};
    constructor(readonly tag="div"){}
    addEventListener(event:string,handler:Function){this.handlers.set(event,handler);}
    setAttribute(){}focus(){}remove(){}showModal(){this.open=true;}close(){this.open=false;}
    append(...children:Element[]){this.children.push(...children);this.options.push(...children.filter(c=>c.tag==="option"));}
    replaceChildren(){this.children=[];}
    querySelectorAll(){return [];}
  }
  const elements=new Map<string,Element>();const element=(id:string)=>{if(!elements.has(id))elements.set(id,new Element());return elements.get(id)!;};
  element("address").options.push(new Element("option"));
  const draft:any={id:"review",version:0,restaurant:"Test Pizza",addressLabel:"Home",items:[{id:"pizza",name:"Pizza",quantity:1,unitPrice:200,format:"variantsV2",variants:[{id:"size",name:"Size",min:1,max:1,choices:[{id:"regular",name:"Regular"}]}],addons:[],selectedVariants:{},selectedAddons:{},reuseConfirmed:false}],status:"draft",coupons:[]};
  let writes=0;let rejectReplacement=true;
  const calls:string[]=[];
  const context=vm.createContext({
    document:{getElementById:element,createElement:(tag:string)=>new Element(tag),createTextNode:(text:string)=>Object.assign(new Element(),{textContent:text})},
    window:{confirm:()=>true},crypto:{randomUUID},Intl,console,
    localStorage:{getItem(){return null;},setItem(){},removeItem(){}},
    fetch:async(url:string,options?:any)=>{
      calls.push(url);
      const response=(value:any,status=200)=>({ok:status<400,status,json:async()=>structuredClone(value)});
      if(url==="/api/mcp/status")return response({mode:"mock",authenticated:false});
      if(url==="/api/profile")return response({diet:"any",allergies:[],dislikes:[],addressId:"mock-home",addressLabel:"Home"});
      if(url==="/api/chats")return response([]);
      if(url==="/api/reviews")return response(draft,201);
      if(url==="/api/reviews/review/cart"){
        const body=JSON.parse(options.body);writes++;
        if(rejectReplacement)return response({error:"Replace existing cart?",code:"REPLACE_CART",detail:{token:"confirm-token",cart:{restaurant:"Old place",items:[{name:"Old meal",quantity:1}]}}},409);
        assert.equal(body.replaceToken,"confirm-token");assert.equal(body.items[0].variants.size,"regular");
        return response({...draft,version:1,status:"verified",cart:{checkedAt:Date.now(),demo:true,items:[],pricing:{subtotal:200,delivery:25,taxesAndCharges:30,total:255,discount:0}}});
      }
      throw new Error(`Unexpected URL ${url}`);
    },
  });
  vm.runInContext(readFileSync("public/app.js","utf8"),context);
  vm.runInContext(readFileSync("public/review.js","utf8"),context);
  await setImmediate();
  await vm.runInContext(`activeChat={id:'chat'};openReview('card')`,context);
  assert.equal(writes,0);assert.equal(element("order-review").open,true);
  assert.equal(element("review-title").textContent,"Test Pizza");
  await vm.runInContext(`reviewModel.items[0].selectedVariants={size:'regular'};runReviewAction('cart',{version:0,requestId:crypto.randomUUID(),items:[{id:'pizza',quantity:1,variants:{size:'regular'},addons:{},reuseConfirmed:false}]})`,context);
  assert.equal(element("replace-cart").open,true);assert.equal(writes,1);
  element("cancel-replace-cart").handlers.get("click")!();
  assert.equal(element("replace-cart").open,false);assert.equal(writes,1);
  await vm.runInContext(`runReviewAction('cart',{version:0,requestId:crypto.randomUUID(),items:[{id:'pizza',quantity:1,variants:{size:'regular'},addons:{},reuseConfirmed:false}]})`,context);
  rejectReplacement=false;
  element("confirm-replace-cart").handlers.get("click")!();
  await setImmediate();
  assert.equal(writes,3);assert.equal(element("replace-cart").open,false);
  const text=(e:Element):string=>[e.textContent,...e.children.map(text)].join(" ");
  assert.match(text(element("review-bill")),/Demo bill/);assert.match(text(element("review-bill")),/255/);
  assert.equal(calls.some(c=>c.includes('/api/order')),false);
  vm.runInContext(`reviewModel.cart.items=[{id:'pizza',name:'Pizza',quantity:1}];reviewModel.couponState='loaded';reviewModel.coupons=[];renderCoupons()`,context);
  assert.match(text(element("review-coupons")),/Coupons & offers/);
  assert.match(text(element("review-coupons")),/no coupons/);
  assert.match(text(element("review-coupons")),/Check coupons/);
  vm.runInContext(`reviewModel.couponState='failed';reviewModel.couponError='Temporarily unavailable';renderCoupons()`,context);
  assert.match(text(element("review-coupons")),/Retry loading coupons/);
  assert.match(text(element("review-coupons")),/Temporarily unavailable/);
  vm.runInContext(`reviewModel.couponState='loaded';reviewModel.coupons=[{code:'SAVE',title:'Offer',description:'Terms',eligible:true}];reviewModel.status='draft';renderCoupons()`,context);
  const buttons=(e:Element):Element[]=>[...(e.tag==='button' ? [e] : []),...e.children.flatMap(buttons)];
  assert.equal(buttons(element("review-coupons")).find(b=>b.textContent==='Apply coupon')!.disabled,true);
  vm.runInContext(`reviewModel.status='verified';renderCoupons()`,context);
  assert.equal(buttons(element("review-coupons")).find(b=>b.textContent==='Apply coupon')!.disabled,false);

});

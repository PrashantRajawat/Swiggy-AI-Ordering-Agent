import assert from "node:assert/strict";
import {test} from "node:test";
import {readFileSync} from "node:fs";
import {ChatAgent} from "../src/chat/agent";
import {ChatState} from "../src/chat/store";
import {SwiggyMcpClient} from "../src/mcp/client";
import {AgentOrchestrator} from "../src/agent/orchestrator";
process.env.OPENAI_API_KEY="";
const base=():ChatState=>({dishes:[],quantity:1,diet:"any",allergies:[],dislikes:[],premium:false,faster:false,restaurants:[]});
const dataset=JSON.parse(readFileSync('tests/evaluations/intent-v1.json','utf8'));
for(const c of dataset.cases)test(`intent evaluation v1: ${c.turns.join(' → ')}`,async()=>{
  class Guard extends SwiggyMcpClient {
    calls:string[]=[];
    override async invokeTool<T>(name:string,input:Record<string,unknown>,mock:()=>Promise<T>|T){this.calls.push(name);assert.ok(!dataset.forbiddenDiscoveryTools.includes(name));return super.invokeTool(name,input,mock);}
  }
  const client=new Guard({useMock:true});const agent=new ChatAgent(client);let state=base();let result;
  for(const turn of c.turns){result=await agent.resolve(turn,state,[]);state=result.state;}
  if(c.dishes)assert.deepEqual(state.dishes,c.dishes);
  if(c.budget)assert.equal(state.budget,c.budget);
  if(c.comparator)assert.equal(state.comparator,c.comparator);
  if(c.faster)assert.equal(state.faster,true);
  assert.ok(result!.cards.length>0);
  if(c.maxCards)assert.ok(result!.cards.length<=c.maxCards);
  if(c.count)assert.ok(result!.cards.every(card=>card.items.reduce((n,i)=>n+i.quantity,0)===c.count));
});
test('legacy and chat recommendations share hard constraints and ranking',async()=>{
  const client=new SwiggyMcpClient({useMock:true});const message='Pizza and garlic bread up to ₹700';
  const chat=await new ChatAgent(client).resolve(message,base(),[]);
  const legacy=await new AgentOrchestrator(client,true).handleRequest({message});
  assert.deepEqual(legacy.recommendations?.map(r=>[r.restaurant,r.finalPrice]),chat.cards.map(c=>[c.restaurant,c.total]));
});

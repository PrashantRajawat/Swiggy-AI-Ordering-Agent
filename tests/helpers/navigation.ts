import { request } from "node:http";

// Undici fetch overwrites Sec-Fetch-Mode with "cors". Use the HTTP client to
// reproduce the actual headers browsers send on a document navigation.
export function navigationRequest(url:string,options:{method?:string;headers?:Record<string,string>;body?:string;redirect?:"manual"}={}):Promise<Response>{
  return new Promise((resolve,reject)=>{
    const req=request(url,{method:options.method??"GET",headers:options.headers},res=>{
      const chunks:Buffer[]=[];
      res.on("data",chunk=>chunks.push(Buffer.from(chunk)));
      res.on("error",reject);
      res.on("end",()=>{
        const headers=new Headers();
        for(const [name,value] of Object.entries(res.headers))for(const entry of Array.isArray(value)?value:value===undefined?[]:[value])headers.append(name,entry);
        resolve(new Response(Buffer.concat(chunks),{status:res.statusCode??500,headers}));
      });
    });
    req.on("error",reject);req.end(options.body);
  });
}

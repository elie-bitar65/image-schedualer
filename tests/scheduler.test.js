// Dependency-free route integration test with an in-memory Supabase substitute.
const fs=require("fs"),vm=require("vm"),assert=require("node:assert/strict");
const routes=new Map(), tables={scheduler_clients:[],scheduler_profiles:[],scheduler_daily:[],scheduler_activity:[]};
let seq=0;
class Q {
 constructor(t){this.t=t;this.filters=[];this.mode="select";}
 select(){return this;} eq(k,v){this.filters.push(r=>r[k]===v);return this;} order(k,{ascending=true}={}){(this.sorts??=[]).push([k,ascending]);return this;} range(a,b){this.start=a;this.n=b-a+1;return this;} limit(n){this.n=n;return this;} maybeSingle(){this.single=true;return this;}
 delete(){this.mode="delete";return this;} insert(x){this.mode="insert";this.x=x;return this;} update(x){this.mode="update";this.x=x;return this;} upsert(x){this.mode="upsert";this.x=x;return this;}
 then(resolve,reject){try{const t=tables[this.t];let rows=t.filter(r=>this.filters.every(f=>f(r)));if(this.mode==="insert"){
 const k=this.t==="scheduler_clients"?"username":null;
 if((k&&t.some(r=>r[k]===this.x[k]))||(this.t==="scheduler_daily"&&t.some(r=>r.client_id===this.x.client_id&&r.profile_id===this.x.profile_id&&r.image_date===this.x.image_date&&r.image_time===this.x.image_time)))return resolve({error:{code:"23505"}});
 const r={id:require("crypto").randomUUID(),session_version:0,active:true,created_at:new Date().toISOString(),requested_at:new Date().toISOString(),...this.x};t.push(r);rows=[r];
 }else if(this.mode==="delete"){for(const r of rows)t.splice(t.indexOf(r),1);}else if(this.mode==="update"){
 if(this.t==="scheduler_daily"&&this.x.image_time&&rows.some(r=>t.some(b=>b!==r&&b.client_id===r.client_id&&b.profile_id===r.profile_id&&b.image_date===r.image_date&&b.image_time===this.x.image_time)))return resolve({error:{code:"23505"}});
 rows.forEach(r=>Object.assign(r,this.x));
 }else if(this.mode==="upsert"){const r=t.find(r=>r.client_id===this.x.client_id&&r.profile_id===this.x.profile_id&&r.image_date===this.x.image_date);if(r)Object.assign(r,this.x);else t.push(this.x);rows=[this.x];}
 if(this.sorts)rows.sort((a,b)=>{for(const [k,asc] of this.sorts){const d=String(a[k]).localeCompare(String(b[k]))*(asc?1:-1);if(d)return d;}return 0;}); return resolve({data:this.single?rows[0]||null:rows.slice(this.start||0,(this.start||0)+(this.n||rows.length)),error:null});}catch(e){reject(e);}}
}
function rpc(name,x){
 assert.equal(name,"scheduler_edit_slot");const p=tables.scheduler_profiles.find(r=>r.client_id===x.p_client&&r.id===x.p_profile);
 const rows=tables.scheduler_daily.filter(r=>r.client_id===x.p_client&&r.profile_id===x.p_profile&&r.image_time===x.p_old),count=rows.length;
 const fail=(code,message)=>({error:{code,message}});
 if(!p||!p.global_schedule.includes(x.p_old))return fail("23514","Schedule changed");
 if(x.p_action==="inspect")return {data:{count,schedule:p.global_schedule}};
 if(count!==x.p_expected)return fail("23514","Image count changed");
 if(x.p_action==="rename"&&p.global_schedule.includes(x.p_new))return fail("23514","Destination already scheduled");
 if(x.p_action==="move"&&!p.global_schedule.includes(x.p_new))return fail("23514","Destination not scheduled");
 if(x.p_action!=="delete"&&rows.some(a=>tables.scheduler_daily.some(b=>a.client_id===b.client_id&&a.profile_id===b.profile_id&&a.image_date===b.image_date&&b.image_time===x.p_new)))return fail("23505","Destination occupied");
 if(x.p_action==="delete"){if(p.global_schedule.length<=1)return fail("23514","Keep at least one scheduled time");for(const r of rows)tables.scheduler_daily.splice(tables.scheduler_daily.indexOf(r),1);}
 else for(const r of rows)r.image_time=x.p_new;
 p.global_schedule=p.global_schedule.filter(t=>t!==x.p_old);if(x.p_action==="rename")p.global_schedule.push(x.p_new);p.global_schedule.sort();
 return {data:{count,schedule:p.global_schedule}};
}
const express=()=>{const a={disable(){},set(){},use(){},listen(){}};for(const m of ["get","post","patch","delete"])a[m]=(p,...h)=>routes.set(m.toUpperCase()+" "+p,h);return a;};express.json=express.static=()=>()=>{};
const env={SUPABASE_URL:"fake",SUPABASE_SERVICE_ROLE_KEY:"fake",ADMIN_PASSWORD:"admin-password",SESSION_SECRET:"A".repeat(64)};
let testNow="2026-12-12T12:00:00Z";class TestDate extends Date{constructor(...args){super(...(args.length?args:[testNow]));}}
vm.runInNewContext(fs.readFileSync("server.js","utf8"),{require:n=>n==="express"?express:n==="@supabase/supabase-js"?{createClient:()=>({from:t=>new Q(t),rpc})}:require(n),process:{env,exit:()=>{throw Error("exit")}},Buffer,console,URL,__dirname:process.cwd(),Date:TestDate});
async function call(method,path,{cookie,body,headers={},query={},params={}}={}){
 let output={status:200};const req={body,query,params,ip:"test",get:k=>k==="cookie"?cookie:headers[k]};
 const handlers=routes.get(method+" "+path);assert(handlers,path);
 return new Promise((resolve,reject)=>{const res={status(n){output.status=n;return this;},json(v){output.body=v;resolve(output);},cookie(n,v){output.cookie=n+"="+v;},clearCookie(){}};
 let i=0;const next=e=>{if(e)return reject(e);try{handlers[i++](req,res,next);}catch(e){reject(e);}};next();});
}
(async()=>{
 const login=async(username,password)=>(await call("POST","/api/login",{body:{username,password}})).cookie;
 const admin=await login("admin","admin-password");assert(admin);
 for(const username of ["alpha","bravo"])assert.equal((await call("POST","/api/admin/clients",{cookie:admin,body:{username,name:username,password:"password123456"}})).status,201);
 const a=await login("alpha","password123456"),b=await login("bravo","password123456");
 const config={width:8,height:1,displayMode:"BW",packing:"horizontal",bitOrder:"MSB",image:"/w=="};
 const four={width:4,height:1,displayMode:"BWRY",packing:"horizontal",bitOrder:"MSB",image:"AA=="};
 const create=async(cookie,name,settings)=>(await call("POST","/api/client/profiles",{cookie,body:{name,settings}})).body.id;
 const p=await create(a,"BW",config),q=await create(a,"Four colors",four),other=await create(b,"BW",config);assert(p&&q&&other);
 const req=(method,path,cookie,profile,body,query={},params={})=>call(method,path,{cookie,body,query:{...query,profile},params});
 const date="2026-12-12";
 assert.equal((await req("PATCH","/api/client/schedule",a,p,{schedule:["09:00","12:00","18:00"]})).status,200);
 assert.equal((await req("PATCH","/api/client/schedule",a,q,{schedule:["16:00"]})).status,200);
 assert.equal((await req("POST","/api/save",a,p,{date,time:"09:00",config:{...config}})).status,201);
 assert.equal((await req("POST","/api/save",a,p,{date,time:"09:00",config:{...config}})).status,409);
 assert.equal((await req("POST","/api/save",a,q,{date,time:"16:00",config:{...four}})).status,201);
 assert.equal((await req("POST","/api/save",a,q,{date,time:"16:00",config:{...config}})).status,400);
 assert.equal((await req("GET","/api/client/config",b,p,null,{date,time:"16:00"})).status,404);
 assert.equal((await req("POST","/api/save",a,p,{date,time:"12:00",config:{...config,image:"AA=="}})).status,201);
 assert.equal((await req("POST","/api/save",a,p,{date,time:"11:00",config:{...config}})).status,400);
 assert.equal((await req("PATCH","/api/client/schedule",a,p,{schedule:["09:00"]})).status,409);
 assert.equal((await req("GET","/api/client/dates",a,p)).body.map(r=>r.image_time).join(","),"09:00,12:00");
 assert.equal((await req("POST","/api/save",a,p,{date,time:"12:00",config:{...config}})).status,409);
 assert.equal((await req("PATCH","/api/client/image",a,p,{date,time:"12:00",config:{...config,image:"AQ=="}})).status,200);
 assert.equal((await req("GET","/api/client/config",a,p,null,{date,time:"09:00"})).body.image,"/w==");
 assert.equal((await req("GET","/api/client/config",a,p,null,{date,time:"12:00"})).body.image,"AQ==");
 assert.equal((await req("POST","/api/save",a,p,{date,time:"18:00",config:{...config}})).status,201);
 assert.equal((await req("DELETE","/api/client/image",a,p,null,{date,time:"18:00"})).status,200);
 
 assert.equal((await req("PATCH","/api/client/schedule",a,q,{schedule:["16:00"]})).status,200);
 assert.equal((await req("GET","/api/client/schedule",a,q)).body.schedule[0],"16:00");
 const imageTime=(time,newTime)=>req("PATCH","/api/client/image-time",a,p,{date,time,newTime});
 const slot=(body,cookie=a,profile=p)=>req("POST","/api/client/schedule-slot",cookie,profile,body);
 assert.equal((await imageTime("09:00","12:00")).status,409);
 assert.equal((await imageTime("09:00","18:00")).status,200);
 assert.equal((await req("GET","/api/client/config",a,p,null,{date,time:"18:00"})).body.image,"/w==");
 assert.equal((await slot({time:"12:00",action:"inspect"})).body.count,1);
 assert.equal((await slot({time:"12:00",action:"inspect"},b,p)).status,404);
 assert.equal((await slot({time:"12:00",newTime:"18:00",action:"move",expectedCount:1})).status,409);
 assert.equal((await slot({time:"12:00",newTime:"13:00",action:"rename",expectedCount:1})).status,200);
 assert.equal((await req("GET","/api/client/config",a,p,null,{date,time:"13:00"})).body.image,"AQ==");
 assert.equal((await slot({time:"13:00",newTime:"09:00",action:"move",expectedCount:1})).status,200);
 assert.equal((await slot({time:"18:00",action:"delete",expectedCount:1})).status,400);
 assert.equal((await slot({time:"18:00",action:"delete",expectedCount:0,confirmDelete:true})).status,409);
 assert.equal((await slot({time:"18:00",action:"delete",expectedCount:1,confirmDelete:true})).status,200);
 assert.equal((await slot({time:"09:00",action:"delete",expectedCount:1,confirmDelete:true})).status,409);

 const bw={width:184,height:88,displayMode:"BW",packing:"horizontal",bitOrder:"MSB",image:Buffer.alloc(2024,255).toString("base64")};
 const nrf=await create(a,"Gateway",bw), nrfOther=await create(b,"Other Gateway",bw);
 const get=(id,timezone="Asia/Beirut")=>call("GET","/api/config",{query:{profile:id},headers:{timezone}});
 const toggle=(cookie,id,enabled)=>req("PATCH","/api/client/public-feed",cookie,id,{enabled});
 assert.equal((await get(undefined)).status,400);
 assert.equal((await get("not-a-uuid")).status,400);
 assert.equal((await get(nrf)).status,404);
 assert.equal((await toggle(b,nrf,true)).status,404);
 assert.equal((await toggle(a,q,true)).status,400);
 assert.equal((await toggle(a,nrf,true)).status,200);
 assert.equal((await get(nrf)).status,404);
 assert.equal((await req("PATCH","/api/client/schedule",a,nrf,{schedule:["18:00","08:00","11:00"]})).status,200);
 assert.equal((await req("POST","/api/save",a,nrf,{date,time:"08:00",config:{...bw}})).status,201);
 const second={...bw,image:Buffer.alloc(2024,0).toString("base64")};
 assert.equal((await req("POST","/api/save",a,nrf,{date,time:"11:00",config:second})).status,201);
 testNow="2026-12-12T10:00:00Z";
 const served=await get(nrf);
 assert.equal(served.status,200);
 assert.equal(served.body.dateNow,date);assert.equal(served.body.timeNow,"12:00:00");
 assert.equal(served.body.schedule.join(","),"08:00,11:00,18:00");
 assert.equal(served.body.rawByteLength,2024);
 assert.equal(Buffer.from(served.body.imageBase64,"base64").length,2024);
 assert.equal(served.body.imageBase64,second.image);
 assert.equal(served.body.imageTime,"11:00");
 testNow="2026-12-12T03:00:00Z";assert.equal((await get(nrf)).body.imageTime,"08:00");
 testNow="2026-12-12T20:00:00Z";assert.equal((await get(nrf)).body.imageTime,"11:00");
 testNow="2027-01-12T10:00:00Z";assert.equal((await get(nrf)).body.imageDate,date);
 assert.equal((await get(nrfOther)).status,404);
 assert.equal((await req("GET","/api/client/activity",b,nrf)).status,404);
 assert((await req("GET","/api/client/activity",a,nrf)).body.every(x=>x.device_id==="anonymous"));
 assert.equal((await get(nrf,"invalid/timezone")).status,400);
 assert.equal((await toggle(a,nrf,false)).status,200);assert.equal((await get(nrf)).status,404);
 assert.equal((await toggle(a,nrf,true)).status,200);
 const clientId=tables.scheduler_clients.find(c=>c.username==="alpha").id;
 assert.equal((await call("PATCH","/api/admin/clients/:id",{cookie:admin,params:{id:clientId},body:{active:false}})).status,200);
 assert.equal((await get(nrf)).status,404);
 assert.equal((await call("GET","/api/client/config",{query:{profile:nrf,date,time:"08:00"}})).status,401);
 assert(!routes.has("POST /api/client/provision"));
 assert(!routes.has("POST /api/client/devices"));
 console.log("Passed: unchanged gateway response format, 2024 bytes, timezone, sorted full schedule, exact date, time selection, day fallback, public opt-in, tenant isolation, disabled client, anonymous requests and image/schedule CRUD");
})().catch(e=>{console.error(e);process.exitCode=1;});

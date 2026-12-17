const express = require("express");
const path = require("path");
const crypto = require("crypto");
const { promisify } = require("util");
const { createClient } = require("@supabase/supabase-js");
const scrypt = promisify(crypto.scrypt);
const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, ADMIN_PASSWORD, SESSION_SECRET } = process.env;
const ADMIN_USERNAME = (process.env.ADMIN_USERNAME || "admin").toLowerCase();
if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !ADMIN_PASSWORD || !SESSION_SECRET || SESSION_SECRET.length < 32) {
  console.error("Required: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, ADMIN_PASSWORD, SESSION_SECRET (32+ characters)");
  process.exit(1);
}
const db = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {auth:{persistSession:false}});
function equal(a,b) {
  const x=Buffer.from(String(a)), y=Buffer.from(String(b));
  return x.length===y.length && crypto.timingSafeEqual(x,y);
}
const hashText = t => crypto.createHash("sha256").update(t).digest("hex");
async function passwordHash(password) {
  const salt=crypto.randomBytes(16).toString("hex");
  return salt+":"+ (await scrypt(password,salt,64)).toString("hex");
}
async function passwordOK(password,stored) {
  const [salt,hash]=stored.split(":");
  return equal((await scrypt(password,salt,64)).toString("hex"),hash);
}
const app=express();
app.disable("x-powered-by");
app.set("trust proxy",1);
app.use(express.json({limit:"25mb"}));
app.use("/api", (req,res,next)=>{
  res.set("Cache-Control","no-store");
  if(!["GET","HEAD","OPTIONS"].includes(req.method) && req.get("origin")){
    try { if(new URL(req.get("origin")).host !== req.get("host")) return res.status(403).json({error:"Invalid origin"}); }
    catch {return res.status(403).json({error:"Invalid origin"});}
  }
  next();
});
const route=fn=>(req,res,next)=>Promise.resolve(fn(req,res,next)).catch(next);
async function result(q) { const {data,error}=await q; if(error) throw error; return data; }
function fail(res,status,error){return res.status(status).json({error});}
const cookieName="scheduler_session";
const cookieOptions={httpOnly:true,sameSite:"strict",secure:process.env.NODE_ENV==="production"||!!process.env.RENDER,path:"/",maxAge:8*3600000};
function sign(body){return crypto.createHmac("sha256",SESSION_SECRET).update(body).digest("base64url");}
function session(req){
  const raw=(req.get("cookie")||"").split(";").map(x=>x.trim()).find(x=>x.startsWith(cookieName+"="));
  if(!raw)return null;
  const [body,sig]=raw.slice(cookieName.length+1).split(".");
  if(!body||!sig||!equal(sign(body),sig))return null;
  try{const s=JSON.parse(Buffer.from(body,"base64url"));return s.exp>Date.now()?s:null;}catch{return null;}
}
function setSession(res,s){
  const body=Buffer.from(JSON.stringify({...s,exp:Date.now()+8*3600000})).toString("base64url");
  res.cookie(cookieName,body+"."+sign(body),cookieOptions);
}
const requireRole=role=>route(async(req,res,next)=>{
  const s=session(req);
  if(!s||s.role!==role)return fail(res,401,"Sign in required");
  if(role==="client"){
    const c=await result(db.from("scheduler_clients").select("id,username,name,active,session_version").eq("id",s.id).maybeSingle());
    if(!c||!c.active||c.session_version!==s.version)return fail(res,401,"Session expired");
    req.client=c;
  }
  req.session=s; next();
});
const admin=requireRole("admin"), client=requireRole("client");
const loginAttempts=new Map();
app.post("/api/login",route(async(req,res)=>{
  const username=String(req.body?.username||"").trim().toLowerCase(), password=req.body?.password;
  if(typeof password!=="string"||password.length>256||username.length>64)return fail(res,400,"Invalid credentials");
  const key=req.ip;
  const now=Date.now();
  for(const [k,v] of loginAttempts)if(v.until<now)loginAttempts.delete(k);
  const lim=loginAttempts.get(key)||{count:0,until:now+15*60000};
  if(lim.count>=10)return fail(res,429,"Too many attempts; retry later");
  lim.count++;loginAttempts.set(key,lim);
  if(username===ADMIN_USERNAME&&equal(hashText(password),hashText(ADMIN_PASSWORD))){
    setSession(res,{role:"admin"});loginAttempts.delete(key);return res.json({role:"admin"});
  }
  const c=await result(db.from("scheduler_clients").select("*").eq("username",username).maybeSingle());
  const valid=await passwordOK(password,c?.password_hash||"00000000000000000000000000000000:"+"0".repeat(128));
  if(!c||!c.active||!valid)return fail(res,401,"Invalid username or password");
  setSession(res,{role:"client",id:c.id,version:c.session_version});loginAttempts.delete(key);res.json({role:"client"});
}));
app.post("/api/logout",(req,res)=>{res.clearCookie(cookieName,{...cookieOptions,maxAge:undefined});res.json({ok:true});});
app.get("/api/me",route(async(req,res)=>{
  const s=session(req);if(!s)return fail(res,401,"Sign in required");
  if(s.role==="admin")return res.json({role:"admin",name:"Administrator"});
  const c=await result(db.from("scheduler_clients").select("id,name,username,active,session_version").eq("id",s.id).maybeSingle());
  if(!c||!c.active||c.session_version!==s.version)return fail(res,401,"Session expired");
  res.json({role:"client",name:c.name,username:c.username});
}));
const userPattern=/^[a-z0-9._-]{3,64}$/;
const validPassword=p=>typeof p==="string"&&p.length>=12&&p.length<=256;
app.get("/api/admin/clients",admin,route(async(req,res)=>{
  res.json(await result(db.from("scheduler_clients").select("id,username,name,active,created_at").order("created_at",{ascending:false})));
}));
app.post("/api/admin/clients",admin,route(async(req,res)=>{
  const username=String(req.body?.username||"").trim().toLowerCase(), name=String(req.body?.name||"").trim(),password=req.body?.password;
  if(!userPattern.test(username)||username===ADMIN_USERNAME||!name||name.length>120||!validPassword(password))return fail(res,400,"Enter a valid username, name and password (12+ characters)");
  const {error}=await db.from("scheduler_clients").insert({username,name,password_hash:await passwordHash(password)});
  if(error?.code==="23505")return fail(res,409,"Username already exists");if(error)throw error;
  res.status(201).json({ok:true});
}));
app.patch("/api/admin/clients/:id",admin,route(async(req,res)=>{
  const {active,password}=req.body||{};
  const c=await result(db.from("scheduler_clients").select("session_version").eq("id",req.params.id).maybeSingle());
  if(!c)return fail(res,404,"Client not found");
  const changes={session_version:c.session_version+1};
  if(typeof active==="boolean")changes.active=active;
  if(password!==undefined){if(!validPassword(password))return fail(res,400,"Password must have 12+ characters");changes.password_hash=await passwordHash(password);}
  if(Object.keys(changes).length===1)return fail(res,400,"No changes");
  await result(db.from("scheduler_clients").update(changes).eq("id",req.params.id)); res.json({ok:true});
}));
function dateTime(timeZone="Asia/Beirut",now=new Date()){
  const parts=new Intl.DateTimeFormat("en-GB",{timeZone,year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",second:"2-digit",hourCycle:"h23"}).formatToParts(now);
  const p=Object.fromEntries(parts.map(x=>[x.type,x.value]));return {dateNow:p.year+"-"+p.month+"-"+p.day,timeNow:p.hour+":"+p.minute+":"+p.second};
}
function validDate(d){if(typeof d!=="string"||!/^\d{4}-\d{2}-\d{2}$/.test(d))return false; const x=new Date(d+"T00:00:00Z");return !isNaN(x)&&x.toISOString().slice(0,10)===d;}
function validConfig(c){
  if(!c||!Number.isInteger(c.width)||!Number.isInteger(c.height)||c.width<1||c.height<1||c.width*c.height>4000000)return false;
  if(!["BW","BWR","BWY","BWRY","7COLOR"].includes(c.displayMode)||!["MSB","LSB"].includes(c.bitOrder)||!["horizontal","vertical"].includes(c.packing))return false;
  const pixels=c.width*c.height;
  const good=(s,n)=>typeof s==="string"&&s.length===4*Math.ceil(n/3)&&Buffer.from(s,"base64").length===n&&Buffer.from(s,"base64").toString("base64")===s;
  if(c.displayMode==="BWRY")return c.width%4===0&&c.bitOrder==="MSB"&&c.packing==="horizontal"&&good(c.image,pixels/4);
  if(c.displayMode==="7COLOR")return good(c.image,Math.ceil(pixels/2));
  if(c.displayMode==="BW")return good(c.image,Math.ceil(pixels/8));
  return good(c.blackPlane,Math.ceil(pixels/8))&&good(c.accentPlane,Math.ceil(pixels/8));
}
const profileFields=["width","height","displayMode","bitOrder","packing","rotation","flipHorizontal","flipVertical","threshold","dithering","invert","accentSensitivity","planeOrder"];
const hardwareFields=["width","height","displayMode","bitOrder","packing","planeOrder"];
function cleanSettings(c){
 if(!c||!Number.isInteger(c.width)||!Number.isInteger(c.height)||c.width<1||c.height<1||c.width*c.height>4000000)return null;
 if(!["BW","BWR","BWY","BWRY","7COLOR"].includes(c.displayMode)||!["MSB","LSB"].includes(c.bitOrder)||!["horizontal","vertical"].includes(c.packing))return null;
 if(c.displayMode==="BWRY"&&(c.width%4||c.bitOrder!=="MSB"||c.packing!=="horizontal"))return null;
 const defaults={rotation:0,flipHorizontal:false,flipVertical:false,threshold:128,dithering:"none",invert:false,accentSensitivity:90,planeOrder:"black-accent"};
 const out={...defaults};for(const k of profileFields)if(c[k]!==undefined)out[k]=c[k];
 if(![0,90,180,270].includes(Number(out.rotation))||!["none","lab","floyd","stucki","jjn","ordered"].includes(out.dithering)||!["black-accent","accent-black"].includes(out.planeOrder))return null;
 if(!["flipHorizontal","flipVertical","invert"].every(k=>typeof out[k]==="boolean")||!["threshold","accentSensitivity"].every(k=>Number.isFinite(out[k])&&out[k]>=0&&out[k]<=255))return null;
 out.rotation=Number(out.rotation);return out;
}
const profile=route(async(req,res,next)=>{
 const id=req.query.profile;if(!id)return fail(res,400,"Select a display profile");
 const p=await result(db.from("scheduler_profiles").select("*").eq("client_id",req.client.id).eq("id",id).maybeSingle());
 if(!p)return fail(res,404,"Display profile not found");req.profile=p;next();
});
app.get("/api/client/profiles",client,route(async(req,res)=>{
 const rows=await result(db.from("scheduler_profiles").select("*").eq("client_id",req.client.id).order("name"));res.json(rows.map(p=>({...p,settings:cleanSettings(p.settings)||p.settings})));
}));
app.post("/api/client/profiles",client,route(async(req,res)=>{
 const name=String(req.body?.name||"").trim(),settings=cleanSettings(req.body?.settings);
 if(!name||name.length>120||!settings)return fail(res,400,"Invalid profile name or settings");
 const {data,error}=await db.from("scheduler_profiles").insert({client_id:req.client.id,name,settings,global_schedule:[]}).select("*").maybeSingle();
 if(error?.code==="23505")return fail(res,409,"Profile name already exists");if(error)throw error;res.status(201).json(data);
}));
async function profileUsage(req){
 const rows=await result(db.from("scheduler_daily").select("image_date").eq("client_id",req.client.id).eq("profile_id",req.profile.id).limit(1));
 return {hasImages:rows.length>0,publicFeed:!!req.profile.public_feed};
}
app.get("/api/client/profile-usage",client,profile,route(async(req,res)=>{
 res.json(await profileUsage(req));
}));
app.patch("/api/client/profiles",client,profile,route(async(req,res)=>{
 const settings=cleanSettings(req.body?.settings),name=String(req.body?.name||req.profile.name).trim();
 if(!settings||!name||name.length>120)return fail(res,400,"Invalid settings");
 const old=cleanSettings(req.profile.settings);
 if(!old)return fail(res,409,"Current profile settings are invalid");
 const {error}=await db.from("scheduler_profiles").update({name,settings}).eq("client_id",req.client.id).eq("id",req.profile.id);
 if(error?.code==="23505")return fail(res,409,"Profile name already exists");
 if(error?.code==="23514")return fail(res,409,"Delete saved images and disable public retrieval before changing the display format.");
 if(error)throw error;res.json({ok:true});
}));
app.delete("/api/client/profiles",client,profile,route(async(req,res)=>{
 if(req.body?.confirmDelete!==true)return fail(res,400,"Confirm profile deletion");
 const {error}=await db.rpc("scheduler_delete_empty_profile",{p_client:req.client.id,p_profile:req.profile.id});
 if(error?.code==="23514"||error?.code==="23503")return fail(res,409,"Delete saved images and disable public retrieval before deleting the profile.");
 if(error)throw error;res.json({ok:true});
}));
function sameFormat(c,p){const a=cleanSettings(c),b=cleanSettings(p.settings);return a&&b&&profileFields.every(k=>a[k]===b[k]);}

const validSlot=t=>typeof t==="string"&&/^([01]\d|2[0-3]):[0-5]\d$/.test(t);
const slotAllowed=(p,t)=>validSlot(t)&&(p.global_schedule||[]).includes(t);
app.get("/api/client/dates",client,profile,route(async(req,res)=>{
  const rows=[], size=100;
  for(let offset=0;;offset+=size){
    const page=await result(db.from("scheduler_daily").select("image_date,image_time,updated_at,width:config->width,height:config->height,displayMode:config->>displayMode").eq("client_id",req.client.id).eq("profile_id",req.profile.id).order("image_date",{ascending:false}).order("image_time",{ascending:true}).range(offset,offset+size-1));
    rows.push(...page);if(page.length<size)break;
  }
  res.json(rows);
}));
app.get("/api/client/config",client,profile,route(async(req,res)=>{
  if(!validDate(req.query.date)||!validSlot(req.query.time))return fail(res,400,"Invalid date or time");
  const row=await result(db.from("scheduler_daily").select("config,updated_at").eq("client_id",req.client.id).eq("profile_id",req.profile.id).eq("image_date",req.query.date).eq("image_time",req.query.time).maybeSingle());
  res.json(row?{...row.config,schedule:undefined,updatedAt:row.updated_at}:{});
}));
app.get("/api/client/schedule",client,profile,route(async(req,res)=>{
  res.json({schedule:req.profile.global_schedule||[]});
}));
app.post("/api/save",client,profile,route(async(req,res)=>{
  const {date,time,config}=req.body||{};
  if(!slotAllowed(req.profile,time))return fail(res,400,"Choose a time from the saved global schedule");
  if(!validDate(date)||!validConfig(config)||!sameFormat(config,req.profile))return fail(res,400,"Invalid date or image format");
  delete config.schedule;
  const {error}=await db.from("scheduler_daily").insert({client_id:req.client.id,profile_id:req.profile.id,image_date:date,image_time:time,config,updated_at:new Date().toISOString()});
  if(error?.code==="23505")return fail(res,409,"An image already exists for this date and time. Use Change image.");
  if(error?.code==="23514")return fail(res,409,"Schedule changed; refresh and choose an available time");
  if(error)throw error;
  res.status(201).json({ok:true});
}));
app.patch("/api/client/image",client,profile,route(async(req,res)=>{
  const {date,time,config}=req.body||{};
  if(!slotAllowed(req.profile,time))return fail(res,400,"Choose a time from the saved global schedule");
  if(!validDate(date)||!validConfig(config)||!sameFormat(config,req.profile))return fail(res,400,"Invalid date or image format");
  delete config.schedule;
  const row=await result(db.from("scheduler_daily").update({config,updated_at:new Date().toISOString()}).eq("client_id",req.client.id).eq("profile_id",req.profile.id).eq("image_date",date).eq("image_time",time).select("image_date").maybeSingle());
  if(!row)return fail(res,404,"Image not found");
  res.json({ok:true});
}));
app.patch("/api/client/image-time",client,profile,route(async(req,res)=>{
  const {date,time,newTime}=req.body||{};
  if(!validDate(date)||!slotAllowed(req.profile,time)||!slotAllowed(req.profile,newTime)||time===newTime)return fail(res,400,"Choose a different saved schedule time");
  const {data,error}=await db.from("scheduler_daily").update({image_time:newTime,updated_at:new Date().toISOString()}).eq("client_id",req.client.id).eq("profile_id",req.profile.id).eq("image_date",date).eq("image_time",time).select("image_date").maybeSingle();
  if(error?.code==="23505")return fail(res,409,"An image already occupies that date and time");
  if(error?.code==="23514")return fail(res,409,"Schedule changed; refresh and try again");
  if(error)throw error;if(!data)return fail(res,404,"Image not found");res.json({ok:true});
}));
app.post("/api/client/schedule-slot",client,profile,route(async(req,res)=>{
  const {time,newTime,action,expectedCount}=req.body||{};
  if(!slotAllowed(req.profile,time)||!["inspect","rename","move","delete"].includes(action))return fail(res,400,"Invalid schedule action");
  if(["rename","move"].includes(action)&&(!validSlot(newTime)||newTime===time))return fail(res,400,"Invalid destination time");
  if(action!=="inspect"&&(!Number.isSafeInteger(expectedCount)||expectedCount<0))return fail(res,400,"Confirm the image count first");
  if(action==="delete"&&req.body.confirmDelete!==true)return fail(res,400,"Explicit deletion confirmation required");
  const {data,error}=await db.rpc("scheduler_edit_slot",{p_client:req.client.id,p_profile:req.profile.id,p_old:time,p_new:newTime||null,p_action:action,p_expected:expectedCount??null});
  if(["23505","23514"].includes(error?.code))return fail(res,409,error.message);
  if(error)throw error;res.json(data);
}));
app.delete("/api/client/image",client,profile,route(async(req,res)=>{
  const date=req.query.date,time=req.query.time;
  if(!validDate(date)||!validSlot(time))return fail(res,400,"Invalid date or time");
  const row=await result(db.from("scheduler_daily").delete().eq("client_id",req.client.id).eq("profile_id",req.profile.id).eq("image_date",date).eq("image_time",time).select("image_date").maybeSingle());
  if(!row)return fail(res,404,"Image not found");
  res.json({ok:true});
}));
app.patch("/api/client/schedule",client,profile,route(async(req,res)=>{
  const {schedule}=req.body||{};
  if(!Array.isArray(schedule)||!schedule.length||schedule.length>500||schedule.some(t=>typeof t!=="string"||!/^([01]\d|2[0-3]):[0-5]\d$/.test(t)))return fail(res,400,"Invalid schedule (1–500 times required)");
  const times=[...new Set(schedule)].sort();
  const removed=(req.profile.global_schedule||[]).filter(t=>!times.includes(t));
  for(const t of removed){const rows=await result(db.from("scheduler_daily").select("image_time").eq("client_id",req.client.id).eq("profile_id",req.profile.id).eq("image_time",t).limit(1));if(rows.length)return fail(res,409,"Time "+t+" has assigned images. Remove those images before removing this time.");}
  const {error}=await db.from("scheduler_profiles").update({global_schedule:times}).eq("client_id",req.client.id).eq("id",req.profile.id);
  if(error?.code==="23514")return fail(res,409,"A removed time has assigned images");if(error)throw error;
  res.json({ok:true,schedule:times});
}));
app.get("/api/client/activity",client,profile,route(async(req,res)=>{
  res.json(await result(db.from("scheduler_activity").select("device_id,requested_at,image_date,image_time,status,http_status").eq("client_id",req.client.id).eq("profile_id",req.profile.id).order("requested_at",{ascending:false}).limit(1000)));
}));
function responseFor(c,updatedAt,dt){
  const response={width:c.width,height:c.height,displayMode:c.displayMode,bitOrder:c.bitOrder,packing:c.packing,rotation:c.rotation,threshold:c.threshold,dithering:c.dithering,invert:c.invert,schedule:c.schedule||[],...dt,updatedAt};
  if(c.image){response.imageBase64=c.image;response.rawByteLength=Buffer.from(c.image,"base64").length;}
  for(const k of ["blackPlane","accentPlane"])if(c[k]){response[k+"Base64"]=c[k];response[k+"RawByteLength"]=Buffer.from(c[k],"base64").length;}
  if(c.blackPlane||c.accentPlane){response.accentColor=c.accentColor||null;response.totalRawByteLength=(response.blackPlaneRawByteLength||0)+(response.accentPlaneRawByteLength||0);}
  return response;
}
// Public read-only gateway feed, explicitly enabled by the owning client.
const uuidPattern=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const gatewayFormat=p=>p?.settings?.width===184&&p?.settings?.height===88&&p?.settings?.displayMode==="BW";
app.patch("/api/client/public-feed",client,profile,route(async(req,res)=>{
  const enabled=req.body?.enabled;
  if(typeof enabled!=="boolean")return fail(res,400,"Choose whether to enable public retrieval");
  if(enabled&&!gatewayFormat(req.profile))return fail(res,400,"The current gateway requires a 184 × 88 BW profile");
  await result(db.from("scheduler_profiles").update({public_feed:enabled}).eq("client_id",req.client.id).eq("id",req.profile.id));
  res.json({ok:true,enabled});
}));
app.get("/api/config",route(async(req,res)=>{
  const id=req.query.profile;
  if(typeof id!=="string"||!uuidPattern.test(id))return fail(res,400,"Valid display profile required");
  const p=await result(db.from("scheduler_profiles").select("*").eq("id",id).maybeSingle());
  if(!p||p.public_feed!==true||!gatewayFormat(p))return fail(res,404,"Public gateway feed unavailable");
  const c=await result(db.from("scheduler_clients").select("active").eq("id",p.client_id).maybeSingle());
  if(!c?.active)return fail(res,404,"Public gateway feed unavailable");
  const dt=(()=>{try{return dateTime(req.get("timezone")||"Asia/Beirut");}catch{return null;}})();
  // Log requests, not device identities; logging failure must not block retrieval.
  const log=async(status,http_status,image_date=dt?.dateNow||null,image_time=null)=>{
    try{await result(db.from("scheduler_activity").insert({client_id:p.client_id,device_id:"anonymous",profile_id:p.id,image_date,image_time,status,http_status}));}
    catch(e){console.error("Activity log error",e.code||e.name);}
  };
  if(!dt){await log("invalid_timezone",400);return fail(res,400,"Invalid timezone");}
  if(!p.global_schedule?.length){await log("no_schedule",404);return fail(res,404,"No global schedule configured");}
  const slotRows=date=>result(db.from("scheduler_daily").select("image_time").eq("client_id",p.client_id).eq("profile_id",p.id).eq("image_date",date).order("image_time",{ascending:true}).limit(500));
  let imageDate=dt.dateNow, slots=await slotRows(imageDate);
  if(!slots.length){
    const day=dt.dateNow.slice(-2), pageSize=100;let future=null,past=null;
    for(let offset=0;!past;offset+=pageSize){
      const rows=await result(db.from("scheduler_daily").select("image_date,image_time").eq("client_id",p.client_id).eq("profile_id",p.id).order("image_date",{ascending:false}).order("image_time",{ascending:true}).range(offset,offset+pageSize-1));
      for(const row of rows){const date=row.image_date;if(date.slice(-2)!==day)continue;if(date<=dt.dateNow){past=date;break;}future=date;}
      if(rows.length<pageSize)break;
    }
    imageDate=past||future;if(imageDate)slots=await slotRows(imageDate);
  }
  const available=slots.map(x=>x.image_time).filter(t=>p.global_schedule.includes(t)).sort();
  if(!available.length){await log("no_image",404);return fail(res,404,"No image scheduled for this day");}
  const now=dt.timeNow.slice(0,5),imageTime=available.filter(t=>t<=now).at(-1)||available[0];
  const r=await result(db.from("scheduler_daily").select("config,updated_at").eq("client_id",p.client_id).eq("profile_id",p.id).eq("image_date",imageDate).eq("image_time",imageTime).maybeSingle());
  if(!r){await log("no_image",404);return fail(res,404,"No image scheduled for this day");}
  if(!validConfig(r.config)||hardwareFields.some(k=>(r.config[k]??(k==="planeOrder"?"black-accent":undefined))!==(p.settings[k]??(k==="planeOrder"?"black-accent":undefined)))){await log("format_mismatch",404,imageDate,imageTime);return fail(res,404,"Saved image format does not match profile");}
  await log("served",200,imageDate,imageTime);
  res.json({...responseFor({...r.config,schedule:p.global_schedule||[]},r.updated_at,dt),imageDate,imageTime});
}));
app.get("/api/debug",client,profile,route(async(req,res)=>{
  if(!validDate(req.query.date)||!validSlot(req.query.time))return fail(res,400,"Invalid date or time");
  const r=await result(db.from("scheduler_daily").select("config,updated_at").eq("client_id",req.client.id).eq("profile_id",req.profile.id).eq("image_date",req.query.date).eq("image_time",req.query.time).maybeSingle());
  if(!r)return fail(res,404,"No image");res.json(responseFor({...r.config,schedule:req.profile.global_schedule||[]},r.updated_at,dateTime()));
}));
app.use(express.static(path.join(__dirname,"public")));
app.use((err,req,res,next)=>{console.error("API error",err.code||err.name);if(!res.headersSent)fail(res,err.status===413?413:500,err.status===413?"Request too large":"Request failed");});
app.listen(process.env.PORT||3000,()=>console.log("Scheduler ready"));

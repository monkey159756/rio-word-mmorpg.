import express from 'express';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from 'socket.io';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import pg from 'pg';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { randomUUID } from 'node:crypto';

const __dirname=path.dirname(fileURLToPath(import.meta.url));
const app=express(); const server=http.createServer(app);
const PORT=process.env.PORT||3000;
const JWT_SECRET=process.env.JWT_SECRET;
if(!JWT_SECRET || JWT_SECRET.length<32) throw new Error('Set JWT_SECRET to a random secret of at least 32 characters.');
if(!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required (PostgreSQL).');
const pool=new pg.Pool({connectionString:process.env.DATABASE_URL,ssl:process.env.DATABASE_SSL==='false'?false:{rejectUnauthorized:false}});
await pool.query(`CREATE TABLE IF NOT EXISTS accounts(id UUID PRIMARY KEY, username TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL, created_at TIMESTAMPTZ DEFAULT NOW());
CREATE TABLE IF NOT EXISTS characters(account_id UUID PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE, data JSONB NOT NULL DEFAULT '{}'::jsonb, updated_at TIMESTAMPTZ DEFAULT NOW());
CREATE TABLE IF NOT EXISTS market_listings(id TEXT PRIMARY KEY, seller_id UUID NOT NULL REFERENCES accounts(id), seller_name TEXT NOT NULL, item JSONB NOT NULL, created_at TIMESTAMPTZ DEFAULT NOW());`);
app.use(helmet({contentSecurityPolicy:false,crossOriginEmbedderPolicy:false}));
app.use(express.json({limit:'256kb'}));
app.use(express.static(path.join(__dirname,'public')));
const authLimiter=rateLimit({windowMs:15*60*1000,limit:30,standardHeaders:true,legacyHeaders:false});
function sign(id,username){return jwt.sign({sub:id,username},JWT_SECRET,{expiresIn:'30d'});}
function auth(req,res,next){try{const h=req.headers.authorization||'';const token=h.startsWith('Bearer ')?h.slice(7):req.query.token;if(!token)throw new Error();req.user=jwt.verify(token,JWT_SECRET);next();}catch{res.status(401).json({error:'Phiên đăng nhập hết hạn. Vui lòng đăng nhập lại.'});}}
app.get('/health',(_req,res)=>res.json({ok:true,game:'RIO WORD MMORPG'}));
app.post('/api/auth/register',authLimiter,async(req,res)=>{try{const username=String(req.body.username||'').trim();const password=String(req.body.password||'');if(!/^[a-zA-Z0-9_]{3,24}$/.test(username))return res.status(400).json({error:'Tên tài khoản 3–24 ký tự, chỉ gồm chữ, số và dấu gạch dưới.'});if(password.length<8||password.length>128)return res.status(400).json({error:'Mật khẩu phải từ 8 đến 128 ký tự.'});const id=randomUUID();const hash=await bcrypt.hash(password,12);await pool.query('INSERT INTO accounts(id,username,password_hash) VALUES($1,$2,$3)',[id,username,hash]);res.json({token:sign(id,username)});}catch(e){if(e.code==='23505')return res.status(409).json({error:'Tên tài khoản đã được sử dụng.'});console.error(e);res.status(500).json({error:'Không thể tạo tài khoản.'});}});
app.post('/api/auth/login',authLimiter,async(req,res)=>{try{const username=String(req.body.username||'').trim();const row=await pool.query('SELECT id,username,password_hash FROM accounts WHERE lower(username)=lower($1)',[username]);if(!row.rowCount||!(await bcrypt.compare(String(req.body.password||''),row.rows[0].password_hash)))return res.status(401).json({error:'Tên tài khoản hoặc mật khẩu không đúng.'});res.json({token:sign(row.rows[0].id,row.rows[0].username)});}catch(e){console.error(e);res.status(500).json({error:'Không thể đăng nhập.'});}});
app.get('/api/character',auth,async(req,res)=>{const r=await pool.query('SELECT data FROM characters WHERE account_id=$1',[req.user.sub]);res.json({character:r.rows[0]?.data||{}});});
app.put('/api/character',auth,async(req,res)=>{try{const data=req.body?.character;if(!data||typeof data!=='object'||Array.isArray(data))return res.status(400).json({error:'Dữ liệu nhân vật không hợp lệ.'});const name=String(data.name||'').normalize('NFC').trim().replace(/\s+/g,' ');const archetype=String(data.archetype||'');if(!/^[\p{L}\p{N} _.-]{3,16}$/u.test(name))return res.status(400).json({error:'Tên nhân vật phải từ 3–16 ký tự.'});if(!['flame','spirit','sage'].includes(archetype))return res.status(400).json({error:'Hãy chọn một hệ nhân vật hợp lệ.'});const duplicate=await pool.query("SELECT account_id FROM characters WHERE lower(data->>'name')=lower($1) AND account_id<>$2 LIMIT 1",[name,req.user.sub]);if(duplicate.rowCount)return res.status(409).json({error:'Tên nhân vật đã có người sử dụng.'});const safe={...data,name,archetype};delete safe.marketListings;await pool.query('INSERT INTO characters(account_id,data,updated_at) VALUES($1,$2,NOW()) ON CONFLICT(account_id) DO UPDATE SET data=EXCLUDED.data,updated_at=NOW()',[req.user.sub,JSON.stringify(safe)]);res.json({ok:true});}catch(e){console.error(e);res.status(500).json({error:'Không thể lưu nhân vật.'});}});
app.post('/api/character/beacon',auth,async(req,res)=>{try{const data=req.body?.character;if(data&&typeof data==='object'){delete data.marketListings;await pool.query('UPDATE characters SET data=$2,updated_at=NOW() WHERE account_id=$1',[req.user.sub,JSON.stringify(data)]);}res.json({ok:true});}catch{res.status(400).end();}});

const io=new Server(server,{cors:{origin:true,credentials:true}});
const peers=new Map();
// Shared world state is held by the server, not by an individual browser.
const zoneMobs=new Map();
const zoneRespawns=new Map();
const clamp=(n,min,max)=>Math.max(min,Math.min(max,Number(n)||0));
function broadcastZone(zone){io.to('zone:'+zone).emit('zone_peers',[...peers.values()].filter(p=>p.zoneId===zone));}
function mobSnapshot(zone){return (zoneMobs.get(zone)||[]).map(m=>({...m}));}
function sendMobs(zone){io.to('zone:'+zone).emit('zone_mobs_sync',{zoneId:zone,mobs:mobSnapshot(zone)});}
function seedMobs(zone,raw){
 if(zone===0||zoneMobs.has(zone)||!Array.isArray(raw))return;
 const safe=raw.slice(0,20).map((m,i)=>({id:String(m.id||`m_${zone}_${i}`).slice(0,80),slotIdx:clamp(m.slotIdx,0,20),name:String(m.name||'Quái').slice(0,60),kind:String(m.kind||'mob').slice(0,30),isBoss:!!m.isBoss,x:clamp(m.x,0,1120),y:clamp(m.y,0,720),hp:clamp(m.hp,1,1e9),maxHp:clamp(m.maxHp,1,1e9),atk:clamp(m.atk,0,1e7),spd:clamp(m.spd,0,100),rioDrop:clamp(m.rioDrop,0,1e7),hitFlash:0,retaliateCd:0,aggroFromHit:false}));
 zoneMobs.set(zone,safe);
}
function scheduleMobRespawn(zone,mob){
 const delay=mob.isBoss?300000:3000;
 const key=`${zone}:${mob.slotIdx}:${mob.isBoss?1:0}`;
 const timers=zoneRespawns.get(zone)||new Map(); zoneRespawns.set(zone,timers);
 if(timers.has(key))return;
 const timer=setTimeout(()=>{
   const list=zoneMobs.get(zone)||[];
   const zMob={...mob,hp:mob.maxHp,hitFlash:0,retaliateCd:0,aggroFromHit:false};
   if(!list.some(x=>x.slotIdx===zMob.slotIdx&&x.isBoss===zMob.isBoss))list.push(zMob);
   zoneMobs.set(zone,list);timers.delete(key);sendMobs(zone);
 },delay);
 timers.set(key,timer);
}
io.use((socket,next)=>{try{const t=socket.handshake.auth?.token;if(!t)throw new Error('Thiếu token');socket.user=jwt.verify(t,JWT_SECRET);next();}catch{next(new Error('Phiên đăng nhập không hợp lệ'));}});
io.on('connection',async socket=>{
 const id=socket.user.sub;const r=await pool.query('SELECT username FROM accounts WHERE id=$1',[id]);if(!r.rowCount){socket.disconnect(true);return;}const username=r.rows[0].username;socket.username=username;
 socket.on('sync_player',raw=>{
  if(!raw||typeof raw!=='object')return;
  const z=clamp(raw.zoneId,0,41);
  const safe={id:socket.id,accountId:id,name:username,archetype:['flame','spirit','sage'].includes(raw.archetype)?raw.archetype:'flame',facing:['left','right','up','down'].includes(raw.facing)?raw.facing:'down',lv:clamp(raw.lv,1,999),hp:clamp(raw.hp,0,1e7),maxHp:clamp(raw.maxHp,1,1e7),mp:clamp(raw.mp,0,1e7),maxMp:clamp(raw.maxMp,1,1e7),pkEnabled:!!raw.pkEnabled,zoneId:z,x:clamp(raw.x,0,1120),y:clamp(raw.y,0,720),activeMountId:typeof raw.activeMountId==='string'?raw.activeMountId:null};
  const old=peers.get(socket.id);if(old)socket.leave('zone:'+old.zoneId);peers.set(socket.id,safe);socket.join('zone:'+z);broadcastZone(z);if(old&&old.zoneId!==z)broadcastZone(old.zoneId);
  if(zoneMobs.has(z))socket.emit('zone_mobs_sync',{zoneId:z,mobs:mobSnapshot(z)});
 });
 socket.on('zone_mobs_init',data=>{const p=peers.get(socket.id);if(!p||p.zoneId!==clamp(data?.zoneId,0,41))return;seedMobs(p.zoneId,data?.mobs);sendMobs(p.zoneId);});
 socket.on('mob_attack',data=>{
  const p=peers.get(socket.id);if(!p||p.zoneId===0||!Array.isArray(data?.ids))return;
  const list=zoneMobs.get(p.zoneId)||[];const damage=clamp(data.damage,1,1e7);let killed=[];
  for(const mobId of data.ids.slice(0,20)){const m=list.find(x=>x.id===String(mobId));if(!m)continue;if(Math.hypot(m.x-p.x,m.y-p.y)>300)continue;m.hp=Math.max(0,m.hp-damage);m.hitFlash=10;m.aggroFromHit=true;if(m.hp<=0){list.splice(list.indexOf(m),1);killed.push(m);}}
  zoneMobs.set(p.zoneId,list);sendMobs(p.zoneId);
  for(const m of killed){socket.emit('mob_kill_reward',{mob:m,zoneId:p.zoneId});scheduleMobRespawn(p.zoneId,m);}
 });
 socket.on('skill_cast',data=>{
  const p=peers.get(socket.id);if(!p||p.zoneId<2||!data||typeof data!=='object')return;
  const allowedFx=new Set(['flame_nova','thunder_bolt','storm_vortex','blade_crescent','star_burst','dragon_wave']);
  const fx=String(data.fx||'');if(!allowedFx.has(fx))return;
  const color=/^#[0-9a-f]{6}$/i.test(String(data.color||''))?String(data.color):'#fde047';
  const x=clamp(data.x,0,1120),y=clamp(data.y,0,720);
  const targetX=clamp(data.targetX??x,0,1120),targetY=clamp(data.targetY??y,0,720);
  socket.to('zone:'+p.zoneId).emit('skill_cast',{zoneId:p.zoneId,fx,icon:String(data.icon||'✨').slice(0,8),color,x,y,targetX,targetY,from:p.name});
 });
 socket.on('pvp_attack',data=>{
  const attacker=peers.get(socket.id);const target=peers.get(String(data?.targetId||''));
  // Only the attacker must enable PK; targets do not need to enable it.
  if(!attacker||!target||attacker.id===target.id||attacker.zoneId<2||attacker.zoneId!==target.zoneId||!attacker.pkEnabled)return;
  if(target.hp<=0||Math.hypot(attacker.x-target.x,attacker.y-target.y)>180)return;
  const damage=clamp(data.damage,1,Math.max(1,attacker.lv*100));target.hp=Math.max(0,target.hp-damage);
  const targetSocket=io.sockets.sockets.get(target.id);if(targetSocket)targetSocket.emit('pvp_hit',{hp:target.hp,maxHp:target.maxHp,from:attacker.name,damage,dead:target.hp<=0});
  socket.emit('pvp_attack_result',{targetId:target.id,targetName:target.name,damage,dead:target.hp<=0});
  if(target.hp<=0){
   const oldZone=target.zoneId;target.hp=target.maxHp;target.zoneId=0;target.x=540;target.y=360;target.pkEnabled=false;
   const ts=io.sockets.sockets.get(target.id);
   if(ts){ts.leave('zone:'+oldZone);ts.join('zone:0');ts.emit('pvp_respawn',{hp:target.hp,zoneId:0,x:target.x,y:target.y,by:attacker.name});}
   broadcastZone(oldZone);broadcastZone(0);
  } else broadcastZone(attacker.zoneId);
 });
 socket.on('disconnect',()=>{const old=peers.get(socket.id);peers.delete(socket.id);if(old)broadcastZone(old.zoneId);});
});
app.get('*',(req,res)=>res.sendFile(path.join(__dirname,'public','index.html')));
server.listen(PORT,'0.0.0.0',()=>console.log('RIO WORD MMORPG listening on '+PORT));

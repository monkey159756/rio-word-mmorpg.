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
app.post('/api/auth/register',authLimiter,async(req,res)=>{try{const username=String(req.body.username||'').trim();const password=String(req.body.password||'');if(!/^[a-zA-Z0-9_]{3,24}$/.test(username))return res.status(400).json({error:'Tên tài khoản 3–24 ký tự, chỉ gồm chữ, số và dấu gạch dưới.'});if(password.length<8||password.length>128)return res.status(400).json({error:'Mật khẩu phải từ 8 đến 128 ký tự.'});const id=randomUUID();const hash=await bcrypt.hash(password,12);await pool.query('INSERT INTO accounts(id,username,password_hash) VALUES($1,$2,$3)',[id,username,hash]);await pool.query('INSERT INTO characters(account_id,data) VALUES($1,$2)',[id,JSON.stringify({name:username})]);res.json({token:sign(id,username)});}catch(e){if(e.code==='23505')return res.status(409).json({error:'Tên tài khoản đã được sử dụng.'});console.error(e);res.status(500).json({error:'Không thể tạo tài khoản.'});}});
app.post('/api/auth/login',authLimiter,async(req,res)=>{try{const username=String(req.body.username||'').trim();const row=await pool.query('SELECT id,username,password_hash FROM accounts WHERE lower(username)=lower($1)',[username]);if(!row.rowCount||!(await bcrypt.compare(String(req.body.password||''),row.rows[0].password_hash)))return res.status(401).json({error:'Tên tài khoản hoặc mật khẩu không đúng.'});res.json({token:sign(row.rows[0].id,row.rows[0].username)});}catch(e){console.error(e);res.status(500).json({error:'Không thể đăng nhập.'});}});
app.get('/api/character',auth,async(req,res)=>{const r=await pool.query('SELECT data FROM characters WHERE account_id=$1',[req.user.sub]);res.json({character:r.rows[0]?.data||{}});});
app.put('/api/character',auth,async(req,res)=>{const data=req.body?.character;if(!data||typeof data!=='object'||Array.isArray(data))return res.status(400).json({error:'Dữ liệu nhân vật không hợp lệ.'});const safe={...data};delete safe.marketListings;await pool.query('INSERT INTO characters(account_id,data,updated_at) VALUES($1,$2,NOW()) ON CONFLICT(account_id) DO UPDATE SET data=EXCLUDED.data,updated_at=NOW()',[req.user.sub,JSON.stringify(safe)]);res.json({ok:true});});
app.post('/api/character/beacon',auth,async(req,res)=>{try{const data=req.body?.character;if(data&&typeof data==='object'){delete data.marketListings;await pool.query('UPDATE characters SET data=$2,updated_at=NOW() WHERE account_id=$1',[req.user.sub,JSON.stringify(data)]);}res.json({ok:true});}catch{res.status(400).end();}});

const io=new Server(server,{cors:{origin:true,credentials:true}});
const peers=new Map();
io.use((socket,next)=>{try{const t=socket.handshake.auth?.token;if(!t)throw new Error('Thiếu token');socket.user=jwt.verify(t,JWT_SECRET);next();}catch{next(new Error('Phiên đăng nhập không hợp lệ'));}});
function broadcastZone(zone){io.to('zone:'+zone).emit('zone_peers',[...peers.values()].filter(p=>p.zoneId===zone));}
io.on('connection',async socket=>{const id=socket.user.sub;const r=await pool.query('SELECT username FROM accounts WHERE id=$1',[id]);if(!r.rowCount){socket.disconnect(true);return;}const username=r.rows[0].username;socket.username=username;
 socket.on('sync_player',raw=>{if(!raw||typeof raw!=='object')return;const z=Math.max(0,Math.min(41,Number(raw.zoneId)||0));const safe={id:socket.id,accountId:id,name:username,archetype:['flame','spirit','sage'].includes(raw.archetype)?raw.archetype:'flame',facing:['left','right','up','down'].includes(raw.facing)?raw.facing:'down',lv:Math.max(1,Math.min(999,Number(raw.lv)||1)),hp:Math.max(0,Math.min(1e7,Number(raw.hp)||100)),maxHp:Math.max(1,Math.min(1e7,Number(raw.maxHp)||100)),mp:Math.max(0,Math.min(1e7,Number(raw.mp)||60)),maxMp:Math.max(1,Math.min(1e7,Number(raw.maxMp)||60)),pkEnabled:!!raw.pkEnabled,zoneId:z,x:Math.max(0,Math.min(1120,Number(raw.x)||540)),y:Math.max(0,Math.min(720,Number(raw.y)||360)),activeMountId:typeof raw.activeMountId==='string'?raw.activeMountId:null};const old=peers.get(socket.id);if(old)socket.leave('zone:'+old.zoneId);peers.set(socket.id,safe);socket.join('zone:'+z);broadcastZone(z);if(old&&old.zoneId!==z)broadcastZone(old.zoneId);});
 socket.on('disconnect',()=>{const old=peers.get(socket.id);peers.delete(socket.id);if(old)broadcastZone(old.zoneId);});
});
app.get('*',(req,res)=>res.sendFile(path.join(__dirname,'public','index.html')));
server.listen(PORT,'0.0.0.0',()=>console.log('RIO WORD MMORPG listening on '+PORT));

import http from 'node:http';
import { DatabaseSync, backup } from 'node:sqlite';
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, chmodSync } from 'node:fs';
import { dirname, join, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWorkflow, ROLES, fail, text } from './domain.js';

const root = dirname(fileURLToPath(import.meta.url));
const dbPath = process.env.DB_PATH || join(root, 'data', 'crm.sqlite');
mkdirSync(dirname(dbPath), { recursive: true });
const db = new DatabaseSync(dbPath);
db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, username TEXT NOT NULL UNIQUE, password TEXT NOT NULL, role TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS customers (id INTEGER PRIMARY KEY AUTOINCREMENT, data TEXT NOT NULL, created TEXT NOT NULL, updated TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS tasks (id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL REFERENCES customers(id), owner_id INTEGER NOT NULL REFERENCES users(id), kind TEXT NOT NULL, title TEXT NOT NULL, due TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'open', round INTEGER NOT NULL DEFAULT 0, created TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL REFERENCES customers(id), user_id INTEGER NOT NULL REFERENCES users(id), type TEXT NOT NULL, note TEXT NOT NULL, created TEXT NOT NULL);`);
// Preserve the pre-upgrade database on existing installations before migrating business data.
if (db.prepare('PRAGMA user_version').get().user_version < 5 && db.prepare('SELECT count(*) AS n FROM users').get().n) {
  const backupPath = dbPath + '.before-v5-' + Date.now() + '.bak';
  await backup(db, backupPath); chmodSync(backupPath, 0o600);
}
const workflow = createWorkflow(db);
setInterval(()=>{try{workflow.updateWeeks();}catch(err){console.error(err);}},60000).unref();
const safeUser = u => ({ id:u.id, name:u.name, username:u.username, role:u.role });
function hash(password, salt = randomBytes(16).toString('hex')) { return `${salt}:${scryptSync(password, salt, 64).toString('hex')}`; }
function verify(password, stored) { const [salt, value] = stored.split(':'); return timingSafeEqual(Buffer.from(value, 'hex'), Buffer.from(hash(password, salt).split(':')[1], 'hex')); }
async function body(req,limit=100000) {
  const chunks=[]; let size=0; for await (const chunk of req) { chunks.push(chunk); size+=chunk.length; if (size > limit) fail('حجم درخواست بیش از حد مجاز است.', 413); }
  try { const data = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); if (!data || typeof data !== 'object' || Array.isArray(data)) fail('درخواست نامعتبر است.'); return data; } catch { fail('درخواست نامعتبر است.'); }
}
const attempts = new Map();
function rateLimit(req) {
  const key = req.socket.remoteAddress, record = attempts.get(key);
  if (record && record.until > Date.now() && record.count >= 15) fail('تعداد تلاش‌ها زیاد است؛ ۱۵ دقیقه بعد دوباره امتحان کنید.', 429);
  if (!record || record.until < Date.now()) attempts.set(key, { count:1, until:Date.now()+900000 }); else record.count++;
}
function session(req) { const token = /(?:^|;\s*)session=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie || '')?.[1]; return token && db.prepare('SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE u.active=1 AND s.token=? AND s.expires>?').get(token, Date.now()); }
function login(res, user) {
  const token = randomBytes(32).toString('hex');
  db.prepare('DELETE FROM sessions WHERE expires<?').run(Date.now()); db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(token, user.id, Date.now()+7*86400000);
  res.setHeader('Set-Cookie', `session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=604800${process.env.COOKIE_SECURE === '1' ? '; Secure' : ''}`);
  return { user:safeUser(user) };
}
function createUser(b) {
  const name=text(b.name,100), username=text(b.username,100), role=b.role;
  if (!name || !/^[a-zA-Z0-9_.-]{3,50}$/.test(username) || typeof b.password !== 'string' || b.password.length < 8 || b.password.length > 128 || !ROLES.includes(role)) fail('نام، نام کاربری انگلیسی، رمز حداقل ۸ حرف و نقش معتبر لازم است.');
  if (db.prepare('SELECT id FROM users WHERE username=?').get(username)) fail('این نام کاربری قبلاً ثبت شده است.',409);
  const id=Number(db.prepare('INSERT INTO users(name,username,password,role) VALUES(?,?,?,?)').run(name,username,hash(b.password),role).lastInsertRowid);
  return db.prepare('SELECT * FROM users WHERE id=?').get(id);
}
async function api(req,res,path) {
  const method=req.method;
  if (!['GET','HEAD'].includes(method) && req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) fail('مبدأ درخواست معتبر نیست.',403);
  if (path==='/api/session' && method==='GET') { const u=session(req); return {version:'3.3.1',user:u?safeUser(u):null,needsSetup:!db.prepare('SELECT id FROM users LIMIT 1').get()}; }
  if (path==='/api/setup' && method==='POST') {
    const b=await body(req); rateLimit(req);
    return workflow.transaction(()=>{if(workflow.users().length)fail('راه‌اندازی اولیه قبلاً انجام شده است.',409);return login(res,createUser({...b,role:'manager'}));});
  }
  if (path==='/api/login' && method==='POST') {
    rateLimit(req); const b=await body(req); const u=db.prepare('SELECT * FROM users WHERE active=1 AND username=?').get(text(b.username));
    if(!u || typeof b.password!=='string' || !verify(b.password,u.password))fail('نام کاربری یا رمز عبور نادرست است.',401);
    return login(res,u);
  }
  const user=session(req);if(!user)fail('ابتدا وارد حساب خود شوید.',401);
  if(path==='/api/logout' && method==='POST') {
    const token=/session=([a-f0-9]{64})/.exec(req.headers.cookie||'')?.[1];db.prepare('DELETE FROM sessions WHERE token=?').run(token);
    res.setHeader('Set-Cookie','session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');return {ok:true};
  }
  if(user.role==='director' && method!=='GET')fail('مدیریت فقط دسترسی مشاهده دارد.',403);
  if(path==='/api/data' && method==='GET'){
    const data=workflow.dataFor(safeUser(user));
    if(['manager','director'].includes(user.role)){
      workflow.updateWeeks();
      data.weekly=workflow.weeklyReports();
      data.report=workflow.users().filter(u=>u.role==='sales'||data.customers.some(c=>c.salesId===u.id)).map(u=>{
        const total=data.customers.filter(c=>c.salesId===u.id).length;
        const visits=db.prepare(`SELECT count(DISTINCT e.customer_id) AS n FROM events e JOIN customers c ON c.id=e.customer_id
          WHERE json_extract(c.data,'$.salesId')=? AND ((json_extract(e.details,'$.kind')='visit' AND json_extract(e.details,'$.meetingResult')='held') OR
          (e.details IS NULL AND e.type='بازدید کارخانه' AND e.note LIKE '%جلسه برگزار شد%'))`).get(u.id).n;
        const contracts=db.prepare('SELECT count(*) AS n FROM contracts WHERE sales_id=?').get(u.id).n;
        return {id:u.id,total,visits,contracts};
      });
    }
    return data;
  }
  if(path==='/api/audit' && method==='GET'){
    if(!['manager','director'].includes(user.role))fail('دسترسی مجاز نیست.',403);
    return {audit:db.prepare('SELECT a.*,u.name AS author FROM audit a LEFT JOIN users u ON u.id=a.actor ORDER BY a.id DESC').all()};
  }
  if(path==='/api/users' && method==='POST') {
    if(user.role!=='manager')fail('فقط مدیر فروش می‌تواند عضو اضافه کند.',403);
    const b=await body(req);return workflow.transaction(()=>{const member=safeUser(createUser(b));workflow.audit(user,'عضو',member.id,'افزودن',null,member);return {user:member};});
  }
  const member=path.match(/^\/api\/users\/(\d+)$/);
  if(member&&['PUT','DELETE'].includes(method)){
    if(user.role!=='manager')fail('دسترسی مدیر فروش لازم است.',403);
    const id=Number(member[1]), b=method==='PUT'?await body(req):{};
    return workflow.transaction(()=>{
      const row=db.prepare('SELECT * FROM users WHERE active=1 AND id=?').get(id);if(!row)fail('عضو پیدا نشد.',404);
      if(id===user.id&&(method==='DELETE'||b.role!==row.role))fail('حساب مدیر فعلی را نمی‌توان حذف یا تغییر نقش داد.');
      if(method==='DELETE')db.prepare('UPDATE users SET active=0 WHERE id=?').run(id);
      else{
        if(!text(b.name)||!ROLES.includes(b.role)||!(/^[a-zA-Z0-9_.-]{3,50}$/).test(b.username))fail('مشخصات عضو معتبر نیست.');
        if(db.prepare('SELECT id FROM users WHERE username=? AND id<>?').get(b.username,id))fail('نام کاربری تکراری است.',409);
        if(b.password&&(typeof b.password!=='string'||b.password.length<8||b.password.length>128))fail('رمز باید بین ۸ و ۱۲۸ حرف باشد.');
        db.prepare('UPDATE users SET name=?,username=?,role=?,password=? WHERE id=?').run(text(b.name,100),b.username,b.role,b.password?hash(b.password):row.password,id);
      }
      if(method==='DELETE'||row.role!==b.role||b.password)db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
      workflow.audit(user,'عضو',id,method==='DELETE'?'حذف عضو':'ویرایش عضو',safeUser(row),method==='DELETE'?null:{name:b.name,username:b.username,role:b.role,passwordChanged:Boolean(b.password)});
      return {ok:true};
    });
  }
  if(method==='POST'&&['/api/import/buyers','/api/import/leads'].includes(path))return workflow.importRows(user,path.split('/').pop(),(await body(req,7000000)).rows);
  if(path==='/api/buyers' && method==='POST')return workflow.writeBuyer(user,null,await body(req));
  const machine=path.match(/^\/api\/buyers\/(\d+)\/machines(?:\/(\d+))?(\/files)?$/);
  if(machine){
    const bid=Number(machine[1]),mid=Number(machine[2])||null;
    if(machine[3]&&mid&&method==='POST')return workflow.machineFile(user,bid,mid,await body(req,7100000));
    if(!machine[3]&&method===(mid?'PUT':'POST'))return workflow.writeMachine(user,bid,mid,await body(req));
  }
  const delivery=path.match(/^\/api\/buyers\/(\d+)\/contracts\/(\d+)\/delivery$/);
  if(delivery&&method==='PUT')return workflow.delivery(user,+delivery[1],+delivery[2],await body(req));
  const receipt=path.match(/^\/api\/record-files\/(\d+)$/);
  if(receipt&&method==='GET'){
    const f=workflow.download(user,+receipt[1]);res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Disposition':"attachment; filename*=UTF-8''"+encodeURIComponent(f.name)});
    res.end(Buffer.from(f.bytes));return;
  }
  const buyer=path.match(/^\/api\/buyers\/(\d+)(?:\/(repeat|contracts|services)(?:\/(\d+))?)?$/);
  if(buyer){
    const id=Number(buyer[1]);
    if(!buyer[2]&&method==='PUT')return workflow.writeBuyer(user,id,await body(req));
    if(buyer[2]==='repeat'&&method==='POST')return workflow.repeat(user,id);
    if(buyer[2]==='contracts'&&method===(buyer[3]?'PUT':'POST'))return workflow.writeContract(user,id,Number(buyer[3]),await body(req,7100000));
    if(buyer[2]==='services'&&method===(buyer[3]?'PUT':'POST'))return workflow.writeService(user,id,Number(buyer[3]),await body(req,7100000));
  }
  const file=path.match(/^\/api\/attachments\/(\d+)$/);
  if(file&&method==='GET'){
    const meta=db.prepare('SELECT e.customer_id,a.name FROM attachments a JOIN events e ON e.id=a.event_id WHERE a.event_id=?').get(Number(file[1]));
    if(!meta)fail('فایل پیدا نشد.',404);
    workflow.access(user,workflow.customer(meta.customer_id));if(user.role==='technical')fail('دسترسی مجاز نیست.',403);
    res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Disposition':"attachment; filename*=UTF-8''"+encodeURIComponent(meta.name)});
    res.end(Buffer.from(db.prepare('SELECT bytes FROM attachments WHERE event_id=?').get(Number(file[1])).bytes));return;
  }
  if(path==='/api/customers' && method==='POST')return workflow.createCustomer(user,await body(req));
  const match=/^\/api\/customers\/(\d+)(?:\/(events|actions))?$/.exec(path);
  if(match){
    const id=Number(match[1]);
    if(method==='DELETE' && !match[2])return workflow.removeLead(user,id);
    if(method==='GET' && match[2]==='events'){
      const c=workflow.customer(id);workflow.access(user,c);if(user.role==='technical')fail('دسترسی فنی فقط از طریق تیکت فعال است.',403);
      return {events:db.prepare('SELECT e.*,u.name AS author,a.name AS filename FROM events e JOIN users u ON u.id=e.user_id LEFT JOIN attachments a ON a.event_id=e.id WHERE customer_id=? ORDER BY e.id DESC').all(id).map(e=>({...e,details:JSON.parse(e.details||'{}')}))};
    }
    if(method==='PUT' && !match[2])return workflow.editCustomer(user,id,await body(req));
    if(method==='POST' && match[2]==='actions')return workflow.perform(user,id,await body(req,7100000));
  }
  fail('مسیر پیدا نشد.',404);
}
const mime={'.html':'text/html; charset=utf-8','.css':'text/css; charset=utf-8','.js':'text/javascript; charset=utf-8','.svg':'image/svg+xml','.woff2':'font/woff2','.txt':'text/plain; charset=utf-8'};
const server=http.createServer(async(req,res)=>{
  res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('X-Frame-Options','DENY');res.setHeader('Referrer-Policy','same-origin');
  res.setHeader('Content-Security-Policy',"default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
  try{
    const path=new URL(req.url,'http://localhost').pathname;
    if(path.startsWith('/api/')){res.setHeader('Cache-Control','no-store');const data=await api(req,res,path);if(res.writableEnded)return;res.writeHead(200,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(data));}
    else{if(!['GET','HEAD'].includes(req.method))fail('روش مجاز نیست.',405);const file=path==='/'?'index.html':path.slice(1);if(!['index.html','style.css','app.js','sheets.js','fund.js','mark.svg','font.woff2','FONT-LICENSE.txt'].includes(file))fail('پیدا نشد.',404);const content=readFileSync(join(root,'public',file));res.writeHead(200,{'Content-Type':mime[extname(file)]});res.end(req.method==='HEAD'?undefined:content);}
  }catch(e){if(!e.status)console.error(e);res.writeHead(e.status||500,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify({error:e.status?e.message:'خطای داخلی سرور؛ دوباره تلاش کنید.'}));}
});
server.listen(Number(process.env.PORT||3000),process.env.HOST||'0.0.0.0',()=>console.log(`Parsian CRM listening on port ${server.address().port}`));
for(const signal of ['SIGTERM','SIGINT'])process.on(signal,()=>server.close(()=>{db.close();process.exit(0);}));

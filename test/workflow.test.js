import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { scryptSync } from 'node:crypto';

const day = new Intl.DateTimeFormat('en-CA', { timeZone:'Asia/Tehran' }).format(new Date());
const later = new Date(Date.now()+7*86400000).toISOString().slice(0,10);
const pass = 'test-password-123';
async function fixture(t, seed) {
  const dir = mkdtempSync(join(tmpdir(),'parsian-v2-test-')), dbPath = join(dir,'crm.sqlite');
  if(seed)seed(dbPath);
  let child, base;
  async function stop() { if(!child || child.exitCode!==null)return;const exited=new Promise(resolve=>child.once('exit',resolve));child.kill();await exited; }
  async function start() {
    child=spawn(process.execPath,['server.js'],{cwd:new URL('..',import.meta.url),env:{...process.env,PORT:'0',HOST:'127.0.0.1',DB_PATH:dbPath},stdio:['ignore','pipe','pipe']});
    let out='',err='';child.stderr.on('data',s=>err+=s);
    await new Promise((resolve,reject)=>{const timeout=setTimeout(()=>reject(Error('Server startup timed out: '+err)),10000);child.stdout.on('data',s=>{out+=s;const m=out.match(/listening on port (\d+)/);if(m){base='http://127.0.0.1:'+m[1];clearTimeout(timeout);resolve();}});child.once('error',e=>{clearTimeout(timeout);reject(e);});child.once('exit',code=>{clearTimeout(timeout);reject(Error('Server exited '+code+': '+err));});});
  }
  t.after(async()=>{await stop();rmSync(dir,{recursive:true,force:true});});await start();
  async function req(path,method='GET',body,cookie='') {
    const res=await fetch(base+'/api/'+path,{method,headers:{...(body?{'Content-Type':'application/json'}:{}),...(cookie?{Cookie:cookie}:{})},body:body?JSON.stringify(body):undefined});
    return {status:res.status,data:await res.json(),cookie:res.headers.get('set-cookie')?.split(';')[0]};
  }
  return {req,dir,dbPath,get base(){return base;},restart:async()=>{await stop();await start();}};
}
async function team(f) {
  const setup=await f.req('setup','POST',{name:'مدیر فروش',username:'manager',password:pass});assert.equal(setup.status,200);const manager={...setup.data.user,cookie:setup.cookie};
  const people={manager};
  for(const [key,role] of [['secretary','secretary'],['salesA','sales'],['salesB','sales'],['technical','technical'],['otherTech','technical']]) {
    const made=await f.req('users','POST',{name:key,username:key,role,password:pass},manager.cookie);assert.equal(made.status,200,JSON.stringify(made.data));
    const login=await f.req('login','POST',{username:key,password:pass});assert.equal(login.status,200);people[key]={...made.data.user,cookie:login.cookie};
  }
  return people;
}
const snapshot=async(f,u)=>(await f.req('data','GET',undefined,u.cookie)).data;
async function create(f,u,owner,phone='۰۹۱۲۱۲۳۴۵۶۷') {
  const r=await f.req('customers','POST',{name:'مشتری آزمایشی',phone,registrationNotes:'درخواست تماس',salesId:owner.id},u.cookie);assert.equal(r.status,200,JSON.stringify(r.data));return r.data.customer;
}
const act=(f,u,id,b)=>f.req(`customers/${id}/actions`,'POST',b,u.cookie);
const devices=[{tonnage:220,technicalFeatures:'سروو و دو صفحه',quotedPrice:5000},{tonnage:420,technicalFeatures:'کنترل دیجیتال',quotedPrice:8000}];
async function discover(f,u,id) {
  const task=(await snapshot(f,u)).tasks.find(t=>t.customer_id===id&&t.kind==='discovery'&&t.state==='open');
  const r=await act(f,u,id,{type:'complete',taskId:task.id,result:'success',actualDate:day,nextDate:later,note:'توضیحات واحد تماس اولیه',industry:'پلاستیک',product:'قطعات خودرو',source:'نمایشگاه',readiness:'hot',messengerNumber:'09120000000',messengerType:'واتساپ',address:'تهران',position:'مدیر تولید',devices});assert.equal(r.status,200,JSON.stringify(r.data));return r.data.customer;
}

test('four roles, minimal registration, immutable assignment and server-side authorization',async t=>{
  const f=await fixture(t),p=await team(f);
  assert.equal(p.manager.role,'manager');assert.equal((await f.req('data')).status,401);
  assert.equal((await f.req('setup','POST',{name:'again',username:'again',password:pass})).status,409);
  for(const actor of [p.secretary,p.salesA,p.technical])assert.equal((await f.req('users','POST',{name:'bad',username:'bad',role:'manager',password:pass},actor.cookie)).status,403);
  assert.equal((await f.req('users','POST',{name:'bad',username:'bad',role:'admin',password:pass},p.manager.cookie)).status,400);
  assert.equal((await f.req('customers','POST',{name:'test',phone:'09121111111',salesId:p.salesA.id},p.technical.cookie)).status,403);
  const c=await create(f,p.secretary,p.salesA);
  assert.equal(c.code,'P-00001');assert.equal((await snapshot(f,p.secretary)).customers.length,0);assert.equal((await snapshot(f,p.secretary)).tasks.length,0);
  assert.ok((await snapshot(f,p.secretary)).users.every(u=>u.role==='sales'));
  let s=await snapshot(f,p.salesA);assert.equal(s.customers.length,1);assert.equal(s.customers[0].phone,'09121234567');assert.equal(s.customers[0].technicalId,null);assert.deepEqual(s.customers[0].devices,[]);assert.equal(s.customers[0].firstContact,day);
  assert.equal((await f.req('customers','POST',{name:'duplicate',phone:'09121234567',salesId:p.salesA.id},p.secretary.cookie)).status,409);
  for(const actor of [p.secretary,p.salesB,p.technical,p.otherTech]){
    assert.equal((await f.req(`customers/${c.id}/events`,'GET',undefined,actor.cookie)).status,403);
    assert.equal((await act(f,actor,c.id,{type:'note',note:'forbidden'})).status,403);
  }
  for(const actor of [p.manager,p.salesA]){
    assert.equal((await f.req(`customers/${c.id}`,'PUT',{salesId:p.salesB.id},actor.cookie)).status,409);
    assert.equal((await f.req(`customers/${c.id}`,'PUT',{name:'نام جدید'},actor.cookie)).status,200);
  }
  assert.equal((await snapshot(f,p.manager)).customers[0].salesId,p.salesA.id);
  const other=await create(f,p.salesA,p.salesB,'09121112222');assert.equal((await snapshot(f,p.salesA)).customers.some(c=>c.id===other.id),false);assert.equal((await snapshot(f,p.manager)).customers.length,2);
  assert.equal((await f.req('logout','POST',{},p.secretary.cookie)).status,200);assert.equal((await snapshot(f,p.secretary)).error,'ابتدا وارد حساب خود شوید.');
});

test('discovery stores separate device prices and one note; merged introduction and no-answer retry',async t=>{
  const f=await fixture(t),p=await team(f),c=await create(f,p.secretary,p.salesA);
  let s=await snapshot(f,p.salesA),task=s.tasks[0];
  assert.equal((await act(f,p.salesA,c.id,{type:'complete',taskId:task.id,result:'success',note:'ناقص',nextDate:later})).status,400);
  assert.equal((await snapshot(f,p.salesA)).tasks[0].state,'open');
  assert.equal((await act(f,p.salesA,c.id,{type:'complete',taskId:task.id,result:'noanswer',note:'پاسخ نداد',nextDate:later})).status,200);
  assert.equal((await snapshot(f,p.salesA)).customers[0].followupCount,0);
  const found=await discover(f,p.salesA,c.id);assert.deepEqual(found.devices,devices);assert.equal(found.discoveryNotes,'توضیحات واحد تماس اولیه');assert.equal(found.registrationNotes,'درخواست تماس');assert.equal(found.address,'تهران');
  s=await snapshot(f,p.salesA);assert.equal(s.tasks.filter(t=>t.state==='open').length,3);assert.equal(s.tasks.filter(t=>['catalog','film'].includes(t.kind)).length,0);
  assert.equal(s.tasks.find(t=>t.kind==='introduction').title,'ارسال کاتالوگ و فیلم معرفی کارخانه');
  const expected=new Date(day+'T12:00:00Z');expected.setUTCDate(expected.getUTCDate()+2);assert.equal(s.tasks.find(t=>t.kind==='trust').due,expected.toISOString().slice(0,10));
  for(const kind of ['introduction','trust']){task=s.tasks.find(t=>t.kind===kind);assert.equal((await act(f,p.salesA,c.id,{type:'complete',taskId:task.id,actualDate:day})).status,200);}
  assert.equal((await act(f,p.salesA,c.id,{type:'complete',taskId:task.id})).status,409);
  await f.restart();s=await snapshot(f,p.salesA);assert.deepEqual(s.customers[0].devices,devices);assert.equal(s.customers[0].salesId,p.salesA.id);
  assert.equal((await fetch(f.base+'/missing.woff2')).status,404);assert.equal((await fetch(f.base+'/')).status,200);
});

test('technical ticket is strictly assigned, redacted, returns to the same salesperson and resumes one task',async t=>{
  const f=await fixture(t),p=await team(f),c=await create(f,p.secretary,p.salesA);await discover(f,p.salesA,c.id);
  const before=(await snapshot(f,p.salesA)).tasks.find(t=>t.kind==='followup');
  assert.equal((await act(f,p.salesA,c.id,{type:'technical',technicalId:p.salesB.id,note:'سؤال'})).status,400);
  assert.equal((await act(f,p.salesA,c.id,{type:'technical',technicalId:p.technical.id,note:'بررسی قالب و تناژ'})).status,200);
  assert.equal((await act(f,p.salesA,c.id,{type:'technical',technicalId:p.technical.id,note:'تکراری'})).status,400);
  let s=await snapshot(f,p.technical);assert.equal(s.customers.length,1);assert.equal(s.tasks.length,1);assert.equal(s.tasks[0].kind,'technical');assert.equal(s.customers[0].technicalRequest,'بررسی قالب و تناژ');
  assert.equal('registrationNotes' in s.customers[0],false);assert.equal('discoveryNotes' in s.customers[0],false);assert.equal('quotedPrice' in s.customers[0].devices[0],false);
  assert.equal((await snapshot(f,p.otherTech)).customers.length,0);
  const task=s.tasks[0];for(const type of ['note','close','visit','reschedule'])assert.equal((await act(f,p.technical,c.id,{type,taskId:task.id,note:'ممنوع',nextDate:later})).status,403);
  assert.equal((await act(f,p.otherTech,c.id,{type:'complete',taskId:task.id,note:'ممنوع'})).status,403);
  assert.equal((await act(f,p.salesA,c.id,{type:'complete',taskId:before.id,result:'success',note:'منتظر پاسخ',nextDate:later})).status,409);
  assert.equal((await act(f,p.technical,c.id,{type:'complete',taskId:task.id,note:'مشخصات فنی تأیید شد',actualDate:day})).status,200);
  s=await snapshot(f,p.technical);assert.equal(s.customers.length,0);assert.equal(s.tasks.length,0);
  s=await snapshot(f,p.salesA);assert.equal(s.customers[0].stage,'followup');assert.equal(s.customers[0].salesId,p.salesA.id);assert.equal(s.tasks.find(t=>t.id===before.id).state,'open');assert.equal(s.tasks.filter(t=>t.kind==='followup'&&t.state==='open').length,1);
});

test('manager can complete all sales stages; no nextDate for visit, technical, quote or contract; unique long-term followup',async t=>{
  const f=await fixture(t),p=await team(f),c=await create(f,p.manager,p.salesA);await discover(f,p.manager,c.id);
  for(const kind of ['introduction','trust']){const task=(await snapshot(f,p.manager)).tasks.find(t=>t.kind===kind);assert.equal((await act(f,p.manager,c.id,{type:'complete',taskId:task.id})).status,200);}
  for(let i=1;i<=4;i++){
    const task=(await snapshot(f,p.manager)).tasks.find(t=>t.kind==='followup'&&t.state==='open');
    assert.equal((await act(f,p.manager,c.id,{type:'complete',taskId:task.id,result:'success',readiness:'warm',note:'پیگیری '+i,actualDate:day,nextDate:later})).status,200);
    assert.equal((await snapshot(f,p.manager)).tasks.filter(t=>t.kind==='followup'&&t.state==='open').length,1);
  }
  let s=await snapshot(f,p.manager);assert.equal(s.customers[0].stage,'longterm');
  const current=s.tasks.find(t=>t.kind==='followup'&&t.state==='open');
  const simultaneous=await Promise.all([1,2].map(()=>act(f,p.manager,c.id,{type:'complete',taskId:current.id,result:'success',readiness:'warm',note:'پیگیری هم‌زمان',actualDate:day,nextDate:later})));assert.deepEqual(simultaneous.map(r=>r.status).sort(),[200,409]);
  s=await snapshot(f,p.manager);assert.equal(s.customers[0].followupCount,5);assert.equal(s.tasks.filter(t=>t.kind==='followup'&&t.state==='open').length,1);
  assert.equal((await act(f,p.manager,c.id,{type:'quote',quoteStatus:'sent',quoteNumber:'Q-100',sentDate:day,note:'پیش‌فاکتور'})).status,200);
  assert.equal((await act(f,p.manager,c.id,{type:'quote',quoteStatus:'sent',quoteNumber:'Q-101',sentDate:day,note:'اصلاح پیش‌فاکتور'})).status,200);
  assert.equal((await snapshot(f,p.manager)).tasks.filter(t=>t.kind==='followup'&&t.state==='open').length,1);
  for(const kind of ['visit','contract']){
    assert.equal((await act(f,p.manager,c.id,{type:kind,scheduledDate:later,time:'10:30',note:'جلسه'})).status,200);
    const task=(await snapshot(f,p.manager)).tasks.find(t=>t.kind===kind&&t.state==='open');
    assert.equal((await act(f,p.manager,c.id,{type:'complete',taskId:task.id,meetingResult:'held',actualDate:day,note:'برگزار شد'})).status,200);
    s=await snapshot(f,p.manager);assert.equal(s.tasks.filter(t=>t.kind==='followup'&&t.state==='open').length,1);assert.equal(s.customers[0].stage,'longterm');
  }
  assert.equal((await act(f,p.manager,c.id,{type:'technical',technicalId:p.technical.id,note:'بررسی نهایی'})).status,200);
  const tech=(await snapshot(f,p.manager)).tasks.find(t=>t.kind==='technical'&&t.state==='open');assert.equal((await act(f,p.technical,c.id,{type:'complete',taskId:tech.id,note:'تأیید'})).status,200);
  s=await snapshot(f,p.manager);assert.equal(s.customers[0].stage,'longterm');assert.equal(s.tasks.filter(t=>t.kind==='followup'&&t.state==='open').length,1);
  const follow=s.tasks.find(t=>t.kind==='followup'&&t.state==='open');
  assert.equal((await act(f,p.manager,c.id,{type:'reschedule',taskId:follow.id,note:'تغییر موعد',nextDate:later})).status,200);
  assert.equal((await act(f,p.manager,c.id,{type:'close',outcome:'won',note:'قرارداد امضا شد'})).status,200);
  s=await snapshot(f,p.manager);assert.equal(s.customers[0].salesId,p.salesA.id);assert.equal(s.tasks.filter(t=>['open','paused'].includes(t.state)).map(t=>t.kind).join(','),'profile');
  assert.equal((await act(f,p.manager,c.id,{type:'reopen',note:'خرید مجدد',nextDate:later})).status,200);assert.equal((await act(f,p.manager,c.id,{type:'reopen',note:'تکرار',nextDate:later})).status,400);
  assert.equal((await snapshot(f,p.manager)).tasks.filter(t=>t.kind==='followup'&&t.state==='open').length,1);
});

function legacyDatabase(path) {
  const db=new DatabaseSync(path);db.exec(`CREATE TABLE users(id INTEGER PRIMARY KEY,name TEXT,username TEXT UNIQUE,password TEXT,role TEXT); CREATE TABLE customers(id INTEGER PRIMARY KEY AUTOINCREMENT,data TEXT,created TEXT,updated TEXT); CREATE TABLE tasks(id INTEGER PRIMARY KEY,customer_id INTEGER,owner_id INTEGER,kind TEXT,title TEXT,due TEXT,state TEXT DEFAULT 'open',round INTEGER DEFAULT 0,created TEXT); CREATE TABLE events(id INTEGER PRIMARY KEY,customer_id INTEGER,user_id INTEGER,type TEXT,note TEXT,created TEXT);`);
  const password='salt:'+scryptSync(pass,'salt',64).toString('hex');
  for(const [id,name,role] of [[1,'manager','admin'],[2,'salesA','sales'],[3,'technical','technical']])db.prepare('INSERT INTO users VALUES(?,?,?,?,?)').run(id,name,name,password,role);
  const c={name:'مشتری قدیمی',phone:'09120000000',salesId:2,technicalId:3,stage:'longterm',followupCount:4,firstContact:day,readiness:'hot',generalNotes:'یادداشت قدیمی',tonnage:'۲۵۰'};
  db.prepare('INSERT INTO customers VALUES(?,?,?,?)').run(1,JSON.stringify(c),day,day);
  for(const [id,kind,state] of [[1,'catalog','done'],[2,'film','open'],[3,'followup','open'],[4,'followup','open']])db.prepare('INSERT INTO tasks VALUES(?,?,?,?,?,?,?,?,?)').run(id,1,2,kind,'کار قبلی',later,state,5,day);
  db.prepare('INSERT INTO events VALUES(?,?,?,?,?,?)').run(1,1,2,'تماس قبلی','تاریخچه محفوظ',day);db.close();
}
test('legacy upgrade backs up data, keeps history and assignment, merges media and repairs duplicate followups once',async t=>{
  const f=await fixture(t,legacyDatabase);
  const login=await f.req('login','POST',{username:'manager',password:pass});assert.equal(login.status,200);assert.equal(login.data.user.role,'manager');
  const actor={cookie:login.cookie};let s=await snapshot(f,actor);const c=s.customers[0];
  assert.equal(c.salesId,2);assert.equal(c.discoveryNotes,'یادداشت قدیمی');assert.equal(c.devices[0].tonnage,'۲۵۰');assert.equal(s.tasks.filter(t=>t.kind==='followup'&&t.state==='open').length,1);assert.equal(s.tasks.filter(t=>t.kind==='introduction'&&t.state==='open').length,1);
  assert.equal((await f.req('customers/1/events','GET',undefined,actor.cookie)).data.events[0].note,'تاریخچه محفوظ');
  const backups=readdirSync(f.dir).filter(n=>n.includes('.before-v5-')&&n.endsWith('.bak'));assert.equal(backups.length,1);
  const backup=new DatabaseSync(join(f.dir,backups[0]),{readOnly:true});assert.equal(backup.prepare('SELECT role FROM users WHERE id=1').get().role,'admin');assert.equal(backup.prepare("SELECT count(*) AS n FROM tasks WHERE kind='followup' AND state='open'").get().n,2);backup.close();
  const db=new DatabaseSync(f.dbPath);assert.throws(()=>db.prepare('INSERT INTO tasks(customer_id,owner_id,kind,title,due,state,round,created) VALUES(?,?,?,?,?,?,?,?)').run(1,2,'followup','تکراری',later,'open',5,day),/UNIQUE/);db.close();
  await f.restart();assert.equal(readdirSync(f.dir).filter(n=>n.includes('.before-v5-')&&n.endsWith('.bak')).length,1);s=await snapshot(f,actor);assert.equal(s.customers[0].salesId,2);assert.equal(s.tasks.length,4);
});

test('prospect to buyer, repeat purchase, completion tasks, audit and read-only management',async t=>{
 const f=await fixture(t),p=await team(f);
 await f.req('users','POST',{name:'مدیریت',username:'director',role:'director',password:pass},p.manager.cookie);
 const director={cookie:(await f.req('login','POST',{username:'director',password:pass})).cookie};
 const lead=await create(f,p.salesA,p.salesA);await discover(f,p.salesA,lead.id);
 const events=async()=> (await f.req('customers/'+lead.id+'/events','GET',undefined,p.salesA.cookie)).data.events;
 const entry=(await events()).find(e=>e.details.discovery);
 const edit={type:'editStage',eventId:entry.id,note:'اصلاح شد',industry:'تولید',company:'شرکت نمونه',source:'معرف',referrer:'همکار',devices:[{tonnage:160}],readiness:'warm'};
 assert.equal((await act(f,p.manager,lead.id,edit)).status,403);
 assert.equal((await act(f,p.salesA,lead.id,{...edit,referrer:''})).status,400);
 assert.equal((await act(f,p.salesA,lead.id,{...edit,devices:[{tonnage:120}]})).status,400);
 assert.equal((await act(f,p.salesA,lead.id,edit)).status,200);
 let s=await snapshot(f,director);assert.equal(s.customers[0].readinessHistory[0].value,'warm');
 for(let i=0;i<2;i++)assert.equal((await act(f,p.salesA,lead.id,{type:'quote',quoteStatus:'sent',note:'ارسال',attachment:{name:'quote.pdf',data:Buffer.from('example').toString('base64')}})).status,200);
 const quote=(await events()).find(e=>e.details.sendNumber===2);assert.ok(quote.filename);
 const url=f.base+'/api/attachments/'+quote.id;
 assert.equal(await (await fetch(url,{headers:{cookie:director.cookie}})).text(),'example');
 assert.equal((await fetch(url,{headers:{cookie:p.salesB.cookie}})).status,403);
 assert.equal((await act(f,p.salesA,lead.id,{type:'close',outcome:'won',note:'امضا'})).status,200);
 s=await snapshot(f,director);let buyer=s.buyers[0];assert.equal(buyer.company,'شرکت نمونه');assert.equal(buyer.contracts.length,1);
 assert.equal(s.tasks.filter(t=>t.kind==='profile'&&t.state==='open').length,1);
 const contract={signed:day,delivery:later,actualDelivery:'',devices:[{tonnage:160,model:'پرس',serial:'T-160'}],payment:'نقد',rate:0,total:100,collected:100};
 const path='buyers/'+buyer.id;
 assert.equal((await f.req(path+'/contracts/'+buyer.contracts[0].id,'PUT',contract,director.cookie)).status,403);
 assert.equal((await f.req(path+'/contracts/'+buyer.contracts[0].id,'PUT',contract,p.salesA.cookie)).status,200);
 assert.equal((await f.req(path,'PUT',{buyerCode:'C-42'},p.salesA.cookie)).status,200);
 assert.equal((await snapshot(f,p.salesA)).tasks.filter(t=>t.kind==='profile'&&t.state==='open').length,0);
 const again=await f.req(path+'/repeat','POST',{},p.salesA.cookie);assert.equal(again.status,200,JSON.stringify(again.data));assert.notEqual(again.data.customer.id,lead.id);
 assert.equal((await f.req(path+'/repeat','POST',{},p.salesA.cookie)).status,409);
 assert.equal((await act(f,p.salesA,again.data.customer.id,{type:'close',outcome:'won',note:'قرارداد دوم'})).status,200);
 s=await snapshot(f,director);assert.equal(s.buyers.length,1);assert.equal(s.buyers[0].contracts.length,2);
 assert.equal((await f.req('customers/'+lead.id,'DELETE',undefined,p.salesA.cookie)).status,403);
 assert.equal((await f.req('customers/'+lead.id,'DELETE',undefined,p.manager.cookie)).status,200);
 s=await snapshot(f,director);assert.equal(s.buyers[0].contracts.length,2);assert.equal(s.customers.length,1);
 assert.equal((await f.req('users/'+p.salesB.id,'PUT',{name:'نام اصلاحی',username:'salesB',role:'sales'},p.manager.cookie)).status,200);
 assert.equal((await f.req('users/'+p.salesB.id,'DELETE',undefined,p.manager.cookie)).status,200);
 assert.equal((await f.req('data','GET',undefined,p.salesB.cookie)).status,401);
 const audits=(await f.req('audit','GET',undefined,director.cookie)).data.audit;
 assert.ok(audits.some(a=>a.entity==='مرحله'));assert.ok(audits.some(a=>a.action==='حذف عضو'));
});

test('signed meeting creates one contract, distinct held visits drive reports and authored corrections update send counts',async t=>{
 const f=await fixture(t),p=await team(f),lead=await create(f,p.salesA,p.salesA);
 const action=b=>act(f,p.salesA,lead.id,b);
 const eventList=async()=>(await f.req('customers/'+lead.id+'/events','GET',undefined,p.salesA.cookie)).data.events;
 for(let n=0;n<2;n++){
   await action({type:'visit',scheduledDate:day,note:'بازدید'});
   const visit=(await snapshot(f,p.manager)).tasks.find(t=>t.kind==='visit'&&t.state==='open');
   assert.equal((await action({type:'complete',taskId:visit.id,meetingResult:'held',note:'حاضر شد'})).status,200);
 }
 for(const n of [1,2])await action({type:'quote',quoteNumber:'Q'+n,quoteStatus:'sent',note:'ارسال شد'});
 const q=(await eventList()).find(e=>e.details.sendNumber===1);
 assert.equal((await action({type:'editStage',eventId:q.id,quoteStatus:'ready',note:'در حال تهیه'})).status,200);
 assert.equal((await snapshot(f,p.salesA)).customers[0].quoteCount,1);
 assert.equal((await eventList()).find(e=>e.details.quoteNumber==='Q2').details.sendNumber,1);
 await action({type:'contract',scheduledDate:day,note:'جلسه'});
 const task=(await snapshot(f,p.manager)).tasks.find(t=>t.kind==='contract'&&t.state==='open');
 const closing={type:'complete',taskId:task.id,meetingResult:'signed',actualDate:day,note:'امضا شد'};
 assert.equal((await action(closing)).status,200);
 assert.equal((await action(closing)).status,409);
 const s=await snapshot(f,p.manager);assert.equal(s.buyers[0].contracts.length,1);
 assert.deepEqual(s.report.find(r=>r.id===p.salesA.id),{id:p.salesA.id,total:1,visits:1,contracts:1});
});

test('v2 signed prospects gain one buyer and completion task without losing the legacy visit, price, or quote history',async t=>{
 const f=await fixture(t,path=>{
   legacyDatabase(path);
   const db=new DatabaseSync(path);
   db.exec("UPDATE users SET role='manager' WHERE role='admin'; PRAGMA user_version=2; DELETE FROM tasks;");
   const c=JSON.parse(db.prepare('SELECT data FROM customers WHERE id=1').get().data);
   Object.assign(c,{stage:'won',quoteStatus:'sent',quoteDate:day,devices:[{tonnage:'۲۵۰',quotedPrice:'۵ میلیارد تومان'}]});
   db.prepare('UPDATE customers SET data=? WHERE id=1').run(JSON.stringify(c));
   for(const [type,note] of [['بازدید کارخانه','تاریخ انجام: '+day+'\nجلسه برگزار شد\nبررسی دستگاه'],['به‌روزرسانی پیش‌فاکتور','ارسال‌شده Q10\nارسال'],['قرارداد منعقد شد','موفق']])
     db.prepare('INSERT INTO events(customer_id,user_id,type,note,created) VALUES(1,2,?,?,?)').run(type,note,day);
   db.close();
 });
 const actor={cookie:(await f.req('login','POST',{username:'manager',password:pass})).cookie};
 for(let i=0;i<2;i++){
   const s=await snapshot(f,actor);
   assert.equal(s.buyers.length,1);assert.equal(s.buyers[0].contracts.length,1);
   assert.equal(s.customers[0].devices[0].quotedPrice,'۵ میلیارد تومان');
   assert.equal(s.customers[0].quoteCount,1);assert.equal(s.report.find(r=>r.id===2).visits,1);
   assert.equal(s.tasks.filter(t=>t.kind==='profile'&&t.state==='open').length,1);
   if(!i)await f.restart();
 }
 assert.equal(readdirSync(f.dir).filter(n=>n.includes('.before-v5-')).length,1);
});

test('manager reschedules a technical action while the applicant awaits the technical response', async t=>{
 const f=await fixture(t),p=await team(f),lead=await create(f,p.salesA,p.salesA);
 assert.equal((await act(f,p.salesA,lead.id,{type:'technical',technicalId:p.technical.id,note:'بررسی'})).status,200);
 const task=(await snapshot(f,p.manager)).tasks.find(t=>t.kind==='technical');
 const move={type:'reschedule',taskId:task.id,nextDate:later,note:'هماهنگی مجدد'};
 assert.equal((await act(f,p.technical,lead.id,move)).status,403);
 assert.equal((await act(f,p.manager,lead.id,move)).status,200);
 assert.equal((await snapshot(f,p.technical)).tasks.find(t=>t.id===task.id).due,later);
});

test('buyer financial records, delivery, machine identification, cheque collections, fund dates and protected files', async t=>{
  const f=await fixture(t),p=await team(f);
  const send=(path,body,method='POST',actor=p.manager)=>f.req(path,method,body,actor.cookie);
  const {data:b,status}=await send('buyers',{name:'خریدار قدیمی',address:'تهران'});
  assert.equal(status,200);const base='buyers/'+b.id;
  assert.equal((await snapshot(f,p.manager)).buyers[0].salesId,null);
  assert.equal((await send('buyers',{name:'خریدار'})).status,400);
  const contract={signed:'2024-03-20',delivery:'2024-04-10',accessories:'خشک‌کن',devices:[{tonnage:160,model:'پرس',serial:'تست-۱۶۰'}],
    payment:'چکی',total:110000,advance:10000,advanceDate:'2024-03-20',initialCost:50000,rate:10,
    checks:[{amount:100000,issued:'2024-03-20',due:'2025-03-20',status:'unpaid',serial:'00037'}],
    attachment:{name:'قرارداد.pdf',data:Buffer.from('test contract').toString('base64')}};
  const collection=base+'/contracts';
  assert.equal((await send(collection,{...contract,devices:[{...contract.devices[0],serial:''}]})).status,400);
  assert.equal((await send(collection,{...contract,advance:120})).status,400);
  assert.equal((await send(collection,contract,'POST',p.salesB)).status,403);
  const created=await send(collection,contract);assert.equal(created.status,200,JSON.stringify(created.data));
  const path=collection+'/'+created.data.id;
  async function current(){return (await snapshot(f,p.manager)).buyers.find(x=>x.id===b.id);}
  let k=(await current()).contracts[0];
  assert.equal(k.summary.received,10000);assert.equal(k.summary.outstanding,100000);assert.equal(k.summary.present,100909);
  const filePath=f.base+'/api/record-files/'+k.file.id;
  assert.equal(await (await fetch(filePath,{headers:{Cookie:p.manager.cookie}})).text(),'test contract');
  assert.equal((await fetch(filePath,{headers:{Cookie:p.salesB.cookie}})).status,403);
  assert.equal((await send(path+'/delivery',{actualDelivery:'2024-04-17'},'PUT')).status,400);
  assert.equal((await send(path+'/delivery',{actualDelivery:'2024-04-17',delayReason:'انتظار قطعه'},'PUT')).status,200);
  contract.checks[0].status='cleared';delete contract.attachment;
  assert.equal((await send(path,{...contract,revision:k.revision},'PUT')).status,409);
  assert.equal((await send(path,contract,'PUT')).status,200);
  k=(await current()).contracts[0];assert.equal(k.summary.outstanding,0);assert.equal(k.delayReason,'انتظار قطعه');assert.ok(k.file);
  const service={type:'تعمیر',payment:'صندوق',requested:'2024-03-20',total:100000,rate:15,
    attachment:{name:'فاکتور.pdf',data:Buffer.from('invoice').toString('base64')}};
  const svc=await send(base+'/services',service);assert.equal(svc.status,200,JSON.stringify(svc.data));
  let s=(await current()).services[0];assert.equal(s.finance.due,'2024-06-21');assert.equal(s.finance.balance,70000);assert.equal(s.summary.received,0);assert.ok(s.file);
  const spath=base+'/services/'+svc.data.id;
  assert.equal((await send(spath,{...service,advanceDate:'2024-03-20'},'PUT')).status,200);
  assert.equal((await current()).services[0].summary.outstanding,70000);
  assert.equal((await send(spath,{...service,advanceDate:'2024-03-20',balanceDate:'2024-06-21'},'PUT')).status,200);
  assert.equal((await current()).services[0].summary.outstanding,0);
  assert.equal((await send(base+'/services',{type:'گارانتی'})).status,200);
  assert.equal((await send(base+'/services',{...contract,type:'سرویس قطعه'})).status,200);
  assert.equal((await current()).services[0].summary.received,110000);
  await f.restart();assert.equal((await current()).contracts[0].actualDelivery,'2024-04-17');
});

test('spreadsheet import rolls back all rows on error, preserves assignment, skips duplicates and starts work',async t=>{
  const f=await fixture(t),p=await team(f);
  const importRows=(kind,rows,u=p.manager)=>f.req('import/'+kind,'POST',{rows},u.cookie);
  const row={name:'مشتری نمونه'};
  assert.equal((await importRows('buyers',[row,{...row,name:''}])).status,400);
  assert.equal((await snapshot(f,p.manager)).buyers.length,0);
  assert.deepEqual((await importRows('buyers',[row,row])).data,{added:1,skipped:1});
  const lead={name:'متقاضی',phone:'۰۹۱۲۳۴۵۶۷۸۹',salesId:p.salesA.username,stage:'technical',technicalId:p.technical.username,company:'شرکت نمونه',nextDate:later};
  assert.equal((await importRows('leads',[lead],p.salesB)).status,403);
  assert.equal((await importRows('leads',[lead],p.technical)).status,403);
  assert.deepEqual((await importRows('leads',[lead,lead])).data,{added:1,skipped:1});
  const s=await snapshot(f,p.technical);assert.equal(s.customers[0].company,lead.company);assert.equal(s.tasks[0].kind,'technical');assert.equal(s.tasks[0].due,later);
});

test('fund maturities use Persian months and cap an unavailable day at month end', async()=>{
  const {fundSchedule}=await import('../public/fund.js');
  assert.deepEqual(fundSchedule(10001,'2023-12-21'),{advance:3000,balance:7001,due:'2024-03-19'});
  assert.equal(fundSchedule(10000,'2024-03-20').due,'2024-06-21');
});

test('serial profiles share contract and service data, protect attachments and enforce the seven-day delivery boundary',async t=>{
  const f=await fixture(t),p=await team(f);
  const write=(path,data,method='POST',actor=p.manager)=>f.req(path,method,data,actor.cookie);
  const customer=await write('buyers',{name:'کارخانه نمونه',address:'تهران',buyerCode:'C-۰۱',contacts:[{name:'فرد نمونه',position:'مدیر تولید'}]});
  assert.equal(customer.status,200);
  const bid=customer.data.id,base='buyers/'+bid;
  assert.equal((await write('buyers',{name:'دوم',address:'یزد',buyerCode:'c-01'})).status,409);
  const contract={signed:'2024-01-01',delivery:'2024-03-01',devices:[{model:'پرس اول',serial:'sn-۰۰۱',tonnage:160}],payment:'نقد',rate:0,total:120};
  const first=await write(base+'/contracts',contract);
  assert.equal(first.status,200);
  const contractPath=base+'/contracts/'+first.data.id;
  const state=async()=>(await snapshot(f,p.manager)).buyers.find(b=>b.id===bid);
  const machine=(await state()).machines[0],machinePath=base+'/machines/'+machine.id;
  assert.equal(machine.serial,'SN-001');assert.equal(machine.contractId,first.data.id);
  assert.equal((await write(base+'/contracts',contract)).status,400);
  const updated={...machine,model:'پرس اصلاح‌شده',year:'۱۴۰۳',started:'2024-03-01',technicalNotes:'توضیح فنی'};
  assert.equal((await write(machinePath,updated,'PUT')).status,200);
  assert.equal((await write(machinePath,updated,'PUT')).status,409);
  assert.equal((await state()).contracts[0].devices[0].model,updated.model);
  const service={type:'تعمیر',machineId:machine.id,failureLocation:'پمپ',failureType:'افت فشار',failureCause:'آب‌بندی',technician:'الف',coordinator:'ب',requested:'2024-03-01',finished:'2024-03-03'};
  assert.equal((await write(base+'/services',service)).status,200);
  const attachment={name:'نقشه.pdf',data:Buffer.from('synthetic drawing').toString('base64')};
  for(const kind of ['drawing','drawing','warranty'])assert.equal((await write(machinePath+'/files',{kind,attachment})).status,200);
  const buyer=await state();
  assert.equal(buyer.contacts[0].position,'مدیر تولید');assert.equal(buyer.buyerCode,'C-01');
  assert.equal(buyer.services[0].machineId,machine.id);assert.equal(buyer.services[0].failureCause,'آب‌بندی');
  assert.equal(buyer.machines[0].files.length,3);
  assert.equal((await fetch(f.base+'/api/record-files/'+buyer.machines[0].files[0].id,{headers:{Cookie:p.salesB.cookie}})).status,403);
  const second=await write('buyers',{name:'خریدار دیگر',address:'یزد'});
  assert.equal((await write('buyers/'+second.data.id+'/services',service)).status,404);
  assert.equal((await write(contractPath+'/delivery',{actualDelivery:'2024-03-07'},'PUT')).status,200);
  assert.equal((await write(contractPath,{...contract,devices:buyer.contracts[0].devices},'PUT')).status,200);
  assert.equal((await write(contractPath+'/delivery',{actualDelivery:'2024-03-08'},'PUT')).status,400);
});

test('selected contact dates and next call subjects survive registration, discovery and corrections',async t=>{
  const f=await fixture(t),p=await team(f);
  const {data:{customer:c}}=await f.req('customers','POST',{name:'اوّل',phone:'09123456111',salesId:p.salesA.id,firstContact:'2024-04-01'},p.manager.cookie);
  await f.req('customers/'+c.id,'PUT',{firstContact:'2024-04-03'},p.manager.cookie);
  const task=(await snapshot(f,p.manager)).tasks.find(x=>x.customer_id===c.id);
  assert.equal(task.due,'2024-04-03');
  const result=await act(f,p.salesA,c.id,{type:'complete',taskId:task.id,result:'success',actualDate:'2024-04-04',nextDate:'2024-04-11',nextSubject:'نمونه قالب',note:'تماس',industry:'تولید',product:'قطعه',source:'',readiness:'warm',devices:[{tonnage:160}]});
  assert.equal(result.status,200,JSON.stringify(result.data));
  const events=(await f.req('customers/'+c.id+'/events','GET',undefined,p.manager.cookie)).data.events;
  const e=events.find(e=>e.details.discovery);
  assert.equal(e.details.actualDate,'2024-04-04');
  assert.equal((await act(f,p.salesA,c.id,{type:'editStage',eventId:e.id,actualDate:'2024-04-05',nextSubject:'پرس',source:'سایر',note:'اصلاح تماس'})).status,200);
  const s=await snapshot(f,p.manager);
  assert.equal(s.customers[0].readinessHistory[0].day,'2024-04-05');
  assert.equal(s.tasks.find(t=>t.id===e.details.nextTask).subject,'پرس');
});

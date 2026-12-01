import {randomUUID} from 'node:crypto';
import {date, fail, text} from './domain.js';

export function identifier(value){
  return text(value,100).normalize('NFKC').replace(/[۰-۹٠-٩]/g,d=>String(d.charCodeAt(0)%16)).trim().toUpperCase();
}
export function installMachines(db){
  db.exec(`CREATE TABLE machines(
    id INTEGER PRIMARY KEY, buyer_id INTEGER NOT NULL REFERENCES buyers(id),
    contract_id INTEGER REFERENCES contracts(id), serial TEXT NOT NULL UNIQUE,
    model TEXT NOT NULL, tonnage REAL NOT NULL, data TEXT NOT NULL);
    CREATE INDEX machines_buyer ON machines(buyer_id);
    CREATE UNIQUE INDEX buyer_manual_code ON buyers(json_extract(data,'$.buyerCode'))
      WHERE coalesce(json_extract(data,'$.buyerCode'),'')<>'';
    ALTER TABLE tasks ADD COLUMN subject TEXT NOT NULL DEFAULT '';
    PRAGMA user_version=5;`);
}
export function machineStore(db,{buyer,allowed,transaction,audit,writeFile}){
  function get(bid,id){
    const row=db.prepare('SELECT * FROM machines WHERE buyer_id=? AND id=?').get(bid,id);
    if(!row)fail('دستگاه این مشتری پیدا نشد.',404);
    return row;
  }
  function list(bid){
    return db.prepare('SELECT * FROM machines WHERE buyer_id=? ORDER BY serial').all(bid).map(row=>({
      ...JSON.parse(row.data),id:row.id,model:row.model,serial:row.serial,tonnage:row.tonnage,contractId:row.contract_id,
      files:db.prepare("SELECT id,name,kind FROM record_files WHERE buyer_id=? AND record_id=? AND (kind='warranty' OR kind LIKE 'drawing:%') ORDER BY id").all(bid,row.id)
    }));
  }
  function save(u,bid,id,input,contractId){
    const old=id?get(bid,id):null;
    const serial=identifier(input.serial),model=text(input.model,150),tonnage=Number(input.tonnage);
    if(!serial||!model||!Number.isFinite(tonnage)||tonnage<=0)fail('نام دستگاه، سریال و تناژ مثبت لازم است.');
    const duplicate=db.prepare('SELECT id FROM machines WHERE serial=? AND id<>?').get(serial,id||0);
    if(duplicate)fail('سریال دستگاه قبلاً ثبت شده است.',409);
    const previous=JSON.parse(old?.data||'{}');
    if(input.revision!==undefined&&Number(input.revision)!==(previous.revision||0))fail('دستگاه هم‌زمان ویرایش شده است. پرونده را دوباره باز کنید.',409);
    const year=identifier(input.year??previous.year);
    if(year&&!/^\d{4}$/.test(year))fail('سال ساخت را چهار رقمی وارد کنید.');
    const start=input.started??previous.started;
    const details={year,started:start?date(start):'',technicalNotes:text(input.technicalNotes??previous.technicalNotes,10000),revision:(previous.revision||0)+1};
    const values=[serial,model,tonnage,JSON.stringify(details),contractId??old?.contract_id??null];
    if(old)db.prepare('UPDATE machines SET serial=?,model=?,tonnage=?,data=?,contract_id=? WHERE id=?').run(...values,id);
    else id=Number(db.prepare('INSERT INTO machines(serial,model,tonnage,data,contract_id,buyer_id) VALUES(?,?,?,?,?,?)').run(...values,bid).lastInsertRowid);
    audit(u,'دستگاه',id,old?'ویرایش دستگاه':'ثبت دستگاه',old,{serial,model,tonnage,...details});
    return id;
  }
  function linkContract(u,bid,cid,devices){
    const ids=new Set();
    const entries=devices.map(input=>{
      const match=input.machineId?get(bid,Number(input.machineId)):
        db.prepare('SELECT * FROM machines WHERE buyer_id=? AND serial=?').get(bid,identifier(input.serial));
      if(match?.contract_id&&match.contract_id!==cid)fail('دستگاه در قرارداد دیگری ثبت شده است.');
      const machineId=save(u,bid,match?.id,input,cid);
      if(ids.has(machineId))fail('دستگاه تکراری در قرارداد.');
      ids.add(machineId);
      return {machineId};
    });
    for(const row of db.prepare('SELECT id FROM machines WHERE contract_id=?').all(cid)){
      if(!ids.has(row.id))db.prepare('UPDATE machines SET contract_id=NULL WHERE id=?').run(row.id);
    }
    return entries;
  }
  function writeMachine(u,bid,id,body){
    return transaction(()=>{
      allowed(u,buyer(bid),true);
      return {id:save(u,bid,id,body)};
    });
  }
  function file(u,bid,id,body){
    return transaction(()=>{
      const b=buyer(bid);allowed(u,b,true);get(bid,id);
      if(!['drawing','warranty'].includes(body.kind)||!body.attachment)fail('نوع یا فایل پیوست معتبر نیست.');
      writeFile(u,b,body.kind==='drawing'?'drawing:'+randomUUID():'warranty',id,body.attachment);
      return {id};
    });
  }
  return {list,get,linkContract,writeMachine,machineFile:file};
}

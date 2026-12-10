// Controlled production-handler regression for membership changing between authorization and the selection read.
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {readFileSync,readdirSync,writeFileSync} from 'node:fs'
import {setTimeout as sleep} from 'node:timers/promises'
import {fileURLToPath, URL} from 'node:url'
import console from 'node:console'
import process from 'node:process'
const source=fileURLToPath(new URL('../..',import.meta.url))
const require=createRequire(source+'/package.json')
const {build}=require('esbuild')
const {Miniflare,convertV4MiniflareOptions}=require('miniflare')
const {unstable_splitSqlQuery}=require('wrangler')
const entry=`import worker from './worker/index';let arrived=false;let released=false;export default {async fetch(request,env,ctx){const path=new URL(request.url).pathname;if(path==='/__review/hold'){if(request.method==='POST')released=true;return Response.json({arrived,released})}if(request.headers.get('X-Review-Hold')==='1'){let first=true;const db=new Proxy(env.DB,{get(target,property){if(property==='batch')return async statements=>{if(first){first=false;arrived=true;while(!released)await scheduler.wait(2)}return target.batch(statements)};const value=Reflect.get(target,property,target);return typeof value==='function'?value.bind(target):value}});return worker.fetch(request,{...env,DB:db},ctx)}return worker.fetch(request,env,ctx)}}`
const script=(await build({stdin:{contents:entry,resolveDir:source,sourcefile:'independent-settlement-hold.ts'},bundle:true,format:'esm',platform:'neutral',write:false})).outputFiles[0].text
const mf=new Miniflare(convertV4MiniflareOptions({workers:[{name:'review',modules:true,script,compatibilityDate:'2026-11-23',d1Databases:{DB:'review-race'},bindings:{ALLOW_LOCAL_HTTP:'true',ROOM_DAILY_CREATION_LIMIT:'5'}}]}))
const db=await mf.getD1Database('DB','review');const origin='http://127.0.0.1';let cookie
async function call(path,method='GET',data,headers={}){const response=await mf.dispatchFetch(origin+path,{method,headers:{Origin:origin,'Content-Type':'application/json','X-SplitParty-Finance':'expense-allocation-v4',...(cookie?{Cookie:cookie}:{}),...headers},...(data?{body:JSON.stringify(data)}:{})});const body=await response.json();return {status:response.status,body,cookie:response.headers.get('Set-Cookie')?.split(';')[0]}}
try{
 for(const file of readdirSync(source+'/migrations').filter(f=>f.endsWith('.sql')).sort())await db.batch(unstable_splitSqlQuery(readFileSync(source+'/migrations/'+file,'utf8')).map(s=>db.prepare(s)))
 const guest=await call('/api/session','POST');assert.equal(guest.status,201);cookie=guest.cookie
 const created=await call('/api/rooms','POST',{name:'Controlled pre-selection race',displayName:'Owner'});assert.equal(created.status,201)
 const room=created.body.room;const path='/api/rooms/'+room.id
 const details=await call(path)
 const intent={'X-Membership-Version':String(details.body.room.membershipVersion),'X-Roster-Version':String(details.body.room.rosterVersion)}
 const made=await call(path+'/expenses','POST',{description:'Existing selected input',amount:101,payerId:room.participantId,consumerIds:[room.participantId]},intent);assert.equal(made.status,201)
 const finalize=call(path+'/settlements','POST',{selection:[{expenseId:made.body.expense.id,expectedRevision:1}],confirmed:true},{...intent,'X-Review-Hold':'1'})
 const deadline=Date.now()+5000;while(!(await call('/__review/hold')).body.arrived){assert.ok(Date.now()<deadline);await sleep(5)}
 const before=await db.prepare('SELECT roster_version FROM rooms WHERE id=?').bind(room.id).first()
 const add=await call(path+'/participants','POST',{displayName:'Concurrent profile'});assert.equal(add.status,201)
 const after=await db.prepare('SELECT roster_version FROM rooms WHERE id=?').bind(room.id).first()
 await call('/__review/hold','POST')
 const actual=await finalize
 const selectedStillPresent=await db.prepare('SELECT count(*) n FROM expenses WHERE id=? AND deleted_at IS NULL AND settlement_round_id IS NULL').bind(made.body.expense.id).first('n')
 const rounds=await db.prepare('SELECT count(*) n FROM settlement_rounds WHERE room_id=?').bind(room.id).first('n')
 const expectedStatus=409
 assert.equal(actual.status,expectedStatus);assert.equal(actual.body.error.code,expectedStatus===404?'settlement_expense_not_found':'membership_changed');assert.equal(selectedStillPresent,1);assert.equal(rounds,0)
 const result={repro:'Hold finalization before selection D1 batch, after initial membership+intent validation; insert free profile via production API; release selection',before,after,actual,selectedStillPresent,rounds,expected:{status:409,code:'membership_changed'},scope:'disposable local workerd+D1, all37 migrations; test-only barrier before first selection batch'}
 const refreshed=await call(path)
 const currentIntent={'X-Membership-Version':String(refreshed.body.room.membershipVersion),'X-Roster-Version':String(refreshed.body.room.rosterVersion)}
 const unknown=await call(path+'/settlements','POST',{selection:[{expenseId:'00000000-0000-4000-8000-999999999999',expectedRevision:1}],confirmed:true},currentIntent)
 assert.equal(unknown.status,404);assert.equal(unknown.body.error.code,'settlement_expense_not_found')
 const retry=await call(path+'/settlements','POST',{selection:[{expenseId:made.body.expense.id,expectedRevision:1}],confirmed:true},currentIntent)
 assert.equal(retry.status,201)
 assert.equal(await db.prepare('SELECT count(*) n FROM settlement_rounds WHERE room_id=?').bind(room.id).first('n'),1)
 result.checks=['changed roster is409, not missing expense','unchanged selected expense remains pending after refusal','unknown selection remains404','deliberate refreshed retry commits exactly one final']
 if(process.argv[2])writeFileSync(process.argv[2],JSON.stringify(result,null,2)+'\n')
 console.log(JSON.stringify(result,null,2))
}finally{await mf.dispose()}

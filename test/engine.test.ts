import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Live } from '../src/live.ts';
import { randomBytes } from 'node:crypto';
import Stripe from 'stripe';
import { Store } from '../src/store.ts';
import { Engine } from '../src/engine.ts';
import { Mock } from '../src/mock.ts';
import { eligible, minorUnits, type Invoice, type Method } from '../src/domain.ts';
import { Security } from '../src/security.ts';
function fixture(){
  const db=new Store(':memory:'), mock=new Mock(db), engine=new Engine(db,mock,'tenant');
  db.run("INSERT INTO organizations VALUES('tenant','CLEARING')");
  function invoice(n:number, overrides:Partial<Invoice>={},recurring=true){
    const cycle='2026-'+String(n+1).padStart(2,'0');
    const i=mock.put<Invoice>('invoice:i'+n,{id:'i'+n,tenant:'tenant',number:'INV-'+n,contact:'contact',currency:'AUD',amount:55000,
      status:'AUTHORISED',type:'ACCREC',due:cycle+'-10',description:'Services',...overrides});
    engine.register(i);
    if(!recurring)return i;
    db.run("INSERT OR IGNORE INTO agreements VALUES('a','tenant','contact',70000)");
    db.run("UPDATE invoices SET agreement='a',cycle=? WHERE id=?",cycle,i.id);
    return i;
  }
  async function authorize(method:Method,initial=false){
    const setup=(await engine.beginSetup('i0',method,70000,initial,55000))!;
    mock.put(setup,{...await mock.setup(setup),status:'succeeded'});
    engine.event('simulation',setup,{type:'setup_intent.succeeded',object:setup});
    await engine.work();
    return db.get("SELECT * FROM authorizations WHERE state='active'");
  }
  async function settle(id:string, eventId=id,success=true){
    const intent=await mock.payment(id);
    mock.put(id,{...intent,status:success?'succeeded':'requires_payment_method'});
    engine.event('simulation',eventId,{type:success?'payment_intent.succeeded':'payment_intent.payment_failed',object:id});
    await engine.work();
  }
  return {db,mock,engine,invoice,authorize,settle};
}
test('strict AUD conversion and allowed invoice states',()=>{
  assert.equal(minorUnits('650.05'),65005);
  assert.throws(()=>minorUnits('550.001'));
  const {invoice}=fixture();
  for(const status of ['PAID','VOIDED','DRAFT','SUBMITTED'])assert.throws(()=>eligible(invoice(0,{status})));
  assert.throws(()=>eligible(invoice(0,{amount:0})));
  assert.throws(()=>eligible(invoice(0,{currency:'USD'})));
});
test('invoice links expire, reject tampering and encrypt stored OAuth tokens',()=>{
  const security=new Security(randomBytes(32));
  const data={exp:Date.now()+10000,id:'invoice-a'};
  const signed=security.sign(data);
  assert.deepEqual(security.read(signed),data);
  assert.throws(()=>security.read(signed+'x'));
  assert.throws(()=>security.read(security.sign({...data,exp:0})));
  const ciphertext=security.encrypt({refresh_token:'secret-value'});
  assert.ok(!ciphertext.includes('secret-value'));
  assert.deepEqual(security.decrypt(ciphertext),{refresh_token:'secret-value'});
});
test('Stripe SDK verifies expected raw webhook body and rejects changed content',()=>{
  const stripe=new Stripe('sk_test_fixture');
  const secret='whsec_fixture';
  const payload=JSON.stringify({id:'evt_example',type:'payment_intent.succeeded',livemode:false});
  const header=stripe.webhooks.generateTestHeaderString({payload,secret});
  assert.equal(stripe.webhooks.constructEvent(Buffer.from(payload),header,secret).id,'evt_example');
  assert.throws(()=>stripe.webhooks.constructEvent(Buffer.from(payload+' '),header,secret));
});
test('card uses latest partial balance, reserves atomically and reconciles only after event',async()=>{
  const {db,mock,engine,invoice,settle}=fixture();
  invoice(0,{amount:30000},false);
  await assert.rejects(engine.initiate('i0',undefined,undefined,undefined,55000),/balance changed/);
  const [one,two]=await Promise.allSettled([engine.initiate('i0'),engine.initiate('i0')]);
  assert.equal(Number(one.status==='fulfilled')+Number(two.status==='fulfilled'),1);
  const p=(await engine.initiate('i0'))!;
  assert.equal(p.amount,30000);
  assert.equal(db.get('SELECT count(*) AS count FROM attempts').count,1);
  assert.equal((await mock.invoice('tenant','i0')).amount,30000);
  await settle(p.id,'success');
  await settle(p.id,'success');
  await settle(p.id,'older-failure',false);
  assert.equal((await mock.invoice('tenant','i0')).amount,0);
  assert.equal(db.get('SELECT count(*) AS count FROM reconciliation').count,1);
  assert.equal(db.get('SELECT state FROM attempts').state,'reconciled');
});
for(const method of ['card','au_becs_debit'] as const){
  test(method+' initial and three further cycles with Xero-originated amount changes',async()=>{
    const {db,mock,engine,invoice,authorize,settle}=fixture();
    invoice(0);
    const auth=await authorize(method,true);
    assert.equal(auth.method,method);
    if(method==='au_becs_debit')assert.ok(auth.mandate);
    for(let cycle=0;cycle<=3;cycle++){
      if(cycle){const i=invoice(cycle,{amount:cycle===2?65000:55000});engine.detect(i.due);await engine.work();}
      const p=db.get('SELECT * FROM attempts WHERE invoice=?','i'+cycle);
      assert.equal(p.amount,cycle===2?65000:55000);
      if(method==='au_becs_debit'){
        assert.equal((await mock.payment(p.intent)).status,'processing');
        engine.event('simulation','processing-'+cycle,{type:'payment_intent.processing',object:p.intent});
        await engine.work();
        assert.equal(db.get('SELECT state FROM attempts WHERE id=?',p.id).state,'processing');
      }
      assert.equal(db.get('SELECT xero_payment FROM reconciliation WHERE attempt=?',p.id),undefined);
      await settle(p.intent);
      assert.equal((await mock.invoice('tenant','i'+cycle)).amount,0);
    }
    assert.equal(db.get('SELECT count(*) AS count FROM reconciliation').count,4);
  });
}
test('consent scope, schedule, cap, one-active switch, inactive mandate and cancellation',async()=>{
  const {db,mock,engine,invoice,authorize}=fixture();
  invoice(0);const a=await authorize('card');
  engine.detect('2026-12-31');await engine.work();
  assert.equal(db.get('SELECT count(*) AS n FROM attempts').n,0);
  const i=invoice(1);
  assert.equal(await engine.initiate(i.id,a.id,undefined,'2026-01-01'),undefined);
  invoice(1,{amount:70001});
  assert.equal(await engine.initiate(i.id,a.id,undefined,'2026-12-01'),undefined);
  const b=await authorize('au_becs_debit');
  assert.equal(db.get("SELECT count(*) AS n FROM authorizations WHERE state='active'").n,1);
  assert.equal(await engine.initiate(i.id,a.id,undefined,'2026-12-01'),undefined);
  invoice(1);
  mock.put('revoked:'+b.mandate,true);
  assert.equal(await engine.initiate(i.id,b.id,undefined,'2026-12-01'),undefined);
  assert.equal(db.get('SELECT state FROM authorizations WHERE id=?',b.id).state,'revoked');
  const c=await authorize('card');
  engine.cancel('i0');
  assert.equal(await engine.initiate(i.id,c.id,undefined,'2026-12-01'),undefined);
});
test('processing failure, mismatched event amount, reconciliation outage and resumable retry',async()=>{
  const {db,mock,engine,invoice,authorize,settle}=fixture();
  invoice(0);const a=await authorize('au_becs_debit');
  const i=invoice(1);
  const debit=(await engine.initiate(i.id,a.id,undefined,i.due))!;
  await settle(debit.id,'failure',false);
  assert.equal(db.get('SELECT state FROM attempts WHERE intent=?',debit.id).state,'action_required');
  assert.equal((await mock.invoice('tenant',i.id)).amount,55000);
  assert.equal(db.get('SELECT count(*) AS n FROM reconciliation').n,0);
  const card=invoice(2,{},false);
  const p=(await engine.initiate(card.id))!;
  mock.put(p.id,{...p,status:'succeeded',amount:p.amount+1});
  await assert.rejects(engine.sync(p.id),/identity or amount mismatch/);
  const reconciliation=mock.reconcile.bind(mock);
  mock.reconcile=async()=>{throw new Error('Xero unavailable');};
  mock.put(p.id,p);
  await settle(p.id);
  assert.equal(db.get('SELECT state FROM attempts WHERE intent=?',p.id).state,'succeeded');
  assert.equal((await mock.invoice('tenant',card.id)).amount,55000);
  mock.reconcile=reconciliation;
  db.run("UPDATE jobs SET due=0 WHERE kind='reconcile'");
  await engine.work();
  assert.equal((await mock.invoice('tenant',card.id)).amount,0);
});
test('ambiguous Stripe timeout safely reuses the reserved intent key',async()=>{
  const {db,mock,engine,invoice}=fixture();
  const i=invoice(0,{},false);
  const create=mock.createPayment.bind(mock);
  mock.createPayment=async args=>{await create(args);throw new Error('Stripe network interrupted');};
  await assert.rejects(engine.initiate(i.id));
  mock.createPayment=create;
  const p=(await engine.initiate(i.id))!;
  assert.ok(p.id.endsWith(db.get('SELECT id FROM attempts').id));
  assert.equal(db.get('SELECT count(*) AS n FROM attempts').n,1);
});
test('template discovery only maps an exact configured template and contact',async()=>{
  const {db,engine,invoice}=fixture();
  invoice(0);
  db.run("INSERT INTO templates VALUES('tenant','template-a','a')");
  const source=invoice(1);
  const wrong={...source,id:'other',issued:'2026-03-01',template:'wrong'};
  await engine.discoverInvoice(wrong);
  assert.equal(engine.agreement(wrong.id),undefined);
  const next={...wrong,id:'next',template:'template-a'};
  await engine.discoverInvoice(next);
  assert.equal(engine.agreement(next.id).cycle,'2026-03');
});

test('Xero adapter refreshes an expired OAuth token and rotates encrypted storage',async t=>{
  const db=new Store(':memory:');
  db.run("INSERT INTO organizations VALUES('tenant','CLEARING')");
  const security=new Security(randomBytes(32));
  const provider=new Live(db,security,{STRIPE_SECRET:'sk_test_fixture',STRIPE_PUBLISHABLE:'pk_test_fixture'});
  provider.save('tenant',{access_token:'expired',refresh_token:'original',expires:0,expires_in:1});
  let refreshes=0;
  t.mock.method(globalThis,'fetch',async (path:string,init:RequestInit)=>{
    if(path.startsWith('https://identity.xero.com/')){
      refreshes++;
      assert.equal((init.body as URLSearchParams).get('refresh_token'),'original');
      return Response.json({access_token:'valid',refresh_token:'rotated',expires_in:3600});
    }
    assert.equal((init.headers as Record<string,string>).Authorization,'Bearer valid');
    if(path.endsWith('/Organisation'))return Response.json({Organisations:[{OrganisationID:'tenant',IsDemoCompany:true,CountryCode:'AU',BaseCurrency:'AUD'}]});
    return Response.json({Invoices:[{InvoiceID:'invoice',InvoiceNumber:'INV-100',Contact:{ContactID:'contact'},CurrencyCode:'AUD',
      AmountDue:550,Status:'AUTHORISED',Type:'ACCREC',DueDateString:'2026-11-06',DateString:'2026-11-01'}]});
  });
  const invoices=await Promise.all([provider.invoice('tenant','invoice'),provider.invoice('tenant','invoice')]);
  assert.deepEqual(invoices.map(i=>i.amount),[55000,55000]);
  assert.equal(refreshes,1);
  const stored=db.get('SELECT encrypted FROM oauth').encrypted;
  assert.equal(security.decrypt<{refresh_token:string}>(stored).refresh_token,'rotated');
});
test('reopening the SQLite database recovers an interrupted reconciliation job',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'invoice-restart-'));
  const path=join(directory,'state.sqlite');
  let db=new Store(path);
  try{
    let mock=new Mock(db), engine=new Engine(db,mock,'tenant');
    db.run("INSERT INTO organizations VALUES('tenant','CLEARING')");
    const invoice=mock.put<Invoice>('invoice:original',{id:'original',tenant:'tenant',number:'INV-001',contact:'contact',
      currency:'AUD',amount:55000,status:'AUTHORISED',type:'ACCREC',due:'2026-11-10',description:'Services'});
    engine.register(invoice);
    const intent=(await engine.initiate(invoice.id))!;
    mock.put(intent.id,{...intent,status:'succeeded'});
    await engine.sync(intent.id,true);
    db.run("UPDATE jobs SET state='running' WHERE kind='reconcile'");
    db.db.close();
    db=new Store(path);mock=new Mock(db);engine=new Engine(db,mock,'tenant');
    assert.equal(engine.recoverInterrupted(),1);
    await engine.work();
    assert.equal((await mock.invoice('tenant',invoice.id)).amount,0);
    assert.equal(db.get('SELECT state FROM reconciliation').state,'recorded');
  }finally{
    db.db.close();
    rmSync(directory,{recursive:true,force:true});
  }
});

test('an upgraded reconciliation job preserves its cache deadline through restart and manual scheduling',async t=>{
  const {db,mock,engine,invoice}=fixture();
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  const original=invoice(0,{},false);
  const intent=(await engine.initiate(original.id))!;
  mock.put(intent.id,{...intent,status:'succeeded'});
  await engine.sync(intent.id,true);
  const id=db.get("SELECT id FROM jobs WHERE kind='reconcile'").id;
  const payload=()=>JSON.parse(db.get('SELECT payload FROM jobs WHERE id=?',id).payload);
  const failedAt=now-30000;
  db.run("UPDATE jobs SET state='review',tries=8,due=?,error='Xero PUT Payments (HTTP 400). Recorded account rejection.' WHERE id=?",
    failedAt+128000,id);
  engine.recoverInterrupted();
  assert.equal(payload().xeroRetryAfter,failedAt+365000);
  await engine.retryJob(id);
  await assert.rejects(engine.retryJob(id),/already scheduled/);
  engine.recoverInterrupted();
  now=failedAt+364999;
  await engine.work();
  assert.equal(db.get('SELECT state FROM attempts').state,'succeeded');
  now++;
  await engine.work();
  assert.equal(db.get('SELECT state FROM attempts').state,'reconciled');
  assert.equal(db.get('SELECT count(*) AS n FROM attempts').n,1);
  assert.equal(db.get('SELECT count(*) AS n FROM reconciliation').n,1);
  db.db.close();
});

test('only the verified success event may enqueue reconciliation, even if an older event sees a settled intent',async()=>{
  const {db,mock,engine,invoice}=fixture();
  const i=invoice(0,{},false);
  const p=(await engine.initiate(i.id))!;
  mock.put(p.id,{...p,status:'succeeded'});
  engine.event('simulation','older-processing',{type:'payment_intent.processing',object:p.id});
  await engine.work();
  assert.equal(db.get('SELECT * FROM reconciliation'),undefined);
  engine.event('simulation','actual-success',{type:'payment_intent.succeeded',object:p.id});
  await engine.work();
  assert.equal(db.get('SELECT state FROM reconciliation').state,'recorded');
});

test('checkout binds only the exact monthly template, keeps configured limits and creates no authorization on lookup',async()=>{
  const {db,mock,engine,invoice}=fixture();
  Object.assign(mock,{validateTemplate:async(i:Invoice,id:string)=>id==='monthly' && i.contact==='contact'});
  const first=invoice(0,{template:'monthly',issued:'2026-01-03',reference:'shared'},false);
  const [initial,repeated]=await Promise.all([engine.resolveBilling(first),engine.resolveBilling(first)]);
  assert.equal(initial.id,repeated.id);
  assert.equal(initial.cap,first.amount);
  assert.equal(db.all('SELECT * FROM templates').length,1);
  assert.equal(db.all('SELECT * FROM authorizations').length,0);
  assert.equal(db.all('SELECT * FROM attempts').length,0);
  assert.equal(engine.cardCheckout(first),false);
  db.run('UPDATE agreements SET cap=? WHERE id=?',70000,initial.id);
  const next=invoice(1,{template:'monthly',issued:'2026-02-03',amount:65000},false);
  assert.equal((await engine.resolveBilling(next)).cap,70000);
  assert.equal(engine.agreement(next.id).id,initial.id);
  const unrelated=invoice(2,{reference:'shared'},false);
  assert.equal(await engine.resolveBilling(unrelated),undefined);
  assert.equal(engine.cardCheckout(unrelated),true);
  await assert.rejects(engine.resolveBilling({...next,id:'duplicate'}),/conflicts/);
  await assert.rejects(engine.resolveBilling({...first,template:undefined}),/needs review/);
  await assert.rejects(engine.resolveBilling({...first,template:'weekly'}),/needs review/);
  await assert.rejects(engine.resolveBilling({...next,contact:'different'}),/needs review/);
});

test('first invoice excluded from consent and a canceled failed debit can be paid separately, later covered invoices cannot',async()=>{
  const {db,mock,engine,invoice,authorize}=fixture();
  const first=invoice(0);
  const authorization=await authorize('au_becs_debit',false);
  assert.ok(engine.cardCheckout(first));
  const next=invoice(1);
  assert.equal(engine.cardCheckout(next),false);
  await assert.rejects(engine.initiate(next.id),/recurring agreement/);
  const attempt=(await engine.initiate(next.id,authorization.id,undefined,next.due))!;
  assert.equal(engine.cardCheckout(next),false);
  await mock.cancelPayment(attempt.id);
  await engine.sync(attempt.id);
  assert.ok(engine.cardCheckout(next));
  assert.ok(await engine.initiate(next.id));
  assert.equal(db.all("SELECT * FROM authorizations WHERE state='active'").length,1);
});

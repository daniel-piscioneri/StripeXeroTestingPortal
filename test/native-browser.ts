import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import Stripe from 'stripe';

const work=await mkdtemp(join(tmpdir(),'invoice-native-browser-'));
const origin='http://127.0.0.1:'+ (process.env.NATIVE_BROWSER_TEST_PORT??'39176');
const mailbox=join(work,'fixture-mail.jsonl');
const confirmed=join(work,'fixture-confirmed');
const clearingReady=join(work,'fixture-clearing-ready');
const clockStep=join(work,'fixture-clock-step');
const admin=randomBytes(24).toString('hex');
const server=spawn(process.execPath,['--import','tsx','--import','./test/fixtures/native.mjs','src/server.ts'],{
  env:{...process.env,PORTAL_MODE:'live-test',PORTAL_ORIGIN:origin,PORT:new URL(origin).port,BIND_ADDRESS:'127.0.0.1',
    DATABASE_PATH:join(work,'fixture.sqlite'),PORTAL_KEY:randomBytes(32).toString('base64'),ADMIN_TOKEN:admin,
    XERO_AUTH_MODE:'custom',XERO_TENANT_ID:'10000000-0000-0000-0000-000000000001',XERO_TEST_TENANT_CONFIRMED:'yes',XERO_ORGANISATION_ID:'10000000-0000-0000-0000-000000000001',
    XERO_CLIENT_ID:'fixture',XERO_CLIENT_SECRET:'fixture',XERO_CLEARING_CODE:'DEMO',EXCLUSIVE_XERO_PAYMENT_WRITER:'yes',
    STRIPE_SECRET:'sk_test_fixture',STRIPE_PUBLISHABLE:'pk_test_fixture',STRIPE_WEBHOOK_SECRET:'whsec_fixture',
    SMTP_HOST:'fixture.invalid',SMTP_PORT:'587',SMTP_USER:'fixture',SMTP_PASSWORD:'fixture',SMTP_FROM:'fixture@example.com',
    FIXTURE_MAIL:mailbox,FIXTURE_CONFIRMED:confirmed,FIXTURE_CLEARING_READY:clearingReady,FIXTURE_CLOCK_STEP:clockStep}
});
let startup='';
server.stderr.on('data',data=>{startup+=String(data);});
let browser:Awaited<ReturnType<typeof chromium.launch>>|undefined;
async function post(path:string,body:unknown,token=''){
  return fetch(origin+'/api/'+path,{method:'POST',headers:{
    'Content-Type':'application/json',Origin:origin,...(token?{Authorization:'Bearer '+token}:{})},body:JSON.stringify(body)});
}
async function waitFor<T>(read:()=>Promise<T|undefined>):Promise<T>{
  for(let i=0;i<60;i++){
    const value=await read();
    if(value!==undefined)return value;
    if(server.exitCode!==null)throw new Error(startup);
    await setTimeout(150);
  }
  throw new Error('Fixture did not become available. '+startup);
}

try{
  await waitFor(async()=>{try{return (await fetch(origin+'/api/config')).ok||undefined;}catch{return undefined;}});
  const unrelated={id:'XERO-NATIVE-100',agreement:'fixture-contract',cycle:'2026-11',cap:70000};
  assert.equal((await post('admin/xero-invoice',{number:unrelated.id})).status,403);
  const readOnly=await post('admin/xero-invoice',{number:unrelated.id},admin);
  assert.equal(readOnly.status,200);
  assert.deepEqual(await readOnly.json(),{number:unrelated.id,status:'AUTHORISED',currency:'AUD',amount:64137,
    due:'2026-11-26',hasContactEmail:true,billingType:'one-time'});
  assert.equal((await post('admin/map',unrelated,admin)).status,409);
  const before=await (await fetch(origin+'/api/admin/state',{headers:{Authorization:'Bearer '+admin}})).json();
  assert.ok(!before.invoices.some((invoice:{number:string})=>invoice.number===unrelated.id));
  assert.equal((await post('admin/link',{id:'10000000-0000-0000-0000-000000000005'},admin)).status,404);
  assert.equal((await post('admin/seed',{method:'once',cycle:0},admin)).status,404);
  assert.equal((await post('lookup',{number:'XERO-REPEAT 1049'})).status,403);

  browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH??'/usr/bin/chromium',args:['--no-sandbox','--disable-dev-shm-usage']});
  const page=await browser.newPage({viewport:{width:390,height:844}});
  page.setDefaultTimeout(10000);
  await page.goto(origin+'/admin');
  await page.getByLabel('Dashboard access token').fill(admin);
  await page.getByRole('button',{name:'Unlock'}).click();
  await page.getByLabel('Invoice number in Xero').fill(unrelated.id);
  await page.getByRole('button',{name:'Find in Xero'}).click();
  await page.locator('#xero-result').getByText(/XERO-NATIVE-100.*641\.37.*Contact email on file/).waitFor();
  await page.goto(origin+'/');
  assert.equal(await page.getByText(/valid invoice access link/i).count(),0);
  await page.getByLabel('Invoice number',{exact:true}).fill('XERO-NATIVE-100');
  await page.getByLabel('Xero contact email').fill('wrong@example.com');
  await page.getByRole('button',{name:'Send verification code'}).click();
  await page.getByText(/If the details match Xero/).waitFor();
  assert.ok(!await page.locator('#summary').isVisible());
  await page.getByLabel('Verification code',{exact:true}).fill('000000');
  await page.getByRole('button',{name:'Verify email'}).click();
  await page.getByText(/code is incorrect or expired/).waitFor();

  await page.getByLabel('Xero contact email').fill('XERO-DEMO@example.com');
  const pending=page.waitForResponse(r=>r.url().endsWith('/verification/start')&&r.status()===202);
  await page.getByRole('button',{name:'Send a new code'}).click();
  const {challenge}=await (await pending).json();
  await page.getByText('Request reference '+challenge.slice(0,8),{exact:false}).waitFor();
  const email=await waitFor(async()=>{
    try{return JSON.parse((await readFile(mailbox,'utf8')).trim());}catch{return undefined;}
  });
  assert.equal(email.address,'xero-demo@example.com');
  await page.getByLabel('Verification code',{exact:true}).fill(email.code);
  const redemption=page.waitForResponse(r=>r.url().endsWith('/verification/confirm')&&r.status()===200);
  await page.getByRole('button',{name:'Verify email'}).click();
  const {token}=await (await redemption).json();
  await page.locator('#invoice').getByText('XERO-NATIVE-100',{exact:true}).waitFor();
  await page.locator('#amount').getByText(/AUD\s*641\.37/).waitFor();
  assert.equal((await post('verification/confirm',{challenge,code:email.code})).status,401);
  assert.equal((await post('lookup',{number:'XERO-REPEAT 1049'},token)).status,404);
  await page.getByRole('heading',{name:'One-time card payment'}).waitFor();
  assert.ok(!await page.locator('#methods').isVisible());
  assert.equal((await post('setup',{method:'card',consent:true,initial:false,cap:64137},token)).status,409);
  await page.reload();
  await page.locator('#amount').getByText(/AUD\s*641\.37/).waitFor();
  // Browser and provider doubles keep this test isolated from Stripe and the Xero website.
  await page.route('https://js.stripe.com/v3/',route=>route.fulfill({contentType:'application/javascript',body:
    "window.Stripe=()=>({elements:()=>({create:()=>({mount(){},destroy(){}}),submit:async()=>({})}),confirmPayment:async()=>({}),confirmSetup:async()=>({})});"}));
  await page.getByRole('button',{name:'Continue to payment'}).click();
  await page.getByRole('button',{name:'Confirm payment'}).click();
  await page.getByText(/Payment submitted/).waitFor();
  const invoiceState=async()=> (await (await post('admin/xero-invoice',{number:'XERO-NATIVE-100'},admin)).json());
  assert.equal((await invoiceState()).amount,64137);
  await writeFile(confirmed,'test confirmation');
  const payload=JSON.stringify({id:'evt_fixture_paid',type:'payment_intent.succeeded',livemode:false,data:{object:{id:'pi_fixture'}}});
  const headers={'Content-Type':'application/json','Stripe-Signature':Stripe.webhooks.generateTestHeaderString({payload,secret:'whsec_fixture'})};
  for(let n=0;n<2;n++)assert.equal((await fetch(origin+'/webhooks/stripe',{method:'POST',headers,body:payload})).status,200);
  const job=await waitFor(async()=>{
    const dashboard=await (await fetch(origin+'/api/admin/state',{headers:{Authorization:'Bearer '+admin}})).json();
    return dashboard.jobs.find((j:{kind:string;error?:string})=>j.kind==='reconcile' && j.error);
  });
  assert.equal(job.state,'queued');
  assert.equal(job.invoice_number,'XERO-NATIVE-100');
  assert.equal(job.amount,64137);
  assert.match(job.error,/PUT Payments \(HTTP 400\).*XERO_CLEARING_CODE.*abbaface/);
  assert.match(job.error,/code DEMO \(CURRENT\), currently enabled for payments/);
  assert.doesNotMatch(job.error,/@|Private|private-bank-number/);
  assert.ok(job.retry_after>Date.now()+350000);
  assert.equal((await invoiceState()).amount,64137);
  assert.equal((await post('admin/retry',{id:job.id})).status,403);
  assert.equal((await post('admin/retry',{id:job.id},admin)).status,409);
  const operator=await browser.newPage();
  await operator.goto(origin+'/admin');
  await operator.getByLabel('Dashboard access token').fill(admin);
  await operator.getByRole('button',{name:'Unlock'}).click();
  const jobRow=operator.getByRole('row').filter({hasText:job.id});
  await jobRow.getByText('XERO-NATIVE-100',{exact:true}).waitFor();
  assert.equal(await jobRow.getByRole('button').count(),0);
  await writeFile(clockStep,'1');
  await waitFor(async()=>{
    const snapshot=await (await fetch(origin+'/api/admin/state',{headers:{Authorization:'Bearer '+admin}})).json();
    return snapshot.jobs.find((j:{id:string;state:string})=>j.id===job.id && j.state==='review');
  });
  await operator.getByRole('button',{name:'Refresh dashboard',exact:true}).click();
  const retried=operator.waitForResponse(r=>r.url().endsWith('/api/admin/retry'));
  await jobRow.getByRole('button',{name:'Schedule reconciliation retry'}).click();
  assert.equal((await retried).status(),200);
  await operator.close();
  await writeFile(clearingReady,'fixture account enabled');
  assert.equal((await invoiceState()).amount,64137);
  await writeFile(clockStep,'2');
  await waitFor(async()=> (await invoiceState()).status==='PAID'?true:undefined);
  await rm(clockStep);
  assert.equal((await invoiceState()).amount,0);
  const state=await (await fetch(origin+'/api/admin/state',{headers:{Authorization:'Bearer '+admin}})).json();
  assert.ok(state.audit.some((entry:{action:string;subject:string})=>entry.action==='Verification email accepted by SMTP' && entry.subject===challenge));
  assert.equal(state.reconciliation.length,1);
  assert.equal(state.reconciliation[0].xero_payment,'fixture-xero-payment');
  assert.equal(state.reconciliation[0].invoice_number,'XERO-NATIVE-100');
  assert.equal(state.attempts.length,1);
  assert.equal((await post('admin/retry',{id:job.id},admin)).status,409);
  await page.getByRole('button',{name:'Verify another invoice'}).click();
  await page.getByRole('button',{name:'Send verification code'}).waitFor();
  assert.ok(!await page.locator('#summary').isVisible());
  await page.getByLabel('Invoice number',{exact:true}).fill('XERO-REPEAT 1049');
  await page.getByLabel('Xero contact email').fill(email.address);
  await page.getByRole('button',{name:'Send verification code'}).click();
  const nextCode=await waitFor(async()=>{
    const messages=(await readFile(mailbox,'utf8')).trim().split('\n');
    return messages.length===2?JSON.parse(messages[1]).code:undefined;
  });
  await page.getByLabel('Verification code',{exact:true}).fill(nextCode);
  const nextRedemption=page.waitForResponse(r=>r.url().endsWith('/verification/confirm')&&r.status()===200);
  await page.getByRole('button',{name:'Verify email'}).click();
  const monthlyToken=(await (await nextRedemption).json()).token;
  await page.getByRole('heading',{name:'Monthly recurring payments'}).waitFor();
  await page.getByText('fixture-monthly-reference',{exact:true}).waitFor();
  assert.ok(!await page.getByLabel('I authorize monthly collections.').isChecked());
  assert.equal((await post('pay',{amount:64137},monthlyToken)).status,409);
  assert.equal((await post('setup',{method:'card',cap:64137,initial:false,consent:false},monthlyToken)).status,400);
  await page.getByRole('radio',{name:'Australian BECS Direct Debit'}).check();
  await page.getByLabel('I authorize monthly collections.').check();
  await page.getByRole('button',{name:'Continue to authorization'}).click();
  await page.getByRole('button',{name:'Confirm authorization'}).click();
  await page.getByText(/Authorization submitted/).waitFor();
  const setupEvent=JSON.stringify({id:'evt_fixture_setup',type:'setup_intent.succeeded',livemode:false,data:{object:{id:'seti_fixture'}}});
  const setupHeaders={'Content-Type':'application/json','Stripe-Signature':Stripe.webhooks.generateTestHeaderString({payload:setupEvent,secret:'whsec_fixture'})};
  assert.equal((await fetch(origin+'/webhooks/stripe',{method:'POST',headers:setupHeaders,body:setupEvent})).status,200);
  await waitFor(async()=>{
    const status=await (await fetch(origin+'/api/status',{headers:{Authorization:'Bearer '+monthlyToken}})).json();
    return status.authorization?.state==='active'?true:undefined;
  });
  await page.reload();
  await page.getByText('Monthly authorization active.').waitFor();
  assert.ok(!await page.getByRole('button',{name:'Continue to authorization'}).isVisible());
  const final=await (await fetch(origin+'/api/admin/state',{headers:{Authorization:'Bearer '+admin}})).json();
  assert.equal(final.authorizations.length,1);
  assert.equal(final.attempts.length,1); // Only the one-off was explicitly paid.
  console.log('PASS automatic one-time and monthly checkout routing without an operator mapping');
  console.log('PASS native-mode email verification, exact Xero lookup, payment confirmation and signed webhook reconciliation with stubbed providers');
}finally{
  await browser?.close();
  if(server.exitCode===null){server.kill();await once(server,'exit');}
  await rm(work,{recursive:true,force:true});
}

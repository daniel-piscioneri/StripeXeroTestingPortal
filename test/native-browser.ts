import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { chromium } from 'playwright-core';

const work=await mkdtemp(join(tmpdir(),'invoice-native-browser-'));
const origin='http://127.0.0.1:'+ (process.env.NATIVE_BROWSER_TEST_PORT??'39176');
const mailbox=join(work,'fixture-mail.jsonl');
const admin=randomBytes(24).toString('hex');
const server=spawn(process.execPath,['--import','tsx','--import','./test/fixtures/native.mjs','src/server.ts'],{
  env:{...process.env,PORTAL_MODE:'live-test',PORTAL_ORIGIN:origin,PORT:new URL(origin).port,BIND_ADDRESS:'127.0.0.1',
    DATABASE_PATH:join(work,'fixture.sqlite'),PORTAL_KEY:randomBytes(32).toString('base64'),ADMIN_TOKEN:admin,
    XERO_AUTH_MODE:'custom',XERO_TENANT_ID:'10000000-0000-0000-0000-000000000001',XERO_TEST_TENANT_CONFIRMED:'yes',XERO_ORGANISATION_ID:'10000000-0000-0000-0000-000000000001',
    XERO_CLIENT_ID:'fixture',XERO_CLIENT_SECRET:'fixture',XERO_CLEARING_CODE:'DEMO',EXCLUSIVE_XERO_PAYMENT_WRITER:'yes',
    STRIPE_SECRET:'sk_test_fixture',STRIPE_PUBLISHABLE:'pk_test_fixture',STRIPE_WEBHOOK_SECRET:'whsec_fixture',
    SMTP_HOST:'fixture.invalid',SMTP_PORT:'587',SMTP_USER:'fixture',SMTP_PASSWORD:'fixture',SMTP_FROM:'fixture@example.com',FIXTURE_MAIL:mailbox}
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
  assert.equal((await post('admin/map',unrelated,admin)).status,409);
  const mapping=await post('admin/map',{...unrelated,id:'XERO-NATIVE-101'},admin);
  assert.equal(mapping.status,200);
  assert.equal((await mapping.json()).template,'10000000-0000-0000-0000-000000000003');
  assert.equal((await post('admin/link',{id:'10000000-0000-0000-0000-000000000005'},admin)).status,404);
  assert.equal((await post('admin/seed',{method:'once',cycle:0},admin)).status,404);
  assert.equal((await post('lookup',{number:'XERO-NATIVE-101'})).status,403);

  browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH??'/usr/bin/chromium',args:['--no-sandbox','--disable-dev-shm-usage']});
  const page=await browser.newPage({viewport:{width:390,height:844}});
  page.setDefaultTimeout(10000);
  await page.goto(origin+'/');
  await page.getByLabel('Invoice number',{exact:true}).fill('XERO-NATIVE-101');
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
  const email=await waitFor(async()=>{
    try{return JSON.parse((await readFile(mailbox,'utf8')).trim());}catch{return undefined;}
  });
  assert.equal(email.address,'xero-demo@example.com');
  await page.getByLabel('Verification code',{exact:true}).fill(email.code);
  const redemption=page.waitForResponse(r=>r.url().endsWith('/verification/confirm')&&r.status()===200);
  await page.getByRole('button',{name:'Verify email'}).click();
  const {token}=await (await redemption).json();
  await page.locator('#invoice').getByText('XERO-NATIVE-101',{exact:true}).waitFor();
  await page.locator('#amount').getByText(/AUD\s*641\.37/).waitFor();
  assert.equal((await post('verification/confirm',{challenge,code:email.code})).status,401);
  assert.equal((await post('lookup',{number:'XERO-NATIVE-100'},token)).status,404);
  await page.getByRole('radio',{name:/Set up monthly/}).check();
  await page.getByRole('radio',{name:'Australian BECS Direct Debit'}).waitFor();
  await page.getByRole('radio',{name:'Credit or debit card'}).waitFor();
  await page.reload();
  await page.locator('#amount').getByText(/AUD\s*641\.37/).waitFor();
  await page.getByRole('button',{name:'Verify another invoice'}).click();
  await page.getByRole('button',{name:'Send verification code'}).waitFor();
  assert.ok(!await page.locator('#summary').isVisible());
  console.log('PASS native-mode browser verification, exact contact and invoice binding, and template mapping with stubbed providers');
}finally{
  await browser?.close();
  if(server.exitCode===null){server.kill();await once(server,'exit');}
  await rm(work,{recursive:true,force:true});
}

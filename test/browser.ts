import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Page } from 'playwright-core';
const dir=await mkdtemp(join(tmpdir(),'invoice-browser-'));
const origin='http://127.0.0.1:'+ (process.env.BROWSER_TEST_PORT??'39172');
const admin=randomBytes(24).toString('hex');
const server=spawn(process.execPath,['--import','tsx','src/server.ts'],{env:{...process.env,PORTAL_MODE:'mock',PORTAL_ORIGIN:origin,
  LOCAL_SAMPLE_INVOICE:'yes',PORT:new URL(origin).port,BIND_ADDRESS:'127.0.0.1',PORTAL_KEY:randomBytes(32).toString('base64'),ADMIN_TOKEN:admin,DATABASE_PATH:join(dir,'test.sqlite')}});
let log='';
server.stderr.on('data',b=>{log+=String(b);});
async function until(check:()=>Promise<boolean>){
  for(let i=0;i<80;i++){if(await check())return;await new Promise(resolve=>setTimeout(resolve,150));}
  throw new Error('Condition timed out. '+log);
}
async function api(path:string,body?:unknown,auth=admin,code=200){
  const res=await fetch(origin+'/api/'+path,{method:body===undefined?'GET':'POST',
    headers:{Origin:origin,Authorization:'Bearer '+auth,...(body===undefined?{}:{'Content-Type':'application/json'})},
    body:body===undefined?undefined:JSON.stringify(body)});
  const value=await res.json();
  assert.equal(res.status,code,JSON.stringify(value));
  return value;
}
let browser:Awaited<ReturnType<typeof chromium.launch>>|undefined;
try{
  await until(async()=>fetch(origin+'/api/config').then(r=>r.ok).catch(()=>false));
  browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH??'/usr/bin/chromium',args:['--no-sandbox','--disable-dev-shm-usage']});
  const page=await browser.newPage({viewport:{width:390,height:844}});
  page.setDefaultTimeout(10000);
  await page.goto(origin+'/admin');
  await page.getByLabel('Dashboard access token').fill(admin);
  await page.getByRole('button',{name:'Unlock'}).click();
  await page.getByText('Connections',{exact:true}).waitFor();
  await page.getByRole('button',{name:'Create invoice'}).click();
  const link=page.getByRole('link',{name:'Open invoice payment link'});
  await link.waitFor();
  const first={link:(await link.getAttribute('href'))!,number:'INV-ONCE-100'};
  const second=await api('admin/seed',{method:'once',cycle:1});
  assert.equal(second.number,'INV-ONCE-101');
  async function lookup(page:Page,fixture:{link:string;number:string}){
    await page.goto(origin+'/');
    await page.goto(fixture.link);
    await page.waitForURL(origin+'/');
    await page.getByLabel('Invoice number').fill(fixture.number);
    await page.getByRole('button',{name:'Look up'}).click();
    await page.getByText(/AUD\s*550\.00/).waitFor({timeout:4000}).catch(async error=>{console.error(await page.locator("body").innerText());throw error;});
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  }
  const payer=await browser.newPage({viewport:{width:390,height:844}});
  await payer.goto(origin);
  await payer.getByLabel('Invoice number').fill(second.number);
  await payer.getByRole('button',{name:'Look up'}).click();
  await payer.getByText('A valid invoice access link is required.').waitFor();
  await api('admin/state',undefined,'invalid',403);
  await api('lookup',{number:'WRONG'},first.link.split('#')[1],404);
  await api('lookup',{number:second.number},first.link.split('#')[1],404);
  await lookup(payer,first);
  await payer.getByRole('button',{name:'Continue to payment'}).click();
  await payer.getByRole('button',{name:'Confirm payment'}).click();
  await payer.getByText('Payment confirmed and recorded in Xero.').waitFor();
  await api('lookup',{number:first.number},first.link.split('#')[1],409);
  console.log('PASS browser one-time card, access controls and invoice balance');
  await page.getByRole('button',{name:'Refresh dashboard'}).click();
  const row=page.getByRole('row').filter({hasText:second.number});
  await row.getByRole('button',{name:'Open payment page'}).click();
  await page.waitForFunction(number=>document.querySelector<HTMLInputElement>('#number')?.value===number,second.number);
  await page.getByRole('button',{name:'Look up'}).click();
  await page.locator('#invoice').getByText(second.number,{exact:true}).waitFor();
  await page.locator('#amount').getByText(/AUD\s*550\.00/).waitFor();
  console.log('PASS browser dashboard invoice action, signed access and prefilled INV-ONCE-101');
  const sample=await browser.newPage({viewport:{width:390,height:844}});
  await sample.goto(origin);
  const loadSample=sample.getByRole('button',{name:'Load sample invoice'});
  await loadSample.click();
  await sample.locator('#invoice').getByText(/^INV-SAMPLE-/).waitFor();
  await sample.locator('#amount').getByText(/AUD\s*550\.00/).waitFor();
  const paidNumber=await sample.locator('#invoice').textContent();
  assert.equal(sample.url(),origin+'/');
  await sample.getByRole('button',{name:'Continue to payment'}).click();
  await sample.getByRole('button',{name:'Confirm payment'}).click();
  await sample.getByText('Payment confirmed and recorded in Xero.').waitFor();
  await loadSample.click();
  await sample.locator('#amount').getByText(/AUD\s*550\.00/).waitFor();
  assert.notEqual(await sample.locator('#invoice').textContent(),paidNumber);
  await sample.close();
  console.log('PASS browser direct sample loading, simulated payment and a fresh sample after payment');
  for(const method of ['card','au_becs_debit']){
    const f=await api('admin/seed',{method,cycle:0});
    await lookup(payer,f);
    await payer.getByRole('heading',{name:'Monthly recurring payments'}).waitFor();
    await payer.getByRole('radio',{name:method==='card'?'Credit or debit card':'Australian BECS Direct Debit'}).check();
    await payer.getByLabel('I authorize monthly collections.').check();
    await payer.getByLabel('Also collect the current invoice balance.').check();
    await payer.getByRole('button',{name:'Continue to authorization'}).click();
    await payer.getByRole('button',{name:'Confirm authorization'}).click();
    await payer.getByText('Authorization submitted.',{exact:false}).waitFor();
    for(let cycle=0;cycle<=3;cycle++){
      if(cycle)await api('admin/seed',{method,cycle});
      const id='demo-'+method+'-'+cycle;
      const get=async()=>(await api('admin/state')).attempts.filter((p:{invoice:string})=>p.invoice===id);
      const state=method==='card'?'reconciled':'processing';
      await until(async()=>((await get())[0]?.state===state));
      let [p]=await get();
      assert.equal(p.amount,cycle===2?65000:55000);
      if(method==='au_becs_debit'){
        assert.equal((await api('admin/state')).invoices.find((i:{id:string})=>i.id===id).amount,p.amount);
        await api('admin/settle',{id:p.intent});
      }
      await api('admin/detect',{});
      const all=await get();
      assert.equal(all.length,1);
      [p]=all;
      assert.equal(p.state,'reconciled');
      const dashboard=await api('admin/state');
      assert.equal(dashboard.invoices.find((i:{id:string})=>i.id===id).amount,0);
      assert.equal(dashboard.reconciliation.filter((r:{attempt:string})=>r.attempt===p.id).length,1);
    }
    console.log('PASS browser '+method+' setup, initial payment, three subsequent cycles, duplicate prevention and reconciliation');
  }
}finally{
  await browser?.close();
  if(server.exitCode===null){server.kill();await once(server,'exit');}
  await rm(dir,{recursive:true,force:true});
}

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { Security } from '../src/security.ts';
import { Store } from '../src/store.ts';
import type { Invoice } from '../src/domain.ts';
import { Live } from '../src/live.ts';
import { Verification } from '../src/verification.ts';

function verifierFixture(sendOverride?:(address:string,code:string)=>Promise<void>){
  const db=new Store(':memory:');
  const invoice:Invoice={id:'xero-existing',number:'INV/101',tenant:'demo',contact:'contact',currency:'AUD',
    amount:64137,status:'AUTHORISED',type:'ACCREC',due:'2026-12-01',description:'Quarterly hosting'};
  const sent:{address:string;code:string}[]=[];
  let now=Date.now();
  let address='Xero.Customer@example.com';
  const adapter={
    invoiceByNumber:async (_tenant:string,number:string)=>({...invoice,number:number==='missing'?'other':invoice.number}),
    invoice:async ()=>invoice,
    contactEmail:async ()=>address
  };
  const send=sendOverride??(async (address:string,code:string)=>{sent.push({address,code});});
  const verification=new Verification(db,new Security(randomBytes(32)),'demo',adapter,send,()=>now);
  return {verification,sent,db,invoice,advance:(milliseconds:number)=>now+=milliseconds,changeEmail:(next:string)=>address=next};
}

test('only the Xero contact mailbox receives a code and only one request can redeem it',async()=>{
  const {verification,sent,db}=verifierFixture();
  const wrong=verification.start('INV/101','wrong@example.com','tester');
  const missing=verification.start('missing','xero.customer@example.com','tester');
  await Promise.all([wrong.delivery,missing.delivery]);
  assert.equal(sent.length,0);
  assert.match(db.get('SELECT action FROM audit WHERE subject=?',wrong.challenge).action,/check the primary Xero contact email/);
  assert.match(db.get('SELECT action FROM audit WHERE subject=?',missing.challenge).action,/invoice unavailable/);
  assert.equal(db.get('SELECT count(*) AS total FROM invoice_challenges').total,0);
  assert.match(wrong.challenge,/^[a-f0-9-]{36}$/);
  const pending=verification.start('INV/101','xero.customer@example.com','tester');
  await pending.delivery;
  assert.equal(db.get('SELECT action FROM audit WHERE subject=?',pending.challenge).action,'Verification email accepted by SMTP');
  const [{code,address}]=sent;
  assert.match(code,/^\d{6}$/);
  assert.equal(address,'Xero.Customer@example.com');
  const stored=db.get('SELECT * FROM invoice_challenges');
  assert.notEqual(stored.code_mac,code);
  assert.notEqual(stored.email_mac,address);
  const outcomes=await Promise.allSettled([verification.verify(pending.challenge,code),verification.verify(pending.challenge,code)]);
  const success=outcomes.find(o=>o.status==='fulfilled');
  assert.equal(success?.value.invoice.amount,64137);
  assert.equal(outcomes.filter(o=>o.status==='fulfilled').length,1);
  assert.equal(db.get('SELECT count(*) AS total FROM invoice_challenges').total,0);
});
test('SMTP rejection is recorded privately, removes the code, and redacts raw provider details',async()=>{
  const {verification,db}=verifierFixture(async(address,code)=>{
    throw Object.assign(new Error('private email '+address+' code '+code),{code:'EAUTH',responseCode:535});
  });
  const request=verification.start('INV/101','xero.customer@example.com','tester');
  await request.delivery;
  assert.equal(db.get('SELECT count(*) AS total FROM invoice_challenges').total,0);
  const record=db.get('SELECT * FROM audit WHERE subject=?',request.challenge);
  assert.equal(record.action,'Verification email — SMTP login rejected. Check SMTP_USER and SMTP_PASSWORD. (SMTP 535)');
});
test('verification rejects expired codes, changed Xero addresses and exhausted attempts',async()=>{
  const {verification,sent,advance,changeEmail}=verifierFixture();
  const old=verification.start('INV/101','xero.customer@example.com','tester');
  await old.delivery;
  advance(600001);
  await assert.rejects(verification.verify(old.challenge,sent.at(-1)!.code),/incorrect or expired/);
  const newCode=verification.start('INV/101','xero.customer@example.com','tester');
  await newCode.delivery;
  changeEmail('changed@example.com');
  await assert.rejects(verification.verify(newCode.challenge,sent.at(-1)!.code),/incorrect or expired/);
  const attempts=verification.start('INV/101','changed@example.com','tester');
  await attempts.delivery;
  const real=sent.at(-1)!.code;
  for(let i=0;i<5;i++)await assert.rejects(verification.verify(attempts.challenge,real==='000000'?'111111':'000000'),/incorrect or expired/);
  await assert.rejects(verification.verify(attempts.challenge,real),/incorrect or expired/);
});
test('verification throttles mailbox abuse behind the generic response',async()=>{
  const {verification,sent}=verifierFixture();
  for(let i=0;i<6;i++)await verification.start('INV/101','xero.customer@example.com','tester-'+i).delivery;
  assert.equal(sent.length,5);
});
test('custom connection uses client credentials and rejects a mismatched or non-demo organisation before accounting calls',async t=>{
  const db=new Store(':memory:');
  const live=new Live(db,new Security(randomBytes(32)),{XERO_AUTH_MODE:'custom',XERO_CLIENT_ID:'test-id',XERO_CLIENT_SECRET:'test-secret',
    STRIPE_SECRET:'sk_test_placeholder',STRIPE_PUBLISHABLE:'pk_test_placeholder'});
  let organisation={OrganisationID:'wrong-org',IsDemoCompany:true,CountryCode:'AU',BaseCurrency:'AUD'};
  let accounting=0;
  let grants=0;
  t.mock.method(globalThis,'fetch',async (url:string,init:RequestInit)=>{
    if(url.startsWith('https://identity.xero.com/')){
      assert.equal((init.body as URLSearchParams).get('grant_type'),'client_credentials');
      grants++;
      return Response.json({access_token:'short-lived',expires_in:1800});
    }
    const headers=new Headers(init.headers);
    assert.equal(headers.get('authorization'),'Bearer short-lived');
    assert.equal(headers.get('xero-tenant-id'),null);
    if(url.endsWith('/Organisation'))return Response.json({Organisations:[organisation]});
    accounting++;
    const query=new URL(url);
    assert.equal(query.pathname,'/api.xro/2.0/Invoices');
    assert.equal(query.searchParams.get('InvoiceNumbers'),'INV/101');
    return Response.json({Invoices:[{InvoiceID:'native',InvoiceNumber:'INV/101',Contact:{ContactID:'native-contact'},CurrencyCode:'AUD',
      AmountDue:641.37,Status:'AUTHORISED',Type:'ACCREC',RepeatingInvoiceID:'native-template'}]});
  });
  await assert.rejects(live.invoiceByNumber('native-org','INV/101'),/Australian Demo Company/);
  organisation={...organisation,OrganisationID:'native-org',IsDemoCompany:false};
  await assert.rejects(live.invoiceByNumber('native-org','INV/101'),/Australian Demo Company/);
  organisation={...organisation,IsDemoCompany:true,CountryCode:'NZ'};
  await assert.rejects(live.invoiceByNumber('native-org','INV/101'),/Australian Demo Company/);
  assert.equal(accounting,0);
  organisation={...organisation,CountryCode:'AU'};
  assert.equal((await live.invoiceByNumber('native-org','INV/101')).amount,64137);
  assert.equal(accounting,1);
  assert.equal(grants,1);
});

test('Xero reconciliation sends the original invoice ID, fixed payment date, and exact amount',async t=>{
  const tenant='native-org';
  const {invoice}=verifierFixture();
  invoice.tenant=tenant;
  const live=new Live(new Store(':memory:'),new Security(randomBytes(32)),{XERO_AUTH_MODE:'custom',
    STRIPE_SECRET:'sk_test_placeholder',STRIPE_PUBLISHABLE:'pk_test_placeholder'});
  let posted=0;
  t.mock.method(globalThis,'fetch',async (url:string,init:RequestInit)=>{
    if(url.startsWith('https://identity.xero.com/'))return Response.json({access_token:'token',expires_in:1800});
    if(url.endsWith('/Organisation'))return Response.json({Organisations:[{OrganisationID:tenant,IsDemoCompany:true,CountryCode:'AU',BaseCurrency:'AUD'}]});
    if(init.method==='GET'){
      const filter=new URL(url).searchParams.get('where');
      assert.equal(filter,'Reference=="Stripe pi_fixture"');
      return Response.json({Payments:[]});
    }
    posted++;
    assert.equal(init.method,'PUT');
    assert.equal(new Headers(init.headers).get('idempotency-key'),'pi_fixture');
    assert.deepEqual(JSON.parse(String(init.body)),{Payments:[{Invoice:{InvoiceID:invoice.id},Account:{Code:'499'},
      Date:'2026-11-26',Amount:641.37,Reference:'Stripe pi_fixture'}]});
    return Response.json({Payments:[{PaymentID:'fixture-reconciliation'}]});
  });
  assert.equal(await live.reconcile(invoice,'pi_fixture',64137,'499','2026-11-26'),'fixture-reconciliation');
  assert.equal(posted,1);
});

test('reconciliation retry recognises a Xero payment after a lost response and rejects a conflicting reference',async t=>{
  const {db,invoice}=verifierFixture();
  const live=new Live(db,new Security(randomBytes(32)),{XERO_AUTH_MODE:'custom',
    STRIPE_SECRET:'sk_test_placeholder',STRIPE_PUBLISHABLE:'pk_test_placeholder'});
  const payment={PaymentID:'existing-payment',Invoice:{InvoiceID:invoice.id},Reference:'Stripe pi_original',
    Account:{Code:'499'},Amount:641.37,Status:'AUTHORISED'};
  let writes=0;
  t.mock.method(globalThis,'fetch',async (url:string,init:RequestInit)=>{
    if(url.startsWith('https://identity.xero.com/'))return Response.json({access_token:'fixture',expires_in:1800});
    if(url.endsWith('/Organisation'))return Response.json({Organisations:[{OrganisationID:invoice.tenant,IsDemoCompany:true,CountryCode:'AU',BaseCurrency:'AUD'}]});
    if(init.method==='GET')return Response.json({Payments:writes?[payment]:[]});
    writes++;
    throw new TypeError('private upstream message');
  });
  const reconcile=()=>live.reconcile(invoice,'pi_original',64137,'499','2026-11-26');
  await assert.rejects(reconcile(),/PUT Payments returned no HTTP response/);
  invoice.amount=0; invoice.status='PAID';
  assert.equal(await reconcile(),'existing-payment');
  payment.Invoice.InvoiceID='other-invoice';
  await assert.rejects(reconcile(),/conflicting details/);
  assert.equal(writes,1);
});

test('Xero payment errors identify permissions and validation failures without storing raw provider text',async t=>{
  const {db,invoice}=verifierFixture();
  const live=new Live(db,new Security(randomBytes(32)),{XERO_AUTH_MODE:'custom',
    STRIPE_SECRET:'sk_test_placeholder',STRIPE_PUBLISHABLE:'pk_test_placeholder'});
  let allowRead=false;
  t.mock.method(globalThis,'fetch',async(url:string,init:RequestInit)=>{
    if(url.startsWith('https://identity.xero.com/'))return Response.json({access_token:'fixture',expires_in:1800});
    if(url.endsWith('/Organisation'))return Response.json({Organisations:[{OrganisationID:invoice.tenant,IsDemoCompany:true,CountryCode:'AU',BaseCurrency:'AUD'}]});
    if(init.method==='GET')return allowRead?Response.json({Payments:[]}):new Response('private account data',{status:403});
    return Response.json({Payments:[{HasValidationErrors:true,ValidationErrors:[{Message:'Date is before lock date, private customer data.'}]}]});
  });
  const reconcile=()=>live.reconcile(invoice,'pi_error',64137,'499','2026-11-26');
  await assert.rejects(reconcile(),{message:'Xero GET Payments (HTTP 403). Check the Xero connection permission to read payments.'});
  allowRead=true;
  await assert.rejects(reconcile(),{message:'Xero PUT Payments did not confirm the payment. Check the payment date against the Xero period lock.'});
});

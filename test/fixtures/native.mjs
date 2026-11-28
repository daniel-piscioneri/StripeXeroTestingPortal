// Test preload. All Xero and SMTP calls are intercepted before the application starts.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import nodemailer from 'nodemailer';
import Stripe from 'stripe';
import assert from 'node:assert/strict';

const organisation='10000000-0000-0000-0000-000000000001';
const contact='10000000-0000-0000-0000-000000000002';
const repeating='10000000-0000-0000-0000-000000000003';
const billingEmail='xero-demo@example.com';
// Advance the isolated server clock to exercise durable retry deadlines in the browser test.
const realNow=Date.now.bind(Date);
Date.now=()=>realNow()+(existsSync(process.env.FIXTURE_CLOCK_STEP)?Number(readFileSync(process.env.FIXTURE_CLOCK_STEP,'utf8'))*370000:0);
const invoices=[
  {InvoiceID:'10000000-0000-0000-0000-000000000004',InvoiceNumber:'XERO-NATIVE-100'},
  {InvoiceID:'10000000-0000-0000-0000-000000000005',InvoiceNumber:'XERO-REPEAT 1049',Reference:'fixture-monthly-reference',RepeatingInvoiceID:repeating}
].map(item=>({...item,Type:'ACCREC',Status:'AUTHORISED',CurrencyCode:'AUD',AmountDue:641.37,DateString:'2026-11-10',
  DueDateString:'2026-11-26',Contact:{ContactID:contact},LineItems:[{Description:'Xero contract services'}]}));

const payments=[];
let intent;
Stripe.resources.PaymentIntents.prototype.create=async function(params){
  assert.equal(params.amount,64137);
  assert.equal(params.currency,'aud');
  intent={...params,id:'pi_fixture',client_secret:'pi_fixture_secret_test',status:'requires_payment_method',livemode:false};
  return intent;
};
Stripe.resources.PaymentIntents.prototype.retrieve=async function(id){
  assert.equal(id,intent.id);
  if(existsSync(process.env.FIXTURE_CONFIRMED))Object.assign(intent,{status:'succeeded',amount_received:intent.amount});
  return intent;
};

let setup;
Stripe.resources.Customers.prototype.create=async()=>({id:'cus_fixture'});
Stripe.resources.SetupIntents.prototype.create=async function(params){
  assert.deepEqual(params.payment_method_types,['au_becs_debit']);
  setup={...params,id:'seti_fixture',client_secret:'seti_fixture_secret_test',livemode:false,status:'requires_payment_method'};
  return setup;
};
Stripe.resources.SetupIntents.prototype.retrieve=async()=>({...setup,status:'succeeded',payment_method:'pm_fixture',mandate:'mandate_fixture'});
Stripe.resources.Mandates.prototype.retrieve=async()=>({livemode:false,status:'active',type:'multi_use',payment_method:'pm_fixture'});

globalThis.fetch=async (input,init)=>{
  const url=new URL(input);
  const record=url.pathname.split('/').at(-1);
  if(url.hostname==='identity.xero.com')return Response.json({access_token:'fixture-xero-token',expires_in:1800});
  if(url.hostname!=='api.xero.com')throw new Error('External HTTP is disabled in this fixture');
  if(record==='Organisation')return Response.json({Organisations:[{OrganisationID:organisation,IsDemoCompany:true,CountryCode:'AU',BaseCurrency:'AUD'}]});
  if(record==='Accounts')return Response.json({Accounts:[{Code:'DEMO',Status:'ACTIVE',Type:'CURRENT',EnablePaymentsToAccount:true,
    Name:'Private clearing account name',BankAccountNumber:'private-bank-number'}]});
  if(record===contact)return Response.json({Contacts:[{ContactID:contact,ContactStatus:'ACTIVE',EmailAddress:billingEmail}]});
  if(record===repeating)return Response.json({RepeatingInvoices:[{RepeatingInvoiceID:repeating,Type:'ACCREC',Status:'AUTHORISED',
    Contact:{ContactID:contact},Schedule:{Unit:'MONTHLY',Period:1}}]});
  if(record==='Invoices'){
    const number=url.searchParams.get('InvoiceNumbers');
    return Response.json({Invoices:invoices.filter(i=>i.InvoiceNumber===number)});
  }
  if(record==='Payments'){
    if(init.method==='PUT'){
      const {Payments:batch}=JSON.parse(init.body);
      assert.equal(batch?.length,1);
      const [entry]=batch;
      assert.equal(entry.Invoice.InvoiceID,invoices[0].InvoiceID);
      assert.equal(entry.Reference,'Stripe pi_fixture');
      assert.equal(entry.Account.Code,'DEMO');
      assert.equal(entry.Amount,invoices[0].AmountDue);
      if(!existsSync(process.env.FIXTURE_CLEARING_READY))return Response.json({
        Elements:[{ValidationErrors:[{Message:'Account code is not valid. Private detail: '+billingEmail}]}]
      },{status:400,headers:{'xero-correlation-id':'abbaface-1234-4321-8765-123412341234'}});
      invoices[0].AmountDue=0;
      invoices[0].Status='PAID';
      payments.push({...entry,PaymentID:'fixture-xero-payment'});
    }
    return Response.json({Payments:payments});
  }
  const invoice=invoices.find(i=>i.InvoiceID===record);
  if(invoice)return Response.json({Invoices:[invoice]});
  return new Response(null,{status:404});
};
nodemailer.createTransport=()=>({sendMail:async message=>{
  appendFileSync(process.env.FIXTURE_MAIL,JSON.stringify({address:message.to.address,code:message.text.match(/\b\d{6}\b/)[0]})+'\n',{mode:0o600});
  return {accepted:[message.to.address]};
}});

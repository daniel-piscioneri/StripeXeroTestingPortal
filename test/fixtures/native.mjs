// Test preload. All Xero and SMTP calls are intercepted before the application starts.
import { appendFileSync } from 'node:fs';
import nodemailer from 'nodemailer';

const organisation='10000000-0000-0000-0000-000000000001';
const contact='10000000-0000-0000-0000-000000000002';
const repeating='10000000-0000-0000-0000-000000000003';
const billingEmail='xero-demo@example.com';
const invoices=[
  {InvoiceID:'10000000-0000-0000-0000-000000000004',InvoiceNumber:'XERO-NATIVE-100'},
  {InvoiceID:'10000000-0000-0000-0000-000000000005',InvoiceNumber:'XERO-NATIVE-101',RepeatingInvoiceID:repeating}
].map(item=>({...item,Type:'ACCREC',Status:'AUTHORISED',CurrencyCode:'AUD',AmountDue:641.37,DateString:'2026-11-10',
  DueDateString:'2026-11-26',Contact:{ContactID:contact},LineItems:[{Description:'Xero contract services'}]}));

globalThis.fetch=async (input)=>{
  const url=new URL(input);
  const record=url.pathname.split('/').at(-1);
  if(url.hostname==='identity.xero.com')return Response.json({access_token:'fixture-xero-token',expires_in:1800});
  if(url.hostname!=='api.xero.com')throw new Error('External HTTP is disabled in this fixture');
  if(record==='Organisation')return Response.json({Organisations:[{OrganisationID:organisation,IsDemoCompany:true,CountryCode:'AU',BaseCurrency:'AUD'}]});
  if(record===contact)return Response.json({Contacts:[{ContactID:contact,ContactStatus:'ACTIVE',EmailAddress:billingEmail}]});
  if(record===repeating)return Response.json({RepeatingInvoices:[{RepeatingInvoiceID:repeating,Type:'ACCREC',Status:'AUTHORISED',
    Contact:{ContactID:contact},Schedule:{Unit:'MONTHLY',Period:1}}]});
  const invoice=invoices.find(i=>i.InvoiceID===record||i.InvoiceNumber===record);
  if(invoice)return Response.json({Invoices:[invoice]});
  return new Response(null,{status:404});
};
nodemailer.createTransport=()=>({sendMail:async message=>{
  appendFileSync(process.env.FIXTURE_MAIL,JSON.stringify({address:message.to.address,code:message.text.match(/\b\d{6}\b/)[0]})+'\n',{mode:0o600});
  return {accepted:[message.to.address]};
}});

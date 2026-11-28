import Stripe from 'stripe';
import { eligible, minorUnits, Problem, type Provider, type Intent, type Setup, type Invoice } from './domain.ts';
import { Security } from './security.ts';
import { Store } from './store.ts';

type Tokens = {access_token:string;refresh_token?:string;expires_in:number; expires?:number};
const accountingAPI='https://api.xero.com/api.xro/2.0/';
const reference = (value: string | {id:string} | null) => typeof value === 'string' ? value : value?.id;
async function xeroToken(clientId:string,clientSecret:string,values:Record<string,string>):Promise<Tokens>{
  const res = await fetch('https://identity.xero.com/connect/token', {
    method:'POST', headers:{Authorization:'Basic '+Buffer.from(clientId+':'+clientSecret).toString('base64')},
    body:new URLSearchParams(values), signal:AbortSignal.timeout(20000)
  });
  if (!res.ok) throw new Error('Xero token exchange failed (HTTP '+res.status+'). Check the app credentials and authorisation.');
  const token = await res.json() as Tokens;
  if(!token.access_token || !Number.isFinite(token.expires_in) || token.expires_in<=0)throw new Error('Invalid Xero token response');
  token.expires = Date.now() + token.expires_in * 1000;
  return token;
}

async function demoOrganisation(access:string,tenantHeader?:string):Promise<string>{
  const result=await fetch(accountingAPI+'Organisation',{
    headers:{Authorization:'Bearer '+access,Accept:'application/json',...(tenantHeader?{'Xero-Tenant-Id':tenantHeader}:{})},
    signal:AbortSignal.timeout(20000)
  });
  if(!result.ok)throw new Problem(503,'Unable to read the Xero organisation (HTTP '+result.status+'). Check accounting.settings.read access.');
  const {Organisations}=await result.json();
  const org=Array.isArray(Organisations)&&Organisations.length===1?Organisations[0]:null;
  if(!org?.OrganisationID || org.IsDemoCompany!==true || org.CountryCode!=='AU' || org.BaseCurrency!=='AUD')
    throw new Problem(503,'The Xero connection must identify the configured Australian Demo Company.');
  return org.OrganisationID;
}

export async function identifyCustomDemo(clientId:string,clientSecret:string){
  const token=await xeroToken(clientId,clientSecret,{grant_type:'client_credentials'});
  return demoOrganisation(token.access_token);
}

export class Live implements Provider {
  stripe: Stripe;
  private refreshing = new Map<string, Promise<string>>();
  private verified = new Map<string,string>();
  private customToken?: Tokens;
  get custom(){return this.config.XERO_AUTH_MODE==='custom';}
  constructor(private db: Store, private security: Security, private config: Record<string,string|undefined>) {
    if (!/^(sk|rk)_test_/.test(config.STRIPE_SECRET ?? '') || !config.STRIPE_PUBLISHABLE?.startsWith('pk_test_')) throw new Error('Stripe test keys required');
    this.stripe = new Stripe(config.STRIPE_SECRET!, {maxNetworkRetries:2,timeout:20000});
  }
  async exchange(values: Record<string,string>): Promise<Tokens> {
    return xeroToken(this.config.XERO_CLIENT_ID!,this.config.XERO_CLIENT_SECRET!,values);
  }
  save(tenant: string, token: Tokens) {
    this.db.run('INSERT INTO oauth VALUES(?,?) ON CONFLICT(tenant) DO UPDATE SET encrypted=excluded.encrypted',tenant,this.security.encrypt(token));
  }
  async confirmDemo(tenant:string,access:string){
    const organisationId=await demoOrganisation(access,this.custom?undefined:tenant);
    const expected=this.config.XERO_ORGANISATION_ID??tenant;
    if(organisationId.toLowerCase()!==expected.toLowerCase())
      throw new Problem(503,'The connection does not match the configured Australian Demo Company.');
    this.verified.set(tenant,access);
  }
  async checkDemo(tenant:string){await this.token(tenant);}
  private async token(tenant: string, rejected?:string) {
    const active = this.refreshing.get(tenant);
    if (active) return active;
    const row = this.custom?null:this.db.get('SELECT encrypted FROM oauth WHERE tenant=?',tenant);
    const token = this.custom?this.customToken:row?this.security.decrypt<Tokens>(row.encrypted):undefined;
    const reusable=token && (token.expires??0)>Date.now()+60000 && token.access_token!==rejected;
    if(reusable && this.verified.get(tenant)===token.access_token)return token.access_token;
    const refresh=(async()=>{
      let next:Tokens;
      if(reusable)next=token;
      else if(this.custom){
        next=await this.exchange({grant_type:'client_credentials'});
        this.customToken=next;
      }else{
        if(!token?.refresh_token)throw new Problem(503,'Xero needs to be connected.');
        next=await this.exchange({grant_type:'refresh_token',refresh_token:token.refresh_token});
        if(!next.refresh_token)throw new Error('Missing Xero refresh token');
        this.save(tenant,next);
      }
      await this.confirmDemo(tenant,next.access_token);
      return next.access_token;
    })().finally(()=>this.refreshing.delete(tenant));
    this.refreshing.set(tenant,refresh);
    return refresh;
  }
  private async xero(tenant: string, path: string, method = 'GET', body?: unknown, key?: string) {
    const request = (token:string) => fetch(accountingAPI+path,{
      method, headers:{Authorization:'Bearer '+token,...(!this.custom?{'Xero-Tenant-Id':tenant}:{}),Accept:'application/json',
      'Content-Type':'application/json',...(key?{'Idempotency-Key':key}:{})},
      body:body === undefined ? undefined : JSON.stringify(body), signal:AbortSignal.timeout(20000)
    });
    const token = await this.token(tenant);
    let res = await request(token);
    if (res.status === 401) res = await request(await this.token(tenant,token));
    if(res.status===404)throw new Problem(404,'Xero record unavailable.');
    if (!res.ok) throw new Error('Xero API HTTP '+res.status);
    return res.json();
  }
  async invoice(tenant:string,id:string):Promise<Invoice> {
    const {Invoices:[invoice]} = await this.xero(tenant,'Invoices/'+encodeURIComponent(id));
    if (!invoice || invoice.InvoiceID !== id) throw new Problem(404,'Invoice unavailable.');
    return this.normalize(tenant,invoice);
  }
  async invoiceByNumber(tenant:string,number:string):Promise<Invoice>{
    // Xero's InvoiceNumbers filter separates values with commas. Use the single-record route for a literal comma.
    const path=number.includes(',')?'Invoices/'+encodeURIComponent(number):
      'Invoices?'+new URLSearchParams({InvoiceNumbers:number,page:'1'});
    const {Invoices}=await this.xero(tenant,path);
    const matches=Array.isArray(Invoices)?Invoices.filter(i=>i.InvoiceNumber===number && i.Type==='ACCREC'):[];
    if(matches.length!==1)throw new Problem(404,'Invoice unavailable.');
    return this.normalize(tenant,matches[0]);
  }
  private normalize(tenant:string, invoice:any):Invoice {
    return {tenant,id:invoice.InvoiceID,number:invoice.InvoiceNumber,contact:invoice.Contact.ContactID,currency:invoice.CurrencyCode,
      amount:minorUnits(invoice.AmountDue),status:invoice.Status,type:invoice.Type,due:invoice.DueDateString?.slice(0,10) ?? '',
      reference:invoice.Reference,issued:invoice.DateString?.slice(0,10),template:invoice.RepeatingInvoiceID,
      description:invoice.LineItems?.map((line:{Description?:string})=>line.Description).filter(Boolean).join(' · ').slice(0,500) || 'Xero invoice'};
  }
  async contactEmail(tenant:string,contact:string):Promise<string|undefined>{
    const {Contacts}=await this.xero(tenant,'Contacts/'+encodeURIComponent(contact));
    const row=Array.isArray(Contacts)?Contacts.find(c=>c.ContactID===contact):undefined;
    if(row?.ContactStatus!=='ACTIVE' || typeof row.EmailAddress!=='string')return;
    return row.EmailAddress;
  }
  async customer(key:string,tenant:string,contact:string) {
    return (await this.stripe.customers.create({email:await this.contactEmail(tenant,contact)}, {idempotencyKey:key})).id;
  }
  async detach(id:string) {
    const paymentMethod=await this.stripe.paymentMethods.retrieve(id);
    if(paymentMethod.customer)await this.stripe.paymentMethods.detach(id,{}, {idempotencyKey:'detach-'+id});
  }
  async validateTemplate(invoice:Invoice,id:string) {
    const {RepeatingInvoices:[template]}=await this.xero(invoice.tenant,'RepeatingInvoices/'+encodeURIComponent(id));
    return (template?.RepeatingInvoiceID??template?.ID)===id && template?.Type==='ACCREC' &&
      template.Status==='AUTHORISED' && template.Contact?.ContactID===invoice.contact &&
      template.Schedule?.Unit==='MONTHLY' && template.Schedule?.Period===1;
  }
  async *discover(tenant:string, contacts:string[]) {
    for(const contact of contacts){
      for(let page=1;page<=100;page++){
        const query=new URLSearchParams({ContactIDs:contact,Statuses:'AUTHORISED',page:String(page)});
        const {Invoices}=await this.xero(tenant,'Invoices?'+query);
        if(!Array.isArray(Invoices))throw new Error('Xero invoice listing incomplete');
        for(const invoice of Invoices)if(invoice.RepeatingInvoiceID)yield this.normalize(tenant,invoice);
        if(Invoices.length<100)break;
      }
    }
  }
  private intent(p:Stripe.PaymentIntent):Intent {
    if (p.livemode) throw new Error('Live Stripe object rejected');
    return {id:p.id,status:p.status,secret:p.client_secret,amount:p.status==='succeeded'?p.amount_received:p.amount,currency:p.currency,
      attempt:p.metadata.attempt,method:p.payment_method_types[0],mode:p.metadata.mode,customer:reference(p.customer)};
  }
  async createPayment(p:Parameters<Provider['createPayment']>[0]) {
    try {
      return this.intent(await this.stripe.paymentIntents.create({
        amount:p.amount,currency:p.currency,payment_method_types:[p.method],customer:p.customer,
        metadata:{attempt:p.id,mode:p.paymentMethod?'automatic':'interactive'},
        ...(p.paymentMethod?{payment_method:p.paymentMethod,confirm:true,off_session:true,mandate:p.mandate}:{})
      }, {idempotencyKey:p.id}));
    } catch(error) {
      if (error instanceof Stripe.errors.StripeCardError && error.payment_intent) return this.intent(await this.stripe.paymentIntents.retrieve(error.payment_intent.id));
      throw error;
    }
  }
  async payment(id:string){return this.intent(await this.stripe.paymentIntents.retrieve(id));}
  async cancelPayment(id:string){return this.intent(await this.stripe.paymentIntents.cancel(id,{}, {idempotencyKey:'cancel-'+id}));}
  private setupResult(s:Stripe.SetupIntent):Setup {
    if(s.livemode) throw new Error('Live Stripe object rejected');
    return {id:s.id,secret:s.client_secret,status:s.status,authorization:s.metadata?.authorization,customer:reference(s.customer),
      paymentMethod:reference(s.payment_method),mandate:reference(s.mandate)};
  }
  async createSetup(p:Parameters<Provider['createSetup']>[0]){
    return this.setupResult(await this.stripe.setupIntents.create({customer:p.customer,usage:'off_session',payment_method_types:[p.method],
      metadata:{authorization:p.id}}, {idempotencyKey:p.id}));
  }
  async setup(id:string){return this.setupResult(await this.stripe.setupIntents.retrieve(id));}
  async validMandate(id:string,method:string){
    const mandate = await this.stripe.mandates.retrieve(id);
    return !mandate.livemode && mandate.status==='active' && mandate.type==='multi_use' && reference(mandate.payment_method)===method;
  }
  async reconcile(invoice:Invoice,id:string,amount:number,clearing:string,date:string) {
    const tag = 'Stripe '+id;
    const where = new URLSearchParams({where:'Reference=="'+tag+'"'});
    const {Payments} = await this.xero(invoice.tenant,'Payments?'+where);
    if (!Array.isArray(Payments)) throw new Error('Xero payment lookup incomplete');
    if (Payments.length) {
      const match = Payments[0];
      if (Payments.length!==1 || match.Invoice?.InvoiceID!==invoice.id || minorUnits(match.Amount)!==amount || match.Status==='DELETED' || (match.Account?.Code && match.Account.Code!==clearing)) throw new Error('Xero payment reference mismatch');
      return match.PaymentID as string;
    }
    eligible(invoice);
    if (invoice.amount<amount) throw new Error('Xero balance changed after capture. Manual reconciliation required.');
    const result = await this.xero(invoice.tenant,'Payments','PUT',{Invoice:{InvoiceID:invoice.id},Account:{Code:clearing},
      Date:date,Amount:amount/100,Reference:tag},id);
    const saved = result.Payments?.[0];
    if (!saved?.PaymentID || saved.HasValidationErrors) throw new Error('Xero rejected payment');
    return saved.PaymentID as string;
  }
}

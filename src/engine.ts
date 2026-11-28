import { randomUUID } from 'node:crypto';
import { Store } from './store.ts';
import { day, eligible, OperatorError, Problem, terms, XeroPaymentRejection, type Method, type Provider, type Invoice } from './domain.ts';

const xeroCacheWait=365_000; // Six-minute Xero idempotency window plus five seconds.
const backoff=(triesBeforeAttempt:number)=>Math.min(3_600_000,1000*2**triesBeforeAttempt);

export class Engine {
  private working = false;
  private creating = new Set<string>();
  constructor(public db:Store, public provider:Provider, public tenant:string) {}
  register(invoice:Invoice){
    this.db.transaction(()=>{
      this.db.run('INSERT OR IGNORE INTO contacts(tenant,id) VALUES(?,?)',invoice.tenant,invoice.contact);
      this.db.run('INSERT OR IGNORE INTO invoices(tenant,id,number,contact) VALUES(?,?,?,?)',invoice.tenant,invoice.id,invoice.number,invoice.contact);
    });
  }
  async checked(id:string) {
    const row=this.db.get('SELECT * FROM invoices WHERE tenant=? AND id=?',this.tenant,id);
    if(!row)throw new Problem(404,'Invoice unavailable.');
    const invoice=eligible(await this.provider.invoice(this.tenant,id));
    if(invoice.contact!==row.contact)throw new Problem(403,'Invoice ownership has changed.');
    return invoice;
  }
  agreement(id:string){
    return this.db.get(`SELECT a.*,i.cycle,c.stripe_customer FROM invoices i JOIN agreements a ON a.id=i.agreement
      JOIN contacts c ON c.tenant=a.tenant AND c.id=a.contact WHERE i.tenant=? AND i.id=? AND a.tenant=i.tenant AND a.contact=i.contact`,this.tenant,id);
  }
  async billingType(i:Invoice):Promise<'one-time'|'monthly'|'review'> {
    const mapped=!!this.agreement(i.id);
    if(!this.provider.validateTemplate)return mapped?'monthly':'one-time';
    if(!i.template)return mapped?'review':'one-time';
    if(!i.issued || !/^\d{4}-(0[1-9]|1[0-2])-\d{2}$/.test(i.issued))return 'review';
    try{
      return await this.provider.validateTemplate(i,i.template)?'monthly':'review';
    }catch(error){
      if(error instanceof Problem && error.status===404)return 'review';
      throw error;
    }
  }
  async resolveBilling(i:Invoice) {
    const kind=await this.billingType(i);
    if(kind==='one-time')return undefined;
    const review='The repeating invoice needs review. Ask your billing team to check its monthly template and agreement in Xero.';
    if(kind==='review')throw new Problem(409,review);
    const known=this.agreement(i.id);
    if(!i.template || !i.issued)return known; // Simulator fixtures use explicit agreement mappings.
    const cycle=i.issued.slice(0,7);
    const bound=this.db.get('SELECT a.* FROM templates t JOIN agreements a ON a.id=t.agreement WHERE t.tenant=? AND t.id=?',
      i.tenant,i.template);
    if(known && (bound?.id!==known.id || known.cycle!==cycle))throw new Problem(409,review);
    if(bound && bound.contact!==i.contact)throw new Problem(409,review);
    if(!known){
      // A link identifies the series. Only a separately confirmed SetupIntent grants collection authority.
      this.mapAgreement(i,bound?.id??randomUUID(),cycle,bound?.cap??eligible(i).amount);
    }
    return this.agreement(i.id);
  }
  cardCheckout(i:Invoice):boolean {
    const agreement=this.agreement(i.id);
    if(!i.template && !agreement)return true;
    const attempt=this.db.get('SELECT mode,state FROM attempts WHERE tenant=? AND invoice=? ORDER BY created DESC,rowid DESC LIMIT 1',i.tenant,i.id);
    if(attempt?.mode==='interactive')return ['reserved','awaiting','requires_payment_method','requires_action','failed','canceled'].includes(attempt.state);
    if(attempt)return attempt.mode==='automatic' && attempt.state==='canceled';
    if(!agreement)return false;
    // An active mandate covers later months. Allow deliberate card payment for an earlier or excluded starting invoice.
    const active=this.db.get("SELECT id,starts FROM authorizations WHERE agreement=? AND state='active'",agreement.id);
    return !!active && agreement.cycle<=active.starts &&
      !this.db.get("SELECT 1 FROM audit WHERE action LIKE 'initial consent %' AND subject=?",active.id+'/'+i.id);
  }
  mapAgreement(i:Invoice,agreement:string,cycle:string,cap:number){
    const {id,template,tenant}=i;
    this.register(i);
    this.db.transaction(()=>{
      this.db.run('INSERT OR IGNORE INTO agreements VALUES(?,?,?,?)',agreement,tenant,i.contact,cap);
      const a=this.db.get('SELECT * FROM agreements WHERE id=?',agreement);
      const current=this.db.get('SELECT agreement,cycle,contact FROM invoices WHERE tenant=? AND id=?',tenant,id);
      const occupied=this.db.get('SELECT id FROM invoices WHERE agreement=? AND cycle=?',agreement,cycle);
      if(a.tenant!==tenant || a.contact!==i.contact || a.cap!==cap || current.contact!==i.contact ||
        (current.agreement && (current.agreement!==agreement || current.cycle!==cycle)) || (occupied && occupied.id!==id))throw new Problem(409,'Mapping conflicts with an existing record.');
      const bound=this.db.get('SELECT id FROM templates WHERE agreement=?',agreement);
      if(bound && template!==bound.id)throw new Problem(409,'Invoice does not belong to the linked repeating template.');
      if(template){
        const other=this.db.get('SELECT agreement FROM templates WHERE tenant=? AND id=?',tenant,template);
        if(other && other.agreement!==agreement)throw new Problem(409,'Template already belongs to another agreement.');
        this.db.run('INSERT OR IGNORE INTO templates VALUES(?,?,?)',tenant,template,agreement);
      }
      if(!current.agreement || current.cycle!==cycle){
        this.db.run('UPDATE invoices SET agreement=?,cycle=? WHERE tenant=? AND id=?',agreement,cycle,tenant,id);
        this.db.audit('invoice mapped '+agreement+' '+cycle+(template?' template '+template:''),id);
      }
    });
  }
  async beginSetup(id:string,method:Method, cap:number, initial:boolean, expected?:number){
    const a=this.agreement(id);
    const invoice=initial?await this.checked(id):await this.provider.invoice(this.tenant,id);
    if(!a || invoice.contact!==a.contact || invoice.type!=='ACCREC' || invoice.currency!=='AUD' ||
      !['AUTHORISED','PAID'].includes(invoice.status))throw new Problem(409,'Billing agreement unavailable.');
    if(cap!==a.cap || (initial && (invoice.amount>cap || invoice.amount!==expected)))throw new Problem(409,'Review the billing agreement and current balance.');
    if(this.provider.validateTemplate){
      const template=this.db.get('SELECT id FROM templates WHERE agreement=?',a.id)?.id;
      if(!template || invoice.template!==template || a.cycle!==invoice.issued?.slice(0,7) || !await this.provider.validateTemplate(invoice,template))
        throw new Problem(409,'The monthly Xero template no longer matches this billing agreement.');
    }
    const customer=a.stripe_customer ?? await this.provider.customer('customer-'+this.tenant+'-'+invoice.contact,this.tenant,invoice.contact);
    const auth=randomUUID();
    this.db.transaction(()=>{
      this.db.run('UPDATE contacts SET stripe_customer=? WHERE tenant=? AND id=?',customer,this.tenant,invoice.contact);
      this.db.run("UPDATE authorizations SET state='superseded' WHERE agreement=? AND state='pending'",a.id);
      this.db.run('INSERT INTO authorizations VALUES(?,?,?,?,?,?,?,?,?,?)',auth,a.id,method,'pending',null,null,cap,terms,Date.now(),a.cycle);
      if(initial) this.db.run('INSERT INTO audit(action,subject,created) VALUES(?,?,?)','initial consent '+invoice.amount,auth+'/'+id,Date.now());
      this.db.audit('recurring consent',auth);
    });
    const setup=await this.provider.createSetup({id:auth,customer,method});
    return setup.secret;
  }
  async setupConfirmed(id:string){
    const s=await this.provider.setup(id);
    if(s.status!=='succeeded' || !s.authorization || !s.paymentMethod)return;
    const a=this.db.get(`SELECT p.*,c.stripe_customer FROM authorizations p JOIN agreements a ON a.id=p.agreement
      JOIN contacts c ON c.tenant=a.tenant AND c.id=a.contact WHERE p.id=?`,s.authorization);
    if(!a || a.stripe_customer!==s.customer)return;
    if(a.state!=='pending'){
      if(['revoked','superseded'].includes(a.state) && a.method==='au_becs_debit' && this.provider.detach &&
        !this.db.get("SELECT 1 FROM authorizations WHERE payment_method=? AND state='active'",s.paymentMethod))
        this.db.enqueue('detach-'+a.id,'detach',{id:s.paymentMethod});
      return;
    }
    if(a.method==='au_becs_debit' && (!s.mandate || !await this.provider.validMandate(s.mandate,s.paymentMethod)))throw new Error('Mandate pending or inactive');
    this.db.transaction(()=>{
      if(this.db.get('SELECT state FROM authorizations WHERE id=?',a.id).state!=='pending')return;
      this.retire(a.agreement,'superseded');
      this.db.run("UPDATE authorizations SET state='active',payment_method=?,mandate=? WHERE id=?",s.paymentMethod!,s.mandate??null,a.id);
      const initial=this.db.get("SELECT action,subject FROM audit WHERE action LIKE 'initial consent %' AND subject LIKE ?",a.id+'/%');
      if(initial) this.db.enqueue('initial-'+a.id,'initial',{id:initial.subject.split('/')[1],auth:a.id,amount:Number(initial.action.split(' ').at(-1))});
      this.db.audit('authorization activated',a.id);
    });
  }
  cancel(id:string) {
    const a=this.agreement(id);
    if(!a)throw new Problem(404,'Billing agreement unavailable.');
    this.db.transaction(()=>{
      this.retire(a.id,'revoked');
      this.db.run("UPDATE authorizations SET state='revoked' WHERE agreement=? AND state='pending'",a.id);
      this.db.audit('authorization revoked',a.id);
    });
  }
  private retire(agreement:string,state:string){
    const previous=this.db.get("SELECT id,payment_method,method FROM authorizations WHERE agreement=? AND state='active'",agreement);
    if(!previous)return;
    this.db.run('UPDATE authorizations SET state=? WHERE id=?',state,previous.id);
    if(previous.method==='au_becs_debit' && this.provider.detach)
      this.db.enqueue('detach-'+previous.id,'detach',{id:previous.payment_method});
  }
  async discoverInvoice(i:Invoice) {
    if(!i.template || !i.issued || !/^\d{4}-(0[1-9]|1[0-2])-\d{2}$/.test(i.issued))return;
    const a=this.db.get('SELECT a.* FROM templates t JOIN agreements a ON t.agreement=a.id WHERE t.tenant=? AND t.id=?',i.tenant,i.template);
    if(!a || a.contact!==i.contact || i.status!=='AUTHORISED' || i.type!=='ACCREC' || i.currency!=='AUD' || i.amount<=0)return;
    const cycle=i.issued.slice(0,7);
    this.register(i);
    this.db.transaction(()=>{
      const occupied=this.db.get('SELECT id FROM invoices WHERE agreement=? AND cycle=?',a.id,cycle);
      if(occupied && occupied.id!==i.id){
        const subject=a.id+'/'+cycle;
        if(!this.db.get("SELECT 1 FROM audit WHERE action='duplicate Xero cycle requires review' AND subject=?",subject))
          this.db.audit('duplicate Xero cycle requires review',subject);
        return;
      }
      const result=this.db.run('UPDATE invoices SET agreement=?,cycle=? WHERE tenant=? AND id=? AND contact=? AND agreement IS NULL',
        a.id,cycle,i.tenant,i.id,i.contact);
      if(result.changes)this.db.audit('invoice matched by Xero template '+i.template,i.id);
    });
  }
  scheduleScan(force=false){
    if(this.provider.discover)this.db.enqueue('scan-'+(force?randomUUID():Math.floor(Date.now()/900000)),'scan',{});
  }
  async initiate(id:string, auth?:string, initialAmount?:number, asOf=day(), expected?:number){
    let invoice=await this.checked(id);
    if(expected!==undefined && invoice.amount!==expected)throw new Problem(409,'The balance changed. Look up the invoice again.');
    const a=auth?this.db.get('SELECT * FROM authorizations WHERE id=?',auth):null;
    const mapping=auth?this.agreement(id):null;
    if(auth && (!a || a.state!=='active' || !mapping || mapping.id!==a.agreement || mapping.cycle<a.starts || (initialAmount===undefined && mapping.cycle===a.starts) ||
      invoice.amount>Math.min(mapping.cap,a.cap) || (initialAmount!==undefined && invoice.amount!==initialAmount) ||
      (initialAmount===undefined && (!/^\d{4}-\d{2}-\d{2}$/.test(invoice.due) || invoice.due>asOf))))return;
    const template=a && this.provider.validateTemplate?this.db.get('SELECT id FROM templates WHERE agreement=?',a.agreement)?.id:undefined;
    if(a && this.provider.validateTemplate){
      if(!template || invoice.template!==template || !await this.provider.validateTemplate(invoice,template)){
        this.db.audit('Xero template or frequency changed',id);return;
      }
    }
    if(a?.mandate && !await this.provider.validMandate(a.mandate,a.payment_method)){
      this.db.run("UPDATE authorizations SET state='revoked' WHERE id=?",a.id);
      this.db.audit('mandate inactive',a.id);
      return;
    }
    if(a){
      invoice=await this.checked(id);
      if((this.provider.validateTemplate && (invoice.template!==template || mapping.cycle!==invoice.issued?.slice(0,7))) ||
        invoice.amount>Math.min(mapping.cap,a.cap) ||
        (initialAmount!==undefined && invoice.amount!==initialAmount) ||
        (initialAmount===undefined && (!/^\d{4}-\d{2}-\d{2}$/.test(invoice.due) || invoice.due>asOf))) {
        this.db.audit('invoice changed before automatic collection',id);
        return;
      }
    }
    if(!auth && (!this.cardCheckout(invoice) || (await this.billingType(invoice))==='review'))
      throw new Problem(409,'This invoice follows a recurring agreement. Look it up again for monthly payment options.');
    const mode=auth?'automatic':'interactive';
    const p=this.db.transaction(()=>{
      const existing=this.db.get("SELECT * FROM attempts WHERE tenant=? AND invoice=? AND state NOT IN ('failed','canceled')",this.tenant,id);
      if(existing) return existing;
      if(auth && (this.db.get('SELECT state FROM authorizations WHERE id=?',auth)?.state!=='active' ||
        invoice.amount>this.agreement(id).cap ||
        this.db.get("SELECT 1 FROM attempts WHERE tenant=? AND invoice=? AND mode='automatic'",this.tenant,id)))return;
      const attempt=randomUUID();
      this.db.run('INSERT INTO attempts VALUES(?,?,?,?,?,?,?,?,?,?,?)',attempt,this.tenant,id,auth??null,invoice.amount,'aud',a?.method??'card',mode,null,'reserved',Date.now());
      return this.db.get('SELECT * FROM attempts WHERE id=?',attempt);
    });
    if(!p || p.mode!==mode || (auth && p.auth!==auth) || p.state==='reconciled' || p.state==='succeeded')return;
    if(this.creating.has(p.id))throw new Problem(409,'A payment is being prepared.');
    this.creating.add(p.id);
    try {
      if(p.intent){
        const existing=await this.provider.payment(p.intent);
        if(existing.status==='requires_payment_method' && p.mode==='interactive' && invoice.amount!==p.amount){
          await this.provider.cancelPayment(p.intent);
          this.db.run("UPDATE attempts SET state='canceled' WHERE id=?",p.id);
          throw new Problem(409,'The balance changed. Reload the invoice to continue.');
        }
        return existing;
      }
      if((auth && this.db.get('SELECT state FROM authorizations WHERE id=?',auth)?.state!=='active') ||
          p.amount!==invoice.amount || Date.now()-p.created>20*60*60*1000){
        throw new Problem(409,'Payment reservation requires review.');
      }
      const intent=await this.provider.createPayment({id:p.id,amount:p.amount,currency:p.currency,method:p.method,
        customer:mapping?.stripe_customer,paymentMethod:a?.payment_method,mandate:a?.mandate??undefined});
      this.db.run("UPDATE attempts SET intent=?,state=CASE WHEN state='reserved' THEN ? ELSE state END WHERE id=?",intent.id,intent.status==='processing'?'processing':'awaiting',p.id);
      if(auth && ['requires_payment_method','requires_action','canceled'].includes(intent.status))await this.sync(intent.id);
      return intent;
    }finally{this.creating.delete(p.id);}
  }
  async sync(id:string,successEvent=false){
    const p=await this.provider.payment(id);
    if(!p.attempt)return;
    const row=this.db.get('SELECT * FROM attempts WHERE id=?',p.attempt);
    if(!row || (row.intent && row.intent!==id) || p.amount!==row.amount || p.currency!==row.currency || p.method!==row.method || p.mode!==row.mode){
      throw new Error('Payment identity or amount mismatch');
    }
    if(row.state==='reconciled'||row.state==='succeeded')return;
    if(p.status==='succeeded' && !successEvent)return;
    if(successEvent && p.status!=='succeeded')throw new Error('The Stripe success event is awaiting confirmation from the API.');
    const status=p.status==='requires_payment_method' && row.mode==='automatic'?'action_required':p.status;
    this.db.transaction(()=>{
      this.db.run('UPDATE attempts SET intent=?, state=? WHERE id=?',id,status,row.id);
      if(row.state!==status && ['requires_action','action_required','canceled'].includes(status))
        this.db.audit('payment '+status,row.id);
      if(status==='succeeded')this.db.enqueue('reconcile-'+row.id,'reconcile',{id:row.id,date:day()});
    });
  }
  async reconcile(id:string,date=day()){
    const p=this.db.get('SELECT * FROM attempts WHERE id=?',id);
    if(!p || p.state!=='succeeded')return;
    const i=await this.provider.invoice(p.tenant,p.invoice);
    const ownership=this.db.get('SELECT contact FROM invoices WHERE tenant=? AND id=?',p.tenant,p.invoice);
    if(i.contact!==ownership?.contact || i.currency.toLowerCase()!==p.currency)throw new OperatorError('Xero invoice ownership or currency changed. Review the original invoice.');
    const {clearing_code}=this.db.get('SELECT clearing_code FROM organizations WHERE id=?',p.tenant);
    const payment=await this.provider.reconcile(i,p.intent,p.amount,clearing_code,date);
    this.db.transaction(()=>{
      this.db.run('INSERT INTO reconciliation VALUES(?,?,?,?)',id,payment,'recorded',Date.now());
      this.db.run("UPDATE attempts SET state='reconciled' WHERE id=?",id);
      this.db.audit('payment recorded in Xero',id);
    });
  }
  detect(asOf=day()){
    const rows=this.db.all(`SELECT i.id, a.id AS auth FROM invoices i JOIN authorizations a ON a.agreement=i.agreement
      WHERE i.tenant=? AND a.state='active' AND i.cycle>a.starts
      AND NOT EXISTS (SELECT 1 FROM attempts p WHERE p.tenant=i.tenant AND p.invoice=i.id AND (p.intent IS NOT NULL OR p.state='reconciled'))`,this.tenant);
    for(const row of rows)this.db.enqueue('detect-'+asOf+'-'+row.id+'-'+row.auth+'-'+Math.floor(Date.now()/900000),'collect',{...row,asOf});
    return rows.length;
  }
  event(source:string,id:string,event:{type:string; object?:string}){
    this.db.transaction(()=>{
      this.db.run('INSERT OR IGNORE INTO events VALUES(?,?,?,?)',source,id,JSON.stringify(event),Date.now());
      this.db.enqueue(source+'-'+id,'event',event);
    });
  }
  recoverInterrupted(){
    return this.db.transaction(()=>{
      // Older releases stored the rejection time implicitly in the next due time.
      const legacy=this.db.all(`SELECT id,tries,due FROM jobs WHERE kind='reconcile' AND state IN ('queued','review')
        AND error LIKE 'Xero PUT Payments (HTTP 400).%' AND tries>0 AND json_extract(payload,'$.xeroRetryAfter') IS NULL`);
      for(const job of legacy){
        const after=job.due-backoff(job.tries-1)+xeroCacheWait;
        this.db.run("UPDATE jobs SET payload=json_set(payload,'$.xeroRetryAfter',?),due=MAX(due,?) WHERE id=?",after,after,job.id);
      }
      return this.db.run("UPDATE jobs SET state='queued' WHERE state='running'").changes;
    });
  }
  async retryJob(id:string){
    const now=Date.now();
    const retry=this.db.run(`UPDATE jobs SET state='queued',due=MAX(?,COALESCE(json_extract(payload,'$.xeroRetryAfter'),0)),tries=0,error=NULL
      WHERE id=? AND (state='review' OR (kind='reconcile' AND state='queued' AND tries>0 AND error IS NOT NULL
        AND COALESCE(json_extract(payload,'$.xeroRetryAfter'),0)<=?))`,now,id,now);
    if(!retry.changes)throw new Problem(409,'This job is already scheduled, running or finished. Refresh the dashboard.');
    this.db.audit('manual job retry',id);
    await this.work();
  }
  async work(){
    if(this.working)return;
    this.working=true;
    try{
      for(let count=0;count<25;count++){
        const job=this.db.get("SELECT * FROM jobs WHERE state='queued' AND due<=? ORDER BY due,id LIMIT 1",Date.now());
        if(!job)break;
        this.db.run("UPDATE jobs SET state='running',tries=tries+1 WHERE id=?",job.id);
        const p=JSON.parse(job.payload);
        try{
          if(job.kind==='collect'||job.kind==='initial')await this.initiate(p.id,p.auth,p.amount,p.asOf);
          if(job.kind==='detach')await this.provider.detach?.(p.id);
          if(job.kind==='scan'&&this.provider.discover){
            const contacts=this.db.all("SELECT DISTINCT a.contact FROM templates t JOIN agreements a ON t.agreement=a.id JOIN authorizations p ON p.agreement=a.id WHERE t.tenant=? AND p.state='active'",this.tenant);
            for await(const invoice of this.provider.discover(this.tenant,contacts.map(c=>c.contact)))await this.discoverInvoice(invoice);
            this.detect();
          }
          if(job.kind==='reconcile')await this.reconcile(p.id,p.date);
          if(job.kind==='event'){
            if(p.type==='xero.invoice') {await this.discoverInvoice(await this.provider.invoice(this.tenant,p.object));this.detect();}
            else if(p.type.startsWith('payment_intent.'))await this.sync(p.object,p.type==='payment_intent.succeeded');
            else if(p.type==='setup_intent.succeeded')await this.setupConfirmed(p.object);
            else if(p.type==='setup_intent.setup_failed')this.db.audit('payment method setup failed',p.object);
            else if(p.type==='mandate.updated'){
              const records=this.db.all("SELECT id,payment_method FROM authorizations WHERE mandate=? AND state='active'",p.object);
              for(const row of records)if(!await this.provider.validMandate(p.object,row.payment_method)){
                this.db.run("UPDATE authorizations SET state='revoked' WHERE id=?",row.id);
                this.db.audit('mandate inactive',row.id);
              }
            }else if(/^(refund\.|charge\.(dispute\.|refunded))/.test(p.type)){
              this.db.audit('accounting review required: '+p.type,p.object);
            }
          }
          this.db.run("UPDATE jobs SET state='done',error=NULL WHERE id=?",job.id);
        }catch(error){
          if(job.kind==='reconcile' && error instanceof XeroPaymentRejection){
            const after=Date.now()+xeroCacheWait;
            const state=p.xeroRetryAfter?'review':'queued';
            this.db.run("UPDATE jobs SET state=?,due=?,payload=json_set(payload,'$.xeroRetryAfter',?),error=? WHERE id=?",
              state,after,after,error.message,job.id);
            continue;
          }
          const skip=(job.kind==='collect'||job.kind==='initial') && error instanceof Problem && error.status===409 && error.message.includes('ineligible');
          const diagnostic=error instanceof Problem || error instanceof OperatorError?error.message:'Provider or processing error';
          this.db.run('UPDATE jobs SET state=?,due=?,error=? WHERE id=?',skip?'done':job.tries>=7?'review':'queued',
            Date.now()+backoff(job.tries),skip?null:diagnostic,job.id);
        }
      }
    }finally{this.working=false;}
  }
}

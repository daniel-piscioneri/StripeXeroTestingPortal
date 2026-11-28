import express from 'express';
import { createHmac, createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Store } from './store.ts';
import { Engine } from './engine.ts';
import { Mock } from './mock.ts';
import { Live } from './live.ts';
import { equals, Security } from './security.ts';
import { day, eligible, Problem, terms, type Invoice } from './domain.ts';
import { verificationMailer } from './email.ts';
import { invoiceNumber, Verification } from './verification.ts';

if(process.env.NODE_ENV==='production')throw new Error('This service is demo-only');
try {
  process.loadEnvFile(process.env.PORTAL_ENV_FILE ?? '.env');
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || process.env.PORTAL_ENV_FILE) throw error;
}
if(process.env.NODE_ENV==='production')throw new Error('This service is demo-only');
const env=process.env;
const mock=env.PORTAL_MODE==='mock';
if(!mock && env.PORTAL_MODE!=='live-test')throw new Error('Select mock or live-test PORTAL_MODE');
const origin=new URL(env.PORTAL_ORIGIN ?? 'http://localhost:3000');
if(!['localhost','127.0.0.1'].includes(origin.hostname) && origin.protocol!=='https:')throw new Error('HTTPS required');
const bindAddress=env.BIND_ADDRESS??'127.0.0.1';
const localSample=mock && env.LOCAL_SAMPLE_INVOICE==='yes' && bindAddress==='127.0.0.1' && origin.hostname==='127.0.0.1';
const secret=env.ADMIN_TOKEN??'';
if(secret.length<24)throw new Error('ADMIN_TOKEN needs at least 24 characters');
const security=new Security(Buffer.from(env.PORTAL_KEY??'','base64'));
const tenant=mock?'simulated-xero':(env.XERO_TENANT_ID??'').toLowerCase();
const clearing=mock?'MOCK':env.XERO_CLEARING_CODE!;
const authMode=env.XERO_AUTH_MODE??'custom';
const uuid=/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
if(!mock){
  const missing=['XERO_CLIENT_ID','XERO_CLIENT_SECRET','XERO_TENANT_ID','XERO_CLEARING_CODE',
    'XERO_TEST_TENANT_CONFIRMED','EXCLUSIVE_XERO_PAYMENT_WRITER','STRIPE_SECRET','STRIPE_PUBLISHABLE',
    'STRIPE_WEBHOOK_SECRET','SMTP_HOST','SMTP_USER','SMTP_PASSWORD','SMTP_FROM'].filter(name=>!env[name]?.trim());
  if(missing.length)throw new Error('Complete the private '+(env.PORTAL_ENV_FILE??'.env')+' or server environment settings. Missing: '
    +missing.join(', ')+'. See NATIVE-ACCEPTANCE.md, then restart.');
  if(!uuid.test(tenant) || !uuid.test(env.XERO_ORGANISATION_ID??tenant))throw new Error('Check the Xero tenant and organisation IDs.');
  if(!['custom','code'].includes(authMode))throw new Error('XERO_AUTH_MODE must be custom or code.');
  if(env.XERO_TEST_TENANT_CONFIRMED!=='yes' || env.EXCLUSIVE_XERO_PAYMENT_WRITER!=='yes')
    throw new Error('Confirm the dedicated Demo Company and exclusive payment writer in the native connection guide.');
}
const db=new Store(env.DATABASE_PATH??'portal.sqlite');
if(db.get('SELECT id FROM organizations WHERE id<>? LIMIT 1',tenant))throw new Error('Use a separate database for this billing environment.');
db.run('INSERT INTO organizations VALUES(?,?) ON CONFLICT(id) DO UPDATE SET clearing_code=excluded.clearing_code',tenant,clearing);
const provider=mock?new Mock(db):new Live(db,security,{...env,XERO_AUTH_MODE:authMode});
const verification=provider instanceof Live?new Verification(db,security,tenant,provider,verificationMailer(env)):undefined;
const engine=new Engine(db,provider,tenant);
const app=express();
app.disable('x-powered-by');
app.use((_req,res,next)=>{
  if(origin.protocol==='https:')res.set('Strict-Transport-Security','max-age=31536000');
  res.set({'Cache-Control':'no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff',
    'Content-Security-Policy':"default-src 'self'; script-src 'self' https://js.stripe.com; style-src 'self'; frame-src https://js.stripe.com https://hooks.stripe.com; connect-src 'self' https://api.stripe.com https://*.stripe.com https://m.stripe.network; img-src 'self' data: https://*.stripe.com; frame-ancestors 'none'; base-uri 'none'"});next();
});
if(provider instanceof Live){
  const live=provider;
  app.post('/webhooks/stripe',express.raw({type:'application/json',limit:'256kb'}),(req,res)=>{
    let event;
    try{event=live.stripe.webhooks.constructEvent(req.body,String(req.headers['stripe-signature']??''),env.STRIPE_WEBHOOK_SECRET!);}
    catch{return res.sendStatus(400);}
    if(event.livemode)return res.sendStatus(400);
    if('id' in event.data.object && /^(payment_intent\.|setup_intent\.|mandate\.|refund\.|charge\.(dispute\.|refunded))/.test(event.type))
      engine.event('stripe',event.id,{type:event.type,object:event.data.object.id});
    res.sendStatus(200);
  });
  if(env.XERO_WEBHOOK_KEY)app.post('/webhooks/xero',express.raw({type:'application/json',limit:'256kb'}),(req,res)=>{
    if(!Buffer.isBuffer(req.body) || !equals(String(req.headers['x-xero-signature']??''),createHmac('sha256',env.XERO_WEBHOOK_KEY!).update(req.body).digest('base64')))return res.sendStatus(401);
    const data=JSON.parse(req.body.toString());
    for(const event of data.events??[]){
      if(event.eventCategory!=='INVOICE' || event.tenantId!==tenant)continue;
      const id=createHash('sha256').update(JSON.stringify(event)).digest('hex');
      engine.event('xero',id,{type:'xero.invoice',object:event.resourceId});
    }
    res.sendStatus(200);
  });
}
app.use(express.json({limit:'24kb'}));
app.use('/api',(req,_res,next)=>{
  if(req.method!=='GET' && (req.headers.origin!==origin.origin || !req.is('application/json')))throw new Problem(403,'Request origin or content type rejected.');
  const key=createHash('sha256').update(req.ip??'unknown').digest('hex');
  const now=Date.now();
  db.run('INSERT INTO limits VALUES(?,1,?) ON CONFLICT(key) DO UPDATE SET count=CASE WHEN expires<? THEN 1 ELSE count+1 END,expires=CASE WHEN expires<? THEN excluded.expires ELSE expires END',key,now+60000,now,now);
  if(db.get('SELECT count FROM limits WHERE key=?',key).count>180)throw new Problem(429,'Too many requests.');
  next();
});
type Claim={exp:number;purpose:string;id:string;tenant:string;contact:string;emailMAC?:string};
function claim(req:express.Request,purpose:string){
  const data=security.read<Claim>(String(req.headers.authorization??'').replace(/^Bearer /,''));
  if(data.purpose!==purpose || data.tenant!==tenant)throw new Problem(403,'Access denied.');
  return data;
}
async function owned(req:express.Request){
  let c:Claim;
  try{c=claim(req,mock?'invoice':'invoice-verified');}
  catch(error){
    if(!mock && error instanceof Problem)throw new Problem(403,'Verify your email address again to access this invoice.');
    throw error;
  }
  const invoice=await provider.invoice(tenant,c.id);
  if(invoice.contact!==c.contact)throw new Problem(403,'Invoice ownership has changed.');
  if(verification && (!c.emailMAC || !await verification.verifiedContact(c.contact,c.emailMAC)))
    throw new Problem(403,'Verify your email address again to access this invoice.');
  return invoice;
}
const signInvoice=(i:Invoice)=>security.sign({purpose:'invoice',id:i.id,tenant,contact:i.contact,exp:Date.now()+24*60*60*1000});
const formatLink=(i:Invoice)=>origin.origin+'/#'+signInvoice(i);
app.get('/api/config',(_req,res)=>res.json({mock,localSample,publishable:mock?null:env.STRIPE_PUBLISHABLE,terms}));
if(verification){
  app.post('/api/verification/start',(req,res)=>{
    const {challenge,delivery}=verification.start(req.body?.number,req.body?.email,req.ip??'unknown');
    void delivery.catch(()=>console.error('Invoice verification could not be completed.'));
    res.status(202).json({challenge});
  });
  app.post('/api/verification/confirm',async(req,res)=>{
    const {invoice,emailMAC}=await verification.verify(req.body?.challenge,req.body?.code);
    engine.register(invoice);
    res.json({number:invoice.number,status:invoice.status,token:security.sign({purpose:'invoice-verified',id:invoice.id,
      tenant,contact:invoice.contact,emailMAC,exp:Date.now()+30*60*1000})});
  });
}
if(localSample && provider instanceof Mock){
  app.post('/api/local-sample',(_req,res)=>{
    const key=randomUUID();
    const id='local-sample-'+key;
    const invoice=provider.put<Invoice>('invoice:'+id,{
      id,number:'INV-SAMPLE-'+key.slice(0,8).toUpperCase(),tenant,contact:'local-sample',
      currency:'AUD',amount:55000,status:'AUTHORISED',type:'ACCREC',due:day(),description:'Sample one-time card payment'
    });
    engine.register(invoice);
    db.audit('local sample invoice created',id);
    res.json({token:signInvoice(invoice),number:invoice.number});
  });
}
app.post('/api/lookup',async(req,res)=>{
  const i=eligible(await owned(req));
  if(invoiceNumber(req.body?.number)!==i.number)throw new Problem(404,'Invoice number does not match your verified invoice.');
  const a=engine.agreement(i.id);
  res.json({number:i.number,amount:i.amount,due:i.due,description:i.description,agreement:a?{cap:a.cap,cycle:a.cycle}:null});
});
app.post('/api/pay',async(req,res)=>{
  const i=eligible(await owned(req));
  if(req.body.amount!==i.amount)throw new Problem(409,'The balance changed. Look up the invoice again.');
  const p=await engine.initiate(i.id,undefined,undefined,day(),req.body.amount);
  if(!p || !['requires_payment_method','requires_confirmation','requires_action'].includes(p.status))throw new Problem(409,'This invoice already has a payment in progress.');
  res.json({id:p.id,secret:p.secret});
});
app.post('/api/setup',async(req,res)=>{
  const i=await owned(req);
  const {method,cap,consent,initial,amount}=req.body;
  if(!['card','au_becs_debit'].includes(method) || consent!==true || typeof initial!=='boolean' || !Number.isSafeInteger(cap))throw new Problem(400,'Explicit authorization is required.');
  if(initial && amount!==eligible(i).amount)throw new Problem(409,'The balance changed. Look up the invoice again.');
  res.json({secret:await engine.beginSetup(i.id,method,cap,initial,amount)});
});
app.post('/api/cancel',async(req,res)=>{const i=await owned(req);engine.cancel(i.id);res.json({ok:true});});
app.get('/api/status',async(req,res)=>{
  const i=await owned(req);
  const a=engine.agreement(i.id);
  const p=db.get('SELECT state,mode,intent,method FROM attempts WHERE tenant=? AND invoice=? ORDER BY created DESC,rowid DESC LIMIT 1',tenant,i.id);
  res.json({number:i.number,amount:i.amount,due:i.due,description:i.description,status:i.status,payment:p?.state??null,
    canResume:!!(p?.intent && p.mode==='automatic' && p.method==='card' && p.state==='requires_action'),
    canReplace:!!(p?.intent && p.mode==='automatic' && p.state==='action_required' && i.amount>0),
    agreement:a && ['AUTHORISED','PAID'].includes(i.status)?{number:i.number,amount:i.amount,due:i.due,description:i.description,agreement:{cap:a.cap,cycle:a.cycle}}:null,
    authorization:a?db.get('SELECT method,state FROM authorizations WHERE agreement=? ORDER BY created DESC,rowid DESC LIMIT 1',a.id):null});
});
app.post('/api/resume',async(req,res)=>{
  const i=eligible(await owned(req));
  const row=db.get("SELECT * FROM attempts WHERE tenant=? AND invoice=? AND mode='automatic' AND method='card' AND state='requires_action'",tenant,i.id);
  if(!row?.intent || row.amount!==i.amount)throw new Problem(409,'Payment unavailable for recovery.');
  const payment=await provider.payment(row.intent);
  if(payment.status!=='requires_action')throw new Problem(409,'Payment unavailable for recovery.');
  res.json({id:payment.id,secret:payment.secret});
});
app.post('/api/replace',async(req,res)=>{
  const i=eligible(await owned(req));
  const p=db.get("SELECT * FROM attempts WHERE tenant=? AND invoice=? AND mode='automatic' AND state='action_required'",tenant,i.id);
  if(!p?.intent || (await provider.payment(p.intent)).status!=='requires_payment_method')throw new Problem(409,'Payment is unavailable for replacement.');
  const canceled=await provider.cancelPayment(p.intent);
  if(canceled.status!=='canceled')throw new Problem(409,'Payment could not be canceled.');
  await engine.sync(p.intent);
  res.json({number:i.number});
});
async function mockCardEvents(){
  if(!(provider instanceof Mock))return;
  const rows=db.all("SELECT intent FROM attempts WHERE mode='automatic' AND method='card' AND state='awaiting' AND intent IS NOT NULL");
  for(const {intent} of rows)if((await provider.payment(intent)).status==='succeeded')
    engine.event('simulation',intent+'-succeeded',{type:'payment_intent.succeeded',object:intent});
  await engine.work();
}
if(provider instanceof Mock){
  const sim=provider;
  app.post('/api/mock-confirm',async(req,res)=>{
    const i=await owned(req);
    const {object}=req.body;
    if(typeof object!=='string')throw new Problem(400,'Invalid object.');
    if(object.startsWith('mock_pi_')){
      const p=await sim.payment(object);
      if(!db.get('SELECT 1 FROM attempts WHERE id=? AND invoice=? AND tenant=?',p.attempt!,i.id,tenant))throw new Problem(403,'Access denied.');
      sim.put(object,{...p,status:'succeeded'});
      engine.event('simulation',object+'-succeeded',{type:'payment_intent.succeeded',object});
    }else{
      const s=await sim.setup(object);
      if(!db.get('SELECT 1 FROM authorizations WHERE id=? AND agreement=?',s.authorization!,engine.agreement(i.id)?.id??''))throw new Problem(403,'Access denied.');
      sim.put(object,{...s,status:'succeeded'});
      engine.event('simulation',object+'-succeeded',{type:'setup_intent.succeeded',object});
    }
    await engine.work();await mockCardEvents();res.json({ok:true});
  });
}
app.use('/api/admin',(req,_res,next)=>{
  if(!equals(String(req.headers.authorization??''),'Bearer '+secret))throw new Problem(403,'Dashboard access denied.');
  next();
});
app.get('/api/admin/state',async(_req,res)=>{
  const refs=db.all('SELECT * FROM invoices WHERE tenant=? ORDER BY cycle,id LIMIT 100',tenant);
  const invoices=await Promise.all(refs.map(async row=>{
    try{return {...row,...await provider.invoice(tenant,row.id)};}catch{return {...row,unavailable:true};}
  }));
  res.json({mode:mock?'Simulation':'Native Australian Demo Company',xero:mock?'Simulated':authMode==='custom'?'Custom Connection configured':db.get('SELECT 1 FROM oauth WHERE tenant=?',tenant)?'OAuth stored':'Disconnected',
    xeroAuth:authMode,
    stripe:mock?'Simulated':'Test keys configured',invoices,authorizations:db.all('SELECT * FROM authorizations ORDER BY created DESC LIMIT 100'),
    attempts:db.all('SELECT * FROM attempts ORDER BY created DESC LIMIT 100'),
    reconciliation:db.all(`SELECT r.*,p.intent,p.amount,i.id AS invoice_id,i.number AS invoice_number FROM reconciliation r
      JOIN attempts p ON p.id=r.attempt JOIN invoices i ON i.tenant=p.tenant AND i.id=p.invoice
      WHERE i.tenant=? ORDER BY r.updated DESC LIMIT 100`,tenant),
    jobs:db.all('SELECT id,kind,state,tries,error FROM jobs ORDER BY due DESC LIMIT 100'),
    events:db.all('SELECT source,id,payload,created FROM events ORDER BY created DESC LIMIT 100'),
    audit:db.all('SELECT * FROM audit ORDER BY id DESC LIMIT 100')});
});
app.post('/api/admin/map',async(req,res)=>{
  const {id:reference,agreement,cycle,cap}=req.body;
  if(typeof agreement!=='string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(agreement) ||
    typeof cycle!=='string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(cycle) || !Number.isSafeInteger(cap) || cap<=0)throw new Problem(400,'Invalid mapping.');
  const number=invoiceNumber(reference);
  const i=eligible(await (provider instanceof Live?provider.invoiceByNumber(tenant,number):provider.invoice(tenant,number)));
  const id=i.id;
  const template=i.template;
  if(provider instanceof Live && (!template || i.issued?.slice(0,7)!==cycle || !await provider.validateTemplate(i,template)))
    throw new Problem(409,'Use an invoice generated by its authorised monthly Xero repeating template and enter the invoice issue month.');
  engine.register(i);
  db.transaction(()=>{
    db.run('INSERT OR IGNORE INTO agreements VALUES(?,?,?,?)',agreement,tenant,i.contact,cap);
    const a=db.get('SELECT * FROM agreements WHERE id=?',agreement);
    const current=db.get('SELECT agreement,cycle,contact FROM invoices WHERE tenant=? AND id=?',tenant,id);
    const occupied=db.get('SELECT id FROM invoices WHERE agreement=? AND cycle=?',agreement,cycle);
    if(a.tenant!==tenant || a.contact!==i.contact || a.cap!==cap || current.contact!==i.contact ||
      (current.agreement && (current.agreement!==agreement || current.cycle!==cycle)) || (occupied && occupied.id!==id))throw new Problem(409,'Mapping conflicts with an existing record.');
    const bound=db.get('SELECT id FROM templates WHERE agreement=?',agreement);
    if(bound && template!==bound.id)throw new Problem(409,'Invoice does not belong to the linked repeating template.');
    if(template){
      const other=db.get('SELECT agreement FROM templates WHERE tenant=? AND id=?',tenant,template);
      if(other && other.agreement!==agreement)throw new Problem(409,'Template already belongs to another agreement.');
      db.run('INSERT OR IGNORE INTO templates VALUES(?,?,?)',tenant,template,agreement);
    }
    db.run('UPDATE invoices SET agreement=?,cycle=? WHERE tenant=? AND id=?',agreement,cycle,tenant,id);
    db.audit('invoice mapped '+agreement+' '+cycle,id);
  });
  res.json(mock?{link:formatLink(i),number:i.number}:{number:i.number,template});
});
app.post('/api/admin/link',async(req,res)=>{
  if(!mock)throw new Problem(404,'Invoice links are unavailable in native testing.');
  const {id}=req.body;
  if(typeof id!=='string' || !/^[a-zA-Z0-9-]{1,80}$/.test(id))throw new Problem(400,'Invalid invoice ID.');
  const i=await provider.invoice(tenant,id);
  if(i.status!=='PAID' || !engine.agreement(i.id))eligible(i);
  engine.register(i);db.audit('invoice access link issued',id);
  res.json({link:formatLink(i),number:i.number});
});
app.post('/api/admin/cap',(req,res)=>{
  const {agreement,cap}=req.body;
  if(typeof agreement!=='string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(agreement) || !Number.isSafeInteger(cap) || cap<=0)
    throw new Problem(400,'Invalid agreement or maximum.');
  db.transaction(()=>{
    const a=db.get('SELECT cap FROM agreements WHERE id=? AND tenant=?',agreement,tenant);
    if(!a)throw new Problem(404,'Agreement unavailable.');
    db.run('UPDATE agreements SET cap=? WHERE id=?',cap,agreement);
    db.run("UPDATE authorizations SET state='superseded' WHERE agreement=? AND state='pending'",agreement);
    db.audit('agreement cap changed from '+a.cap+' to '+cap,agreement);
  });
  res.json({ok:true});
});
app.post('/api/admin/detect',async(_req,res)=>{engine.scheduleScan(true);const count=engine.detect();await engine.work();res.json({count});});
app.post('/api/admin/retry',async(req,res)=>{
  if(typeof req.body.id!=='string')throw new Problem(400,'Job ID required.');
  db.run("UPDATE jobs SET state='queued',due=?,tries=0 WHERE id=? AND state='review'",Date.now(),req.body.id);
  db.audit('manual job retry',req.body.id);await engine.work();res.json({ok:true});
});
app.post('/api/admin/seed',async(req,res)=>{
  if(!(provider instanceof Mock))throw new Problem(404,'Simulation is unavailable.');
  const {method,cycle}=req.body;
  if(!['card','au_becs_debit','once'].includes(method) || !Number.isInteger(cycle) || cycle<0 || cycle>3)throw new Problem(400,'Invalid simulation fixture.');
  const id='demo-'+method+'-'+cycle;
  const month='2026-'+String(cycle+1).padStart(2,'0');
  const i=provider.get<Invoice>('invoice:'+id)??provider.put<Invoice>('invoice:'+id,{id,number:'INV-'+method.toUpperCase()+'-'+(100+cycle),
    tenant,contact:'demo-'+method,currency:'AUD',amount:cycle===2?65000:55000,status:'AUTHORISED',type:'ACCREC',
    due:month+'-15',description:'Monthly professional services'});
  engine.register(i);
  if(method!=='once'){
    db.transaction(()=>{
      db.run('INSERT OR IGNORE INTO agreements VALUES(?,?,?,?)','demo-'+method,tenant,i.contact,70000);
      db.run('UPDATE invoices SET agreement=?,cycle=? WHERE tenant=? AND id=?','demo-'+method,month,tenant,id);
    });
  }
  engine.detect(day());await engine.work();await mockCardEvents();
  res.json({link:formatLink(i),number:i.number});
});
app.post('/api/admin/settle',async(req,res)=>{
  if(!(provider instanceof Mock))throw new Problem(404,'Simulation is unavailable.');
  const p=await provider.payment(String(req.body.id));
  if(p.status!=='processing')throw new Problem(409,'Payment is not processing.');
  const status=req.body.fail===true?'requires_payment_method':'succeeded';
  provider.put(p.id,{...p,status});
  engine.event('simulation',p.id+'-'+status,{type:'payment_intent.'+(status==='succeeded'?'succeeded':'payment_failed'),object:p.id});
  await engine.work();res.json({ok:true});
});
if(provider instanceof Live){
  const live=provider;
  app.post('/api/admin/xero-check',async(_req,res)=>{
    await live.checkDemo(tenant);res.json({status:'Verified Australian Xero Demo Company'});
  });
  app.post('/api/admin/xero-invoice',async(req,res)=>{
    const invoice=await live.invoiceByNumber(tenant,invoiceNumber(req.body?.number));
    const email=await live.contactEmail(tenant,invoice.contact);
    db.audit('operator checked Xero invoice',invoice.id);
    res.json({number:invoice.number,status:invoice.status,currency:invoice.currency,amount:invoice.amount,
      due:invoice.due,hasContactEmail:!!email});
  });
}
if(provider instanceof Live && !provider.custom){
  const live=provider;
  const redirect=origin.origin+'/oauth/xero/callback';
  app.post('/api/admin/connect',(_req,res)=>{
    const nonce=randomUUID();
    db.enqueue('oauth-'+nonce,'oauth-state',{},Date.now()+86400000);
    const params=new URLSearchParams({response_type:'code',client_id:env.XERO_CLIENT_ID!,redirect_uri:redirect,
      scope:env.XERO_SCOPES??'offline_access accounting.invoices.read accounting.payments accounting.contacts.read accounting.settings.read',state:security.sign({purpose:'oauth',tenant,id:nonce,exp:Date.now()+600000})});
    res.json({url:'https://login.xero.com/identity/connect/authorize?'+params});
  });
  app.get('/oauth/xero/callback',async(req,res)=>{
    if(typeof req.query.code!=='string' || typeof req.query.state!=='string')throw new Problem(400,'Xero authorization did not complete.');
    const state=security.read<Claim>(req.query.state);
    if(state.purpose!=='oauth' || state.tenant!==tenant || !db.run("DELETE FROM jobs WHERE id=? AND kind='oauth-state'",'oauth-'+state.id).changes)throw new Problem(403,'Invalid OAuth state.');
    const token=await live.exchange({grant_type:'authorization_code',code:req.query.code,redirect_uri:redirect});
    const response=await fetch('https://api.xero.com/connections',{headers:{Authorization:'Bearer '+token.access_token},signal:AbortSignal.timeout(15000)});
    if(!response.ok || !(await response.json() as {tenantId:string}[]).some(x=>x.tenantId===tenant))throw new Problem(403,'Configured Xero test tenant not connected.');
    await live.confirmDemo(tenant,token.access_token);
    live.save(tenant,token);db.audit('Xero connected',tenant);res.redirect('/admin');
  });
}
app.get('/admin',(_req,res)=>res.sendFile(fileURLToPath(new URL('../public/admin.html',import.meta.url))));
app.use(express.static(fileURLToPath(new URL('../public',import.meta.url))));
app.use((error:unknown,_req:express.Request,res:express.Response,_next:express.NextFunction)=>{
  const status=error instanceof Problem?error.status:500;
  res.status(status).json({error:error instanceof Problem?error.message:'The request could not be completed. Try again or contact support.'});
});
const port=Number(env.PORT??(origin.port||3000));
app.listen(port,bindAddress,(error?:Error)=>{
  if(error){
    console.error((error as NodeJS.ErrnoException).code==='EADDRINUSE'
      ? 'Port '+port+' is already in use. Stop the other portal with Ctrl+C, then restart.'
      : 'Could not listen on '+bindAddress+':'+port+' ('+(error as NodeJS.ErrnoException).code+').');
    process.exitCode=1;
    return;
  }
  engine.recoverInterrupted();
  db.run("DELETE FROM jobs WHERE kind='oauth-state' AND due<?",Date.now());
  engine.scheduleScan();engine.detect();void engine.work();
  setInterval(()=>void engine.work(),1000).unref();
  setInterval(()=>{engine.scheduleScan();engine.detect();},60000).unref();
  console.log('Demo portal listening on '+origin.origin+' ('+env.PORTAL_MODE+')');
});

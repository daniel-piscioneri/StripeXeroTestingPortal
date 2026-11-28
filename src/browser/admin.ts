import {api,el,message,money} from './api.js';
let token='';
let xeroStatus:string|undefined;
function button(text:string,run:()=>Promise<void>){
  const node=document.createElement('button');node.className='secondary';node.textContent=text;
  node.onclick=()=>void runAction(run);return node;
}
async function runAction(run:()=>Promise<void>){
  message('feedback','Working…');
  try{await run();message('feedback','Done.');}catch(error){message('feedback',(error as Error).message,true);}
}
function table(title:string,rows:any[],columns:string[],actions?:(row:any)=>HTMLElement[]){
  const panel=document.createElement('section');panel.className='panel';
  const heading=document.createElement('h2');heading.textContent=title;panel.append(heading);
  if(!rows.length){panel.append('No records.');return panel;}
  const wrap=document.createElement('div');wrap.className='table-wrap';
  const grid=document.createElement('table');
  const header=grid.createTHead().insertRow();
  for(const name of [...columns,...(actions?['actions']:[])]){
    const cell=document.createElement('th');cell.scope='col';cell.textContent=name.replaceAll('_',' ');header.append(cell);
  }
  const body=grid.createTBody();
  for(const row of rows){
    const line=body.insertRow();
    for(const name of columns){
      const value=row[name];line.insertCell().textContent=value==null?'—':name==='amount'||name==='cap'?money(value):
        ['created','updated','retry_after'].includes(name)?new Date(value).toLocaleString():String(value);
    }
    if(actions)line.insertCell().append(...actions(row));
  }
  wrap.append(grid);panel.append(wrap);return panel;
}
async function dashboard(){
  const s=await api('admin/state',token);
  const simulation=s.mode==='Simulation';
  el('seed').hidden=!simulation;el('link-form').hidden=!simulation;
  el('xero-lookup').hidden=simulation;
  el('connect').hidden=simulation||s.xeroAuth!=='code';el('verify-xero').hidden=simulation;
  el('map-invoice-label').textContent=simulation?'Invoice ID':'Xero invoice number';
  el('map-submit').textContent=simulation?'Save mapping and issue link':'Save mapping';
  el('controls').hidden=false;
  el('state').replaceChildren(
    table('Connections',[{...s,xero:xeroStatus??s.xero}],['mode','xero','stripe']),
    table('Invoices',s.invoices,['number','id','agreement','cycle','amount','due','status'],row=>
      simulation&&row.type==='ACCREC'&&row.status==='AUTHORISED'&&row.currency==='AUD'&&row.amount>0?
        [button('Open payment page',async()=>{
          const {link}=await api<{link:string}>('admin/link',token,{id:row.id});
          location.assign(link);
        })]:[]),
    table('Recurring authorizations',s.authorizations,['agreement','state','method','payment_method','mandate','cap','created']),
    table('Payment attempts',s.attempts,['invoice','intent','state','method','amount','mode'],row=>simulation&&row.state==='processing'?
      [button('Simulate success',async()=>{await api('admin/settle',token,{id:row.intent});await dashboard();}),
       button('Simulate failure',async()=>{await api('admin/settle',token,{id:row.intent,fail:true});await dashboard();})]:[]),
    table('Xero reconciliation',s.reconciliation,['invoice_number','invoice_id','intent','amount','xero_payment','state','updated']),
    table('Background jobs',s.jobs,['id','kind','invoice_number','amount','state','tries','retry_after','error'],row=>{
      const waiting=row.retry_after>Date.now();
      if(row.state!=='review' && !(row.kind==='reconcile' && row.state==='queued' && row.tries>0 && row.error && !waiting))return [];
      const label=row.kind==='reconcile'?(waiting?'Schedule reconciliation retry':'Retry reconciliation'):'Retry job';
      return [button(label,async()=>{await api('admin/retry',token,{id:row.id});await dashboard();})];
    }),
    table('Webhook history',s.events,['source','id','payload','created']),table('Audit history',s.audit,['action','subject','created'])
  );
}
el<HTMLFormElement>('login').onsubmit=event=>{
  event.preventDefault();token=el<HTMLInputElement>('token').value;
  void runAction(async()=>{await dashboard();el('login').hidden=true;el<HTMLInputElement>('token').value='';});
};
el('refresh').onclick=()=>void runAction(dashboard);
el<HTMLFormElement>('xero-lookup').onsubmit=event=>{
  event.preventDefault();
  const result=el('xero-result');
  result.textContent='';
  void runAction(async()=>{
    const invoice=await api<{number:string;status:string;currency:string;amount:number;due:string;hasContactEmail:boolean;
      reference?:string;billingType:'one-time'|'monthly'|'review'}>(
      'admin/xero-invoice',token,{number:el<HTMLInputElement>('xero-number').value});
    const balance=new Intl.NumberFormat('en-AU',{style:'currency',currency:invoice.currency,currencyDisplay:'code'}).format(invoice.amount/100);
    const billingLabel={'one-time':'One-time card payment',monthly:'Monthly recurring payments',review:'Repeating template needs review'};
    result.textContent=[invoice.number,invoice.status,balance+' outstanding',billingLabel[invoice.billingType],
      invoice.reference?'Reference '+invoice.reference:'',invoice.due?'Due '+invoice.due:'',
      invoice.hasContactEmail?'Contact email on file.':'Add a primary email to the active contact in Xero.'].filter(Boolean).join(' · ');
  });
};
el('detect').onclick=()=>void runAction(async()=>{await api('admin/detect',token,{});await dashboard();});
el('connect').onclick=()=>void runAction(async()=>{const {url}=await api('admin/connect',token,{});location.assign(url);});
el('verify-xero').onclick=()=>void runAction(async()=>{
  xeroStatus=undefined;
  const {status}=await api<{status:string}>('admin/xero-check',token,{});
  xeroStatus=status;await dashboard();
});
for(const [id,path] of [['seed','seed'],['link-form','link'],['map','map']]){
  const form=el<HTMLFormElement>(id);
  form.onsubmit=event=>{
    event.preventDefault();
    const fields:Record<string,unknown>=Object.fromEntries(new FormData(form));
    if(id==='seed')fields.cycle=Number(fields.cycle);
    if(id==='map')fields.cap=Number(fields.cap);
    void runAction(async()=>{
      const response=await api('admin/'+path,token,fields);
      if(response.link)el<HTMLAnchorElement>('link').href=response.link;
      el('fixture').textContent=response.number??'';
      el('link-result').hidden=!response.link;await dashboard();
    });
  };
}

el<HTMLFormElement>('cap-form').onsubmit=event=>{
  event.preventDefault();
  const fields=new FormData(event.currentTarget as HTMLFormElement);
  void runAction(async()=>{await api('admin/cap',token,{agreement:fields.get('agreement'),cap:Number(fields.get('cap'))});await dashboard();});
};

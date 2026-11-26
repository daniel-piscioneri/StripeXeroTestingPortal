import {api,el,message,money} from './api.js';
type Invoice={number:string;amount:number;due:string;description:string;agreement:{cap:number;cycle:string}|null};
type StripeElements={create(type:string):{mount(id:string):void};submit():Promise<{error?:{message:string}}>};
type StripeClient={elements(options:{clientSecret:string}):StripeElements;confirmPayment(options:object):Promise<{error?:{message:string}}>;confirmSetup(options:object):Promise<{error?:{message:string}}>;handleNextAction(options:object):Promise<{error?:{message:string}}>};
window.addEventListener('hashchange',()=>{if(location.hash)location.reload();});
const link=location.hash.slice(1);
let token=link;
try{
  if(link)sessionStorage.setItem('invoice-access',link);
  else token=sessionStorage.getItem('invoice-access')??'';
}catch{
  // The signed link still works on this page when browser storage is blocked.
}
if(link||location.search)history.replaceState(null,'',location.pathname);
const config=await api<{mock:boolean;localSample:boolean;publishable:string|null;terms:string}>('config');
el('mode').textContent=config.mock?'SIMULATION · NO FUNDS MOVE':'STRIPE TEST MODE';
if(config.mock && !token)el('invoice-hint').textContent=config.localSample?
  'Load a sample invoice to try a one-time card payment.':
  'In the Demo dashboard, find your invoice and select Open payment page.';
const form=el<HTMLFormElement>('payment');
const submit=el<HTMLButtonElement>('submit');
let invoice:Invoice|undefined;
let stripe:StripeClient|undefined;
let elements:StripeElements|undefined;
let activeSecret='';
let timer:number|undefined;
let busy=false;
let managing=false;
let canReplace=false;
let latestAgreement:Invoice|undefined;
function clearComponent(){
  if(elements)mounted?.destroy?.();
  elements=undefined;mounted=undefined;activeSecret='';
  el('element').replaceChildren();el('element').hidden=true;el('mock-details').hidden=true;
}
let mounted:{mount(id:string):void;destroy?:()=>void}|undefined;
function frequency(){return new FormData(form).get('frequency');}
function change(){
  clearComponent();
  const recurring=frequency()==='monthly';
  el('methods').hidden=!recurring;el('consents').hidden=!recurring;
  el<HTMLInputElement>('initial').parentElement!.hidden=managing;
  submit.textContent=recurring?'Continue to authorization':'Continue to payment';
  submit.disabled=recurring&&!invoice?.agreement;
  if(recurring&&!invoice?.agreement)message('message','This invoice has no eligible recurring billing agreement.',true);
  else message('message','');
}
form.addEventListener('change',event=>{
  const target=event.target as HTMLInputElement;
  if(target.type==='radio'||activeSecret)change();
});
async function status(prefill=false){
  if(!token)return;
  const access=token;
  try{
    const s=await api('status',access);
    if(token!==access)return;
    const number=el<HTMLInputElement>('number');
    if(prefill&&!number.value)number.value=s.number;
    if(invoice)el('amount').textContent=money(s.amount);
    const descriptions:Record<string,string>={reconciled:'Payment confirmed and recorded in Xero.',succeeded:'Payment confirmed. Xero reconciliation is pending.',processing:'Payment is processing. Bank confirmation is pending.',requires_action:'Payment requires authentication.',action_required:'Payment needs attention.',canceled:'Payment canceled.'};
    const notes=[descriptions[s.payment],s.authorization?.state==='active'?'Monthly authorization active.':s.authorization?.state==='pending'?'Monthly authorization awaiting confirmation.':s.authorization?.state==='revoked'?'Monthly authorization canceled.':''].filter(Boolean);
    el('payment-status').textContent=notes.join(' ');
    latestAgreement=s.agreement;
    canReplace=s.canReplace;
    el('resume').hidden=!s.canResume;
    el('manage').hidden=!latestAgreement;
    el('replace').hidden=!canReplace;
    el('cancel').hidden=!['active','pending'].includes(s.authorization?.state);
    el('recovery').hidden=el('resume').hidden&&el('cancel').hidden&&el('replace').hidden&&el('manage').hidden;
  }catch{ /* Lookup and action endpoints report actionable errors. */ }
}
const watchStatus=()=>{
  window.clearInterval(timer);
  void status(true);
  timer=window.setInterval(()=>void status(),10000);
};
if(token)watchStatus();
window.addEventListener('pagehide',()=>window.clearInterval(timer));
el<HTMLFormElement>('lookup').addEventListener('submit',async event=>{
  event.preventDefault();if(busy)return;busy=true;
  managing=false;
  el<HTMLInputElement>('initial').parentElement!.hidden=false;
  form.querySelector<HTMLInputElement>('[name=frequency][value=once]')!.parentElement!.hidden=false;
  clearComponent();form.hidden=true;invoice=undefined;el('summary').hidden=true;el('empty').hidden=false;el('amount').textContent='—';
  message('message','Looking up invoice…');
  try{
    invoice=await api<Invoice>('lookup',token,{number:el<HTMLInputElement>('number').value});
    el('invoice').textContent=invoice.number;el('due').textContent=invoice.due||'Not specified';
    el('description').textContent=invoice.description;el('amount').textContent=money(invoice.amount);
    el('terms').textContent=invoice.agreement?config.terms+' Maximum per invoice: '+money(invoice.agreement.cap)+'.':'';
    el('empty').hidden=true;el('summary').hidden=false;form.hidden=false;
    for(const id of ['consent','initial'])el<HTMLInputElement>(id).checked=false;
    change();await status();
  }catch(error){message('message',(error as Error).message,true);}finally{busy=false;}
});
el<HTMLButtonElement>('lookup-button').disabled=false;
if(config.localSample && !link){
  el('sample-actions').hidden=false;
  const sample=el<HTMLButtonElement>('sample');
  sample.onclick=async()=>{
    if(busy)return;
    busy=true;sample.disabled=true;
    message('message','Loading a sample invoice…');
    try{
      const demo=await api<{token:string;number:string}>('local-sample','',{});
      token=demo.token;
      el<HTMLInputElement>('number').value=demo.number;
      el('invoice-hint').textContent='This sample invoice is ready for a simulated one-time card payment.';
      el('payment-status').textContent='';
      el('recovery').hidden=true;
      form.querySelector<HTMLInputElement>('[name=frequency][value=once]')!.checked=true;
      watchStatus();
    }catch(error){
      message('message',(error as Error).message,true);
      return;
    }finally{busy=false;sample.disabled=false;}
    el<HTMLFormElement>('lookup').requestSubmit();
  };
}
async function client(){
  if(stripe)return stripe;
  await new Promise<void>((resolve,reject)=>{
    const script=document.createElement('script');script.src='https://js.stripe.com/v3/';
    script.onload=()=>resolve();script.onerror=()=>reject(new Error('Stripe payment components could not load.'));
    document.head.append(script);
  });
  stripe=(window as unknown as {Stripe:(key:string)=>StripeClient}).Stripe(config.publishable!);
  return stripe;
}
form.addEventListener('submit',async event=>{
  event.preventDefault();if(!invoice||busy)return;busy=true;submit.disabled=true;
  for(const field of form.querySelectorAll('input'))field.disabled=true;
  message('message','');
  try{
    const recurring=frequencyWithDisabled();
    if(!activeSecret){
      const method=form.querySelector<HTMLInputElement>('[name=method]:checked')!.value;
      const consent=el<HTMLInputElement>('consent').checked;
      if(recurring&&(!consent||!invoice.agreement))throw new Error('Review and accept the monthly authorization.');
      const response=await api(recurring?'setup':'pay',token,{
        method,amount:invoice.amount,cap:invoice.agreement?.cap,consent,initial:!managing&&el<HTMLInputElement>('initial').checked
      });
      if(!response.secret)throw new Error('Payment details are unavailable.');
      if(config.mock){el('mock-details').hidden=false;}
      else{
        const flow=await client();elements=flow.elements({clientSecret:response.secret});
        el('element').hidden=false;mounted=elements.create('payment');mounted.mount('#element');
      }
      activeSecret=response.secret;
      submit.textContent=recurring?'Confirm authorization':'Confirm payment';
    }else{
      if(!recurring){
        const current=await api('pay',token,{amount:invoice.amount});
        if(current.secret!==activeSecret)throw new Error('Payment details changed. Look up the invoice again.');
      }
      if(config.mock)await api('mock-confirm',token,{object:activeSecret});
      else{
        const ready=await elements!.submit();
        if(ready.error)throw new Error(ready.error.message);
        const options={elements,confirmParams:{return_url:location.origin+'/'},redirect:'if_required'};
        const result=await (recurring?stripe!.confirmSetup(options):stripe!.confirmPayment(options));
        if(result.error)throw new Error(result.error.message);
      }
      clearComponent();form.hidden=true;
      message('message',recurring?'Authorization submitted. Check the invoice summary for updates.':'Payment submitted. Check the invoice summary for updates.');
      await status();
    }
  }catch(error){message('message',(error as Error).message,true);}
  finally{for(const field of form.querySelectorAll('input'))field.disabled=false;busy=false;submit.disabled=false;}
});
function frequencyWithDisabled(){return form.querySelector<HTMLInputElement>('[name=frequency]:checked')?.value==='monthly';}
el('cancel').onclick=async()=>{
  if(!window.confirm('Cancel future automatic collections for this billing agreement?'))return;
  try{await api('cancel',token,{});clearComponent();form.hidden=true;message('message','Monthly authorization canceled. Payments already processing may still settle.');await status();}
  catch(error){message('message',(error as Error).message,true);}
};
el('resume').onclick=async()=>{
  try{
    const response=await api('resume',token,{});
    const flow=await client();
    const result=await flow.handleNextAction({clientSecret:response.secret});
    if(result.error)throw new Error(result.error.message);
    message('message','Authentication submitted. Check the invoice summary for updates.');
    await status();
  }catch(error){message('message',(error as Error).message,true);}
};

el('manage').onclick=()=>{
  if(!latestAgreement?.agreement||busy)return;
  managing=true;invoice=latestAgreement;form.hidden=false;
  const once=form.querySelector<HTMLInputElement>('[name=frequency][value=once]')!;
  once.parentElement!.hidden=true;
  form.querySelector<HTMLInputElement>('[name=frequency][value=monthly]')!.checked=true;
  el<HTMLInputElement>('initial').checked=false;el<HTMLInputElement>('consent').checked=false;
  el('terms').textContent=config.terms+' Maximum per invoice: '+money(latestAgreement.agreement.cap)+'.';
  change();
};
el('replace').onclick=async()=>{
  if(busy)return;
  if(!window.confirm('Replace the unsuccessful automatic attempt with a one-time card payment?'))return;
  try{
    const {number}=await api('replace',token,{});
    el<HTMLInputElement>('number').value=number;
    form.querySelector<HTMLInputElement>('[name=frequency][value=once]')!.checked=true;
    el<HTMLFormElement>('lookup').requestSubmit();
  }catch(error){message('message',(error as Error).message,true);}
};

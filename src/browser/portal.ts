import {api,el,message,money} from './api.js';
type Invoice={number:string;amount:number;due:string;description:string;reference?:string;checkout:'card'|'monthly'|'managed';canPaySeparately?:boolean;agreement:{cap:number;cycle:string}|null};
type StripeElements={create(type:string):{mount(id:string):void};submit():Promise<{error?:{message:string}}>};
type StripeClient={elements(options:{clientSecret:string}):StripeElements;confirmPayment(options:object):Promise<{error?:{message:string}}>;confirmSetup(options:object):Promise<{error?:{message:string}}>;handleNextAction(options:object):Promise<{error?:{message:string}}>};
window.addEventListener('hashchange',()=>{if(location.hash)location.reload();});
const link=location.hash.slice(1);
if(link||location.search)history.replaceState(null,'',location.pathname);
const config=await api<{mock:boolean;localSample:boolean;publishable:string|null;terms:string}>('config');
const accessKey=config.mock?'invoice-access':'native-invoice-access';
let token=config.mock?link:'';
try{
  if(token)sessionStorage.setItem(accessKey,token);
  else token=sessionStorage.getItem(accessKey)??'';
}catch{ /* Continue in memory when browser storage is blocked. */ }
el('mode').textContent=config.mock?'SIMULATION · NO FUNDS MOVE':'STRIPE TEST MODE';
if(config.mock)el('invoice-hint').textContent=token?'Look up the invoice opened from the demo dashboard.':
  config.localSample?'This simulator uses sample invoices. For an invoice created in Xero, start the portal with npm run xero.':
  'In the Demo dashboard, find your simulated invoice and select Open payment page.';
const form=el<HTMLFormElement>('payment');
const lookupForm=el<HTMLFormElement>('lookup');
const verificationForm=el<HTMLFormElement>('verification');
const numberField=el<HTMLInputElement>('number');
const emailField=el<HTMLInputElement>('invoice-email');
const codeField=el<HTMLInputElement>('verification-code');
const send=el<HTMLButtonElement>('send-code');
const verify=el<HTMLButtonElement>('verify-code');
const submit=el<HTMLButtonElement>('submit');
let challenge='';
let invoice:Invoice|undefined;
let stripe:StripeClient|undefined;
let elements:StripeElements|undefined;
let activeSecret='';
let timer:number|undefined;
let busy=false;
let checkout:'card'|'monthly'|'managed'='card';
let managing=false;
let activeAuthorization=false;
let canReplace=false;
let latestAgreement:Invoice|undefined;
function clearComponent(){
  if(elements)mounted?.destroy?.();
  elements=undefined;mounted=undefined;activeSecret='';
  el('element').replaceChildren();el('element').hidden=true;el('mock-details').hidden=true;
}
function clearInvoice(){
  clearComponent();form.hidden=true;invoice=undefined;el('separate-card').hidden=true;
  el('summary').hidden=true;el('empty').hidden=false;el('amount').textContent='—';
}
function showSummary(details:Pick<Invoice,'number'|'due'|'description'|'amount'|'reference'>){
  el('invoice').textContent=details.number;el('due').textContent=details.due||'Not specified';
  el('reference').textContent=details.reference??'';
  el('reference').hidden=el('reference-label').hidden=!details.reference;
  el('description').textContent=details.description;el('amount').textContent=money(details.amount);
  el('empty').hidden=true;el('summary').hidden=false;
}
function useNativeAccess(value:string){
  token=value;
  try{
    if(value)sessionStorage.setItem(accessKey,value);
    else sessionStorage.removeItem(accessKey);
  }catch{ /* The current page can still use the verified session. */ }
}
function showVerification(verified:boolean){
  lookupForm.hidden=verified;
  verificationForm.hidden=verified||!challenge;
  el('different-invoice').hidden=!verified;
}
let mounted:{mount(id:string):void;destroy?:()=>void}|undefined;
function change(){
  clearComponent();
  const recurring=checkout==='monthly';
  el('checkout-heading').textContent=recurring?'Monthly recurring payments':'One-time card payment';
  el('methods').hidden=!recurring;el('consents').hidden=!recurring;
  el<HTMLInputElement>('initial').parentElement!.hidden=managing;
  submit.textContent=recurring?'Continue to authorization':'Continue to payment';
  submit.disabled=recurring&&!invoice?.agreement;
  form.hidden=checkout==='managed';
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
    if(prefill&&!numberField.value)numberField.value=s.number;
    if(invoice)el('amount').textContent=money(s.amount);
    const descriptions:Record<string,string>={reconciled:'Payment confirmed and recorded in Xero.',succeeded:'Payment confirmed. Xero reconciliation is pending.',processing:'Payment is processing. Bank confirmation is pending.',requires_action:'Payment requires authentication.',action_required:'Payment needs attention.',canceled:'Payment canceled.'};
    const notes=[descriptions[s.payment],s.authorization?.state==='active'?'Monthly authorization active.':s.authorization?.state==='pending'?'Monthly authorization awaiting confirmation.':s.authorization?.state==='revoked'?'Monthly authorization canceled.':''].filter(Boolean);
    if(s.authorization?.state==='active' && s.agreement && s.amount>Math.min(s.authorization.cap,s.agreement.agreement.cap)){
      notes.push('The balance exceeds the monthly collection limit. Please contact your billing team.');
    }
    el('payment-status').textContent=notes.join(' ');
    latestAgreement=s.agreement;
    canReplace=s.canReplace;
    el('resume').hidden=!s.canResume;
    activeAuthorization=s.authorization?.state==='active';
    el('manage').hidden=!latestAgreement||(!s.authorization && s.status!=='PAID');
    el('manage').textContent=activeAuthorization?'Update monthly payment method':
      s.authorization?.state==='pending'?'Continue monthly authorization':'Set up monthly payments';
    el('separate-card').hidden=!invoice || !s.canPaySeparately || checkout==='card';
    el('replace').hidden=!canReplace;
    el('cancel').hidden=!['active','pending'].includes(s.authorization?.state);
    el('recovery').hidden=el('resume').hidden&&el('cancel').hidden&&el('replace').hidden&&el('manage').hidden;
    if(!config.mock&&prefill&&!challenge&&!busy){
      showVerification(true);
      numberField.value=s.number;
      if(s.status==='PAID')showSummary(s);
      else if(s.status==='AUTHORISED')void loadInvoice();
    }
  }catch{ /* Lookup and action endpoints report actionable errors. */ }
}
const watchStatus=(prefill=true)=>{
  window.clearInterval(timer);
  void status(prefill);
  timer=window.setInterval(()=>void status(),config.mock?10000:30000);
};
window.addEventListener('pagehide',()=>window.clearInterval(timer));
async function loadInvoice(separateCard=false){
  if(busy)return;busy=true;
  managing=false;
  el<HTMLInputElement>('initial').parentElement!.hidden=false;
  clearInvoice();
  message('message','Looking up invoice…');
  try{
    invoice=await api<Invoice>('lookup',token,{number:numberField.value});
    showSummary(invoice);
    el('terms').textContent=invoice.agreement?config.terms+' Maximum per invoice: '+money(invoice.agreement.cap)+'.':'';
    checkout=separateCard && invoice.canPaySeparately?'card':invoice.checkout;
    el('separate-card').hidden=!invoice.canPaySeparately || checkout==='card';
    form.querySelector<HTMLInputElement>('[name=method][value=card]')!.checked=true;
    for(const id of ['consent','initial'])el<HTMLInputElement>(id).checked=false;
    change();await status();
  }catch(error){message('message',(error as Error).message,true);}finally{busy=false;}
}
lookupForm.addEventListener('submit',async event=>{
  event.preventDefault();
  if(config.mock){await loadInvoice();return;}
  if(busy)return;busy=true;send.disabled=true;
  try{
    const response=await api<{challenge:string}>('verification/start','',{number:numberField.value,email:emailField.value});
    useNativeAccess('');window.clearInterval(timer);
    challenge=response.challenge;
    codeField.value='';send.textContent='Send a new code';showVerification(false);
    message('message','If the details match Xero, a code will arrive by email. It expires in 10 minutes. Request reference '+challenge.slice(0,8)+'.');
    codeField.focus();
  }catch(error){message('message',(error as Error).message,true);}
  finally{busy=false;send.disabled=false;}
});
send.disabled=false;
if(config.mock){
  el('email-fields').hidden=true;emailField.disabled=true;
  send.textContent='Look up';
}else{
  verificationForm.onsubmit=async event=>{
    event.preventDefault();
    if(!challenge||busy)return;busy=true;verify.disabled=true;
    let result:{number:string;status:string;token:string};
    try{
      result=await api('verification/confirm','',{challenge,code:codeField.value});
      useNativeAccess(result.token);
      challenge='';codeField.value='';emailField.value='';numberField.value=result.number;
      showVerification(true);
    }catch(error){message('message',(error as Error).message,true);return;}
    finally{busy=false;verify.disabled=false;}
    if(result.status==='PAID'){
      message('message','This invoice is already paid in Xero.');
      watchStatus();
    }else{
      await loadInvoice();watchStatus(false);
    }
  };
  el('different-invoice').onclick=()=>{
    if(busy)return;
    useNativeAccess('');window.clearInterval(timer);
    challenge='';lookupForm.reset();verificationForm.reset();send.textContent='Send verification code';
    clearInvoice();el('recovery').hidden=true;el('payment-status').textContent='';showVerification(false);
    message('message','');numberField.focus();
  };
}
if(token)watchStatus();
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
      watchStatus();
    }catch(error){
      message('message',(error as Error).message,true);
      return;
    }finally{busy=false;sample.disabled=false;}
    await loadInvoice();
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
    const recurring=checkout==='monthly';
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
el('separate-card').onclick=()=>void loadInvoice(true);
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
  managing=activeAuthorization || latestAgreement.amount===0;
  checkout='monthly';invoice=latestAgreement;form.hidden=false;el('separate-card').hidden=true;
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
    await loadInvoice(true);
  }catch(error){message('message',(error as Error).message,true);}
};

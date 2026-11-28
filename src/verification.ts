import { randomInt, randomUUID } from 'node:crypto';
import { Problem, type Invoice } from './domain.ts';
import { Security, equals } from './security.ts';
import { Store } from './store.ts';
import { mailbox, smtpFailure } from './email.ts';

type XeroIdentity = {
  invoiceByNumber(tenant:string,number:string):Promise<Invoice>;
  invoice(tenant:string,id:string):Promise<Invoice>;
  contactEmail(tenant:string,contact:string):Promise<string|undefined>;
};
type StoredChallenge = {tenant:string;invoice:string;contact:string;email_mac:string;code_mac:string;expires:number};
const challengeLifetime=10*60*1000;
const genericFailure='The code is incorrect or expired. Check the code or request a new one.';
export const invoiceNumber=(input:unknown)=>{
  const value=typeof input==='string'?input.trim():'';
  if(!/^[\x20-\x7e]{1,255}$/.test(value))throw new Problem(400,'Enter a valid Xero invoice number.');
  return value;
};
function hasCustomerAccess(i:Invoice){
  return i.type==='ACCREC' && i.currency==='AUD' && ['AUTHORISED','PAID'].includes(i.status);
}

export class Verification {
  constructor(private db:Store,private security:Security,private tenant:string,private xero:XeroIdentity,
    private email:(address:string,code:string)=>Promise<void>,private now=Date.now) {}
  private allow(key:string,max:number,window:number){
    const now=this.now();
    const result=this.db.db.prepare(`INSERT INTO limits VALUES(?,1,?) ON CONFLICT(key) DO UPDATE SET
      count=CASE WHEN expires<=? THEN 1 ELSE count+1 END,
      expires=CASE WHEN expires<=? THEN excluded.expires ELSE expires END RETURNING count`)
      .get(this.security.mac('otp-rate',key),now+window,now,now) as {count:number};
    return result.count<=max;
  }
  start(numberInput:unknown,emailInput:unknown,ip:string){
    const number=invoiceNumber(numberInput);
    const address=mailbox(emailInput);
    if(!address)throw new Problem(400,'Enter a valid contact email address.');
    if(!this.allow('ip:'+ip,8,600000) || !this.allow('service',30,60000))
      throw new Problem(429,'Too many verification requests. Try again later.');
    const challenge=randomUUID();
    const invoiceAllowed=this.allow('invoice:'+number.toLowerCase(),5,600000);
    const mailboxAllowed=this.allow('mailbox:'+address.toLowerCase(),5,600000);
    if(!invoiceAllowed || !mailboxAllowed){
      this.db.audit('Verification skipped — request limit reached',challenge);
      return {challenge,delivery:Promise.resolve()};
    }
    return {challenge,delivery:this.deliver(challenge,number,address)};
  }
  private async deliver(challenge:string,number:string,address:string){
    let invoice:Invoice;
    let recipient:string|undefined;
    try{
      invoice=await this.xero.invoiceByNumber(this.tenant,number);
      if(invoice.number!==number || !hasCustomerAccess(invoice)){
        this.db.audit('Verification skipped — invoice unavailable or ineligible',challenge);
        return;
      }
      recipient=mailbox(await this.xero.contactEmail(this.tenant,invoice.contact));
    }catch(error){
      const missing=error instanceof Problem && error.status===404;
      this.db.audit(missing?'Verification skipped — Xero record unavailable':'Verification stopped — Xero lookup failed',challenge);
      return;
    }
    if(!recipient || !equals(recipient.toLowerCase(),address.toLowerCase())){
      this.db.audit('Verification skipped — check the primary Xero contact email',challenge);
      return;
    }
    const code=randomInt(1000000).toString().padStart(6,'0');
    this.db.run('DELETE FROM invoice_challenges WHERE expires<=?',this.now());
    this.db.run('INSERT INTO invoice_challenges(id,tenant,invoice,contact,email_mac,code_mac,expires) VALUES(?,?,?,?,?,?,?)',
      challenge,this.tenant,invoice.id,invoice.contact,this.emailMAC(recipient),this.security.mac('otp-code',challenge+':'+code),this.now()+challengeLifetime);
    try{
      await this.email(recipient,code);
    }catch(error){
      this.db.transaction(()=>{
        this.db.run('DELETE FROM invoice_challenges WHERE id=?',challenge);
        this.db.audit('Verification email — '+smtpFailure(error),challenge);
      });
      return;
    }
    this.db.audit('Verification email accepted by SMTP',challenge);
  }
  emailMAC(address:string){return this.security.mac('otp-email',address.toLowerCase());}
  async verifiedContact(contact:string,emailMAC:string){
    const address=mailbox(await this.xero.contactEmail(this.tenant,contact));
    return !!address && equals(this.emailMAC(address),emailMAC);
  }
  async verify(id:unknown,code:unknown){
    if(typeof id!=='string'||!/^[a-f0-9-]{36}$/.test(id)||typeof code!=='string'||!/^\d{6}$/.test(code))
      throw new Problem(401,genericFailure);
    const row=this.db.db.prepare(`UPDATE invoice_challenges SET tries=tries+1
      WHERE id=? AND tenant=? AND expires>? AND tries<5
      RETURNING tenant,invoice,contact,email_mac,code_mac,expires`).get(id,this.tenant,this.now()) as StoredChallenge|undefined;
    const digest=this.security.mac('otp-code',id+':'+code);
    if(!row || !equals(row.code_mac,digest))throw new Problem(401,genericFailure);
    const i=await this.xero.invoice(this.tenant,row.invoice);
    if(!hasCustomerAccess(i) || i.contact!==row.contact || !await this.verifiedContact(i.contact,row.email_mac))
      throw new Problem(401,genericFailure);
    if(!this.db.run('DELETE FROM invoice_challenges WHERE id=? AND expires>?',id,this.now()).changes)
      throw new Problem(401,genericFailure);
    this.db.audit('invoice email verified',i.id);
    return {invoice:i,emailMAC:row.email_mac};
  }
}

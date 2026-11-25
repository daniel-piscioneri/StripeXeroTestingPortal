import { Problem, type Provider, type Invoice, type Intent, type Setup } from './domain.ts';
import { Store } from './store.ts';
export class Mock implements Provider {
  constructor(private db:Store) { db.db.exec('CREATE TABLE IF NOT EXISTS mock_objects(id TEXT PRIMARY KEY, payload TEXT NOT NULL)'); }
  get<T>(id:string):T|undefined {
    const row=this.db.get('SELECT payload FROM mock_objects WHERE id=?',id);
    return row && JSON.parse(row.payload) as T;
  }
  put<T>(id:string,value:T):T {
    this.db.run('INSERT INTO mock_objects VALUES(?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload',id,JSON.stringify(value));
    return value;
  }
  async invoice(tenant:string,id:string) {
    const invoice=this.get<Invoice>('invoice:'+id);
    if(!invoice || invoice.tenant!==tenant) throw new Problem(404,'Invoice unavailable.');
    return invoice;
  }
  async customer(key:string) {return 'mock_customer_'+key;}
  async createPayment(p:Parameters<Provider['createPayment']>[0]) {
    const id='mock_pi_'+p.id;
    return this.get<Intent>(id) ?? this.put<Intent>(id,{id,secret:id,status:p.paymentMethod?(p.method==='card'?'succeeded':'processing'):'requires_payment_method',
      amount:p.amount,currency:p.currency,attempt:p.id,method:p.method,mode:p.paymentMethod?'automatic':'interactive',customer:p.customer});
  }
  async payment(id:string){ const p=this.get<Intent>(id); if(!p)throw new Error('Missing mock payment'); return p; }
  async cancelPayment(id:string){return this.put(id,{...await this.payment(id),status:'canceled'});}
  async createSetup(p:Parameters<Provider['createSetup']>[0]){
    const id='mock_seti_'+p.id;
    return this.get<Setup>(id) ?? this.put<Setup>(id,{id,secret:id,status:'requires_payment_method',customer:p.customer,
      authorization:p.id,paymentMethod:'mock_pm_'+p.id,mandate:p.method==='au_becs_debit'?'mock_mandate_'+p.id:undefined});
  }
  async setup(id:string){const s=this.get<Setup>(id);if(!s)throw new Error('Missing mock setup');return s;}
  async validMandate(id:string){return !this.get<boolean>('revoked:'+id);}
  async reconcile(invoice:Invoice,id:string,amount:number){
    return this.db.transaction(()=>{
      const key='mock_xero_'+id;
      if(this.get(key))return key;
      if(invoice.amount<amount)throw new Error('Balance changed');
      this.put('invoice:'+invoice.id,{...invoice,amount:invoice.amount-amount,status:invoice.amount===amount?'PAID':invoice.status});
      this.put(key,true);
      return key;
    });
  }
}

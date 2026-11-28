export type Method = 'card' | 'au_becs_debit';
export interface Invoice {
  id: string; number: string; tenant: string; contact: string; currency: string;
  amount: number; status: string; type: string; due: string; description: string; reference?: string; issued?: string; template?: string;
}
export interface Intent {
  id: string; status: string; secret?: string | null; amount: number; currency: string;
  attempt?: string; method?: string; mode?: string; customer?: string;
}
export interface Setup {
  id: string; secret?: string | null; status: string; authorization?: string;
  customer?: string; paymentMethod?: string; mandate?: string;
}
export interface Provider {
  invoice(tenant: string, id: string): Promise<Invoice>;
  customer(key: string, tenant: string, contact: string): Promise<string>;
  createPayment(input: {id: string; amount: number; currency: string; method: Method; customer?: string; paymentMethod?: string; mandate?: string}): Promise<Intent>;
  payment(id: string): Promise<Intent>;
  cancelPayment(id: string): Promise<Intent>;
  createSetup(input: {id: string; customer: string; method: Method}): Promise<Setup>;
  setup(id: string): Promise<Setup>;
  validMandate(id: string, method: string): Promise<boolean>;
  detach?(id: string): Promise<void>;
  validateTemplate?(invoice: Invoice, template: string): Promise<boolean>;
  discover?(tenant: string, contacts: string[]): AsyncIterable<Invoice>;
  reconcile(invoice: Invoice, id: string, amount: number, clearing: string, date: string): Promise<string>;
}
export class Problem extends Error {
  constructor(public status: number, message: string) { super(message); }
}
// Only constructed with redacted messages suitable for the protected job history.
export class OperatorError extends Error {}
// Only a definite rejection of an accounting write can start the Xero cache wait.
export class XeroPaymentRejection extends OperatorError {
  constructor(message:string,readonly checkClearing=false) { super(message); }
}
export function minorUnits(value: unknown): number {
  const decimal = String(value);
  if (!/^\d+(\.\d{1,2})?$/.test(decimal)) throw new Problem(409, 'Unsupported invoice amount.');
  const [whole, fraction = ''] = decimal.split('.');
  const amount = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  if (!Number.isSafeInteger(amount)) throw new Problem(409, 'Unsupported invoice amount.');
  return amount;
}
export function eligible(invoice: Invoice): Invoice {
  if (invoice.type !== 'ACCREC' || invoice.status !== 'AUTHORISED' ||
      invoice.currency !== 'AUD' || !Number.isSafeInteger(invoice.amount) || invoice.amount <= 0) {
    throw new Problem(409, 'This invoice is currently ineligible for payment.');
  }
  return invoice;
}
export const day = (time = Date.now()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Sydney', year:'numeric',month:'2-digit',day:'2-digit' }).format(time);
export const terms = 'I authorize off-session collection of the outstanding balance of eligible monthly invoices for this billing agreement, on or after the invoice due date, up to the displayed maximum per invoice. This authorization covers cycles after the displayed invoice cycle. I can cancel it from the portal. Any current-invoice collection requires my separate consent.';

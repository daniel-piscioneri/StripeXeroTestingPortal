import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { Problem } from './domain.ts';
export function equals(a: string, b: string) {
  const left = Buffer.from(a), right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
export class Security {
  constructor(private key: Buffer) { if (key.length !== 32) throw new Error('PORTAL_KEY must decode to 32 bytes'); }
  mac(purpose: string, value: string) {
    return createHmac('sha256', this.key).update(purpose+':'+value).digest('base64url');
  }
  sign(data: object) {
    const body = Buffer.from(JSON.stringify(data)).toString('base64url');
    return body + '.' + createHmac('sha256', this.key).update('session:' + body).digest('base64url');
  }
  read<T extends { exp: number }>(token: string): T {
    const [body, signature, extra] = token.split('.');
    if (!body || !signature || extra || !equals(signature, createHmac('sha256', this.key).update('session:' + body).digest('base64url'))) throw new Problem(403,'A valid invoice access link is required.');
    const data = JSON.parse(Buffer.from(body,'base64url').toString()) as T;
    if (!Number.isFinite(data.exp) || data.exp <= Date.now()) throw new Problem(403,'The access link has expired.');
    return data;
  }
  encrypt(value: unknown) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    const data = Buffer.concat([cipher.update(JSON.stringify(value)),cipher.final()]);
    return Buffer.concat([iv,cipher.getAuthTag(),data]).toString('base64');
  }
  decrypt<T>(value: string): T {
    const data = Buffer.from(value,'base64');
    const cipher = createDecipheriv('aes-256-gcm',this.key,data.subarray(0,12));
    cipher.setAuthTag(data.subarray(12,28));
    return JSON.parse(Buffer.concat([cipher.update(data.subarray(28)),cipher.final()]).toString());
  }
}

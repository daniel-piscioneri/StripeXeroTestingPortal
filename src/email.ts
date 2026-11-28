import nodemailer from 'nodemailer';

export function mailbox(value:unknown){
  if(typeof value!=='string')return;
  const address=value.trim();
  if(address.length>254 || !/^[^\s@<>(),:;\x00-\x1f\x7f]+@[^\s@<>(),:;\x00-\x1f\x7f]+\.[^\s@<>(),:;\x00-\x1f\x7f]+$/.test(address))return;
  return address;
}

export function smtpTransport(env:Record<string,string|undefined>) {
  const {SMTP_HOST,SMTP_USER,SMTP_PASSWORD,SMTP_FROM}=env;
  const port=Number(env.SMTP_PORT??587);
  if(!SMTP_HOST || !SMTP_USER || !SMTP_PASSWORD || !SMTP_FROM || ![465,587].includes(port))
    throw new Error('SMTP host, user, password, and sender are required for native Xero verification');
  return nodemailer.createTransport({
    host:SMTP_HOST,port,secure:port===465,requireTLS:port!==465,
    auth:{user:SMTP_USER,pass:SMTP_PASSWORD},connectionTimeout:10000,greetingTimeout:10000,socketTimeout:15000
  });
}

// SMTP errors can contain the recipient or the provider's raw reply. Keep only safe diagnostic fields.
export function smtpFailure(error:unknown):string {
  const {code,responseCode}=(error??{}) as {code?:string;responseCode?:number};
  const reasons:Record<string,string>={
    EAUTH:'SMTP login rejected. Check SMTP_USER and SMTP_PASSWORD.',
    EDNS:'SMTP hostname lookup failed. Check SMTP_HOST.',
    ETLS:'SMTP TLS negotiation failed. Check SMTP_HOST and SMTP_PORT.',
    ESOCKET:'SMTP socket or TLS connection failed. Check the host, port and certificate.',
    ETIMEDOUT:'SMTP connection timed out. Check reachability and the configured port.',
    ECONNECTION:'SMTP connection failed. Check SMTP_HOST and SMTP_PORT.',
    EENVELOPE:'SMTP rejected the sender or recipient. Check the verified sender and destination.',
    EMESSAGE:'SMTP rejected the message. Check the sender policy and provider delivery log.'
  };
  const reason=code && Object.hasOwn(reasons,code)?reasons[code]:'SMTP acceptance could not be confirmed.';
  return typeof responseCode==='number' && Number.isInteger(responseCode) && responseCode>=400 && responseCode<600?
    reason+' (SMTP '+responseCode+')':reason;
}

export function verificationMailer(env:Record<string,string|undefined>) {
  const mail=smtpTransport(env);
  return async (address:string,code:string)=>{
    const info=await mail.sendMail({
      from:env.SMTP_FROM,to:{name:'',address},subject:'Your invoice portal verification code',
      text:`Your verification code is ${code}. It expires in 10 minutes. If you did not request it, you can ignore this email.`
    });
    if(info.accepted.length!==1)throw new Error('Verification email was not accepted by the SMTP relay');
  };
}

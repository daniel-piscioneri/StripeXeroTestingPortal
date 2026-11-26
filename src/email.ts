import nodemailer from 'nodemailer';

export function verificationMailer(env:Record<string,string|undefined>) {
  const {SMTP_HOST,SMTP_USER,SMTP_PASSWORD,SMTP_FROM}=env;
  const port=Number(env.SMTP_PORT??587);
  if(!SMTP_HOST || !SMTP_USER || !SMTP_PASSWORD || !SMTP_FROM || ![465,587].includes(port))
    throw new Error('SMTP host, user, password, and sender are required for native Xero verification');
  const mail=nodemailer.createTransport({
    host:SMTP_HOST,port,secure:port===465,requireTLS:port!==465,
    auth:{user:SMTP_USER,pass:SMTP_PASSWORD},connectionTimeout:10000,greetingTimeout:10000,socketTimeout:15000
  });
  return async (address:string,code:string)=>{
    const info=await mail.sendMail({
      from:SMTP_FROM,to:{name:'',address},subject:'Your invoice portal verification code',
      text:`Your verification code is ${code}. It expires in 10 minutes. If you did not request it, you can ignore this email.`
    });
    if(info.accepted.length!==1)throw new Error('Verification email was not accepted by the SMTP relay');
  };
}

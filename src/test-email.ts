import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { mailbox, smtpFailure, smtpTransport } from './email.ts';

async function main() {
  try {
    process.loadEnvFile('.env.xero');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    if (!process.env.SMTP_HOST) throw new Error('Open Terminal in the portal folder containing .env.xero and try again.');
  }
  const args = process.argv.slice(2);
  if (args.length > 1) throw new Error('Enter one test inbox, or use --check to test only the SMTP connection.');
  const checkOnly = args[0] === '--check';
  let input = args[0];
  if (!input && process.stdin.isTTY) {
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    try { input = await prompt.question('Send one test email to which inbox you control? '); }
    finally { prompt.close(); }
  }
  const address = mailbox(input);
  if (!checkOnly && !address) throw new Error('Enter one valid email address for an inbox you control.');
  const mail = smtpTransport(process.env);
  try {
    await mail.verify();
    console.log('SMTP connection and login succeeded.');
    if (checkOnly) return;
    const ref = randomUUID().slice(0, 8);
    const subject = 'Payment portal email test ' + ref;
    const info = await mail.sendMail({
      from: process.env.SMTP_FROM, to: { name: '', address: address! }, subject,
      text: 'This email confirms that your payment portal can reach this mailbox. Test reference ' + ref + '.'
    });
    if (info.accepted.length !== 1) throw new Error('Test recipient was not accepted');
    console.log('SMTP accepted the test email. Message ID: ' + info.messageId);
    console.log('Search your inbox and spam folder for "' + subject + '". If missing, check this ID in your mail provider’s delivery log.');
  } catch (error) {
    throw new Error(smtpFailure(error));
  } finally {
    mail.close();
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : 'Email test failed.');
  process.exitCode = 1;
});

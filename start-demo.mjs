import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

process.chdir(fileURLToPath(new URL('.', import.meta.url)));
if (Number(process.versions.node.split('.')[0]) < 24) {
  console.error('Install Node.js 24 or newer, then run node start-demo.mjs again.');
  process.exit(1);
}

const port = process.env.DEMO_PORT ?? '3001';
if (!/^\d{1,5}$/.test(port) || Number(port) < 1024 || Number(port) > 65535) {
  console.error('DEMO_PORT must be between 1024 and 65535.');
  process.exit(1);
}

const credentials = '.local-demo-credentials.json';
if (!existsSync(credentials)) {
  writeFileSync(credentials, JSON.stringify({
    token: randomBytes(24).toString('hex'),
    key: randomBytes(32).toString('base64')
  }), { flag: 'wx', mode: 0o600 });
}
const { token, key } = JSON.parse(readFileSync(credentials, 'utf8'));
const origin = 'http://127.0.0.1:' + port;
const child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
  env: { ...process.env, NODE_ENV: 'development', PORTAL_MODE: 'mock', LOCAL_SAMPLE_INVOICE: 'yes', BIND_ADDRESS: '127.0.0.1',
    PORT: port, PORTAL_ORIGIN: origin, PORTAL_KEY: key, ADMIN_TOKEN: token, DATABASE_PATH: './local-demo.sqlite' },
  stdio: ['inherit', 'pipe', 'inherit']
});
let ready = false;
child.stdout.on('data', chunk => {
  process.stdout.write(chunk);
  if (!ready && chunk.toString().includes('Demo portal listening')) {
    ready = true;
    console.log('Open ' + origin + '/ and click Load sample invoice.');
    console.log('For recurring demos, open ' + origin + '/admin and unlock it with this local demo token: ' + token);
  }
});
child.on('exit', code => { process.exitCode = code ?? 0; });

import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { identifyCustomDemo } from './live.ts';

async function start() {
  if (process.env.NODE_ENV === 'production') throw new Error('This launcher is for testing only.');
  process.chdir(fileURLToPath(new URL('../', import.meta.url)));
  const configFile = '.env.xero';
  if (!existsSync(configFile)) {
    const template = readFileSync('.env.example', 'utf8')
      .replace(/^PORTAL_KEY=\r?$/m, () => 'PORTAL_KEY=' + randomBytes(32).toString('base64'))
      .replace(/^ADMIN_TOKEN=\r?$/m, () => 'ADMIN_TOKEN=' + randomBytes(24).toString('hex'));
    writeFileSync(configFile, template, { flag: 'wx', mode: 0o600 });
    console.log('Created .env.xero with private dashboard and encryption keys.');
  }

  if (process.argv[2] === '--identify') {
    process.loadEnvFile(configFile);
    const { XERO_AUTH_MODE, XERO_CLIENT_ID, XERO_CLIENT_SECRET } = process.env;
    if (XERO_AUTH_MODE !== 'custom' || !XERO_CLIENT_ID || !XERO_CLIENT_SECRET) {
      throw new Error('Set XERO_AUTH_MODE=custom, XERO_CLIENT_ID and XERO_CLIENT_SECRET in .env.xero first.');
    }
    const id = await identifyCustomDemo(XERO_CLIENT_ID, XERO_CLIENT_SECRET);
    console.log('Australian Xero Demo Company verified. Set XERO_TENANT_ID=' + id + ' in .env.xero.');
    return;
  }
  if (process.argv.length > 2) throw new Error('Use npm run xero or npm run xero -- --identify.');

  // The native launcher never starts the simulator or loads its .env.
  process.env.PORTAL_MODE = 'live-test';
  process.env.PORTAL_ENV_FILE = configFile;
  await import('./server.ts');
}

try {
  await start();
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Unable to start the Xero demo.');
  process.exitCode = 1;
}

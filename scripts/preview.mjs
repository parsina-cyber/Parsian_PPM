import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { once } from 'node:events';

const directory = await mkdtemp(join(tmpdir(), 'parsian-crm-preview-'));
const server = spawn(process.execPath, ['server.js'], {
  cwd: new URL('../', import.meta.url),
  env: {
    ...process.env,
    DB_PATH: join(directory, 'sample.sqlite'),
    HOST: process.env.PREVIEW_HOST || '127.0.0.1',
    PORT: process.env.PREVIEW_PORT || '3000',
    COOKIE_SECURE: '0',
  },
  stdio: ['ignore', 'pipe', 'inherit'],
});
const exited = once(server, 'exit');
const lines = createInterface({ input: server.stdout });
const stop = () => server.kill();
process.once('SIGINT', stop);
process.once('SIGTERM', stop);

try {
  const [line] = await Promise.race([
    once(lines, 'line'),
    exited.then(([code, signal]) => { throw Error('Preview exited before startup: ' + (signal || code)); }),
  ]);
  const port = /^Parsian CRM listening on port (\d+)$/.exec(line)?.[1];
  if (!port) throw Error(line);

  const local = 'http://127.0.0.1:' + port;
  let cookie;
  async function create(path, body) {
    const headers = { 'Content-Type': 'application/json' };
    if (cookie) headers.Cookie = cookie;
    const response = await fetch(local + '/api/' + path, { method: 'POST', headers, body: JSON.stringify(body) });
    if (!response.ok) throw Error('Preview setup failed at ' + path + ': ' + response.status);
    if (path === 'setup') cookie = response.headers.get('set-cookie').split(';')[0];
    return response.json();
  }

  const password = randomBytes(18).toString('base64url');
  await create('setup', { name: 'مدیر آزمایشی', username: 'preview-manager', password });
  const { user: sales } = await create('users', {
    name: 'کارشناس آزمایشی', username: 'preview-sales', password, role: 'sales',
  });
  await create('customers', {
    name: 'متقاضی نمونه', phone: '00000000001', salesId: sales.id, registrationNotes: 'پرونده آزمایشی',
  });
  const buyer = await create('buyers', {
    name: 'مشتری نمونه', address: 'نشانی آزمایشی', buyerCode: 'DEMO-01', salesId: sales.id,
    contacts: [{ name: 'همکار نمونه', position: 'مسئول تولید' }],
  });
  const machine = await create(`buyers/${buyer.id}/machines`, {
    model: 'پرس نمونه', serial: 'DEMO-160', tonnage: 160, year: '۱۴۰۴', technicalNotes: 'دستگاه آزمایشی',
  });
  await create(`buyers/${buyer.id}/services`, {
    machineId: machine.id, type: 'بازدید دوره‌ای', technician: 'تکنسین نمونه', description: 'سرویس آزمایشی',
  });

  console.log('Preview ready at %s | username: preview-manager | password: %s', local, password);
  const [code] = await exited;
  process.exitCode = code || 0;
} finally {
  if (server.exitCode === null && server.signalCode === null) stop();
  await exited.catch(() => {});
  lines.close();
  await rm(directory, { recursive: true, force: true });
}

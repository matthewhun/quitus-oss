import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { maximumReceiptBytes, saveReceipt } from '../server/receipt.mjs';

const application = fileURLToPath(new URL('../server/app.mjs', import.meta.url));
const reviewerKey = 'size-test-reviewer-access-key';

function launch(directory) {
  const child = spawn(process.execPath, [application], {
    env: {
      PATH: process.env.PATH,
      DEMO_MODE: '0',
      DATA_DIR: directory,
      HOST: '127.0.0.1',
      PORT: '0',
      PAYOUT_MODE: 'simulation',
      REVIEWER_ACCESS_KEY: reviewerKey,
      CATEGORIES: 'Meals',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const closed = once(child, 'close');
  const ready = new Promise((resolve, reject) => {
    let stdout = '';
    const timeout = setTimeout(() => reject(new Error(`Server did not start. ${stderr}`)), 5000);
    child.stdout.on('data', chunk => {
      stdout += chunk;
      const address = /Quitus listening on (\d+)/.exec(stdout);
      if (!address) return;
      clearTimeout(timeout);
      resolve(`http://127.0.0.1:${address[1]}`);
    });
    closed.then(([code]) => {
      clearTimeout(timeout);
      reject(new Error(`Server stopped with code ${code}. ${stderr}`));
    }, error => {
      clearTimeout(timeout);
      reject(error);
    });
  });
  return {
    ready,
    async close() {
      child.kill();
      await closed;
    },
  };
}

function pdfOfSize(size) {
  const header = Buffer.from('%PDF-1.4\n');
  assert.ok(size >= header.length);
  const buffer = Buffer.alloc(size, 0x20);
  header.copy(buffer);
  return buffer;
}

test('saveReceipt accepts exactly the maximum size and rejects one byte over without writing', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'quitus-receipt-limit-'));
  t.after(() => rm(directory, { recursive: true, force: true }));

  await assert.rejects(
    saveReceipt({ directory, filename: 'too-large.pdf', data: pdfOfSize(maximumReceiptBytes + 1) }),
    { status: 413 }
  );
  assert.deepEqual(await readdir(directory), []);

  const saved = await saveReceipt({
    directory,
    filename: 'exact-limit.pdf',
    data: pdfOfSize(maximumReceiptBytes),
  });
  assert.equal(saved.bytes, maximumReceiptBytes);
  assert.deepEqual(await readdir(directory), [saved.storedName]);
});

test('POST /api/claims enforces the 8 MB receipt boundary and persists no rejected files', { timeout: 30_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'quitus-upload-limit-'));
  let server;
  t.after(async () => {
    try { await server?.close(); }
    finally { await rm(directory, { recursive: true, force: true }); }
  });

  server = launch(directory);
  const origin = await server.ready;
  const req = (path, { body, cookie } = {}) => fetch(`${origin}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      ...(body !== undefined && { 'Content-Type': 'application/json', Origin: origin }),
      ...(cookie && { Cookie: cookie }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });

  const login = await req('/api/login', { body: { accessKey: reviewerKey } });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';', 1)[0];

  const inviteRes = await req('/api/invites', {
    cookie,
    body: { name: 'Fictional Claimant', email: 'boundary@example.test' },
  });
  assert.equal(inviteRes.status, 201);
  const { path: invitePath } = await inviteRes.json();
  const inviteCode = new URL(invitePath, origin).searchParams.get('invite');

  const baseClaim = {
    inviteCode,
    merchant: 'Boundary Test Cafe',
    amount: '15.00',
    category: 'Meals',
    expenseDate: '2026-11-05',
    description: 'Synthetic receipt size boundary test.',
  };

  // One byte over the 8 MB limit must be rejected with 413 and write nothing
  const tooLarge = await req('/api/claims', {
    body: {
      ...baseClaim,
      receipt: {
        name: 'over.pdf',
        data: pdfOfSize(maximumReceiptBytes + 1).toString('base64'),
      },
    },
  });
  assert.equal(tooLarge.status, 413);
  assert.deepEqual(await readdir(join(directory, 'receipts')), []);

  // Just below the limit must succeed and persist one file
  const allowed = await req('/api/claims', {
    body: {
      ...baseClaim,
      receipt: {
        name: 'under.pdf',
        data: pdfOfSize(maximumReceiptBytes - 1).toString('base64'),
      },
    },
  });
  assert.equal(allowed.status, 201);
  assert.equal((await readdir(join(directory, 'receipts'))).length, 1);
});

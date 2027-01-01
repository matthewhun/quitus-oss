import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const application = fileURLToPath(new URL('../server/app.mjs', import.meta.url));
const reviewerKey = 'headers-test-reviewer-access-key';
const defaultCsp =
  "default-src 'self'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' blob: data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";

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

function syntheticPdf() {
  const contents = 'BT /F1 12 Tf 40 680 Td (Synthetic Coffee $12.00) Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${Buffer.byteLength(contents)} >>\nstream\n${contents}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let document = '%PDF-1.4\n';
  const offsets = [];
  for (const [index, object] of objects.entries()) {
    offsets.push(`${String(Buffer.byteLength(document)).padStart(10, '0')} 00000 n \n`);
    document += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = Buffer.byteLength(document);
  document += `xref\n0 6\n0000000000 65535 f \n${offsets.join('')}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(document);
}

function assertBaseSecurityHeaders(response, expectedCsp = defaultCsp) {
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('x-frame-options'), 'DENY');
  assert.equal(response.headers.get('content-security-policy'), expectedCsp);
}

test('sets security and cache-control headers on static, API, error, and receipt download responses', { timeout: 30_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'reimbursements-headers-'));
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
    signal: AbortSignal.timeout(5000),
  });

  // Static HTML and JS responses
  const home = await req('/');
  assert.equal(home.status, 200);
  assert.equal(home.headers.get('content-type'), 'text/html');
  assert.equal(home.headers.get('cache-control'), 'no-cache');
  assert.equal(home.headers.get('content-disposition'), null);
  assertBaseSecurityHeaders(home);

  const script = await req('/app.mjs');
  assert.equal(script.status, 200);
  assert.equal(script.headers.get('content-type'), 'text/javascript');
  assert.equal(script.headers.get('cache-control'), 'no-cache');
  assertBaseSecurityHeaders(script);

  // Public JSON API response
  const settings = await req('/api/settings');
  assert.equal(settings.status, 200);
  assert.equal(settings.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(settings.headers.get('cache-control'), 'no-store');
  assertBaseSecurityHeaders(settings);

  // Unauthenticated API and 404 responses
  const unauthorized = await req('/api/claims');
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorized.headers.get('cache-control'), 'no-store');
  assertBaseSecurityHeaders(unauthorized);

  const notFound = await req('/does-not-exist');
  assert.equal(notFound.status, 404);
  assert.equal(notFound.headers.get('cache-control'), 'no-store');
  assertBaseSecurityHeaders(notFound);

  // Sign in and create a synthetic invite + claim with unsafe filename characters
  const login = await req('/api/login', { body: { accessKey: reviewerKey } });
  assert.equal(login.status, 200);
  assert.equal(login.headers.get('cache-control'), 'no-store');
  assertBaseSecurityHeaders(login);
  const setCookie = login.headers.get('set-cookie');
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Strict/);
  const cookie = setCookie.split(';', 1)[0];

  const inviteRes = await req('/api/invites', {
    cookie,
    body: { name: 'Fictional Claimant', email: 'claimant@example.test' },
  });
  assert.equal(inviteRes.status, 201);
  const { path: invitePath } = await inviteRes.json();
  const inviteCode = new URL(invitePath, origin).searchParams.get('invite');

  const claimRes = await req('/api/claims', {
    body: {
      inviteCode,
      merchant: 'Synthetic Cafe',
      amount: '12.00',
      category: 'Meals',
      expenseDate: '2026-11-05',
      description: 'Header regression test receipt.',
      receipt: {
        name: 'receipt";name.pdf',
        data: syntheticPdf().toString('base64'),
      },
    },
  });
  assert.equal(claimRes.status, 201);
  const queueRes = await req('/api/claims', { cookie });
  const { claims } = await queueRes.json();
  assert.equal(claims.length, 1);

  // Unauthenticated receipt download must stay gated with no-store
  const gatedDownload = await req(`/api/claims/${claims[0].id}/receipt`);
  assert.equal(gatedDownload.status, 401);
  assert.equal(gatedDownload.headers.get('cache-control'), 'no-store');
  assertBaseSecurityHeaders(gatedDownload);

  // Authenticated receipt download must use sandboxed CSP, attachment disposition, and no-store
  const download = await req(`/api/claims/${claims[0].id}/receipt`, { cookie });
  assert.equal(download.status, 200);
  assert.equal(download.headers.get('content-type'), 'application/pdf');
  assert.equal(download.headers.get('cache-control'), 'no-store');
  assert.equal(download.headers.get('content-disposition'), 'attachment; filename="receipt__name.pdf"');
  assertBaseSecurityHeaders(download, "sandbox; default-src 'none'");
});

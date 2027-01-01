import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { maximumReceiptBytes, reviewReceipt, saveReceipt } from '../server/receipt.mjs';

const claim = {
  amountMinor: 4875,
  currency: 'USD',
  expenseDate: '2026-11-05',
  merchant: 'June Coffee',
  category: 'Meals',
  description: 'Lunch with the community outreach volunteers.',
};
const policy = { currency: 'USD', limitMinor: 25000, categories: ['Meals'] };
const hasPdfReader = !spawnSync('pdftotext', ['-v']).error;

async function useReceiptDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), 'test-receipts-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function receiptPdf(lines) {
  const body = `BT /F1 16 Tf 40 680 Td 24 TL ${lines.map((line) => `(${line}) Tj T*`).join(' ')} ET`;
  const items = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${Buffer.byteLength(body)} >>\nstream\n${body}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let contents = '%PDF-1.4\n';
  const offsets = items.map((item, index) => {
    const offset = Buffer.byteLength(contents);
    contents += `${index + 1} 0 obj\n${item}\nendobj\n`;
    return `${String(offset).padStart(10, '0')} 00000 n \n`;
  });
  const xref = Buffer.byteLength(contents);
  contents += `xref\n0 ${items.length + 1}\n0000000000 65535 f \n${offsets.join('')}trailer\n`;
  contents += `<< /Size ${items.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(contents);
}

test('stores originals privately under generated names and rejects unsupported receipts', async (t) => {
  const directory = await useReceiptDirectory(t);
  const data = receiptPdf(['June Coffee']);
  const saved = await saveReceipt({ directory, filename: '../receipt.pdf', data });
  const duplicate = await saveReceipt({ directory, filename: 'copy.pdf', data });
  assert.equal(saved.originalName, 'receipt.pdf');
  assert.equal(saved.mime, 'application/pdf');
  assert.equal(saved.bytes, data.length);
  assert.equal(saved.sha256, duplicate.sha256);
  assert.notEqual(saved.storedName, duplicate.storedName);
  assert.deepEqual(await readFile(join(directory, saved.storedName)), data);
  assert.equal((await stat(join(directory, saved.storedName))).mode & 0o777, 0o600);
  await assert.rejects(saveReceipt({ directory, filename: 'fake.pdf', data: Buffer.from('<svg/>') }), { status: 415 });
  await assert.rejects(saveReceipt({ directory, data: Buffer.alloc(maximumReceiptBytes + 1) }), { status: 413 });
  await assert.rejects(saveReceipt({ directory, data: Buffer.alloc(0) }), { status: 400 });
});

test('extracts a text PDF and recommends a matching claim for final approval', { skip: !hasPdfReader }, async (t) => {
  const directory = await useReceiptDirectory(t);
  const data = receiptPdf(['June Coffee LLC', 'Date: 11/05/2026', 'Subtotal $45.00', 'Tax $3.75', 'Grand total USD $48.75']);
  const receipt = await saveReceipt({ directory, filename: 'receipt.pdf', data });
  const result = await reviewReceipt({ directory, receipt, claim, policy });
  assert.equal(result.recommendation, 'ready');
  assert.equal(result.extracted.merchant, 'June Coffee LLC');
  assert.equal(result.extracted.date, '2026-11-05');
  assert.equal(result.extracted.currency, 'USD');
  assert.equal(result.extracted.totalMinor, 4875);
});

test('flags a duplicate and refuses to match a positive claim to a negative receipt total', { skip: !hasPdfReader }, async (t) => {
  const directory = await useReceiptDirectory(t);
  const data = receiptPdf(['June Coffee', 'Date: 11/05/2026', 'Total USD -$48.75']);
  const receipt = await saveReceipt({ directory, filename: 'refund.pdf', data });
  const result = await reviewReceipt({ directory, receipt, claim, policy, duplicate: true });
  assert.equal(result.recommendation, 'needs_review');
  assert.equal(result.extracted.totalMinor, -4875);
  assert.deepEqual(result.checks.filter(({ status }) => status === 'flag').map(({ label }) => label), [
    'Duplicate receipt', 'Receipt total',
  ]);
});

test('keeps unreadable receipts for manual review', async (t) => {
  const directory = await useReceiptDirectory(t);
  const receipt = await saveReceipt({ directory, filename: 'corrupt.pdf', data: Buffer.from('%PDF-1.4\n') });
  const result = await reviewReceipt({ directory, receipt, claim, policy });
  assert.equal(result.recommendation, 'needs_review');
  assert.equal(result.extracted.text, '');
  assert.equal(result.checks.find(({ label }) => label === 'Receipt readability').status, 'flag');
});

for (const [filename, mime, data] of [
  ['truncated.pdf', 'application/pdf', Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Catalog')],
  ['truncated.jpg', 'image/jpeg', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])],
  ['truncated.png', 'image/png', Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')],
]) {
  test(`retains ${filename} byte-for-byte for manual review`, async (t) => {
    const directory = await useReceiptDirectory(t);
    const receipt = await saveReceipt({ directory, filename, data });
    assert.equal(receipt.mime, mime);
    const result = await reviewReceipt({ directory, receipt, claim, policy });
    assert.equal(result.recommendation, 'needs_review');
    assert.equal(result.extracted.text, '');
    assert.equal(result.checks.find(({ label }) => label === 'Receipt readability').status, 'flag');
    assert.deepEqual(await readFile(join(directory, receipt.storedName)), data);
  });

  test(`rejects an incomplete signature for ${filename} without storing it`, async (t) => {
    const directory = await useReceiptDirectory(t);
    await assert.rejects(saveReceipt({ directory, filename, data: data.subarray(0, 2) }), { status: 415 });
    assert.deepEqual(await readdir(directory), []);
  });
}

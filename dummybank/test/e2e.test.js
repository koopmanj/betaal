import test from 'node:test';
import assert from 'node:assert/strict';
import { DEMO } from '../src/bank.js';
import { connectAgent, startBank } from '../src/demo-agent.js';

test('agent pays over MCP: mandate, step-up via approval page, x402, auth', async (t) => {
  const { bank, seed, app, baseUrl } = await startBank();
  t.after(() => app.close());
  const asCustomer = { authorization: `Bearer ${DEMO.customerToken}`, 'content-type': 'application/json' };

  // MCP refuses missing tokens and customer tokens.
  const rpc = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
  assert.equal((await fetch(`${baseUrl}/mcp`, { method: 'POST', body: JSON.stringify(rpc) })).status, 401);
  assert.equal((await fetch(`${baseUrl}/mcp`, { method: 'POST', headers: asCustomer, body: JSON.stringify(rpc) })).status, 401);
  // An agent cannot grant itself a mandate.
  const mandateBody = JSON.stringify({ pin: DEMO.pin, agentId: DEMO.agentId, debtorIban: seed.payer.iban, maxPerPayment: 5000, maxTotal: 10000 });
  assert.equal((await fetch(`${baseUrl}/v1/mandates`, { method: 'POST', headers: { ...asCustomer, authorization: `Bearer ${DEMO.agentToken}` }, body: mandateBody })).status, 403);
  assert.equal((await fetch(`${baseUrl}/v1/mandates`, { method: 'POST', headers: asCustomer, body: mandateBody })).status, 201);

  const { client, call } = await connectAgent(baseUrl);
  t.after(() => client.close());
  const names = (await client.listTools()).tools.map((x) => x.name);
  assert.deepEqual(names.sort(), ['cancel_payment_order', 'create_payment_order', 'get_mandates', 'get_payment_order', 'list_accounts', 'list_payment_orders', 'pay_x402']);

  const base = { debtorIban: seed.payer.iban, creditorName: 'Koffiebar De Boon B.V.', creditorIban: seed.merchant.iban };
  const small = await call('create_payment_order', { ...base, amount: 1250, idempotencyKey: 'a' });
  assert.equal(small.status, 'SETTLED');
  assert.equal((await call('create_payment_order', { ...base, amount: 1250, idempotencyKey: 'a' })).id, small.id);

  const big = await call('create_payment_order', { ...base, amount: 48000, idempotencyKey: 'b' });
  assert.equal(big.status, 'PENDING_AUTHORISATION');
  const html = await (await fetch(big.approval.url)).text();
  assert.match(html, /480,00/);
  assert.match(html, /Koffiebar De Boon/);
  const form = (pin) => fetch(big.approval.url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `pin=${pin}&decision=approve` });
  assert.equal((await form('0000')).status, 401);
  assert.equal((await call('get_payment_order', { id: big.id })).status, 'PENDING_AUTHORISATION');
  assert.equal((await form(DEMO.pin)).status, 200);
  const done = await call('get_payment_order', { id: big.id });
  assert.equal(done.status, 'SETTLED');
  assert.equal(done.authorisation.method, 'SCA_STEP_UP');

  // Tool errors come back as MCP tool errors, not protocol failures.
  await assert.rejects(call('get_payment_order', { id: 'po_nope' }), (e) => e.code === 'NOT_FOUND');

  // x402 round trip, then a replay of the same payment header.
  const url = `${baseUrl}/x402/weather`;
  const first = await fetch(url);
  assert.equal(first.status, 402);
  const { accepts } = JSON.parse(Buffer.from(first.headers.get('payment-required'), 'base64').toString());
  const { paymentSignatureHeader } = await call('pay_x402', { requirement: accepts[0], resourceUrl: url });
  const second = await fetch(url, { headers: { 'payment-signature': paymentSignatureHeader } });
  assert.equal(second.status, 200);
  assert.ok(second.headers.get('payment-response'));
  assert.equal((await fetch(url, { headers: { 'payment-signature': paymentSignatureHeader } })).status, 402);

  assert.equal(seed.merchant.balance, 50_000 + 1250 + 48000 + 25);
  assert.equal(seed.payer.reserved, 0);
  assert.equal((await call('get_mandates')).mandates[0].spent, 1275);
});

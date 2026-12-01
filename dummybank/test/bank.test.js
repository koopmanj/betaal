import test from 'node:test';
import assert from 'node:assert/strict';
import { Bank, BankError, DEMO, isValidIban, makeIban, seedDemo } from '../src/bank.js';

function setup() {
  let t = Date.parse('2026-12-01T10:00:00Z');
  const bank = new Bank({ now: () => new Date(t) });
  const seed = seedDemo(bank);
  const total = bank.totalMoney();
  const customer = bank.authenticate(DEMO.customerToken);
  const agent = bank.authenticate(DEMO.agentToken);
  const order = (over = {}) => ({ debtorIban: seed.payer.iban, creditor: { name: 'Koffiebar', iban: seed.merchant.iban }, amount: 1000, ...over });
  const mandate = (over = {}) => bank.createMandate('cust-1', DEMO.pin, { agentId: DEMO.agentId, debtorIban: seed.payer.iban, maxPerPayment: 5000, maxTotal: 8000, ...over });
  return { bank, seed, total, customer, agent, order, mandate, advance: (ms) => { t += ms; } };
}
const statuses = (o) => o.history.map((h) => h.status);

test('IBAN generation and validation', () => {
  assert.ok(isValidIban(makeIban('DUMM', 1000000001)));
  assert.ok(isValidIban('NL91 ABNA 0417 1643 00'));
  assert.ok(!isValidIban('NL91ABNA0417164301'));
});

test('customer payment on-us runs the full lifecycle and moves money', () => {
  const { bank, seed, total, customer, order } = setup();
  const o = bank.submitPaymentOrder(order(), customer);
  assert.deepEqual(statuses(o), ['RECEIVED', 'ACCEPTED', 'AUTHORISED', 'RESERVED', 'SETTLED']);
  assert.equal(seed.payer.balance, 249_000);
  assert.equal(seed.merchant.balance, 51_000);
  assert.equal(seed.payer.reserved, 0);
  assert.equal(bank.totalMoney(), total);
});

test('intake rejects bad orders with a reason code', () => {
  const { bank, seed, customer, order } = setup();
  const code = (over) => bank.submitPaymentOrder(order(over), customer).reasonCode;
  assert.equal(code({ creditor: { name: 'X', iban: 'NL00FAKE0000000000' } }), 'AC01');
  assert.equal(code({ amount: 12.5 }), 'AM02');
  assert.equal(code({ currency: 'USD' }), 'CURR');
  assert.equal(code({ debtorIban: seed.merchant.iban }), 'AG01');
  assert.equal(code({ amount: 99_999_00 }), 'AM04');
  assert.equal(seed.payer.reserved, 0);
});

test('idempotency key returns the same order and refuses a different body', () => {
  const { bank, seed, agent, order, mandate } = setup();
  mandate();
  const a = bank.submitPaymentOrder(order({ idempotencyKey: 'k1' }), agent);
  const b = bank.submitPaymentOrder(order({ idempotencyKey: 'k1' }), agent);
  assert.equal(a.id, b.id);
  assert.equal(seed.payer.balance, 249_000);
  assert.throws(() => bank.submitPaymentOrder(order({ idempotencyKey: 'k1', amount: 2000 }), agent), (e) => e.code === 'DUPL');
});

test('agent within mandate executes; budget is tracked and enforced', () => {
  const { bank, agent, order, mandate } = setup();
  const m = mandate();
  assert.equal(bank.submitPaymentOrder(order({ amount: 5000 }), agent).authorisation.method, 'MANDATE');
  assert.equal(bank.submitPaymentOrder(order({ amount: 5001 }), agent).status, 'PENDING_AUTHORISATION'); // per-payment limit
  assert.equal(bank.submitPaymentOrder(order({ amount: 3001 }), agent).status, 'PENDING_AUTHORISATION'); // budget
  assert.equal(bank.submitPaymentOrder(order({ amount: 3000 }), agent).status, 'SETTLED');
  assert.equal(m.spent, 8000);
});

test('mandate scope: expiry, revocation, allow-list, PIN', () => {
  const { bank, seed, agent, order, mandate, advance } = setup();
  assert.throws(() => bank.createMandate('cust-1', '9999', { agentId: DEMO.agentId, debtorIban: seed.payer.iban, maxPerPayment: 1, maxTotal: 1 }), (e) => e.code === 'SCA_FAILED');
  const m = mandate({ allowedCreditorIbans: [seed.merchant.iban], validForMinutes: 10 });
  assert.equal(bank.submitPaymentOrder(order({ creditor: { name: 'Other', iban: seed.external.open } }), agent).status, 'PENDING_AUTHORISATION');
  assert.equal(bank.submitPaymentOrder(order(), agent).status, 'SETTLED');
  advance(11 * 60000);
  assert.equal(bank.submitPaymentOrder(order(), agent).status, 'PENDING_AUTHORISATION');
  bank.revokeMandate('cust-1', m.id);
  assert.match(bank.approvals.get(bank.submitPaymentOrder(order(), agent).approvalId).reason, /revoked/);
});

test('rejected order gives mandate budget and reservation back', () => {
  const { bank, seed, agent, order, mandate } = setup();
  const m = mandate();
  const o = bank.submitPaymentOrder(order({ creditor: { name: 'Gone', iban: seed.external.closed } }), agent);
  assert.equal(o.reasonCode, 'AC04');
  assert.equal(m.spent, 0);
  assert.equal(seed.payer.reserved, 0);
  assert.equal(seed.payer.balance, 250_000);
});

test('step-up: wrong PIN, approve, deny, expiry', () => {
  const { bank, seed, agent, order, advance } = setup();
  const pending = () => bank.submitPaymentOrder(order({ amount: 20_000 }), agent);
  const a = pending();
  assert.equal(seed.payer.reserved, 0, 'nothing is reserved before authorisation');
  assert.throws(() => bank.decideApproval(a.approvalId, { pin: '0000', approve: true }), (e) => e.code === 'SCA_FAILED');
  assert.equal(bank.decideApproval(a.approvalId, { pin: DEMO.pin, approve: true }).status, 'SETTLED');
  assert.equal(a.authorisation.method, 'SCA_STEP_UP');
  assert.throws(() => bank.decideApproval(a.approvalId, { pin: DEMO.pin, approve: true }), (e) => e.code === 'APPROVAL_CLOSED');
  assert.equal(bank.decideApproval(pending().approvalId, { pin: DEMO.pin, approve: false }).status, 'CANCELLED');
  const c = pending();
  advance(16 * 60000);
  assert.throws(() => bank.decideApproval(c.approvalId, { pin: DEMO.pin, approve: true }), (e) => e.code === 'APPROVAL_EXPIRED');
  assert.equal(c.reasonCode, 'NOAS');
});

test('step-up locks after three wrong PINs, so whoever holds the URL cannot guess it', () => {
  const { bank, seed, agent, order } = setup();
  const o = bank.submitPaymentOrder(order({ amount: 20_000 }), agent);
  for (let i = 0; i < 3; i++) assert.throws(() => bank.decideApproval(o.approvalId, { pin: '000' + i, approve: true }), (e) => e.code === 'SCA_FAILED');
  assert.equal(o.status, 'REJECTED');
  assert.throws(() => bank.decideApproval(o.approvalId, { pin: DEMO.pin, approve: true }), (e) => e.code === 'APPROVAL_CLOSED');
  assert.equal(seed.payer.balance, 250_000);
});

test('dynamic linking: order changed after approval request or after authorisation is refused', () => {
  const { bank, seed, agent, customer, order } = setup();
  const a = bank.submitPaymentOrder(order({ amount: 20_000 }), agent);
  a.creditor.iban = seed.external.open; // payee swapped while the customer looks at the approval
  assert.equal(bank.decideApproval(a.approvalId, { pin: DEMO.pin, approve: true }).reasonCode, 'TAMP');
  const b = bank.submitPaymentOrder(order({ scheme: 'SCT', creditor: { name: 'Ext', iban: seed.external.open } }), customer);
  b.amount = 999_00; // amount changed after authorisation
  assert.equal(bank.execute(b).reasonCode, 'TAMP');
  assert.equal(seed.payer.balance, 250_000);
});

test('screening hit and insufficient funds stop execution', () => {
  const { bank, customer, order } = setup();
  assert.equal(bank.submitPaymentOrder(order({ creditor: { name: 'Sanctioned Corp', iban: makeIban('EXTB', 9) } }), customer).reasonCode, 'RR04');
  assert.equal(bank.submitPaymentOrder(order({ amount: 250_001 }), customer).reasonCode, 'AM04');
});

test('SCT waits for the clearing cycle, can no longer be cancelled, and can come back as a return', () => {
  const { bank, seed, total, customer, order } = setup();
  const ok = bank.submitPaymentOrder(order({ scheme: 'SCT', creditor: { name: 'Ext', iban: seed.external.open } }), customer);
  const back = bank.submitPaymentOrder(order({ scheme: 'SCT', creditor: { name: 'Gone', iban: seed.external.closed } }), customer);
  assert.equal(ok.status, 'SUBMITTED');
  assert.equal(seed.payer.reserved, 2000);
  assert.throws(() => bank.cancel(ok.id, customer), (e) => e.code === 'NOT_CANCELLABLE');
  bank.runClearingCycle();
  assert.equal(ok.status, 'SETTLED');
  assert.equal(back.status, 'RETURNED');
  assert.equal(seed.payer.balance, 249_000);
  assert.equal(seed.payer.reserved, 0);
  assert.equal(bank.accounts.get(bank.clearingIban).balance, 1000);
  assert.equal(bank.totalMoney(), total);
  assert.equal(bank.ledger.filter((e) => e.direction === 'DEBIT').reduce((s, e) => s + e.amount, 0), bank.ledger.filter((e) => e.direction === 'CREDIT').reduce((s, e) => s + e.amount, 0));
});

test('cancel releases a pending order; other customers cannot see it', () => {
  const { bank, agent, order } = setup();
  const o = bank.submitPaymentOrder(order({ amount: 20_000 }), agent);
  assert.throws(() => bank.getOrder(o.id, { customerId: 'cust-2' }), BankError);
  assert.equal(bank.cancel(o.id, agent).status, 'CANCELLED');
  assert.throws(() => bank.decideApproval(o.approvalId, { pin: DEMO.pin, approve: true }), (e) => e.code === 'APPROVAL_CLOSED');
});

test('x402: hold, verify, settle once, and the failure paths', () => {
  const { bank, seed, agent, mandate, advance } = setup();
  const req = { scheme: 'exact', network: 'sepa:eu', amount: '25', asset: 'EUR', payTo: seed.merchant.iban, maxTimeoutSeconds: 60 };
  assert.throws(() => bank.authoriseX402(req, agent), (e) => e.code === 'AG01'); // no mandate, no step-up
  const m = mandate();
  assert.throws(() => bank.authoriseX402({ ...req, network: 'eip155:8453' }, agent), (e) => e.code === 'X402_UNSUPPORTED');
  const { order, paymentPayload } = bank.authoriseX402(req, agent, 'https://shop.example/x');
  assert.equal(order.status, 'RESERVED');
  assert.equal(seed.payer.reserved, 25);
  assert.equal(bank.verifyX402(paymentPayload, { ...req, amount: '26' }).invalidReason, 'requirement_mismatch');
  assert.equal(bank.verifyX402({ ...paymentPayload, payload: { ...paymentPayload.payload, payTo: seed.external.open } }, req).invalidReason, 'invalid_signature');
  assert.equal(bank.verifyX402(paymentPayload, req).isValid, true);
  assert.equal(bank.settleX402(paymentPayload, req).success, true);
  assert.equal(seed.merchant.balance, 50_025);
  assert.equal(bank.settleX402(paymentPayload, req).errorReason, 'already_settled');
  const late = bank.authoriseX402(req, agent);
  advance(61_000);
  bank.sweep();
  assert.equal(late.order.status, 'CANCELLED');
  assert.equal(seed.payer.reserved, 0);
  assert.equal(m.spent, 25);
  assert.equal(bank.settleX402(late.paymentPayload, req).success, false);
});

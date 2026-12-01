// Dummy bank core: payment order intake, authorisation, execution and ledger.
// Everything is in memory and simulated. No real money, no real rails.
import { createHash, generateKeyPairSync, randomUUID, sign as edSign, verify as edVerify } from 'node:crypto';

export class BankError extends Error {
  constructor(code, message, httpStatus = 400) {
    super(message);
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

// ---------- IBAN helpers ----------
const mod97 = (s) => {
  let r = 0;
  for (const ch of s) {
    const v = ch >= 'A' ? String(ch.charCodeAt(0) - 55) : ch;
    for (const d of v) r = (r * 10 + Number(d)) % 97;
  }
  return r;
};
export const normIban = (s) => String(s ?? '').replace(/\s+/g, '').toUpperCase();
export function isValidIban(raw) {
  const iban = normIban(raw);
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/.test(iban)) return false;
  return mod97(iban.slice(4) + iban.slice(0, 4)) === 1;
}
export function makeIban(bankCode, accountNumber, country = 'NL') {
  const bban = bankCode + String(accountNumber).padStart(10, '0');
  const check = String(98 - mod97(bban + country + '00')).padStart(2, '0');
  return country + check + bban;
}

const canonical = (v) =>
  Array.isArray(v) ? `[${v.map(canonical).join(',')}]`
  : v && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canonical(v[k])).join(',')}}`
  : JSON.stringify(v ?? null);
const sha256 = (s) => createHash('sha256').update(s).digest('hex');

export const BANK_CODE = 'DUMM';
// ISO 20022-style reason codes used in status reports.
export const REASON = {
  AC01: 'Incorrect account number',
  AC04: 'Closed account number',
  AG01: 'Transaction forbidden for this party',
  AM02: 'Amount not allowed',
  AM04: 'Insufficient funds',
  CURR: 'Incorrect currency',
  FF01: 'Invalid file format',
  RR04: 'Regulatory reason (screening hit)',
  DS02: 'Order cancelled',
  NOAS: 'No answer from customer (authorisation expired or denied)',
  TAMP: 'Authorisation does not match order (dynamic linking failure)',
};
const FINAL = new Set(['REJECTED', 'CANCELLED', 'SETTLED', 'RETURNED']);
const APPROVAL_TTL_MS = 15 * 60 * 1000;
const MAX_PIN_ATTEMPTS = 3;

export class Bank {
  constructor({ now = () => new Date(), baseUrl = 'http://localhost:8080' } = {}) {
    this.now = now;
    this.baseUrl = baseUrl;
    this.accounts = new Map();   // iban -> account
    this.customers = new Map();  // id -> {id, name, pin, token}
    this.agents = new Map();     // id -> {id, name, token, customerId}
    this.orders = new Map();
    this.mandates = new Map();
    this.approvals = new Map();
    this.ledger = [];
    this.idempotency = new Map(); // actor|key -> {orderId, hash}
    this.closedExternalIbans = new Set();
    this.keys = generateKeyPairSync('ed25519');
    this.keyId = 'dummybank-' + randomUUID().slice(0, 8);
    // Settlement account: mirror of money that left to / came from other banks.
    this.clearingIban = this.openAccount({ customerId: null, name: 'Clearing settlement', accountNumber: 1, balance: 0, internal: true }).iban;
  }

  // ---------- setup ----------
  addCustomer({ id, name, pin, token }) { this.customers.set(id, { id, name, pin, token }); return this.customers.get(id); }
  addAgent({ id, name, token, customerId }) { this.agents.set(id, { id, name, token, customerId }); return this.agents.get(id); }
  openAccount({ customerId, name, accountNumber, balance = 0, internal = false }) {
    const acct = { iban: makeIban(BANK_CODE, accountNumber), customerId, name, balance, reserved: 0, status: 'OPEN', internal };
    this.accounts.set(acct.iban, acct);
    return acct;
  }
  authenticate(token) {
    if (!token) return null;
    for (const c of this.customers.values()) if (c.token === token) return { type: 'customer', customerId: c.id, name: c.name };
    for (const a of this.agents.values()) if (a.token === token) return { type: 'agent', agentId: a.id, customerId: a.customerId, name: a.name };
    return null;
  }

  // ---------- signing ----------
  sign(payload) { return edSign(null, Buffer.from(canonical(payload)), this.keys.privateKey).toString('base64url'); }
  verify(payload, signature) {
    try { return edVerify(null, Buffer.from(canonical(payload)), this.keys.publicKey, Buffer.from(signature, 'base64url')); }
    catch { return false; }
  }
  publicJwk() { return { ...this.keys.publicKey.export({ format: 'jwk' }), kid: this.keyId, use: 'sig', alg: 'EdDSA' }; }

  // ---------- views ----------
  accountsFor(customerId) {
    return [...this.accounts.values()].filter((a) => a.customerId === customerId).map((a) => this.accountView(a));
  }
  accountView(a) {
    return { iban: a.iban, name: a.name, currency: 'EUR', bookedBalance: a.balance, reserved: a.reserved, available: a.balance - a.reserved, status: a.status };
  }
  ordersFor(customerId) { return [...this.orders.values()].filter((o) => o.customerId === customerId); }
  getOrder(id, actor) {
    const o = this.orders.get(id);
    if (!o || (actor && o.customerId !== actor.customerId)) throw new BankError('NOT_FOUND', 'Payment order not found', 404);
    return o;
  }

  // ---------- mandates (delegated authority for an agent) ----------
  // Creating a mandate is the moment the customer performs SCA once, for a bounded scope.
  createMandate(customerId, pin, { agentId, debtorIban, maxPerPayment, maxTotal, validForMinutes = 60, allowedCreditorIbans = null }) {
    this.checkPin(customerId, pin);
    const agent = this.agents.get(agentId);
    if (!agent || agent.customerId !== customerId) throw new BankError('AG01', 'Unknown agent for this customer', 403);
    const acct = this.accounts.get(normIban(debtorIban));
    if (!acct || acct.customerId !== customerId) throw new BankError('AC01', 'Debtor account not found for this customer', 404);
    for (const [k, v] of Object.entries({ maxPerPayment, maxTotal })) {
      if (!Number.isInteger(v) || v <= 0) throw new BankError('AM02', `${k} must be a positive integer amount in cents`);
    }
    const terms = {
      id: 'mnd_' + randomUUID().slice(0, 12), customerId, agentId, debtorIban: acct.iban, currency: 'EUR',
      maxPerPayment, maxTotal,
      allowedCreditorIbans: allowedCreditorIbans ? allowedCreditorIbans.map(normIban) : null,
      createdAt: this.now().toISOString(),
      expiresAt: new Date(this.now().getTime() + validForMinutes * 60000).toISOString(),
    };
    const mandate = { ...terms, spent: 0, status: 'ACTIVE', signature: this.sign(terms), keyId: this.keyId };
    this.mandates.set(mandate.id, mandate);
    return mandate;
  }
  revokeMandate(customerId, id) {
    const m = this.mandates.get(id);
    if (!m || m.customerId !== customerId) throw new BankError('NOT_FOUND', 'Mandate not found', 404);
    m.status = 'REVOKED';
    return m;
  }
  mandatesFor(actor) {
    return [...this.mandates.values()].filter((m) => m.customerId === actor.customerId && (actor.type !== 'agent' || m.agentId === actor.agentId));
  }
  // Returns {mandate} when the order fits an active mandate, else {reason}.
  evaluateMandate(order) {
    const candidates = [...this.mandates.values()].filter((m) => m.agentId === order.initiatedBy.agentId && m.debtorIban === order.debtorIban);
    if (!candidates.length) return { reason: 'No mandate for this agent and account' };
    let reason = 'No usable mandate';
    for (const m of candidates) {
      if (m.status !== 'ACTIVE') { reason = 'Mandate revoked'; continue; }
      if (new Date(m.expiresAt) <= this.now()) { reason = 'Mandate expired'; continue; }
      if (order.amount > m.maxPerPayment) { reason = `Amount exceeds per-payment limit of ${m.maxPerPayment} cents`; continue; }
      if (m.spent + order.amount > m.maxTotal) { reason = `Amount exceeds remaining mandate budget of ${m.maxTotal - m.spent} cents`; continue; }
      if (m.allowedCreditorIbans && !m.allowedCreditorIbans.includes(order.creditor.iban)) { reason = 'Creditor is not on the mandate allow-list'; continue; }
      return { mandate: m };
    }
    return { reason };
  }
  checkPin(customerId, pin) {
    const c = this.customers.get(customerId);
    if (!c || String(pin) !== c.pin) throw new BankError('SCA_FAILED', 'Customer authentication failed', 401);
  }

  // ---------- intake ----------
  submitPaymentOrder(input, actor, { captureMode = 'AUTO' } = {}) {
    const idemKey = input.idempotencyKey ? `${actor.agentId ?? actor.customerId}|${input.idempotencyKey}` : null;
    const body = {
      debtorIban: normIban(input.debtorIban),
      creditor: { name: String(input.creditor?.name ?? '').trim(), iban: normIban(input.creditor?.iban) },
      amount: input.amount, currency: input.currency ?? 'EUR',
      remittanceInformation: input.remittanceInformation ?? '',
      scheme: input.scheme ?? 'SCT_INST',
      endToEndId: input.endToEndId ?? 'NOTPROVIDED',
    };
    const bodyHash = sha256(canonical(body));
    if (idemKey && this.idempotency.has(idemKey)) {
      const prev = this.idempotency.get(idemKey);
      if (prev.hash !== bodyHash) throw new BankError('DUPL', 'Idempotency key was already used with a different payment order', 409);
      return this.orders.get(prev.orderId);
    }
    const order = {
      id: 'po_' + randomUUID().slice(0, 12), ...body,
      customerId: actor.customerId,
      initiatedBy: actor.type === 'agent' ? { type: 'agent', agentId: actor.agentId } : { type: 'customer' },
      captureMode, status: 'RECEIVED', reasonCode: null, reason: null,
      authorisation: null, approvalId: null, mandateId: null,
      createdAt: this.now().toISOString(), history: [],
    };
    this.orders.set(order.id, order);
    if (idemKey) this.idempotency.set(idemKey, { orderId: order.id, hash: bodyHash });
    this.track(order, 'RECEIVED');

    const invalid = this.validate(order, actor);
    if (invalid) return this.reject(order, ...invalid);
    this.track(order, 'ACCEPTED', null, 'Technical and business validation passed');

    if (actor.type === 'customer') {
      // The customer channel is assumed to have performed SCA itself.
      this.authorise(order, 'SCA_CHANNEL', null);
    } else {
      const { mandate, reason } = this.evaluateMandate(order);
      if (mandate) {
        mandate.spent += order.amount;
        order.mandateId = mandate.id;
        this.authorise(order, 'MANDATE', mandate.id);
      } else {
        if (captureMode === 'MANUAL') return this.reject(order, 'AG01', `Machine payment needs a mandate: ${reason}`);
        return this.requestApproval(order, reason);
      }
    }
    return this.execute(order);
  }

  validate(order, actor) {
    if (order.currency !== 'EUR') return ['CURR', 'Only EUR is supported'];
    if (!Number.isInteger(order.amount) || order.amount <= 0) return ['AM02', 'Amount must be a positive integer in cents'];
    if (order.amount > 100_000_00) return ['AM02', 'Amount exceeds the scheme maximum of EUR 100,000'];
    if (!['SCT', 'SCT_INST'].includes(order.scheme)) return ['FF01', 'Scheme must be SCT or SCT_INST'];
    if (!order.creditor.name) return ['FF01', 'Creditor name is required'];
    if (order.remittanceInformation.length > 140) return ['FF01', 'Remittance information is limited to 140 characters'];
    if (!isValidIban(order.creditor.iban)) return ['AC01', 'Creditor IBAN is not valid'];
    const debtor = this.accounts.get(order.debtorIban);
    if (!debtor || debtor.internal) return ['AC01', 'Debtor account does not exist'];
    if (debtor.customerId !== actor.customerId) return ['AG01', 'Debtor account does not belong to this party'];
    if (debtor.status !== 'OPEN') return ['AC04', 'Debtor account is closed'];
    if (order.creditor.iban === order.debtorIban) return ['AC01', 'Debtor and creditor account are the same'];
    return null;
  }

  // The data an authorisation is bound to (PSD2 dynamic linking: amount + payee).
  linkedData(order) {
    return { orderId: order.id, debtorIban: order.debtorIban, creditorIban: order.creditor.iban, creditorName: order.creditor.name, amount: order.amount, currency: order.currency };
  }
  authorise(order, method, reference) {
    const record = { method, reference, linked: this.linkedData(order), authorisedAt: this.now().toISOString() };
    order.authorisation = { ...record, signature: this.sign(record), keyId: this.keyId };
    this.track(order, 'AUTHORISED', null, `Authorised via ${method}`);
  }
  requestApproval(order, why) {
    const approval = {
      id: 'apr_' + randomUUID().replaceAll('-', ''), orderId: order.id, customerId: order.customerId,
      linkedHash: sha256(canonical(this.linkedData(order))), reason: why, status: 'PENDING',
      expiresAt: new Date(this.now().getTime() + APPROVAL_TTL_MS).toISOString(),
    };
    approval.url = `${this.baseUrl}/approve/${approval.id}`;
    this.approvals.set(approval.id, approval);
    order.approvalId = approval.id;
    this.track(order, 'PENDING_AUTHORISATION', null, `Customer approval required: ${why}`);
    return order;
  }
  // Customer decision on a step-up. The PIN stands in for a real SCA.
  decideApproval(approvalId, { pin, approve }) {
    const approval = this.approvals.get(approvalId);
    if (!approval) throw new BankError('NOT_FOUND', 'Approval not found', 404);
    const order = this.orders.get(approval.orderId);
    if (approval.status !== 'PENDING') throw new BankError('APPROVAL_CLOSED', `Approval is already ${approval.status}`, 409);
    if (new Date(approval.expiresAt) <= this.now()) {
      approval.status = 'EXPIRED';
      if (order.status === 'PENDING_AUTHORISATION') this.reject(order, 'NOAS', 'Approval expired');
      throw new BankError('APPROVAL_EXPIRED', 'Approval has expired', 410);
    }
    try { this.checkPin(approval.customerId, pin); }
    catch (e) {
      // The agent has seen the approval URL, so guessing the PIN must not be possible.
      approval.failedAttempts = (approval.failedAttempts ?? 0) + 1;
      if (approval.failedAttempts >= MAX_PIN_ATTEMPTS) {
        approval.status = 'LOCKED';
        if (order.status === 'PENDING_AUTHORISATION') this.reject(order, 'NOAS', 'Too many failed authentication attempts');
      }
      throw e;
    }
    if (order.status !== 'PENDING_AUTHORISATION') throw new BankError('APPROVAL_CLOSED', `Order is ${order.status}`, 409);
    if (!approve) {
      approval.status = 'DENIED';
      return this.finish(order, 'CANCELLED', 'NOAS', 'Customer denied the payment');
    }
    if (sha256(canonical(this.linkedData(order))) !== approval.linkedHash) {
      approval.status = 'INVALID';
      return this.reject(order, 'TAMP', 'Order changed after approval was requested');
    }
    approval.status = 'APPROVED';
    this.authorise(order, 'SCA_STEP_UP', approval.id);
    return this.execute(order);
  }

  // ---------- execution ----------
  execute(order) {
    const a = order.authorisation;
    const { signature, keyId, ...record } = a ?? {};
    if (!a || !this.verify(record, signature) || canonical(record.linked) !== canonical(this.linkedData(order))) {
      return this.reject(order, 'TAMP', 'Order does not match its signed authorisation');
    }
    if (/SANCTIONED/i.test(order.creditor.name)) return this.reject(order, 'RR04', 'Creditor matched the sanctions screening list');
    const debtor = this.accounts.get(order.debtorIban);
    if (debtor.balance - debtor.reserved < order.amount) return this.reject(order, 'AM04', 'Insufficient available balance');
    debtor.reserved += order.amount;
    this.track(order, 'RESERVED', null, 'Funds earmarked on debtor account');
    if (order.captureMode === 'MANUAL') return order; // waits for capture()
    return this.clear(order);
  }
  // Settle a manually captured order (used by the x402 facilitator).
  capture(orderId) {
    const order = this.orders.get(orderId);
    if (!order) throw new BankError('NOT_FOUND', 'Payment order not found', 404);
    if (order.status === 'SETTLED') return order;
    if (order.status !== 'RESERVED') throw new BankError('NOT_CAPTURABLE', `Order is ${order.status}`, 409);
    return this.clear(order);
  }
  clear(order) {
    const onUs = this.accounts.has(order.creditor.iban);
    if (order.scheme === 'SCT' && !onUs) {
      this.track(order, 'SUBMITTED', null, 'Sent to clearing, settles in the next cycle');
      return order;
    }
    return this.settle(order);
  }
  settle(order) {
    const creditor = this.accounts.get(order.creditor.iban);
    if (creditor ? creditor.status !== 'OPEN' : this.closedExternalIbans.has(order.creditor.iban)) {
      if (order.status === 'SUBMITTED') { // batch scheme: money left, comes back as a return
        this.book(order, order.debtorIban, this.clearingIban, 'PAYMENT');
        this.track(order, 'SETTLED', null, 'Settled in clearing');
        this.postPair(order, this.clearingIban, order.debtorIban, 'RETURN');
        return this.finish(order, 'RETURNED', 'AC04', 'Returned by beneficiary bank: account closed');
      }
      return this.reject(order, 'AC04', 'Beneficiary account is closed');
    }
    this.book(order, order.debtorIban, creditor ? creditor.iban : this.clearingIban, 'PAYMENT');
    return this.finish(order, 'SETTLED', null, creditor ? 'Booked on-us' : 'Settled via clearing');
  }
  runClearingCycle() {
    const settled = [];
    for (const o of this.orders.values()) if (o.status === 'SUBMITTED') settled.push(this.settle(o));
    return settled;
  }
  cancel(orderId, actor) {
    const order = this.getOrder(orderId, actor);
    if (FINAL.has(order.status) || order.status === 'SUBMITTED') {
      throw new BankError('NOT_CANCELLABLE', `Order is ${order.status} and can no longer be cancelled`, 409);
    }
    const approval = this.approvals.get(order.approvalId);
    if (approval?.status === 'PENDING') approval.status = 'CANCELLED';
    return this.finish(order, 'CANCELLED', 'DS02', 'Cancelled on request');
  }
  // Expire stale approvals and manual holds.
  sweep() {
    for (const ap of this.approvals.values()) {
      if (ap.status === 'PENDING' && new Date(ap.expiresAt) <= this.now()) {
        ap.status = 'EXPIRED';
        const o = this.orders.get(ap.orderId);
        if (o.status === 'PENDING_AUTHORISATION') this.reject(o, 'NOAS', 'Approval expired');
      }
    }
    for (const o of this.orders.values()) {
      if (o.status === 'RESERVED' && o.captureMode === 'MANUAL' && o.holdExpiresAt && new Date(o.holdExpiresAt) <= this.now()) {
        this.finish(o, 'CANCELLED', 'DS02', 'Hold expired before capture');
      }
    }
  }

  // ---------- bookkeeping ----------
  book(order, fromIban, toIban, type) {
    this.accounts.get(fromIban).reserved -= order.amount;
    this.postPair(order, fromIban, toIban, type);
  }
  postPair(order, fromIban, toIban, type) {
    const at = this.now().toISOString();
    this.accounts.get(fromIban).balance -= order.amount;
    this.accounts.get(toIban).balance += order.amount;
    this.ledger.push({ orderId: order.id, account: fromIban, direction: 'DEBIT', amount: order.amount, type, at });
    this.ledger.push({ orderId: order.id, account: toIban, direction: 'CREDIT', amount: order.amount, type, at });
  }
  reject(order, code, detail) { return this.finish(order, 'REJECTED', code, detail); }
  finish(order, status, code, detail) {
    // Release what the order still holds: earmarked funds and mandate budget.
    if (status === 'REJECTED' || status === 'CANCELLED') {
      if (order.status === 'RESERVED') this.accounts.get(order.debtorIban).reserved -= order.amount;
      const m = this.mandates.get(order.mandateId);
      if (m) m.spent -= order.amount;
    }
    order.reasonCode = code;
    order.reason = code ? `${REASON[code] ?? code}: ${detail}` : null;
    this.track(order, status, code, detail);
    return order;
  }
  track(order, status, code = null, detail = null) {
    order.status = status;
    order.history.push({ status, at: this.now().toISOString(), reasonCode: code, detail });
  }
  totalMoney() { return [...this.accounts.values()].reduce((s, a) => s + a.balance, 0); }

  // ---------- x402-style machine payments on a bank rail (experimental) ----------
  // The agent asks the bank to earmark funds for a 402 challenge and gets a signed
  // payment payload. The merchant's facilitator verifies it and captures the hold.
  authoriseX402(requirement, actor, resourceUrl) {
    if (requirement?.scheme !== 'exact' || requirement?.network !== 'sepa:eu' || requirement?.asset !== 'EUR') {
      throw new BankError('X402_UNSUPPORTED', 'Only scheme "exact" on network "sepa:eu" with asset "EUR" is supported');
    }
    const debtor = this.mandatesFor(actor).find((m) => m.status === 'ACTIVE')?.debtorIban;
    if (!debtor) throw new BankError('AG01', 'No active mandate: machine payments are never sent for step-up approval', 403);
    const order = this.submitPaymentOrder({
      debtorIban: debtor, creditor: { name: requirement.extra?.name ?? 'x402 merchant', iban: requirement.payTo },
      amount: Number(requirement.amount), scheme: 'SCT_INST', remittanceInformation: `x402 ${resourceUrl ?? ''}`.slice(0, 140),
    }, actor, { captureMode: 'MANUAL' });
    if (order.status !== 'RESERVED') throw new BankError(order.reasonCode ?? 'X402_REFUSED', order.reason ?? `Order is ${order.status}`, 402);
    order.holdExpiresAt = new Date(this.now().getTime() + (requirement.maxTimeoutSeconds ?? 60) * 1000).toISOString();
    const proof = { orderId: order.id, payTo: order.creditor.iban, amount: String(order.amount), asset: 'EUR', network: 'sepa:eu', resource: resourceUrl ?? null, validUntil: order.holdExpiresAt };
    return { order, paymentPayload: { x402Version: 2, accepted: requirement, payload: { ...proof, signature: this.sign(proof), keyId: this.keyId } } };
  }
  verifyX402(paymentPayload, requirement) {
    const { signature, keyId, ...proof } = paymentPayload?.payload ?? {};
    const order = this.orders.get(proof.orderId);
    const fail = (invalidReason) => ({ isValid: false, invalidReason });
    if (!signature || !this.verify(proof, signature)) return fail('invalid_signature');
    if (!order) return fail('unknown_payment');
    if (proof.payTo !== normIban(requirement.payTo) || proof.amount !== String(requirement.amount) || proof.asset !== requirement.asset) return fail('requirement_mismatch');
    if (new Date(proof.validUntil) <= this.now()) return fail('expired');
    if (order.status !== 'RESERVED' && order.status !== 'SETTLED') return fail(`payment_${order.status.toLowerCase()}`);
    return { isValid: true, payer: order.debtorIban, order };
  }
  settleX402(paymentPayload, requirement) {
    const v = this.verifyX402(paymentPayload, requirement);
    if (!v.isValid) return { success: false, errorReason: v.invalidReason };
    if (v.order.x402Settled) return { success: false, errorReason: 'already_settled' }; // replay protection
    const order = this.capture(v.order.id);
    if (order.status !== 'SETTLED') return { success: false, errorReason: order.reasonCode ?? order.status };
    order.x402Settled = true;
    return { success: true, transaction: order.id, network: 'sepa:eu', payer: order.debtorIban };
  }
}

// Demo data. Tokens and PIN are fixed on purpose: this is a simulator.
export const DEMO = { customerToken: 'demo-customer-token', agentToken: 'demo-agent-token', pin: '1234', agentId: 'agent-inkoop' };
export function seedDemo(bank) {
  bank.addCustomer({ id: 'cust-1', name: 'Sanne de Vries', pin: DEMO.pin, token: DEMO.customerToken });
  bank.addCustomer({ id: 'cust-2', name: 'Koffiebar De Boon B.V.', pin: '0000', token: 'demo-merchant-token' });
  bank.addAgent({ id: DEMO.agentId, name: 'Inkoop-agent', token: DEMO.agentToken, customerId: 'cust-1' });
  const payer = bank.openAccount({ customerId: 'cust-1', name: 'Sanne de Vries', accountNumber: 1000000001, balance: 250_000 });
  const savings = bank.openAccount({ customerId: 'cust-1', name: 'Sanne de Vries spaarrekening', accountNumber: 1000000002, balance: 1_000_000 });
  const merchant = bank.openAccount({ customerId: 'cust-2', name: 'Koffiebar De Boon B.V.', accountNumber: 2000000001, balance: 50_000 });
  const external = { open: makeIban('EXTB', 3000000001), closed: makeIban('EXTB', 3000000002) };
  bank.closedExternalIbans.add(external.closed);
  return { payer, savings, merchant, external };
}

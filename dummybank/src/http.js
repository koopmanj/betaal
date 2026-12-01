// HTTP surface: REST API, customer approval page, MCP endpoint, x402 demo merchant + facilitator.
import { createServer } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { BankError } from './bank.js';
import { buildMcpServer, orderView } from './mcp.js';

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const eur = (c) => `€ ${(c / 100).toFixed(2).replace('.', ',')}`;
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
const unb64 = (s) => JSON.parse(Buffer.from(s, 'base64').toString('utf8'));

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 1_000_000) throw new BankError('TOO_LARGE', 'Request body too large', 413);
    chunks.push(c);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  if ((req.headers['content-type'] ?? '').includes('application/x-www-form-urlencoded')) return Object.fromEntries(new URLSearchParams(raw));
  try { return JSON.parse(raw); } catch { throw new BankError('FF01', 'Body is not valid JSON'); }
}

const page = (title, body) => `<!doctype html><html lang="nl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><style>
body{font:16px/1.5 system-ui,sans-serif;margin:0;background:#eef1f4;color:#17202a}main{max-width:880px;margin:0 auto;padding:24px 16px}
.card{background:#fff;border:1px solid #d5dbe1;border-radius:10px;padding:20px;margin-bottom:16px}.amt{font-size:40px;font-weight:700;font-variant-numeric:tabular-nums}
dl{display:grid;grid-template-columns:auto 1fr;gap:4px 16px}dt{color:#5b6672}dd{margin:0;word-break:break-all}
input,button{font:inherit;padding:10px 14px;border-radius:8px;border:1px solid #9aa5b1}button{cursor:pointer;font-weight:600}
.ok{background:#0b6b4f;color:#fff;border-color:#0b6b4f}.warn{color:#8a5300}.sim{font-size:13px;color:#5b6672}
table{border-collapse:collapse;width:100%;font-size:14px}td,th{text-align:left;padding:6px 8px;border-top:1px solid #e3e7eb;font-variant-numeric:tabular-nums}
.scroll{overflow-x:auto}code{font-size:13px}</style><main>${body}</main></html>`;

export function createApp(bank) {
  const routes = [];
  const on = (method, pattern, handler, opts = {}) => routes.push({ method, re: new RegExp(`^${pattern}$`), handler, ...opts });
  const send = (res, status, body, headers = {}) => {
    const isHtml = typeof body === 'string';
    res.writeHead(status, { 'content-type': isHtml ? 'text/html; charset=utf-8' : 'application/json', 'cache-control': 'no-store', ...headers });
    res.end(isHtml ? body : JSON.stringify(body, null, 2));
  };
  const bearer = (req) => bank.authenticate((req.headers.authorization ?? '').replace(/^Bearer\s+/i, ''));
  const needCustomer = (actor) => { if (actor.type !== 'customer') throw new BankError('FORBIDDEN', 'Only the customer can do this', 403); };

  // ----- REST: accounts and payment orders -----
  on('GET', '/v1/accounts', ({ actor }) => ({ accounts: bank.accountsFor(actor.customerId) }));
  on('POST', '/v1/payment-orders', ({ actor, body, req }) => {
    const order = bank.submitPaymentOrder({ ...body, idempotencyKey: req.headers['idempotency-key'] ?? body.idempotencyKey }, actor);
    return [order.status === 'REJECTED' ? 422 : 201, orderView(bank, order)];
  });
  on('GET', '/v1/payment-orders', ({ actor }) => ({ orders: bank.ordersFor(actor.customerId).map((o) => orderView(bank, o)) }));
  on('GET', '/v1/payment-orders/([\\w-]+)', ({ actor, params }) => orderView(bank, bank.getOrder(params[0], actor)));
  on('POST', '/v1/payment-orders/([\\w-]+)/cancel', ({ actor, params }) => orderView(bank, bank.cancel(params[0], actor)));

  // ----- REST: mandates (customer only; the PIN stands in for SCA) -----
  on('GET', '/v1/mandates', ({ actor }) => ({ mandates: bank.mandatesFor(actor) }));
  on('POST', '/v1/mandates', ({ actor, body }) => { needCustomer(actor); return [201, bank.createMandate(actor.customerId, body.pin, body)]; });
  on('POST', '/v1/mandates/([\\w-]+)/revoke', ({ actor, params }) => { needCustomer(actor); return bank.revokeMandate(actor.customerId, params[0]); });

  // ----- Customer approval page (out-of-band step-up). The unguessable id is the link secret; the PIN authenticates. -----
  const approvalPage = (ap, message = '') => {
    const o = bank.orders.get(ap.orderId);
    const open = ap.status === 'PENDING' && o.status === 'PENDING_AUTHORISATION';
    return page('Betaling goedkeuren', `<div class="card"><p class="sim">DummyBank · gesimuleerde omgeving</p>
      <h1>Betaling goedkeuren</h1><p>Je agent <b>${esc(bank.agents.get(o.initiatedBy.agentId)?.name ?? 'onbekend')}</b> wil deze betaling doen.</p>
      <div class="amt">${eur(o.amount)}</div>
      <dl><dt>Aan</dt><dd>${esc(o.creditor.name)}</dd><dt>IBAN</dt><dd>${esc(o.creditor.iban)}</dd>
      <dt>Van</dt><dd>${esc(o.debtorIban)}</dd><dt>Omschrijving</dt><dd>${esc(o.remittanceInformation || '–')}</dd>
      <dt>Waarom vragen we dit</dt><dd class="warn">${esc(ap.reason)}</dd><dt>Status</dt><dd>${esc(open ? 'Wacht op jou' : `${ap.status} · order ${o.status}`)}</dd></dl>
      ${message ? `<p><b>${esc(message)}</b></p>` : ''}
      ${open ? `<form method="post"><p><label for="pin">Pincode (demo: 1234)</label><br><input id="pin" name="pin" type="password" inputmode="numeric" autocomplete="off" required></p>
      <button class="ok" name="decision" value="approve">Keur ${eur(o.amount)} goed</button> <button name="decision" value="deny">Weiger</button></form>` : ''}</div>`);
  };
  on('GET', '/approve/(\\w+)', ({ params }) => {
    const ap = bank.approvals.get(params[0]);
    return ap ? approvalPage(ap) : [404, page('Niet gevonden', '<div class="card"><h1>Deze goedkeuring bestaat niet</h1></div>')];
  }, { open: true });
  on('POST', '/approve/(\\w+)', ({ params, body }) => {
    const ap = bank.approvals.get(params[0]);
    if (!ap) return [404, page('Niet gevonden', '<div class="card"><h1>Deze goedkeuring bestaat niet</h1></div>')];
    try {
      const o = bank.decideApproval(ap.id, { pin: body.pin, approve: body.decision === 'approve' });
      return approvalPage(ap, `Verwerkt. De betaalopdracht is nu ${o.status}${o.reason ? ` (${o.reason})` : ''}.`);
    } catch (e) {
      if (!(e instanceof BankError)) throw e;
      return [e.httpStatus, approvalPage(ap, e.message)];
    }
  }, { open: true });

  // ----- Simulator controls and operator view -----
  on('POST', '/sim/clearing-cycle', () => ({ settled: bank.runClearingCycle().map((o) => ({ id: o.id, status: o.status })) }), { open: true });
  on('GET', '/\\.well-known/dummybank-keys', () => ({ keys: [bank.publicJwk()] }), { open: true });
  on('GET', '/health', () => ({ status: 'ok' }), { open: true });
  on('GET', '/', () => page('DummyBank', `<div class="card"><p class="sim">Gesimuleerde bank · ververs de pagina voor de actuele stand</p><h1>DummyBank</h1>
    <div class="scroll"><table><tr><th>Rekening</th><th>IBAN</th><th>Geboekt</th><th>Gereserveerd</th></tr>
    ${[...bank.accounts.values()].map((a) => `<tr><td>${esc(a.name)}</td><td><code>${a.iban}</code></td><td>${eur(a.balance)}</td><td>${eur(a.reserved)}</td></tr>`).join('')}</table></div></div>
    <div class="card"><h2>Betaalopdrachten</h2><div class="scroll"><table><tr><th>Id</th><th>Status</th><th>Bedrag</th><th>Aan</th><th>Autorisatie</th><th>Reden</th></tr>
    ${[...bank.orders.values()].reverse().map((o) => `<tr><td><code>${o.id}</code></td><td>${o.status}</td><td>${eur(o.amount)}</td><td>${esc(o.creditor.name)}</td>
    <td>${o.authorisation?.method ?? (o.approvalId ? `<a href="/approve/${o.approvalId}">wacht op klant</a>` : '–')}</td><td>${esc(o.reason ?? '')}</td></tr>`).join('') || '<tr><td colspan="6">Nog geen opdrachten</td></tr>'}
    </table></div></div>`), { open: true });

  // ----- x402-style demo: a merchant resource that costs EUR 0.25, plus the bank as facilitator -----
  const weatherRequirement = () => ({
    scheme: 'exact', network: 'sepa:eu', amount: '25', asset: 'EUR', maxTimeoutSeconds: 60,
    payTo: [...bank.accounts.values()].find((a) => a.customerId === 'cust-2')?.iban,
    extra: { name: 'Koffiebar De Boon B.V.', facilitator: `${bank.baseUrl}/x402/facilitator` },
  });
  on('GET', '/x402/weather', ({ req }) => {
    const requirement = weatherRequirement();
    const url = `${bank.baseUrl}/x402/weather`;
    const header = req.headers['payment-signature'];
    const challenge = (error) => [402, { error }, { 'payment-required': b64({ x402Version: 2, error, resource: { url, description: 'Weerbericht De Bilt', mimeType: 'application/json' }, accepts: [requirement] }) }];
    if (!header) return challenge('payment_required');
    let payload;
    try { payload = unb64(header); } catch { return challenge('malformed_payment'); }
    // A real merchant calls the facilitator over HTTP; here it is the same process.
    const verified = bank.verifyX402(payload, requirement);
    if (!verified.isValid) return challenge(verified.invalidReason);
    const settled = bank.settleX402(payload, requirement);
    if (!settled.success) return challenge(settled.errorReason);
    return [200, { plaats: 'De Bilt', temperatuur: 6, eenheid: '°C', verwachting: 'Bewolkt met af en toe regen' }, { 'payment-response': b64(settled) }];
  }, { open: true });
  on('GET', '/x402/facilitator/supported', () => ({ kinds: [{ x402Version: 2, scheme: 'exact', network: 'sepa:eu' }] }), { open: true });
  on('POST', '/x402/facilitator/verify', ({ body }) => {
    const { order, ...result } = bank.verifyX402(body.paymentPayload, body.paymentRequirements ?? {});
    return result;
  }, { open: true });
  on('POST', '/x402/facilitator/settle', ({ body }) => bank.settleX402(body.paymentPayload, body.paymentRequirements ?? {}), { open: true });

  // ----- MCP (Streamable HTTP, stateless) -----
  async function handleMcp(req, res) {
    const actor = bearer(req);
    if (actor?.type !== 'agent') {
      return send(res, 401, { error: 'UNAUTHENTICATED', message: 'MCP needs an agent bearer token' }, { 'www-authenticate': 'Bearer realm="dummybank"' });
    }
    if (req.method !== 'POST') return send(res, 405, { error: 'METHOD_NOT_ALLOWED' }, { allow: 'POST' });
    const server = buildMcpServer(bank, actor);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => { transport.close(); server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, await readBody(req));
  }

  return createServer(async (req, res) => {
    try {
      bank.sweep();
      const path = new URL(req.url, 'http://x').pathname;
      if (path === '/mcp') return await handleMcp(req, res);
      for (const r of routes) {
        const m = r.method === req.method && path.match(r.re);
        if (!m) continue;
        const actor = bearer(req);
        if (!r.open && !actor) throw new BankError('UNAUTHENTICATED', 'Missing or invalid bearer token', 401);
        const body = req.method === 'POST' ? await readBody(req) : {};
        const out = await r.handler({ req, actor, body, params: m.slice(1) });
        const [status, payload, headers] = Array.isArray(out) ? out : [200, out];
        return send(res, status, payload, headers);
      }
      send(res, 404, { error: 'NOT_FOUND', message: 'No such route' });
    } catch (e) {
      if (e instanceof BankError) return send(res, e.httpStatus, { error: e.code, message: e.message });
      console.error(e);
      if (!res.headersSent) send(res, 500, { error: 'INTERNAL', message: 'Unexpected error' });
    }
  });
}

// Scripted "agent" that walks through the main scenarios over MCP.
// No LLM involved: it shows the exact tool calls a real agent would make.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Bank, DEMO, seedDemo } from './bank.js';
import { createApp } from './http.js';

export async function connectAgent(baseUrl, token = DEMO.agentToken) {
  const client = new Client({ name: 'demo-agent', version: '0.1.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    const data = JSON.parse(r.content[0].text);
    if (r.isError) throw Object.assign(new Error(data.message), { code: data.error });
    return data;
  };
  return { client, call };
}

export async function startBank() {
  const bank = new Bank();
  const seed = seedDemo(bank);
  const app = createApp(bank);
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  bank.baseUrl = `http://127.0.0.1:${app.address().port}`;
  return { bank, seed, app, baseUrl: bank.baseUrl };
}

async function main() {
  const { seed, app, baseUrl } = await startBank();
  const say = (title, o) => console.log(`\n── ${title}\n${typeof o === 'string' ? o : JSON.stringify(o, null, 2)}`);
  const brief = (o) => ({ id: o.id, status: o.status, amount: o.amountFormatted, authorisation: o.authorisation?.method ?? null, reason: o.reason, approval: o.approval?.url ?? null });
  const { client, call } = await connectAgent(baseUrl);

  say('1. Tools die de bank via MCP aanbiedt', (await client.listTools()).tools.map((t) => t.name).join(', '));

  // The customer grants a mandate in their own channel (SCA once, bounded scope).
  const mandate = await (await fetch(`${baseUrl}/v1/mandates`, {
    method: 'POST', headers: { authorization: `Bearer ${DEMO.customerToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ pin: DEMO.pin, agentId: DEMO.agentId, debtorIban: seed.payer.iban, maxPerPayment: 5000, maxTotal: 15000, validForMinutes: 60 }),
  })).json();
  say('2. Klant geeft mandaat (max € 50 per betaling, € 150 totaal, 60 min)', { id: mandate.id, expiresAt: mandate.expiresAt });

  const pay = (amount, creditorName, creditorIban, extra = {}) => call('create_payment_order', {
    debtorIban: seed.payer.iban, creditorName, creditorIban, amount, idempotencyKey: crypto.randomUUID(), ...extra });

  say('3. Betaling binnen mandaat: € 12,50 → direct uitgevoerd', brief(await pay(1250, 'Koffiebar De Boon B.V.', seed.merchant.iban, { remittanceInformation: 'Bestelling 4411' })));

  const big = await pay(48000, 'Fietsenmaker Jansen', seed.external.open, { remittanceInformation: 'Factuur 2026-118' });
  say('4. Betaling buiten mandaat: € 480 → klant moet goedkeuren', brief(big));
  await fetch(big.approval.url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `pin=${DEMO.pin}&decision=approve` });
  say('5. Klant keurt goed op de bankpagina; agent pollt de status', brief(await call('get_payment_order', { id: big.id })));

  say('6. Begunstigde op sanctielijst → geweigerd in executie', brief(await pay(1000, 'SANCTIONED Trading Ltd', seed.external.open)));
  say('7. Gesloten rekening bij andere bank (SCT Inst) → afgewezen', brief(await pay(1000, 'Oude Leverancier', seed.external.closed)));

  // x402: pay-per-request against a merchant endpoint, settled on the bank rail.
  const url = `${baseUrl}/x402/weather`;
  const first = await fetch(url);
  const challenge = JSON.parse(Buffer.from(first.headers.get('payment-required'), 'base64').toString());
  say(`8. x402: GET /x402/weather → ${first.status}`, challenge.accepts[0]);
  const paid = await call('pay_x402', { requirement: challenge.accepts[0], resourceUrl: url });
  const second = await fetch(url, { headers: { 'payment-signature': paid.paymentSignatureHeader } });
  say(`9. x402: opnieuw met PAYMENT-SIGNATURE → ${second.status}`, await second.json());

  say('10. Eindstand', { mandates: (await call('get_mandates')).mandates.map((m) => ({ spent: m.spent, remaining: m.remaining })), accounts: (await call('list_accounts')).accounts });
  await client.close();
  app.close();
}

if (import.meta.url === `file://${process.argv[1]}`) await main();

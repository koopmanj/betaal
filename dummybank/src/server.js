import { Bank, DEMO, seedDemo } from './bank.js';
import { createApp } from './http.js';

const port = Number(process.env.PORT ?? 8080);
const baseUrl = process.env.BASE_URL ?? `http://localhost:${port}`;
const bank = new Bank({ baseUrl });
const seed = seedDemo(bank);

// Binds to localhost only: the demo tokens and PIN are public knowledge.
createApp(bank).listen(port, process.env.HOST ?? '127.0.0.1', () => {
  console.log(`DummyBank on ${baseUrl}
  Operator view     ${baseUrl}/
  MCP endpoint      ${baseUrl}/mcp   (Authorization: Bearer ${DEMO.agentToken})
  Customer token    ${DEMO.customerToken}   PIN ${DEMO.pin}
  Payer account     ${seed.payer.iban}
  Merchant account  ${seed.merchant.iban}
  External (open)   ${seed.external.open}
  External (closed) ${seed.external.closed}`);
});

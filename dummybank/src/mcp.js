// MCP server exposing the bank to one authenticated agent.
// A new server instance is built per HTTP request (stateless Streamable HTTP).
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { BankError } from './bank.js';

const eur = (cents) => `EUR ${(cents / 100).toFixed(2)}`;

export function orderView(bank, o) {
  const approval = bank.approvals.get(o.approvalId);
  return {
    id: o.id, status: o.status, scheme: o.scheme,
    debtorIban: o.debtorIban, creditor: o.creditor,
    amount: o.amount, amountFormatted: eur(o.amount), currency: o.currency,
    remittanceInformation: o.remittanceInformation, endToEndId: o.endToEndId,
    reasonCode: o.reasonCode, reason: o.reason,
    authorisation: o.authorisation && { method: o.authorisation.method, reference: o.authorisation.reference, authorisedAt: o.authorisation.authorisedAt },
    approval: approval && o.status === 'PENDING_AUTHORISATION' ? { url: approval.url, expiresAt: approval.expiresAt, why: approval.reason } : null,
    history: o.history,
  };
}

export function buildMcpServer(bank, actor) {
  const server = new McpServer({ name: 'dummybank', version: '0.1.0' }, {
    instructions:
      'Simulated bank. Amounts are integers in euro cents. A payment within the customer\'s mandate executes directly; ' +
      'anything else returns status PENDING_AUTHORISATION with an approval URL that only the human customer can complete. ' +
      'Never ask the user for their PIN and never try to approve on their behalf: hand them the URL, then poll get_payment_order.',
  });
  const reply = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data, null, 2) }], structuredContent: data });
  const guard = (fn) => async (args, extra) => {
    try { return reply(await fn(args ?? {}, extra)); }
    catch (e) {
      if (!(e instanceof BankError)) throw e;
      return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: e.code, message: e.message }) }] };
    }
  };
  const readOnly = { readOnlyHint: true };

  server.registerTool('list_accounts', {
    description: 'List the customer accounts this agent may act on, with booked, reserved and available balance in cents.',
    annotations: readOnly,
  }, guard(() => ({ accounts: bank.accountsFor(actor.customerId) })));

  server.registerTool('get_mandates', {
    description: 'Show the mandates the customer granted this agent: per-payment limit, total budget, amount spent, expiry and allowed creditors. Check this before paying.',
    annotations: readOnly,
  }, guard(() => ({
    mandates: bank.mandatesFor(actor).map(({ signature, keyId, ...m }) => ({ ...m, remaining: m.maxTotal - m.spent })),
  })));

  server.registerTool('create_payment_order', {
    description:
      'Submit a SEPA credit transfer from a customer account. Within the mandate it is executed immediately. ' +
      'Outside the mandate the result has status PENDING_AUTHORISATION and approval.url: show that URL to the human and wait.',
    inputSchema: {
      debtorIban: z.string().describe('IBAN of the customer account to debit'),
      creditorName: z.string().describe('Name of the beneficiary'),
      creditorIban: z.string().describe('IBAN of the beneficiary'),
      amount: z.number().int().positive().describe('Amount in euro cents, e.g. 1250 for EUR 12.50'),
      remittanceInformation: z.string().max(140).optional().describe('Payment description, max 140 characters'),
      scheme: z.enum(['SCT_INST', 'SCT']).optional().describe('SCT_INST settles in seconds (default); SCT settles in the next clearing cycle'),
      idempotencyKey: z.string().describe('Unique key for this payment intent. Reuse the same key when retrying so the payment is never sent twice.'),
    },
    annotations: { destructiveHint: true, idempotentHint: true },
  }, guard(async (a) => {
    const order = bank.submitPaymentOrder({
      debtorIban: a.debtorIban, creditor: { name: a.creditorName, iban: a.creditorIban }, amount: a.amount,
      remittanceInformation: a.remittanceInformation, scheme: a.scheme, idempotencyKey: a.idempotencyKey,
    }, actor);
    const view = orderView(bank, order);
    // Clients that support URL-mode elicitation can open the approval page themselves.
    if (view.approval && server.server.getClientCapabilities()?.elicitation?.url) {
      await server.server.elicitInput({
        mode: 'url', elicitationId: order.approvalId, url: view.approval.url,
        message: `Approve ${view.amountFormatted} to ${order.creditor.name} at your bank.`,
      }).catch(() => {});
      return orderView(bank, bank.getOrder(order.id, actor));
    }
    return view;
  }));

  server.registerTool('get_payment_order', {
    description: 'Get the current status and full status history of one payment order.',
    inputSchema: { id: z.string() }, annotations: readOnly,
  }, guard(({ id }) => orderView(bank, bank.getOrder(id, actor))));

  server.registerTool('list_payment_orders', {
    description: 'List this customer\'s payment orders, newest first.',
    annotations: readOnly,
  }, guard(() => ({
    orders: bank.ordersFor(actor.customerId).reverse().map((o) => ({ id: o.id, status: o.status, amount: o.amount, creditor: o.creditor.name, createdAt: o.createdAt, reason: o.reason })),
  })));

  server.registerTool('cancel_payment_order', {
    description: 'Cancel a payment order that has not yet been sent to clearing or settled.',
    inputSchema: { id: z.string() }, annotations: { destructiveHint: true },
  }, guard(({ id }) => orderView(bank, bank.cancel(id, actor))));

  server.registerTool('pay_x402', {
    description:
      'Pay for an HTTP resource that answered 402 Payment Required. Pass one entry of the "accepts" list from the decoded PAYMENT-REQUIRED header. ' +
      'The bank earmarks the amount under the mandate and returns paymentSignatureHeader: send it as the PAYMENT-SIGNATURE header when retrying the request. ' +
      'Only works within an active mandate; there is no step-up for machine payments.',
    inputSchema: {
      requirement: z.object({
        scheme: z.string(), network: z.string(), amount: z.string(), asset: z.string(), payTo: z.string(),
        maxTimeoutSeconds: z.number().optional(), extra: z.record(z.any()).optional(),
      }),
      resourceUrl: z.string().optional(),
    },
    annotations: { destructiveHint: true },
  }, guard(({ requirement, resourceUrl }) => {
    const { order, paymentPayload } = bank.authoriseX402(requirement, actor, resourceUrl);
    return { orderId: order.id, status: order.status, paymentSignatureHeader: Buffer.from(JSON.stringify(paymentPayload)).toString('base64') };
  }));

  return server;
}

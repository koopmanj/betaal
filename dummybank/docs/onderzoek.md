# Onderzoek: agent-betalingen via AWS AgentCore en MCP

Stand per 1 december 2026. De AWS-documentatie was vanuit de bouwomgeving niet rechtstreeks te openen; de AWS-feiten hieronder komen uit zoekresultaten over die pagina's en uit vakpers. Controleer details tegen de bron voordat je erop bouwt. x402 en AP2 zijn wel rechtstreeks uit de GitHub-repo's gelezen.

## Wat AWS nu aanbiedt

**AgentCore payments** is een onderdeel van Amazon Bedrock AgentCore en kent twee smaken.

1. **Machinebetalingen (preview voorjaar 2026, algemeen beschikbaar 18 augustus 2026).** Een agent betaalt per aanroep voor API's, MCP-servers en content. Het loopt over x402 en het Machine Payments Protocol (MPP), met stablecoins uit een wallet van Coinbase (CDP) of Stripe (Privy).
   - Objectmodel: *payment manager* → *payment connector* (koppeling naar de walletaanbieder) → *payment instrument* (de wallet van de eindgebruiker) → *payment session* (tijdgebonden, met `maxSpendAmount`, valuta en vervaltijd).
   - Tijdens het werk roept de agent `ProcessPayment` aan zodra een dienst `402` teruggeeft. AgentCore toetst het sessiebudget, laat de wallet tekenen en herhaalt het verzoek. De sleutel komt nooit in de agent-runtime.
   - AgentCore Gateway ontsluit betaalde MCP-servers, waaronder de x402 Bazaar van Coinbase.
2. **Checkout voor winkelagents (aangekondigd 29 november 2026, vlak voor re:Invent).** De winkelier koppelt zijn eigen Stripe-, PayPal- of Amazon Pay-account. De agent bouwt een mandje; de koper keurt precies die artikelen en dat totaal goed in een door AWS gehoste widget; de afrekening start alleen binnen 15 minuten na goedkeuring. AgentCore bewaart een ondertekend goedkeuringsbewijs dat de agent niet kan wijzigen. Alleen USD en EUR.

**Wat ik niet heb gevonden:** een connector voor bankoverboekingen (SEPA, rekening-naar-rekening) of een manier om een eigen betaalaanbieder in AgentCore payments te hangen. Een bank kan dus vandaag niet als betaalmethode *in* AgentCore payments worden geregistreerd. Wel kan een bank haar eigen MCP-server achter AgentCore Gateway zetten.

## De protocollen eromheen

| Protocol | Doet | Relevantie voor een bank |
| --- | --- | --- |
| **MCP** | Agent roept tools aan. Autorisatie via OAuth 2.1. Sinds revisie 2025-11-25 is er *URL-mode elicitation*: de server stuurt de gebruiker naar een eigen URL voor gevoelige stappen, waaronder betalingen. Gevoelige gegevens mogen niet via een formulier in de chat. | Het kanaal waarlangs de agent bij de bank komt. De goedkeurpagina in DummyBank volgt dit patroon. |
| **x402** (v2, x402 Foundation) | Dienst antwoordt `402` met header `PAYMENT-REQUIRED`; client stuurt `PAYMENT-SIGNATURE`; server antwoordt met `PAYMENT-RESPONSE`. Een *facilitator* biedt `/verify`, `/settle` en `/supported`. | De specificatie noemt fiat-netwerken als `sepa:eu` en ISO 4217-valuta expliciet als mogelijkheid, maar er is geen uitgewerkt SEPA-schema. Het experiment in DummyBank is dus een eigen invulling. |
| **AP2** (v0.2, nu bij de FIDO Alliance) | Legt vast wat de gebruiker de agent heeft toegestaan. *Checkout Mandate* en *Payment Mandate*, elk open (voorwaarden) of gesloten (één transactie), als ondertekende SD-JWT's. | Het mandaat in DummyBank is hetzelfde idee in eenvoudige vorm. De overzichtsdocumentatie is kaartgericht; pushbetalingen vanaf een rekening heb ik er niet in teruggevonden. |
| **ACP, Visa TAP, Mastercard Agent Pay** | Checkout en agentherkenning op kaartrails. | Niet van toepassing op rekening-naar-rekening. |

## Drie routes om de bank aan te sluiten

**Route A — eigen MCP-server, eventueel achter AgentCore Gateway. Gebouwd.**
De bank biedt zelf tools aan (`create_payment_order` en verwanten). De limiet en de step-up zitten bij de bank. Op AWS registreer je `/mcp` als doel in AgentCore Gateway, draait de agent op AgentCore Runtime en regelt AgentCore Identity het OAuth-token. Nodig om dat echt te doen: een publiek HTTPS-adres, echte OAuth in plaats van het vaste token, en een AWS-account. Dat laatste was hier niet beschikbaar, dus deze stap is niet uitgevoerd of getest.

**Route B — x402 op de bankrail. Gebouwd als experiment.**
Een dienst vraagt `EUR 0,25` via `402`. De agent roept `pay_x402` aan; de bank reserveert het bedrag onder het mandaat en geeft een ondertekend betaalbewijs terug. De dienst laat de bank (als facilitator) verifiëren en afrekenen. Dit is de bancaire tegenhanger van `ProcessPayment`. Het werkt niet via AgentCore payments zelf, omdat die alleen met de ondersteunde wallets tekent.

**Route C — de bank als bron achter een ondersteunde aanbieder. Niet gebouwd.**
Via Stripe of PayPal kan een bankrekening indirect betaalmiddel zijn (iDEAL, SEPA-incasso). De bank ziet dan een gewone inkomende opdracht en weet niet dat er een agent achter zat. Technisch het eenvoudigst, maar je leert er niets over agent-autorisatie bij de bank.

## Hoe de bouwstenen op elkaar passen

| AgentCore payments | AP2 | DummyBank |
| --- | --- | --- |
| Payment session met `maxSpendAmount` en vervaltijd | Open mandate | Mandaat: limiet per betaling, totaalbudget, vervaltijd, toegestane begunstigden |
| Goedkeuring van exact mandje in gehoste widget, 15 minuten geldig | Gesloten mandate, mens aanwezig | Goedkeurpagina, gebonden aan bedrag en begunstigde, 15 minuten geldig |
| Ondertekend goedkeuringsbewijs | Ondertekend mandaat | Ed25519-ondertekend autorisatierecord per opdracht; publieke sleutel op `/.well-known/dummybank-keys` |
| `ProcessPayment` bij een `402` | – | `pay_x402`: reservering plus betaalbewijs |
| Limiet afgedwongen buiten het model | – | Limiet afgedwongen in de bankkern, niet in de agent |

## Bronnen

- AWS: [AgentCore payments (devguide)](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/payments.html), [How it works](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/payments-how-it-works.html), [Process a payment](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/payments-process-payment.html), [GA-aankondiging](https://aws.amazon.com/about-aws/whats-new/2026/08/bedrock-agentcore-payments-ga/), [agentic e-commerce](https://aws.amazon.com/about-aws/whats-new/2026/11/agentcore-payments-agentic-e-commerce/)
- Vakpers over de checkout-lancering: [The Paypers](https://thepaypers.com/payments/news/aws-adds-checkout-to-shopping-agents-with-agentcore-payments), [tbreak](https://tbreak.com/aws-agentcore-payments-ai-shopping-agents/)
- Coinbase: [AgentCore payments, powered by x402](https://www.coinbase.com/blog/introducing-amazon-bedrock-agentcore-payments-powered-by-x402-and-coinbase)
- x402: [specificatie v2](https://github.com/coinbase/x402/blob/main/specs/x402-specification-v2.md)
- AP2: [repo](https://github.com/google-agentic-commerce/AP2), [specificatie](https://ap2-protocol.org/ap2/specification/)
- MCP: [elicitation](https://modelcontextprotocol.io/specification/latest/client/elicitation), [SEP-1036 URL-mode](https://modelcontextprotocol.io/seps/1036-url-mode-elicitation-for-secure-out-of-band-intera)
- Vergelijking protocollen: [Fireblocks](https://www.fireblocks.com/blog/agentic-payment-protocols-compared)

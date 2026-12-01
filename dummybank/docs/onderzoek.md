# Onderzoek: agent-betalingen via AWS AgentCore en MCP

Stand per 1 december 2026. De AWS-feiten komen rechtstreeks uit de aankondiging van 29 november en de developer guide (overzicht, concepten, werking, agentic commerce, buyer approval, IAM-rollen). x402 en AP2 zijn uit de GitHub-repo's gelezen; de MCP-specificatie alleen via zoekresultaten.

## Wat AWS nu aanbiedt

**AgentCore payments** is een beheerde dienst binnen Amazon Bedrock AgentCore waarmee agents betalingen doen én ontvangen. Het zijn twee verschillende stromen die alleen de `PaymentManager`, de opslag van sleutels in AgentCore Identity en de logging in CloudWatch delen.

### 1. De agent betaalt voor resources
Een agent betaalt per aanroep voor API's, MCP-servers en content, met stablecoins over x402 (v1 en v2) of het Machine Payments Protocol (MPP).

- **Objectmodel:** `PaymentManager` → `PaymentConnector` → `PaymentInstrument` → `PaymentSession`. Een sessie heeft een vervaltijd en optioneel `maxSpendAmount` en `currency`.
- **Connectortypes:** `CoinbaseCDP` en `StripePrivy` (stablecoin-wallets) en `AwsBilling` (AWS Marketplace-producten, op de AWS-factuur). Het enige instrumenttype is `EMBEDDED_CRYPTO_WALLET`.
- **Verloop:** dienst antwoordt `402` → AgentCore toetst het sessiebudget → haalt de walletsleutel uit Identity en laat de walletaanbieder tekenen → de agent herhaalt het verzoek met het betaalbewijs → de dienst verifieert en vereffent on-chain. Mislukt een stap, dan valt de budgetreservering vrij.
- **De eindgebruiker vult de wallet** met crypto of met kaart, Apple Pay, Google Pay of ACH. Een bankrekening komt dus alleen als financieringsbron in beeld, bij de walletaanbieder.
- AgentCore Gateway ontsluit betaalde MCP-servers, waaronder de x402 Bazaar van Coinbase.

### 2. De agent van een winkelier neemt een betaling aan (nieuw per 29 november)
Dit is de kant van de verkoper: de winkelagent bouwt een mandje en rekent af via het eigen Amazon Pay-, Stripe- of PayPal-account van de winkelier. Het geld loopt buiten AWS om.

- **Elke aankoop is een `PaymentIntent`** met versie en status (`CREATED` → `INITIATED` → `AUTHORIZED` / `CAPTURED`, of `FAILED` / `CANCELLED`).
- **Strikte rolscheiding.** De tools van de agent mogen alleen `CreatePaymentIntent`, `GetPaymentIntent` en `CancelPaymentIntent`. De backend van de winkelier, die de agent nooit aanroept, doet `CreateBuyerApprovalUrl`, `InitiatePaymentIntent`, `AuthorizePaymentIntent` en `CapturePaymentIntent`. Dat werkt alleen met autorisatietype `AWS_IAM`; met `CUSTOM_JWT` kan elke tokenhouder alles.
- **Buyer approval.** De koper keurt winkelier, regels en totaal goed in een widget die AWS host. AgentCore legt dan een ondertekend *payment mandate* vast, gebonden aan die versie van de intent. Het mandate verlaat AgentCore nooit. Afrekenen kan alleen binnen 15 minuten na goedkeuring.
- **Wat de goedkeuring niet bewijst.** AWS zegt het letterlijk: de goedkeuring legt de voorwaarden vast, maar authenticeert de koper niet en bewijst niet dat een mens heeft goedgekeurd. De approval-URL is een bearer-credential; wie hem heeft kan bevestigen. Daarom mag de agent de URL nooit krijgen en moet je hem blokkeren in de browser- en HTTP-tools van de agent.
- **Capture-strategieën:** `INSTANT` (direct afschrijven), `FUTURE` (nu autoriseren, later capturen) en `SETUP` (koper keurt eenmalig goed en slaat een betaalmiddel op; later afschrijven zonder koper, alleen Stripe).
- Alleen `USD` en `EUR`. Regio's: N. Virginia, Ohio, Oregon, Ierland, Parijs. Refunds en disputes gaan rechtstreeks van de aanbieder naar de winkelier.

### Wat dit betekent voor een bank
- De lijst connectortypes is gesloten. Er is geen connector voor bankoverboekingen en geen manier om een eigen aanbieder toe te voegen. Een bank kan vandaag niet als betaalmethode in AgentCore payments hangen.
- SEPA, bankoverboekingen, AP2 en ACP komen in de gelezen pagina's niet voor.
- Wat wel kan: de bank zet haar eigen MCP-server achter AgentCore Gateway (route A hieronder).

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
Een bankrekening kan indirect meedoen: als betaalmiddel bij de aanbieder van de winkelier, of als bron waarmee de eindgebruiker zijn stablecoin-wallet vult. De bank ziet dan een gewone inkomende opdracht en weet niet dat er een agent achter zat. Technisch het eenvoudigst, maar je leert er niets over agent-autorisatie bij de bank.

## Hoe de bouwstenen op elkaar passen

| AgentCore payments | AP2 | DummyBank |
| --- | --- | --- |
| `PaymentSession` met `maxSpendAmount` en vervaltijd | Open mandate | Mandaat: limiet per betaling, totaalbudget, vervaltijd, toegestane begunstigden |
| `SETUP`: eenmalig goedkeuren, later afschrijven zonder koper | Open mandate, mens niet aanwezig | Hetzelfde mandaat |
| Buyer approval van exacte voorwaarden; afrekenen binnen 15 minuten erna | Gesloten mandate, mens aanwezig | Goedkeurpagina gebonden aan bedrag en begunstigde; verzoek vervalt na 15 minuten |
| Approval-URL is een bearer-credential; authenticeert de koper niet; agent mag hem niet zien | – | De agent krijgt de URL wel, maar goedkeuren vraagt de pincode van de klant; na drie foute pogingen is de goedkeuring geblokkeerd |
| Payment mandate, ondertekend, blijft binnen AgentCore | Ondertekend mandaat (SD-JWT) | Ed25519-ondertekend autorisatierecord per opdracht; publieke sleutel op `/.well-known/dummybank-keys` |
| Agent-tools maken de intent; alleen de backend beweegt geld | – | Agent dient de opdracht in; alleen de bankkern autoriseert en voert uit |
| `ProcessPayment` bij een `402` | – | `pay_x402`: reservering plus betaalbewijs |

Het belangrijkste verschil zit in de vierde rij. AWS houdt de goedkeuringslink weg bij de agent omdat de link zelf het bewijs is. Een bank kan de link gerust via de agent laten lopen, zolang de pagina erachter de klant zelf authenticeert. Dat is precies wat een bank toevoegt aan dit model: authenticatie van de betaler, niet alleen vastlegging van de voorwaarden.

## Bronnen

- AWS, gelezen: [aankondiging 29 november](https://aws.amazon.com/about-aws/whats-new/2026/11/agentcore-payments-agentic-e-commerce/), [overzicht](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/payments.html), [concepten](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/payments-concepts.html), [werking](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/payments-how-it-works.html), [agentic commerce](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/payments-agentic-commerce.html), [buyer approval](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/payments-buyer-approval.html), [IAM-rollen](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/payments-iam-roles.html)
- AWS, niet gelezen: de pagina's per aanbieder (Amazon Pay, Stripe, PayPal), `ProcessPayment`, prijzen
- Coinbase: [AgentCore payments, powered by x402](https://www.coinbase.com/blog/introducing-amazon-bedrock-agentcore-payments-powered-by-x402-and-coinbase)
- x402: [specificatie v2](https://github.com/coinbase/x402/blob/main/specs/x402-specification-v2.md)
- AP2: [repo](https://github.com/google-agentic-commerce/AP2), [specificatie](https://ap2-protocol.org/ap2/specification/)
- MCP: [elicitation](https://modelcontextprotocol.io/specification/latest/client/elicitation), [SEP-1036 URL-mode](https://modelcontextprotocol.io/seps/1036-url-mode-elicitation-for-secure-out-of-band-intera)
- Vergelijking protocollen: [Fireblocks](https://www.fireblocks.com/blog/agentic-payment-protocols-compared)

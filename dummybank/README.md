# DummyBank

Een gesimuleerde bank om agent-betalingen mee te onderzoeken. Alles draait in het geheugen; er gaat geen echt geld om en er is geen koppeling met een echte rail.

Wat erin zit:

- **Intake** van betaalopdrachten (SEPA-overboeking, `SCT` en `SCT_INST`): validatie, idempotentie, statusrapport met ISO 20022-achtige redencodes.
- **Autorisatie**: een klant geeft een agent een begrensd **mandaat**; alles daarbuiten gaat naar een **goedkeurpagina** van de bank (step-up). Elke autorisatie is door de bank ondertekend en gebonden aan bedrag en begunstigde.
- **Executie**: sanctiescreening, saldocontrole, reservering, clearing (direct of per cyclus), boeking in een dubbel grootboek, retouren.
- **MCP-server** (`/mcp`, Streamable HTTP) waarmee een agent rekeningen leest en betalingen doet.
- **x402-experiment**: een betaalde HTTP-resource die op de bankrail wordt afgerekend (`sepa:eu`), met de bank als facilitator.

## Starten

```bash
npm install
npm test        # 14 tests: bankkern + end-to-end via MCP
npm run demo    # gescripte agent doorloopt alle scenario's
npm start       # server op http://localhost:8080
```

`npm start` drukt de demo-tokens, de pincode en de test-IBAN's af. Het operatorscherm staat op `/`.

Een MCP-client aansluiten (bijvoorbeeld Claude Code):

```bash
claude mcp add --transport http dummybank http://localhost:8080/mcp \
  --header "Authorization: Bearer demo-agent-token"
```

Geef daarna als klant een mandaat:

```bash
curl -s localhost:8080/v1/mandates -H 'authorization: Bearer demo-customer-token' \
  -H 'content-type: application/json' \
  -d '{"pin":"1234","agentId":"agent-inkoop","debtorIban":"NL30DUMM1000000001","maxPerPayment":5000,"maxTotal":15000}'
```

## Scenario's uitlokken

| Wat je wilt zien | Hoe |
| --- | --- |
| Directe uitvoering | Bedrag binnen het mandaat |
| Step-up door de klant | Bedrag boven de limiet, of geen mandaat |
| Screening-hit (`RR04`) | Naam begunstigde bevat `SANCTIONED` |
| Gesloten rekening (`AC04`) | IBAN "External (closed)" uit de startuitvoer |
| Retour na vereffening | Zelfde IBAN met `scheme: "SCT"`, daarna `POST /sim/clearing-cycle` |
| Onvoldoende saldo (`AM04`) | Bedrag boven het beschikbare saldo |

## Indeling

| Bestand | Inhoud |
| --- | --- |
| `src/bank.js` | Domeinkern: rekeningen, mandaten, intake, autorisatie, executie, grootboek, x402 |
| `src/mcp.js` | MCP-tools voor één geauthenticeerde agent |
| `src/http.js` | REST-API, goedkeurpagina, operatorscherm, x402-demo, MCP-endpoint |
| `src/demo-agent.js` | Gescripte agent (geen LLM) |
| `docs/onderzoek.md` | Wat AgentCore payments, x402, AP2 en MCP doen en hoe de bank daarop aansluit |
| `docs/besluiten.md` | Kritische besluitmomenten |
| `docs/architectuur.html` | Bron van de architectuurweergave |

## Bewuste beperkingen

Vaste tokens en pincode, geen persistentie, geen limiet op pincodepogingen, geen echte OAuth, synchrone executie in één proces. De server luistert daarom alleen op `127.0.0.1`. Zie `docs/besluiten.md` voor wat daarvan een besluit vraagt.

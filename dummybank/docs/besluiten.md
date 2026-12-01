# Kritische besluitmomenten

Elk besluit heeft een status. **Gekozen** betekent: zo werkt het prototype nu, en het is goedkoop om te herzien. **Open** betekent: ik heb een werkbare aanname gebouwd, maar de keuze is aan jou en bepaalt de volgende stap.

## Open: deze bepalen de richting

### B1. Is een betaling onder mandaat sterk geauthenticeerd?
Het prototype voert een betaling binnen het mandaat uit zonder dat de klant er op dat moment bij is. De klant heeft één keer geauthenticeerd, bij het geven van het mandaat. Onder PSD2 is dat geen erkende vrijstelling op zichzelf; het lijkt het meest op een vertrouwde begunstigde of een reeks terugkerende betalingen, en die hebben elk hun eigen voorwaarden. Dynamic linking is bij het mandaat alleen aan een plafond gebonden, niet aan een exact bedrag en een exacte begunstigde.
- **Gebouwd:** mandaat met limiet per betaling, budget, vervaltijd en optionele lijst van begunstigden; step-up daarbuiten.
- **Te beslissen:** onderzoek je wat technisch kan, of wat binnen de huidige regels verdedigbaar is? In het tweede geval moet het mandaat waarschijnlijk altijd een begunstigdenlijst hebben of de limiet onder de drempel voor kleine bedragen blijven.
- **Advies:** houd beide varianten configureerbaar en leg de keuze per scenario vast.

### B2. Waar draait dit: lokaal of op AWS?
Alles draait nu lokaal. De koppeling met AgentCore Gateway, Runtime en Identity is beschreven maar niet uitgevoerd: er was geen AWS-account beschikbaar.
- **Te beslissen:** wil je de stap naar AWS zetten? Dan zijn nodig: een account en regio, een publiek HTTPS-adres voor de bank, en B3.
- **Advies:** eerst lokaal een echte LLM-agent tegen de MCP-server laten werken (B7). Dat kost niets en laat zien of de tools goed genoeg beschreven zijn. Daarna pas AWS.

### B3. Hoe bewijst de agent wie hij is?
Nu: één vast bearer-token per agent. Dat is genoeg voor een simulator en ongeschikt voor alles daarbuiten.
- **Te beslissen:** OAuth 2.1 volgens de MCP-autorisatiespecificatie, met een eigen autorisatieserver of een bestaande (Cognito, Keycloak). Het token moet aan één klant en één agent gebonden zijn en de klant moet het kunnen intrekken.
- **Advies:** kies de autorisatieserver die je op AWS ook zou gebruiken, zodat AgentCore Identity er direct op aansluit.

### B4. Welk protocol voor machinebetalingen?
Het x402-experiment gebruikt netwerk `sepa:eu` en een eigen betaalbewijs. De x402-specificatie laat fiat-netwerken toe maar definieert geen SEPA-schema, dus geen enkele bestaande x402-client begrijpt dit zonder de tool `pay_x402`.
- **Te beslissen:** doorgaan met een eigen schema, het mandaat omzetten naar AP2-mandaten (SD-JWT), of wachten tot er een standaard voor bankrails is.
- **Advies:** houd het interne mandaatmodel protocolneutraal en bouw vertalingen aan de rand. AP2 ligt het dichtst bij wat een bank nodig heeft om toestemming aan te tonen.

### B5. Wie draagt het risico als de agent verkeerd betaalt?
Het ondertekende autorisatierecord laat zien wát er is goedgekeurd en hóé (mandaat of step-up). Het zegt niets over of de agent de bedoeling van de klant goed heeft begrepen.
- **Te beslissen:** welk bewijs wil je kunnen leveren bij een geschil, en moet de bank de opdracht van de klant aan de agent kunnen zien? AP2 lost dit op met een door de gebruiker ondertekende intentie.
- **Advies:** eerst als onderzoeksvraag behandelen; het prototype logt genoeg om scenario's na te spelen.

## Gekozen: zo werkt het nu

### B6. De bank dwingt de limiet af, niet de agent
Het mandaat wordt in de bankkern getoetst. Een limiet in AgentCore (payment session) of in de prompt kan erbovenop komen, maar is nooit de enige. Budget wordt bij autorisatie afgeboekt en teruggegeven bij afwijzing of annulering.
*Herzien als:* je wilt meten wat een limiet aan de agentkant alleen waard is.

### B7. De demo-agent is een script, geen taalmodel
De demo roept de tools in vaste volgorde aan. Dat maakt tests herhaalbaar, maar zegt niets over hoe een taalmodel met de tools omgaat: of het de idempotentiesleutel hergebruikt, of het de goedkeur-URL doorgeeft in plaats van zelf een uitweg te zoeken.
*Volgende stap:* een echte agent aansluiten en een paar aanvalsscenario's proberen (verborgen instructies in een factuur, een gewijzigd IBAN).

### B8. Goedkeuring loopt buiten de agent om, maar de link loopt via de agent
Buiten het mandaat krijgt de agent een URL terug. De klant keurt goed op een pagina van de bank, die bedrag en begunstigde zelf toont en om de pincode vraagt. De pincode komt nooit in het gesprek. Na drie foute pogingen is de goedkeuring geblokkeerd en de opdracht afgewezen.

AWS kiest hier anders: bij AgentCore payments is de approval-URL zelf het bewijs, authenticeert hij de koper niet, en mag de agent hem daarom nooit zien. DummyBank kan de link wel via de agent sturen omdat de pagina erachter de klant authenticeert.
*Herzien als:* je de goedkeuring zonder authenticatie wilt nabootsen zoals AWS dat doet. Dan moet de link langs een ander kanaal naar de klant (pushbericht in de bank-app) en niet meer in het tool-antwoord staan.
*Bekende zwakte:* de pincode is een plaatsvervanger voor echte SCA. Een agent met browsertoegang kan de pagina openen en ziet dan bedrag en begunstigde, maar kan zonder pincode niets bevestigen.

### B9. Elke autorisatie is gebonden aan bedrag en begunstigde
De bank ondertekent bij autorisatie een record met opdracht, rekeningen, naam en bedrag. De executie weigert een opdracht die daar niet meer mee overeenkomt (redencode `TAMP`). Dit is getest voor wijziging vóór en na goedkeuring.

### B10. Machinebetalingen krijgen nooit een step-up
`pay_x402` werkt alleen binnen een actief mandaat. Een mens een goedkeuring van 25 cent laten doen is geen machinebetaling meer. De betaling is een reservering die de facilitator afrekent, of die na de time-out vrijvalt.

### B11. Intake en executie zijn gescheiden stappen, maar draaien synchroon
De statussen maken het onderscheid zichtbaar (`RECEIVED → ACCEPTED → AUTHORISED` is intake; `RESERVED → SUBMITTED → SETTLED` is executie). Alles loopt in één proces en in het geheugen. `SCT` wacht op een handmatig gestarte clearingcyclus.
*Herzien als:* je uitval, herstarts of dubbele aflevering wilt simuleren. Dan zijn een database en een wachtrij met outbox nodig.

### B12. Een retour geeft geen mandaatbudget terug
Geld dat na vereffening terugkomt, staat weer op de rekening maar telt nog mee in het verbruikte budget. Dat is de voorzichtige kant.

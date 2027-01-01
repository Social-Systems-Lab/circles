# Möte i den lokala Kamooni-sajten

## Produktion

Se [drift och isolerade tester för kamooni.org](../../docs/PRODUCTION_MEETINGS.md).
Möten är avstängda tills driftansvarig aktiverar funktionen.

## Separat pilot för staging

Den lokala sajten behåller länkarna nedan. I staging används enbart eventrum på
`https://staging.kamooni.org/meet/<event-eller-tillfälle>` samt genvägen `/meet/new`.
Piloten är avstängd som standard. Se `circles/docs/MEETING_PILOT.md` i den separata
infrastrukturgrenen för startvillkor, nätverk, hemligheter och återställning.

Kör följande från appens `circles` med Docker, Node 22, Chrome, OpenSSL, installerade
beroenden i denna skriptmapp och lokala avbilder av `nginx:latest` och
`livekit/livekit-server:v1.14.1`. Sätt `OPENSSL` till programmets sökväg om det saknas i PATH.

```sh
docker build -t kamooni-meeting-gateway:local-check scripts/livekit-local
node scripts/livekit-local/verify-gateway.mjs <sökväg-till-infrastrukturens-nginx.staging.conf>
```

Testet använder ett eget nätverk, ett tillfälligt certifikat, lokal TCP-port 7931 och
två Chrome-sessioner med syntetiska medier. Det simulerar enbart appens konto- och
eventsvar samt ersätter värdnamn och Origin i den tillfälliga proxyn. Inga riktiga
konton eller stagingtjänster används.

## Lokal användning

[Öppna mötet](http://localhost:3213/dev/meeting) i Chrome. Använd **localhost**. Använd separata webbläsarprofiler för olika konton eftersom kakor delas mellan portar.

1. Välj **Var värd** eller **Delta**. Kontrollera namn och bild innan du bekräftar. En inloggad användare behöver en aktiv, verifierad profil med publik profilsida. En ändrad identitet kräver ny förhandsvisning. Gäster kan fylla i ett tillfälligt visningsnamn. De visas alltid som gäster.
2. **Titta anonymt** skickar ingen mötesprofil, även när du är inloggad. **Delta** visar först en förhandsvisning som du kan avbryta. Vid bekräftelse får du en ny, synlig identitet. Kamera, mikrofon och kartvisning börjar avstängda.
3. Välj **Visa mig på kartan**. Dela en tillåten offentlig profilplats eller välj och bekräfta en punkt för mötet. Profilens sparade plats ändras aldrig. Gäster har fiktiva orter. **Dölj mig på kartan** tar bort nålen och stänger motsvarande profilpanel. Medan nålen är delad kontrolleras platsbehörigheten var åttonde sekund från klienten.
4. Håll pekaren över en nål eller klicka för att öppna profilpanelen. Följ länken till Kamooni-profilen eller använd sajtens vanliga navigering. Samtalet fortsätter i det lilla fönstret. Klicka på bilden eller **Till mötet** för att återgå till samma vy. När värden lämnar avslutas hela mötet.

Samtalet lever i Next.js-layouten vid interna sidbyten i samma flik. En full omladdning avslutar anslutningen. Mötesmarkören finns på mötets startsida. Explore behåller sin egen sökning och sina egna profilnålar. Anonymiteten gäller i mötet. Andra sidor följer sajtens ordinarie regler. Mapbox hämtar kartlager och skickar telemetri över nätet. Ingen enhetsposition används. LiveKit körs lokalt. Registreringslänkar använder sajtens befintliga registrering. Under ett samtal öppnas länken i en separat flik. Inga nya medlemsroller eller chattrum skapas.

## Mötespanel och inbjudan från profilen

I både Karta och Video kan du öppna **Deltagare** och **Om mötet** i samma panel. Klicka på en videoruta, en deltagare eller en mötesnål för att se profilen. Använd **Panel** för att visa eller dölja panelen. På mobil öppnar du den med ikonen för deltagare.

**Bjud in via min profil** är av från början och kan aktiveras av en synlig kontoanvändare i ett direktmöte eller ett publikt event som tillåter gäster. Valet är separat från platsdelning i mötet. Det publicerar en inbjudan på profilen, i profilpanelen och på en redan synlig profilnål i Utforska. Publicerade inbjudningar kan läsas av alla på den lokala sajten. Endast profilens handle, mötesväg, rubrik, omslagsbild, starttid och möjlighet till anonym visning används. Inga kamerabilder, koordinater eller tittarlistor publiceras. Delningen är tillfällig och upphör när du lämnar eller stänger av. Öppna vyer uppdateras normalt inom fem sekunder.

## Planera ett event

[Planera ett event](http://localhost:3213/dev/meeting/events) använder ditt inloggade konto. Om Events är avstängt på din profil visar genvägen först inställningen för Events. Slå på **Events** och välj **Spara och fortsätt** för att gå vidare. Övriga moduler finns som vanligt under **Profile settings → Modules**. Du kan också öppna **Events → Create Event** i en cirkel där du får skapa event. Kamoonis vanliga villkor för att skapa och publicera gäller, inklusive verifierad e-post, presentation och godkända gemenskapsregler.

1. Välj **Videomöte** eller **På plats och via video**. **I Kamooni** är förvalt för nya videomöten. Du kan också välja **Med en extern möteslänk**. Välj **På plats** för ett event utan video. Du kan byta alternativ utan att förlora ifyllda uppgifter innan du sparar. När du sparar används bara den valda mötesformen.
2. För offentliga event kan du slå på **Tillåt gäster utan konto**. Annars behövs inloggning för att ansluta. Besökare kan se en sammanfattning när både eventet och dess modul är publika. Endast inloggade med åtkomst kan starta ett eventmöte. Privata event kan aldrig öppnas med gästvalet. Spara och publicera enligt cirkelns vanliga flöde. På tidslinjen eller i eventet öppnar **Kamooni-video** rummet från 15 minuter före start till sluttiden. Utan sluttid gäller två timmar från start.
3. Välj **Var värd** för att starta samtalet. **Kopiera länk** ger en lokal länk för detta event eller tillfälle. Den fungerar på samma dator för personer som kan läsa eventet via den primära värdcirkeln. Använd separata webbläsarprofiler för olika inloggningar. Anonymitet i rummet gäller även när Kamooni kräver inloggning för eventåtkomst.
4. **Till eventet** öppnar detaljerna medan samtalet fortsätter. Klicka på miniatyren eller välj **Till mötet** för att återgå till samma vy. Om du öppnar ett annat rum i samma flik ligger samtalet kvar tills du lämnar det.

Den äldre direktlänken /dev/meeting är kvar för lokala tester. I sidomenyn väljer du **Events → Planera ett event**. Varje återkommande tillfälle har ett eget rum enligt Kamoonis tillfälles-id. Endast publicerade event med rätt tid och aktiverat möte kan öppnas. Servern kontrollerar åtkomst på nytt vid anslutning och ungefär var tolfte sekund under samtalet. Vid inställt event stängs det berörda rummet. Om värden lämnar före sluttiden kan en ny session startas i samma rum. Ingen ny värdroll eller väntelista har införts.

### Kalender och inbjudningar

Öppna ett publicerat event och välj **Add to Google Calendar** eller ladda ned ICS-filen. Båda använder samma lokala möteslänk som **Kopiera länk**. För hybrid visas också den fysiska platsen. Cirkelns ICS tar med mötestillfällen de kommande 90 dagarna samt en eventuell första träff längre fram, med högst 500 kalenderposter. Inställda tillfällen hoppas över.

Välj **Invite** eller öppna ett specifikt tillfälle och välj **Invite to this meeting**. Under **Invite guests by email** ser du vilka uppgifter som skickas. Gäster kan svara och hämta ICS via sin privata inbjudan. Möteslänken innehåller ingen svarskod och ger inga extra rättigheter. Samma regler för gäster gäller som för andra möteslänkar. Nya inbjudningar innehåller länken, tidigare godkända gästuppgifter kompletteras inte i efterhand.

Site använder bara lokal Mailpit. Möteslänkarna fungerar på datorn som kör Site. Google-länken öppnar en extern tjänst med eventuppgifterna om du klickar på den. Välj ICS om du vill behålla allt lokalt.

## Ny utvecklingsmiljö för Site

Använd Windows x64, PowerShell, Docker Desktop med Linux-containrar och Compose v2, Node 22.24 eller senare med npm och Bun 1.3.1 på PATH. Chrome behövs för testerna. Kartan kräver en publik Mapbox-nyckel som fungerar på localhost. Kör från repots rot. Katalogen bredvid repot måste vara skrivbar och avsedd för den här utvecklingsmiljön. Två kloner i samma mapp delar annars samma kamooni-local.

```powershell
Set-Location .\circles\scripts\livekit-local
npm ci --no-audit --no-fund
node verify-setup.mjs
```

**Endast för en ny, separat utvecklingskopia utan miljöfiler** kan följande skapa lokala slumpade lösenord och starta MongoDB och MinIO. Portarna 27027, 19083 och 19084 måste vara lediga. Behåll de genererade Git-ignorerade filerna circles/.env och circles/.env.local tillsammans med Docker-volymerna. Dela aldrig nycklar eller miljöfiler. Skriptet vägrar skriva över befintliga filer.

```powershell
$env:MAPBOX_API_KEY = Read-Host "Publik Mapbox-nyckel"
node init-site.mjs
docker compose --env-file ../../.env -p kamooni-meeting -f compose.site.yml up -d
```

**Befintlig utvecklingsmiljö** kan återanvända den lokala MongoDB-tjänsten. I `circles/.env.local` behövs `MONGODB_URI` med värd `127.0.0.1:27027` och korrekt `authSource` samt `MAPBOX_API_KEY`. Starta de separata MinIO-tjänsterna från katalogen `circles/scripts/livekit-local`:

```powershell
docker compose --env-file ../../.env -p kamooni-meeting -f compose.site.yml up -d minio-site minio-site-test
```

Tjänsterna använder det lokala MinIO-kontot från `circles/.env`. Båda använder behållaren `circles` med varsin volym, samt separata privata och verifieringsbehållare. Utvecklingssajten använder `127.0.0.1:19083` och webbläsartestet `127.0.0.1:19084`. Tidigare lokala medievolymer lämnas kvar. För en redan förberedd sajt, sätt `MINIO_BUCKET=circles` och rätt `MINIO_PORT` i sajtens egen `.env.local`. Behåll databasinställningen och sessionsnycklarna.

Kör följande med tjänsterna igång. Första installationen behöver nätverk för paket och Docker-avbildningar. En ny databas innehåller inga konton. Använd gästläget eller ordinarie lokal kontoprovisionering för att logga in.

```powershell
.\Prepare-Site.ps1
.\Meeting.ps1 -Site
```

## Start, uppdatering och stopp

Kör kommandona från circles/scripts/livekit-local. Starta Docker Desktop och samma databas och bildlagring först. För den nya Compose-miljön kan du upprepa kommandot med up -d.

- Starta förberedd kopia med `.\Meeting.ps1 -Site`.
- Efter kodändringar, lämna först mötet och kör `.\Update-Site.ps1`. Lägg till `-Offline` om alla paket finns i Bun-cachen. Skriptet avbryter om rummet är aktivt, behåller miljöfilen och uppdaterar filer utan att radera gamla filer. Ladda sedan om mötessidan.
- Stoppa sajten med `.\Meeting.ps1 -Site -Stop` när mötet är avslutat.

Port 3213 kör en separat kopia av circles i kamooni-local/livekit/site/circles med egen Next-cache och egna sessionsnycklar. LiveKit använder portarna 7910 och 7911. MongoDB-databasen heter circles_stage1a_test_meetings. Profilbilder skrivs till den separata MinIO-tjänstens behållare circles och läses genom appens /storage. MinIO-behållarna skapas utan publik läspolicy. Andra Kamooni-miljöer behåller sin vanliga konfiguration. Dela hela scripts/livekit-local inklusive paketlåset och motsvarande ändringar i src tillsammans. Inkludera aldrig node_modules, kamooni-local eller miljöfiler.

## Isolerat webbläsartest

Använd port 3214 i ett tomt separat rum med egen databas, lagringsbehållare och sessionsnyckel. Följande kör från circles/scripts/livekit-local. Chrome använder tillfälliga kontexter och syntetisk kamera och mikrofon. Profiltestet skapar och tar bort egna testprofiler och bilder.

```powershell
.\Prepare-Site.ps1 -SiteTest
.\Meeting.ps1 -SiteTest
$env:PROBE = '1'
node verify.mjs --site-test
$verify = (Resolve-Path .\verify.mjs).Path
Push-Location ..\..\..\..\kamooni-local\livekit\site-test\circles
try { node --import tsx $verify --profiles } finally { Pop-Location }
Push-Location ..\..\..\..\kamooni-local\livekit\site-test\circles
try {
    node --import tsx $verify --profiles --settings
    node --import tsx $verify --profiles --checklist
    node --import tsx $verify --profiles --event-filters
    node --import tsx $verify --profiles --events
    node --import tsx $verify --profiles --attendance
node --import tsx $verify --profiles --lobby
node --import tsx $verify --profiles --lobby --discovery
node --import tsx $verify --profiles --lobby --dock
node --import tsx $verify --profiles --access-change
    node --import tsx $verify --profiles --calendar
} finally { Pop-Location }
.\Meeting.ps1 -SiteTest -Stop
```

För följande äldre prototyper utgår varje kommandoblock från repots rot.

---

# Tidigare avskilt kartmöte i Kamoonis Next.js-app

[Öppna kartmötet](http://127.0.0.1:3212/dev/meeting) på den här datorn. Välj **Var värd**, bekräfta testprofilen Alex och kopiera länken till ett andra fönster. Använd gärna hörlurar.

1. Utanför mötet visas ett lokalt utforskarläge. Det aktiva rummet får en gul markör vid den fiktiva mötesplatsen Ljusudden. Markören innehåller inga deltagaruppgifter. Klicka på den och välj **Titta anonymt** eller **Delta**.
2. I mötet döljs mötesmarkören. Bara deltagare som själva valt **Visa mig på kartan** visas. Klicka på en markör för att öppna testprofilen. Den som talar får en gul ring. **Dölj mig på kartan** tar bort markören för alla. Karta och Video växlar vy utan att ändra behörigheter.
3. En tittare kan öppna kartan och testprofiler utan att själv synas. **Delta** visar först en lokal förhandsgranskning. **Avbryt** behåller tittarläget. **Bekräfta och delta** ansluter med en ny synlig identitet. Kamera, mikrofon och kartvisning är av från början.
4. **Lämna** återgår till utforskarläget. När värden lämnar avslutas hela mötet och mötesmarkören försvinner.

## Start och stopp för appvyn

Starta Docker Desktop. Kör i Windows PowerShell. Appvyn använder samma Next.js-katalog och byggcache som vanlig lokal utveckling. Kör en Next.js-utvecklingsserver i taget i denna katalog. De fristående prototyperna kan fortsätta köra samtidigt.

```powershell
& ".\circles\scripts\livekit-local\Meeting.ps1" -App
```

Stäng enbart appens mötesinstans med följande kommando. Kör startkommandot igen för omstart. Första sidladdningen kan ta omkring en minut.

```powershell
& ".\circles\scripts\livekit-local\Meeting.ps1" -App -Stop
```

## Vad som är integrerat

- Den särskilda utvecklingsrutten /dev/meeting i circles använder appens MapDisplay, Mapbox GL, GlobalNav, CirclePicture, knappar och dialoger. Den använder samma projektion, kartstilar och markörpositionering som /explore. Giltig publik utvecklingsnyckel för Mapbox och WebGL krävs för bakgrundskartan. Kartan gör nätverksanrop till Mapbox, inklusive dess telemetri. Inga mötesprofiler eller mediespår skickas som kartdata. Webbläsarens positionering är spärrad.
- Vanliga /explore använder MapExplorer, publika profiluppgifter och ordinarie åtkomstregler. Där finns ännu inga mötesmarkörer. Mötesvyn använder ett separat tillfälligt lager i MapDisplay. Den hämtar varken profilernas sparade platser, ordinarie sökresultat eller evenemang. Sidomenyn har bara relevanta funktioner i detta läge.
- Appens lokala utvecklingsserver är bunden till 127.0.0.1 med webbport 3212, LiveKit-portarna 7900 och 7901, rummet kamooni-map-app och egna nycklar. Loggar ligger under kamooni-local\livekit\app. Både appen och prototyperna använder call.js och server.mjs. Mötesklienten laddas från den lokala servern. Inga LiveKit-nycklar finns i Next.js eller klientpaketet.
- Meetingsidan använder isolerade testprofiler, en värd och en gäst. Servern skickar inte vidare befintliga sessionskakor till Next.js. Ingen inloggning, registrering, push, chattlista eller avisering startas i mötesvyn. Ingen koppling till riktiga konton, moderering eller medlemskap. Skyddet gäller gentemot andra vanliga deltagare, inte datorns administratör eller trafikanalys.
- Vid en eventuell senare kontokoppling finns checkAuth, toAuthenticatedClientUser och CirclePicture för profilbilden. Appen har /login och /signup. LocationPicker har en separat funktion för personliga profiler. Ett möte behöver ett eget frivilligt platsval utan automatisk kopiering av profilens publika plats. Evenemangens gästlistor är fristående från mötets synlighet.

Verifiera i tomt appmöte med två Chrome-kontexter och syntetisk kamera och mikrofon.

```powershell
Set-Location ".\circles\scripts\livekit-local"
$env:PROBE = '1'
node verify.mjs --app
```

---

# Fristående prototyp med lokal glob
Öppna [Samtalsrummet med glob](http://127.0.0.1:3211/) i Chrome på den här datorn. Använd gärna hörlurar för att undvika rundgång.

1. Välj **Var värd** och **Starta som värd**. Testprofilen Alex syns. Slå på kamera och mikrofon var för sig när du vill.
2. Välj **Kopiera länk**. Öppna länken i ett annat fönster på samma dator och välj **Titta anonymt**. Om webbläsaren blockerar ljud, välj **Spela upp ljud**.
3. Prova **Delta** i tittarfönstret. **Avbryt** behåller anonym visning. **Bekräfta och delta** ansluter med en ny identitet som Kim. Kamera och mikrofon är av från början.
4. Värdens **Anonym visning** är på från start. Avstängning kopplar bort tittare och spärrar nya anonyma anslutningar. Synliga deltagare kan fortsätta. När värden lämnar avslutas mötet för alla.

## Globvyn

- Klicka på **Glob** i samtalet. Dra för att rotera, använd plus och minus för att zooma och siktesknappen för att hitta tillbaka. Tangentbordet fungerar också med piltangenter och Home när globen har fokus.
- Alla i rummet kan se globen. Du väljer själv **Visa mig på globen**. En gul ring visar vem som talar. Klicka på en markör för att se profilen. Kamera på ger en rörlig miniatyr, kamera av ger en initial.
- **Video** återställer den stora samtalsbilden. **Dölj mig på globen** tar bort din markör i båda vyerna. Du är dold på globen igen vid nästa anslutning.
- Solgläntan och Månbukten är påhittade testorter. Webbläsarens positionering är spärrad. Servern skickar endast ett ja eller nej för visning i ett LiveKit-attribut på den egna synliga profilen. Anonyma tittare saknar behörighet att ändra attributet.
- Kartan ritas lokalt från Natural Earth via world-atlas, topojson-client och d3-geo. Testet är avsett för Alex och Kim. Flera synliga gäster skulle använda samma Kim-markör och överlappa.

## Start och stopp i Windows PowerShell

Docker Desktop måste vara igång. Använd -Globe för rummet kamooni-globe på port 3211. Utan denna växel hanterar skriptet den första instansen på port 3210. Båda använder samma källkod vid nästa start men har separata processer, nycklar, containrar och rum. Den vanliga Kamooni-miljön kan köras oberoende av detta test. Startkommandot visar länken även om demon redan är igång.

```powershell
& ".\circles\scripts\livekit-local\Meeting.ps1" -Globe
```

Stäng bara globdemon med följande kommando.

```powershell
& ".\circles\scripts\livekit-local\Meeting.ps1" -Globe -Stop
```

För omstart kör du stoppkommandot följt av startkommandot. Gör det även efter ändringar i källkoden. Inga möten sparas. Vid avbrott går du in igen från startsidan.

## Avgränsning

Det här är en separat React-testsida i circles, utanför Next.js ordinarie layout. Den använder Kamoonis lokala logotyp. Ingen koppling till riktiga konton, databas, positionering, chatt, aviseringar, evenemang eller cirklar. Ett rum med två fasta testprofiler. Alla på datorn som har länken kan öppna sidan. Använd testdata.

- Webbservern på 127.0.0.1:3211 kontrollerar Host och Origin. LiveKit 1.14.1 kör i en separat tillfällig Docker-container utan datavolymer. Endast 127.0.0.1:7890 och 127.0.0.1:7891 publiceras för signalering och WebRTC över TCP. Klienten använder inga externa ICE-servrar.
- Varje start skapar en ny nyckel. Webbläsaren får en engångsbiljett som gäller i 30 sekunder. Den lokala servern löser in den med en rumsbunden LiveKit-token som gäller för anslutning i 60 sekunder. En ansluten session kan pågå längre.
- Tittaren får en slumpidentitet utan namn eller profilmetadata, med hidden och canSubscribe aktiva och canPublish och canPublishData avstängda. Signaleringen filtrerar även prenumerationshändelser och rumsstatistik. SDK-räknarna är nollställda. Synliga profiler hämtas från deltagarlistan.
- Servern beräknar intervall var tionde sekund. Sidan hämtar dem varannan sekund. Noll till fyra ger samma text. Därefter visas 5–9, 10–19, 20–29 och så vidare.
- Skyddet gäller vad en vanlig deltagare ser i sidan och SDK:t. Den som administrerar datorn eller LiveKit kan inspektera anslutningar. Testet skyddar inte mot trafikanalys eller slutsatser när ett intervall ändras.

## Lokal verifiering och installation

Kör med tomt, startat rum i PowerShell. Testet använder separata Chrome-kontexter och syntetiska enheter. PROBE läser värdens SDK-tillstånd i en instrumenterad testklient. BUCKETS öppnar extra tittare för gränstestet. Utelämna båda för ett vanligt tvåfönstertest.

```powershell
Set-Location ".\circles\scripts\livekit-local"
$env:PROBE = '1'
$env:BUCKETS = '1'
node verify.mjs
```

Beroendena är installerade. Vid nyinstallation på Windows x64 med samma katalogstruktur, npm, Chrome och Docker Desktop kan du återskapa dem med följande kommandon. Loggar och process-id ligger i den separata katalogen kamooni-local\livekit\globe.

```powershell
Set-Location ".\circles\scripts\livekit-local"
$runtime = [IO.Path]::GetFullPath("$PWD\..\..\..\..\kamooni-local\livekit")
New-Item -ItemType Directory -Force -Path $runtime | Out-Null
npm install --prefix $runtime --no-audit --no-fund node-win-x64@22.24.0
$env:Path = "$runtime\node_modules\node-win-x64\bin;$env:Path"
npm ci --no-audit --no-fund
docker pull livekit/livekit-server:v1.14.1
```

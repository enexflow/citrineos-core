# CLAUDE.md — citrineos-core (fork enexflow)

> **Fork enexflow de CitrineOS** (CSMS OCPP 2.0.1). Garde les changements **upstream-friendly** et documente toute divergence. Cette gouvernance Claude est **propre à enexflow**.

## Stack

- **TypeScript**, **npm workspaces** (pas pnpm) : `00_Base`, `01_Data`, `02_Util`, `03_Modules/*` (Certificates, Configuration, EVDriver, Monitoring, OcppRouter, Reporting, SmartCharging, Tenant, Transactions), `Server`.
- **OCPP 2.0.1** (CSMS). Migrations + `sync-db`. Renovate gère les deps.

## Règles

- **Discipline de fork** : préfère des changements rebasables sur l'upstream ; isole les specifics enexflow ; évite les refactos massives qui compliquent le sync.
- **Gate avant PR** : `npm run lint` + `npm run test` (+ `npm run prettier`). Build : `npm run build`. (`npm run install-all` / `fresh` pour bootstrap.)
- **Branches/PR** : partir de `env/dev` à jour, PR vers `env/dev`, conventional commits **ASCII**, ne pas merger soi-même.
- Testable via le multiplexeur OCPP + le simulateur `mont_blanc` (profil docker `citrine`, côté sizopt).

## Divergences du fork

- **LocationAuthorizer (TECH-2463)** : `02_Util/src/authorizer/LocationAuthorizer.ts`, branché dans `Server/src/citrineOSServer.ts` sur EVDriver et Transactions (1.6 Authorize, 1.6 StartTransaction, 2.0.1 Authorize, 2.0.1 TransactionEvent). Refuse un badge local (`tenantPartnerId` null, `ocpiAuthMethod` hors COMMAND/AUTH_REQUEST, type ISO14443 ou MacAddress) sans location ou dont les locations n'incluent pas celle de la station. Upstream, un token sans location est accepté partout et la 1.6 ne vérifie rien.
  - Flag `locationAuthorizationMode` (`off` / `log-only` / `enforce`, défaut `log-only`), surchargeable par `CITRINEOS_LOCATIONAUTHORIZATIONMODE`.
  - Ne jamais appeler `authorization.save()` dans un authorizer local : le trigger AuthorizationNotify pousserait des PATCH Tokens aux partenaires OCPI.
  - Mapper 1.6 (`01_Data/.../mapper/1.6/AuthorizationMapper.ts`) : `NotAtThisLocation` -> `Invalid` (upstream lève une exception).
- **Basic Auth OCPP 1.6 (TECH-2759)** : serveur websocket `ocpp1.6` en **Security Profile 1** sur le port **8093** (`allowUnknownChargingStations: false`) dans `Server/src/config/envs/local.ts` et `docker.ts`. Le 8092 SP0 reste là pour la transition (l'ingress aws-infra `/ocpp16` choisit le port). Le filtre Basic Auth est commun à 1.6 et 2.0.1 : il lit le hash `SecurityCtrlr.BasicAuthPassword`, quelle que soit la version.
  - `POST /data/configuration/password` (`03_Modules/Configuration/src/module/DataApi.ts`) : pour une station `ocpp1.6`, le push passe par `ChangeConfiguration` `AuthorizationKey` (Accepted ou RebootRequired, sinon aucun hash n'est stocké) au lieu d'un `SetVariables` 2.0.1. Sans mot de passe fourni, il génère 40 caractères hex (`generateOcpp16AuthorizationKey`). La sémantique inversée de `setOnCharger` (TECH-2622) n'a pas changé.
- **Borne non publiée en OCPI (TECH-2841)** : `UnknownTokenOcpiAuthorizer` renvoie `Unknown` sans appeler l'eMSP quand la location a `disableOCPI`, ou quand aucun EVSE de la borne n'est publié (tous `removed` ou `ocpiStatus` `REMOVED`/`PLANNED`, même règle que citrineos-ocpi). Pas de colonne dédiée : la plateforme dépublie en écrivant `Evses.ocpiStatus`. L'Authorize ne porte pas d'EVSE : une borne en partie publiée interroge l'eMSP. Les tokens roaming connus (Authorizations avec `tenantPartnerId`) ne sont PAS couverts (TECH-2949).
- **Souscriptions RabbitMQ concurrentes (TECH-3035)** : `RabbitMqReceiver` (`02_Util/src/queue/rabbit-mq/receiver.ts`) sérialise le read-modify-write des metadata et du registre de souscriptions (MemoryCache privé au receiver). Sans cela, les deux `subscribe` concurrents du router (request `state:1` + response `state:2`) ou une rafale de reconnexions s'écrasaient, et au resubscribe la queue de la borne ne gardait que le binding `state:2` : toutes les commandes CSMS vers la borne étaient perdues. Non remonté upstream.
- **Commande CSMS non routable (TECH-3036)** : `RabbitMqSender` (`02_Util/src/queue/rabbit-mq/sender.ts`) ouvre un confirm channel et publie en `mandatory` uniquement les CALL csms `state:1`. Un NO_ROUTE (312), un nack, une erreur de canal ou l'absence d'ack après 5 s donnent `success:false` (HTTP 200 côté API) au lieu d'un `success:true` trompeur ; `success:true` = routé vers une file et confirmé par le broker, pas accepté par la borne. Réponses `state:2` et messages origin `cs` restent fire-and-forget. Candidat upstream.

## Cross-repo

Souvent travaillé depuis **sizopt** via `--add-dir` (voir sizopt `docs/ai/CROSS_REPO.md`). Le support OCPI vit dans le repo voisin `citrineos-ocpi`.

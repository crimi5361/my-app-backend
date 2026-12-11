# Intégration avec l'Application B (module pédagogique de l'ERP IIPEA)

Routes machine sous **`/api/integration/v1`**, réservées aux clients déclarés : l'Application B et l'e-learning. Elles sont séparées des routes des écrans : refus par défaut, aucun jeton d'utilisateur accepté, et chaque client n'a que les scopes qui lui sont accordés. Le contrat de référence avec B est `docs/architecture/contrat-api-a-b.yaml` du dépôt de B (version 0.2) et son guide `CONTRAT_A_B_GUIDE.md`. Pour l'e-learning, la référence est le document de Christopher « API que Boga doit intégrer » (étapes 2 à 4). Son contrat `contrat-api-elearning.yaml` (dépôt IIPEA-ELearning) n'a pas encore été transmis à A.

## Fichiers

| Fichier | Rôle |
| --- | --- |
| `middleware/integrationB.middleware.js` | Vérifie le jeton machine de chaque client déclaré (`CLIENTS_INTEGRATION`) : JWT RS256, `kid`, émetteur, audience, durée de vie de 5 minutes au plus, `jti` jamais rejoué (par émetteur), scopes demandés ∩ accordés ; renseigne `req.client` (et `req.applicationB` pour B) |
| `routes/integrationB.routes.js` | Les routes du contrat |
| `services/integrationB/ressources.js` | Correspondance tables de A → ressources du contrat (identifiants publics, minimisation, jamais de taux horaire) |
| `services/integrationB/lecture.js` | Pagination par curseur, `modifie_depuis`, filtres, ETag, effectif d'un groupe |
| `services/integrationB/evenements.js` | Réception idempotente des événements de B : contrôle de forme, enregistrement, intégration transactionnelle, reprise, accusés |
| `services/integrationB/affectations.js` | `affectation_publiee` → `integration_b_affectation` (versions, retrait) |
| `services/integrationB/notes.js` | `notes_validees` → `integration_b_lot_notes` / `integration_b_note` (versions, rejets ligne par ligne, verrou de A) |
| `services/integrationB/referentielA.js` | Résolution des identifiants publics reçus (matière, groupe, année, étudiant) |
| `services/integrationB/controle.js` | Contrôles de forme du contrat (400 avant tout enregistrement) |
| `services/integrationB/notifications.js` | Notifications signées HMAC A → B et A → e-learning : file par destinataire, détecteur de modifications, envoi avec reprise, accusés de réception, relance manuelle |
| `scripts/integrationB.js` | Exploitation : `detecter`, `envoyer`, `reprendre`, `tout [--boucle 60]`, `etat`, `relancer` |
| `openapi/integrationB.openapi.js` | Documentation OpenAPI 3.0.3 de ces routes (source) ; fichier généré `openapi/integration-b.openapi.json` (`npm run docs:integration-b`) |
| `routes/docsIntegrationB.routes.js` | Swagger UI sous `/api/docs/` et `/api/docs/openapi.json`, accès contrôlé |
| `scripts/jetonLocalIntegrationB.js` | Poste local seulement : paires de clés de test, fichier `CLIENTS_INTEGRATION` local et jetons machine de B (kid `b-local`) ou de l'e-learning (`--emetteur elearning`, kid `elearning-local`) pour Swagger et les essais manuels |
| `services/pvCloture.service.js` | Clôture des PV : instantané, empreinte, verrouillage des notes utilisées (A et B) |
| `migrations/integration_b/` | Migrations 001 → 005 et annulations (versionnées) |
| `tests/integration_b/` | Tests (`npm run test:integration-b`), préparation de la base locale (`preparer_base.ps1`), données fictives, remise en état des données DEMO (`outils.js`) |

## Routes

- `GET /sante`
- Lecture (`referentiel:read`) : `/annees-academiques`, `/semestres`, `/campus`, `/ecoles`, `/departements`, `/filieres`, `/niveaux`, `/classes`, `/groupes`, `/groupes/{id}/effectif`, `/maquettes`, `/suppressions`
- Lecture (`etudiants:read`) : `/etudiants`, `/appartenances`
- Contacts (`etudiants:contact`, e-learning seulement) : `/etudiants/contacts`. Champs : `id`, `matricule_iipea`, `email` (colonne `email`, l'adresse institutionnelle, sinon `email_personnel`), `telephone` (`telephone`, sinon `contact_etudiant`), `modifie_le`. Jamais : mot de passe, contacts ou adresses des parents, pièces d'identité, paiements. Même population, pagination, `modifie_depuis`, ETag et filtres (`matricule_iipea`, `groupe_id`) que `/etudiants`. Chaque lecture est journalisée (client, nombre d'étudiants, jamais les valeurs). `/etudiants` reste minimisé (aucun contact) : pas de doublon entre les deux routes.
- Assiduité (`assiduite:read`) : `/presences?du=&au=&groupe_id=|etudiant_id=` — lit en lecture seule les tables de l'application d'assiduité de Clovis (EduCheck) dans la même base (`services/integrationB/assiduite.js`) ; `source_disponible: false` tant qu'elles n'existent pas
- Réception (scope `…:write` par type) : `POST /evenements/affectations-publiees`, `edt-publie`, `notes-validees`, `supports-publies`, `fiches-enseignants`, `campagnes-evaluation`, `service-fait-valide` ; accusé : `GET /evenements/{id_reception}`. Ces routes sont **réservées à l'Application B** : tout autre client reçoit 403 `CLIENT_NON_AUTORISE`.

Clients et scopes prévus :

| Client | Émetteur (`iss`) | Scopes accordés |
| --- | --- | --- |
| ERP pédagogique (B) | `iipea-application-b` | `referentiel:read`, `etudiants:read`, `assiduite:read`, les 7 scopes `…:write`. **Jamais** `etudiants:contact` : la configuration est refusée (contrat A ↔ B, minimisation) |
| E-learning | `iipea-elearning` | `referentiel:read`, `etudiants:read`, `etudiants:contact` |

**B est l'unique source des professeurs, des affectations et des notes** (décision du 10/12/2026). La table `professeur` et l'ancienne table `enseignement` de A ne sont ni lues ni écrites par l'intégration : l'enseignant n'est connu de A que par sa référence publique de B (`enseignant_reference`).

Événements intégrés (`traitements`) :

- `affectation_publiee` → `integration_b_affectation` (affectation en vigueur) et `integration_b_affectation_version` (chaque version). Version supérieure : mise à jour ; `active: false` : retrait (jamais de suppression) ; version ancienne : `VERSION_OBSOLETE`. Module, groupe ou année inconnus, ou module hors de la maquette du groupe : rejet motivé.
- `notes_validees` → `integration_b_lot_notes` et `integration_b_note`. Exige une affectation active du même enseignant (`AFFECTATION_INCONNUE` sinon). Refus ligne par ligne : `MATRICULE_INCONNU`, `ETUDIANT_HORS_GROUPE`, `VALEUR_HORS_BAREME`, `NOTE_VERROUILLEE`. Toutes les versions sont conservées ; la dernière acceptée est « officielle », la précédente « remplacée ». Notes figées par déclencheur (ni réécriture, ni suppression). Vue de lecture : `integration_b_notes_officielles`.
- Verrou de A : `notes.verrouiller(client, { lotReference, etudiantIds, motif })` (note utilisée dans un PV…) ; jamais levé ; toute correction ultérieure de B sur la ligne est refusée.

Déroulé d'une réception : contrôle de forme (400 : rien n'est enregistré) → enregistrement (`recu`) → intégration dans une transaction distincte, sous verrou ; le statut final n'est écrit que si l'intégration est validée. Échec technique : l'événement reste `recu` avec `derniere_erreur` et `nb_traitements`, réponse 503 `reessayable` ; B renvoie la même clé, ou `node scripts/integrationB.js reprendre` l'intègre et met en file un `accuse_traitement` pour B. Les autres types (EDT, supports, fiches, campagnes, service fait) restent `recu` (202).

## Migration SQL à appliquer avant de déployer ce code

Les scripts sont versionnés dans `migrations/integration_b/` : le code en dépend, donc ils sont listés nominativement dans `.gitignore`, comme `046_caisse_par_site.sql` (README, section F). Ordre d'exécution : **001 → 002 → 003 → 004 → 005**, chacun dans sa propre transaction et rejouable. Les copies de 001 à 003 sont identiques à celles du dépôt de B (`docs/architecture/integration_a/`).

- `001_integration_application_b.sql` : **ajouts uniquement**, rejouable, aucune colonne existante modifiée, aucun écran touché ;
- `001_integration_application_b_annulation.sql` : retire tout ce que la migration ajoute.

Ce qu'elle ajoute : `uuid_public` et `modifie_le` (déclencheur) sur les tables lues par B ; journal des suppressions ; `maquette.version` (déclencheurs sur maquette, UE et matières) ; table `appartenance_groupe` (historique daté des groupes, alimenté par déclencheur sur `etudiant.groupe_id`, reprise de l'existant) ; tables `integration_b_evenement` et `integration_b_jeton_vu`.

- `002_integration_b_affectations_notes.sql` (après 001) : **ajouts uniquement**, rejouable ; tables `integration_b_affectation`, `integration_b_affectation_version`, `integration_b_lot_notes`, `integration_b_note` (déclencheurs de gel), vue `integration_b_notes_officielles`, colonnes de reprise sur `integration_b_evenement`, file `integration_b_notification` et `integration_b_curseur`. Aucune clé étrangère vers les tables métier de A : une suppression dans les écrans n'est jamais bloquée.
- `002_integration_b_affectations_notes_annulation.sql` : retire ce que 002 ajoute (les données reçues depuis sont perdues ; B peut les renvoyer).
- `003_cloture_pv_verrou_notes.sql` (après 002) : **ajouts uniquement**, rejouable, sans DROP ; tables `pv_cloture` (instantané JSON + empreinte SHA-256), `pv_cloture_note`, `pv_cloture_perimetre` (ajout seul, déclencheurs) ; déclencheur `note_verrou_pv` sur `note` (une note utilisée par un PV clôturé ne se modifie ni ne se supprime, aucune nouvelle note sur un étudiant/matière/année clôturé) et `integration_b_note_verrou_pv` (même règle pour les notes de B). Aucune donnée existante modifiée.
- `003_cloture_pv_verrou_notes_annulation.sql` : lève les verrous de PV et efface l'historique des clôtures — **à ne pas exécuter sans autorisation**.
- `004_correctif_historique_groupe_dates_futures.sql` (après 001) : remplace seulement la fonction `integration_b_historiser_groupe()`. Sans ce correctif, le changement de groupe d'un étudiant dont `date_inscription` est dans le futur échoue sur la contrainte `appartenance_groupe_dates`. Une appartenance qui commence aujourd'hui ou plus tard est désormais corrigée sur place. Aucune donnée touchée.
- `005_notifications_multi_destinataires.sql` (après 002) : ajouts sur la seule table `integration_b_notification`, rejouable. Elle ajoute :
  - `destination` (`iipea-application-b` par défaut : les lignes existantes et `accuse_traitement` restent pour B ; `iipea-elearning`) ;
  - les types admis par destinataire, qui remplacent la contrainte de type de 002 ;
  - l'accusé de réception (`accuse_statut`, `accuse`, `accuse_le`) ;
  - `relancee_le` ;
  - un index d'envoi par destinataire.

  Aucune table métier de A n'est touchée. Elle a été validée sur la base locale de test : application, rejeu, annulation, retour exact à l'état initial, réapplication. Elle est intégrée au paquet de livraison Neon (hors dépôt) : exécution encadrée 001 → 005, contrôles avant/après, retour arrière de la seule 005 (`91`) ou complet (`90`). **Ni exécutée sur Neon, ni rejouée par ces scripts en local.** Le worker de notifications exige 005 ; l'API HTTP non.
- `005_notifications_multi_destinataires_annulation.sql` : refuse s'il existe des notifications pour un autre destinataire que B ; sinon rétablit la contrainte de 002 et retire les colonnes (accusés perdus). À ne pas exécuter sans autorisation.
- **Base de production qui a déjà reçu l'adaptation des référentiels** (`uuid_public` / `modifie_le` sur 7 tables, marqueur `integration-b:adaptation-referentiels-neon:v1`) : ne jamais y lancer `001_…_annulation.sql`, qui supprimerait des identifiants publics déjà synchronisés par B. Le retour arrière dédié est transmis hors dépôt avec la procédure de livraison.

## Notes de B dans les bulletins et PV (migrations 002 + 003)

- **Lecture** : `controllers/PV.controller.js` lit toujours `note` (A, inchangé), puis ajoute les notes officielles de B (`services/integrationB/notesBulletin.js`, vue `integration_b_notes_officielles`) pour l'année académique de chaque étudiant et les matières de sa maquette. Aucun accès à `professeur`.
- **Priorité** : par composante (note 1, note 2, partiel), une note officielle de B n'est jamais écrasée par une note de A ; une composante absente de B garde la note de A ; une matière touchée par B voit sa moyenne recalculée avec les règles de A (`calculerMoyenneNote` ≡ `calculerMoyenne` de chargementNote.js) ; une matière sans note de B reste strictement identique (moyenne enregistrée par A).
- **Absences** : ABS/ABJ/DISP/NR ne sont jamais convertis en 0 (règle de B) : composante non saisie, motif affiché ; une matière sans aucune note chiffrée n'est pas notée.
- **Provenance** : chaque ECUE porte `source_note` ('A', 'B', 'A+B'), `provenance_notes`, `notes_b` (lot, version, barème) ; les vues `pv`, `Bulletin`, `Bulletin_multiple` affichent « B » / « A+B » et une légende, uniquement si le document contient une note de B.
- **Anomalies** (journalisées, note écartée ou signalée) : semestre du lot ≠ semestre de l'UE, deux lots officiels pour la même composante, composante hors du mode d'évaluation de la matière.
- **Clôture et verrou** : `POST /api/PV/api/groupe/:groupeId/cloturer` et `…/semestre/:semestreId/cloturer` (rôles admin, scolarite ; corps `{ "motif": "…" }`). La consultation (GET) ne verrouille jamais. La clôture calcule le PV, le fige (instantané + empreinte), verrouille les notes utilisées (A et B) et leur périmètre ; ensuite la base refuse toute modification, même en SQL direct ; B reçoit `NOTE_VERROUILLEE` ; l'import Excel de A refuse les lignes verrouillées.

## Documentation Swagger (OpenAPI)

- Swagger UI : `/api/docs/` ; document : `/api/docs/openapi.json` ; fichier à transmettre : `openapi/integration-b.openapi.json`.
- Rédigée d'après le code réel ; `tests/integration_b/openapi.test.js` vérifie la validité OpenAPI, la correspondance chemin par chemin avec `routes/integrationB.routes.js`, le scope exigé par chaque route et que le fichier généré est à jour. Après toute modification de `openapi/integrationB.openapi.js` : `npm run docs:integration-b`.
- Accès : `DOCS_INTEGRATION_B_UTILISATEUR` + `DOCS_INTEGRATION_B_MOT_DE_PASSE` renseignés → authentification HTTP Basic ; sinon fermée (404) quand `NODE_ENV=production`, ouverte en local. En production, « Try it out » est limité aux lectures (GET).
- La page ne lit pas la base et ne contient aucun secret ; les routes documentées gardent leur authentification (jeton RS256 de B), inchangée.

## Configuration

Dans `.env.local` / `.env.production`, **clients de l'API** (un seul fichier pour tous) :

```
# Fichier JSON hors dépôt : un objet par émetteur, ses scopes accordés et ses clés publiques par kid
CLIENTS_INTEGRATION=/chemin/vers/clients-integration.json
```

```json
{
  "iipea-application-b": {
    "scopes": ["referentiel:read", "etudiants:read", "assiduite:read", "affectations:write", "edt:write",
               "notes:write", "supports:write", "enseignants:write", "evaluations:write", "servicefait:write"],
    "cles": { "b-prod-2026": "-----BEGIN PUBLIC KEY-----\n…" }
  },
  "iipea-elearning": {
    "scopes": ["referentiel:read", "etudiants:read", "etudiants:contact"],
    "cles": { "elearning-2026": "-----BEGIN PUBLIC KEY-----\n…" }
  }
}
```

- Même audience pour tous : `iipea-application-a-integration`. Jeton de **5 minutes au plus** (`exp - iat <= 300`, `iat` jamais dans le futur de plus d'une minute) : un jeton plus long est refusé (401), comme l'exigent le contrat A ↔ B et celui de l'e-learning.
- Fichier de production prêt (clés **publiques** seulement, vérifiées identiques à l'annexe de Christopher) : `env/clients_integration.production.json` du paquet de livraison, avec `b-prod-2026` et `elearning-2026`.
- Retirer une clé révoque l'accès (deux kids pendant une rotation). A ne stocke aucun secret de ses clients.
- Le fichier est vérifié au premier appel : JSON lisible, scopes connus, clés publiques RSA (une clé privée est refusée), `etudiants:contact` jamais accordé à B. S'il est invalide, toutes les routes répondent 503 et l'erreur est journalisée. Les clés sont lues une fois : redémarrer après modification.
- **Compatibilité** : l'ancienne variable `CLES_PUBLIQUES_APPLICATION_B` (fichier `{ "<kid>": "<PEM>" }`) ou `CLE_PUBLIQUE_APPLICATION_B` reste acceptée. Elle déclare B seul, avec les scopes de son contrat (jamais `etudiants:contact`). Elle est ignorée si `CLIENTS_INTEGRATION` décrit déjà `iipea-application-b`.

**Notifications** A → B et A → e-learning (secrets transmis hors dépôt et hors messageries) :

```
URL_NOTIFICATIONS_APPLICATION_B=https://{hote-b}/integration/a/notifications/
SECRET_NOTIFICATIONS_APPLICATION_B=…   # le même secret que INTEGRATION_A_SECRETS_NOTIFICATIONS de B
URL_NOTIFICATIONS_ELEARNING=https://iipea.tech/api/integration/v1/evenements
SECRET_NOTIFICATIONS_ELEARNING=…       # secret du couple A ↔ e-learning
```

Puis, à côté du serveur : `node scripts/integrationB.js tout --boucle 60` (détecteur + reprise + envoi).

- **Premier passage** : les curseurs sont posés à « maintenant », rien n'est renvoyé (les destinataires viennent de tout relire).
- **Format B** (contrat A ↔ B) : `{ id_evenement, type, emis_le, donnees }`, signé `X-IIPEA-Signature: t=…,v1=…`. Types émis : `reference_modifiee`, `appartenance_modifiee`, `accuse_traitement`.
- **Format e-learning** (`contrat-api-elearning.yaml` v1.0.0, `POST /evenements`) : `{ id, type, donnees }`, en-têtes `X-IIPEA-Client: iipea-application-a` et `X-IIPEA-Signature: t=<horodatage Unix>,v1=<HMAC-SHA256 hexa de "<t>.<corps brut>">`, même format que pour B. Le corps signé est envoyé tel quel. L'ancien format (`X-IIPEA-Horodatage` + `sha256=`) n'est plus émis. Seul type émis : `etudiant.groupe_modifie` `{ etudiant_id, groupe_id }`, lors d'un changement de groupe. Aucune ligne n'est mise en file pour l'e-learning tant que `URL_NOTIFICATIONS_ELEARNING` est absente.
- **Accusés de réception** : la réponse de chaque destinataire est conservée (`accuse_statut`, `accuse`, `accuse_le`).
  - B : `recue` / `deja_recue` lus dans sa réponse `{ id_evenement, statut }`.
  - E-learning : 202 `{ statut: recu }` → `recue`, 200 `{ statut: deja_recu }` → `deja_recue`. Un 401 (signature ou horodatage refusés) est réessayé.
  - Une réponse 2xx sans accusé reconnaissable est notée `sans_accuse`.
- **Reprise** : à 1 min, 5 min, 30 min, 2 h, puis toutes les 6 h pendant 3 jours. Un refus définitif (400, 404, 413, 422) arrête la reprise (statut `abandonnee`, motif conservé).
- **Relance manuelle** : `node scripts/integrationB.js relancer --id <id_evenement>` ou `relancer --abandonnees [--destination iipea-elearning]`.
- Un destinataire non configuré n'empêche pas l'autre : ses lignes restent en file, intactes. En production, une URL non https est refusée. Une redirection n'est jamais suivie.

## Tester en local

Prérequis : Node.js 22 (`node --test` avec motif), PostgreSQL 17 local, et un schéma de A en `pg_dump --schema-only` (structure seule, transmis hors dépôt).

```powershell
git fetch origin
git switch livraison/integration-a-b
npm ci                                                     # versions exactes de package-lock.json

# 1. Base locale de test (supprimée puis recréée : localhost et myiipea_local / myiipea_integration_b_tests seulement)
$env:PSQL = "C:\Program Files\PostgreSQL\17\bin\psql.exe"; $env:PGPASSWORD = "<mot de passe postgres local>"
.\tests\integration_b\preparer_base.ps1 -Schema "chemin\vers\schema_a.sql" -Base myiipea_integration_b_tests
#    = schéma + migrations 001, 002, 003, 004, 005 + données fictives DEMO

# 2. Paires de clés et jetons LOCAUX (dossier config/secrets/integration-b-local/, ignoré par Git)
node scripts/jetonLocalIntegrationB.js --nombre 3          # jetons de B ; affiche la ligne CLIENTS_INTEGRATION=… à copier
node scripts/jetonLocalIntegrationB.js --emetteur elearning --nombre 3   # jetons de l'e-learning (contacts)
```

`.env.local` (jamais versionné) :

```
PORT=5000
DB_HOST=localhost
DB_PORT=5432
DB_USER=postgres
DB_PASSWORD=<mot de passe postgres local>
DB_DATABASE=myiipea_integration_b_tests
JWT_SECRET=<valeur locale quelconque>
API_URL=http://localhost:5173/
CLIENTS_INTEGRATION=<chemin affiché par le script de jetons>
# Notifications A → B / e-learning : laisser absentes (sinon le worker enverrait vers B ou l'e-learning)
```

```powershell
npm run test:integration-b                                 # tests de l'intégration (base de test locale)
npm run docs:integration-b -- --check                      # document OpenAPI à jour ?
npm run dev                                                # puis http://localhost:5000/api/docs/
```

Dans Swagger : bouton **Authorize**, coller un jeton produit par `node scripts/jetonLocalIntegrationB.js` (`--tous` pour les scopes d'écriture ; `--emetteur elearning` pour `/etudiants/contacts`). **Un jeton ne sert qu'une fois** (anti-rejeu, réponse 401 `JETON_REJOUE`) : il faut en coller un nouveau avant chaque appel. En local, « Try it out » propose aussi les POST d'événements. Ils écrivent alors dans la base locale de test.

Si `npm run test:integration-b` s'arrête sur « Unable to deserialize cloned data » (défaut du lanceur de tests de Node quand un contrôleur écrit beaucoup sur la sortie), lancer le fichier concerné seul : `node tests/integration_b/bulletins_pv.test.js`.

## Mise en production

1. Relire la migration (ajouts uniquement) puis l'appliquer sur une **copie** de la base de production, lancer `npm run test:integration-b` sur une base locale préparée, puis l'appliquer sur Neon (production) avant de déployer le code.
2. Fusionner `livraison/integration-a-b` (construite sur `develop_crimi`) dans `develop_crimi`, déployer. Ne pas fusionner `integration-application-b` telle quelle : elle part d'un état de septembre et ne contient ni les notes de B, ni la clôture des PV, ni Swagger.
3. Placer hors du dépôt le fichier `CLIENTS_INTEGRATION` : clé de **production** de B (`b-prod-2026`, différente de la clé de développement `b-dev`) et, quand l'e-learning est ouvert, la sienne (`elearning-2026`). Ces clés publiques sont transmises par Christopher. Renseigner `CLIENTS_INTEGRATION` dans `.env.production`. Si seule B est ouverte, l'ancienne variable `CLES_PUBLIQUES_APPLICATION_B` suffit.
4. Vérifier : sans jeton, `GET /api/integration/v1/sante` et toute autre route refusent (401 `JETON_ABSENT`) ; avec un jeton de B, `/sante` répond 200. `/sante` exige un jeton : c'est le contrat A ↔ B (`security: jetonMachine`) et l'état d'origine de la branche `integration-application-b`. Le « 200 sans jeton » du document de Christopher reprend la règle du `/sante` **de l'e-learning** (`security: []`), qui ne s'applique pas à A. Pour une sonde sans jeton, utiliser `GET /health` (hors API d'intégration). Documentation : `/api/docs/` (après avoir renseigné `DOCS_INTEGRATION_B_UTILISATEUR` / `DOCS_INTEGRATION_B_MOT_DE_PASSE` dans `.env.production`).
5. Communiquer à l'équipe de B : l'URL publique de l'API, le `kid` enregistré, la date d'application de la migration.

## Reste à réaliser (blocs suivants, à planifier ensemble)

- **E-learning, contrat reçu le 11/12/2026** (`contrat-api-elearning.yaml` v1.0.0, README v1) : le contrat fixe l'enveloppe (`{ id, type, donnees }`, signature, accusés) mais pas les noms ni les charges des autres notifications attendues de A (« nouvel étudiant », « étudiant sorti »). Seul `etudiant.groupe_modifie` est fixé. À confirmer aussi : que `groupe_id` désigne l'identifiant public du groupe de A, et que l'e-learning lit les e-mails sur `/etudiants/contacts` (scope `etudiants:contact`) : son README ne cite que `etudiants:read`. Détail : `INTEGRATION_ELEARNING_EVENEMENTS.md`.
- **Répétition du paquet Neon avec 005** sur une base locale (`00` → `10` → `20` → `91` → `10` → `90`) avant toute application sur Neon.
- **Défaut existant (B et e-learning)** : un étudiant affecté puis retiré d'un groupe **le même jour** n'est pas notifié. Le déclencheur de 001/004 supprime alors la ligne d'historique, et le détecteur ne la voit plus. Correction à décider : voir `INTEGRATION_ELEARNING_EVENEMENTS.md`, § 4.
- **E-learning** : état de `etudiant.groupe_modifie`, matrice des autres événements et questions pour Christopher dans `INTEGRATION_ELEARNING_EVENEMENTS.md`.

- **Décision attendue** : procédure de correction d'une note APRÈS clôture d'un PV (aujourd'hui refusée sans exception) : qui l'autorise dans A, et comment rouvrir la délibération.
- Front-end : bouton « Clôturer le PV » (route POST ci-dessus) et affichage de la provenance dans l'écran PV React (le JSON porte déjà `source_note`, `provenance_notes`, `cloture`).
- Intégrer les autres types d'événements : emplois du temps publiés, supports, fiches enseignants, campagnes d'évaluation, service fait.
- Affichage dans l'espace étudiant : emploi du temps, supports, fiche enseignant, campagnes ; bouton du Délégué « Confirmer la tenue du cours » transmis à B.
- Délégués habilités (titulaire / suppléant, période) : n'existent pas dans A.
- Dashboard Fondateur : lecture de l'API KPI de B.

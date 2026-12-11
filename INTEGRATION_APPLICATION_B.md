# Intégration avec l'Application B (module pédagogique de l'ERP IIPEA)

Routes machine sous **`/api/integration/v1`**, réservées à l'Application B. Elles sont séparées des routes des écrans : refus par défaut, aucun jeton d'utilisateur accepté. Le contrat de référence est `docs/architecture/contrat-api-a-b.yaml` du dépôt de B (version 0.2) et son guide `CONTRAT_A_B_GUIDE.md`.

## Fichiers

| Fichier | Rôle |
| --- | --- |
| `middleware/integrationB.middleware.js` | Vérifie le jeton machine de B : JWT RS256, `kid`, émetteur, audience, `jti` jamais rejoué, scopes |
| `routes/integrationB.routes.js` | Les routes du contrat |
| `services/integrationB/ressources.js` | Correspondance tables de A → ressources du contrat (identifiants publics, minimisation, jamais de taux horaire) |
| `services/integrationB/lecture.js` | Pagination par curseur, `modifie_depuis`, filtres, ETag, effectif d'un groupe |
| `services/integrationB/evenements.js` | Réception idempotente des événements de B : contrôle de forme, enregistrement, intégration transactionnelle, reprise, accusés |
| `services/integrationB/affectations.js` | `affectation_publiee` → `integration_b_affectation` (versions, retrait) |
| `services/integrationB/notes.js` | `notes_validees` → `integration_b_lot_notes` / `integration_b_note` (versions, rejets ligne par ligne, verrou de A) |
| `services/integrationB/referentielA.js` | Résolution des identifiants publics reçus (matière, groupe, année, étudiant) |
| `services/integrationB/controle.js` | Contrôles de forme du contrat (400 avant tout enregistrement) |
| `services/integrationB/notifications.js` | Notifications signées HMAC A → B : file, détecteur de modifications, envoi avec reprise |
| `scripts/integrationB.js` | Exploitation : `detecter`, `envoyer`, `reprendre`, `tout [--boucle 60]`, `etat` |
| `openapi/integrationB.openapi.js` | Documentation OpenAPI 3.0.3 de ces routes (source) ; fichier généré `openapi/integration-b.openapi.json` (`npm run docs:integration-b`) |
| `routes/docsIntegrationB.routes.js` | Swagger UI sous `/api/docs/` et `/api/docs/openapi.json`, accès contrôlé |
| `scripts/jetonLocalIntegrationB.js` | Poste local seulement : paire de clés de test et jetons machine (kid `b-local`) pour Swagger et les essais manuels |
| `services/pvCloture.service.js` | Clôture des PV : instantané, empreinte, verrouillage des notes utilisées (A et B) |
| `migrations/integration_b/` | Migrations 001 → 004 et annulations (versionnées) |
| `tests/integration_b/` | Tests (`npm run test:integration-b`), préparation de la base locale (`preparer_base.ps1`), données fictives, remise en état des données DEMO (`outils.js`) |

## Routes

- `GET /sante`
- Lecture (`referentiel:read`) : `/annees-academiques`, `/semestres`, `/campus`, `/ecoles`, `/departements`, `/filieres`, `/niveaux`, `/classes`, `/groupes`, `/groupes/{id}/effectif`, `/maquettes`, `/suppressions`
- Lecture (`etudiants:read`) : `/etudiants`, `/appartenances`
- Assiduité (`assiduite:read`) : `/presences?du=&au=&groupe_id=|etudiant_id=` — lit en lecture seule les tables de l'application d'assiduité de Clovis (EduCheck) dans la même base (`services/integrationB/assiduite.js`) ; `source_disponible: false` tant qu'elles n'existent pas
- Réception (scope `…:write` par type) : `POST /evenements/affectations-publiees`, `edt-publie`, `notes-validees`, `supports-publies`, `fiches-enseignants`, `campagnes-evaluation`, `service-fait-valide` ; accusé : `GET /evenements/{id_reception}`

**B est l'unique source des professeurs, des affectations et des notes** (décision du 10/12/2026). La table `professeur` et l'ancienne table `enseignement` de A ne sont ni lues ni écrites par l'intégration : l'enseignant n'est connu de A que par sa référence publique de B (`enseignant_reference`).

Événements intégrés (`traitements`) :

- `affectation_publiee` → `integration_b_affectation` (affectation en vigueur) et `integration_b_affectation_version` (chaque version). Version supérieure : mise à jour ; `active: false` : retrait (jamais de suppression) ; version ancienne : `VERSION_OBSOLETE`. Module, groupe ou année inconnus, ou module hors de la maquette du groupe : rejet motivé.
- `notes_validees` → `integration_b_lot_notes` et `integration_b_note`. Exige une affectation active du même enseignant (`AFFECTATION_INCONNUE` sinon). Refus ligne par ligne : `MATRICULE_INCONNU`, `ETUDIANT_HORS_GROUPE`, `VALEUR_HORS_BAREME`, `NOTE_VERROUILLEE`. Toutes les versions sont conservées ; la dernière acceptée est « officielle », la précédente « remplacée ». Notes figées par déclencheur (ni réécriture, ni suppression). Vue de lecture : `integration_b_notes_officielles`.
- Verrou de A : `notes.verrouiller(client, { lotReference, etudiantIds, motif })` (note utilisée dans un PV…) ; jamais levé ; toute correction ultérieure de B sur la ligne est refusée.

Déroulé d'une réception : contrôle de forme (400 : rien n'est enregistré) → enregistrement (`recu`) → intégration dans une transaction distincte, sous verrou ; le statut final n'est écrit que si l'intégration est validée. Échec technique : l'événement reste `recu` avec `derniere_erreur` et `nb_traitements`, réponse 503 `reessayable` ; B renvoie la même clé, ou `node scripts/integrationB.js reprendre` l'intègre et met en file un `accuse_traitement` pour B. Les autres types (EDT, supports, fiches, campagnes, service fait) restent `recu` (202).

## Migration SQL à appliquer avant de déployer ce code

Les scripts sont versionnés dans `migrations/integration_b/` : le code en dépend, donc ils sont listés nominativement dans `.gitignore`, comme `046_caisse_par_site.sql` (README, section F). Ordre d'exécution : **001 → 002 → 003 → 004**, chacun dans sa propre transaction et rejouable. Les copies de 001 à 003 sont identiques à celles du dépôt de B (`docs/architecture/integration_a/`).

- `001_integration_application_b.sql` : **ajouts uniquement**, rejouable, aucune colonne existante modifiée, aucun écran touché ;
- `001_integration_application_b_annulation.sql` : retire tout ce que la migration ajoute.

Ce qu'elle ajoute : `uuid_public` et `modifie_le` (déclencheur) sur les tables lues par B ; journal des suppressions ; `maquette.version` (déclencheurs sur maquette, UE et matières) ; table `appartenance_groupe` (historique daté des groupes, alimenté par déclencheur sur `etudiant.groupe_id`, reprise de l'existant) ; tables `integration_b_evenement` et `integration_b_jeton_vu`.

- `002_integration_b_affectations_notes.sql` (après 001) : **ajouts uniquement**, rejouable ; tables `integration_b_affectation`, `integration_b_affectation_version`, `integration_b_lot_notes`, `integration_b_note` (déclencheurs de gel), vue `integration_b_notes_officielles`, colonnes de reprise sur `integration_b_evenement`, file `integration_b_notification` et `integration_b_curseur`. Aucune clé étrangère vers les tables métier de A : une suppression dans les écrans n'est jamais bloquée.
- `002_integration_b_affectations_notes_annulation.sql` : retire ce que 002 ajoute (les données reçues depuis sont perdues ; B peut les renvoyer).
- `003_cloture_pv_verrou_notes.sql` (après 002) : **ajouts uniquement**, rejouable, sans DROP ; tables `pv_cloture` (instantané JSON + empreinte SHA-256), `pv_cloture_note`, `pv_cloture_perimetre` (ajout seul, déclencheurs) ; déclencheur `note_verrou_pv` sur `note` (une note utilisée par un PV clôturé ne se modifie ni ne se supprime, aucune nouvelle note sur un étudiant/matière/année clôturé) et `integration_b_note_verrou_pv` (même règle pour les notes de B). Aucune donnée existante modifiée.
- `003_cloture_pv_verrou_notes_annulation.sql` : lève les verrous de PV et efface l'historique des clôtures — **à ne pas exécuter sans autorisation**.
- `004_correctif_historique_groupe_dates_futures.sql` (après 001) : remplace seulement la fonction `integration_b_historiser_groupe()`. Sans ce correctif, le changement de groupe d'un étudiant dont `date_inscription` est dans le futur échoue sur la contrainte `appartenance_groupe_dates`. Une appartenance qui commence aujourd'hui ou plus tard est désormais corrigée sur place. Aucune donnée touchée.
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

Dans `.env.local` / `.env.production` :

```
# Fichier JSON hors dépôt : { "<kid>": "<clé publique PEM de B>" } (deux clés pendant une rotation)
CLES_PUBLIQUES_APPLICATION_B=/chemin/vers/cles-publiques-b.json
```

Retirer la clé révoque l'accès de B. A ne stocke aucun secret de B.

Notifications A → B :

```
URL_NOTIFICATIONS_APPLICATION_B=https://{hote-b}/integration/a/notifications/
SECRET_NOTIFICATIONS_APPLICATION_B=…   # le même secret que INTEGRATION_A_SECRETS_NOTIFICATIONS de B
```

Puis, à côté du serveur : `node scripts/integrationB.js tout --boucle 60` (détecteur + reprise + envoi). Premier passage : les curseurs sont posés à « maintenant », rien n'est renvoyé (B vient de tout relire). Envoi signé `X-IIPEA-Signature: t=…,v1=…` ; reprise à 1 min, 5 min, 30 min, 2 h, puis toutes les 6 h pendant 3 jours ; un refus définitif de B (400, 404, 422) arrête la reprise (statut `abandonnee`, motif conservé). Types émis : `reference_modifiee`, `appartenance_modifiee`, `accuse_traitement`.

## Tester en local

Prérequis : Node.js 22 (`node --test` avec motif), PostgreSQL 17 local, et un schéma de A en `pg_dump --schema-only` (structure seule, transmis hors dépôt).

```powershell
git fetch origin
git switch livraison/integration-a-b
npm ci                                                     # versions exactes de package-lock.json

# 1. Base locale de test (supprimée puis recréée : localhost et myiipea_local / myiipea_integration_b_tests seulement)
$env:PSQL = "C:\Program Files\PostgreSQL\17\bin\psql.exe"; $env:PGPASSWORD = "<mot de passe postgres local>"
.\tests\integration_b\preparer_base.ps1 -Schema "chemin\vers\schema_a.sql" -Base myiipea_integration_b_tests
#    = schéma + migrations 001, 002, 003, 004 + données fictives DEMO

# 2. Paire de clés et jetons LOCAUX (dossier config/secrets/integration-b-local/, ignoré par Git)
node scripts/jetonLocalIntegrationB.js --nombre 3          # affiche la ligne CLES_PUBLIQUES_APPLICATION_B=… à copier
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
CLES_PUBLIQUES_APPLICATION_B=<chemin affiché par le script de jetons>
# Notifications A → B : laisser absentes (sinon le worker enverrait vers B)
```

```powershell
npm run test:integration-b                                 # tests de l'intégration (base de test locale)
npm run docs:integration-b -- --check                      # document OpenAPI à jour ?
npm run dev                                                # puis http://localhost:5000/api/docs/
```

Dans Swagger : bouton **Authorize**, coller un jeton produit par `node scripts/jetonLocalIntegrationB.js` (`--tous` pour les scopes d'écriture). **Un jeton ne sert qu'une fois** (anti-rejeu, réponse 401 `JETON_REJOUE`) : il faut en coller un nouveau avant chaque appel. En local, « Try it out » propose aussi les POST d'événements. Ils écrivent alors dans la base locale de test.

Si `npm run test:integration-b` s'arrête sur « Unable to deserialize cloned data » (défaut du lanceur de tests de Node quand un contrôleur écrit beaucoup sur la sortie), lancer le fichier concerné seul : `node tests/integration_b/bulletins_pv.test.js`.

## Mise en production

1. Relire la migration (ajouts uniquement) puis l'appliquer sur une **copie** de la base de production, lancer `npm run test:integration-b` sur une base locale préparée, puis l'appliquer sur Neon (production) avant de déployer le code.
2. Fusionner `livraison/integration-a-b` (construite sur `develop_crimi`) dans `develop_crimi`, déployer. Ne pas fusionner `integration-application-b` telle quelle : elle part d'un état de septembre et ne contient ni les notes de B, ni la clôture des PV, ni Swagger.
3. Placer le fichier des clés publiques de B (transmis par l'équipe de B, clé de **production**, différente de la clé de développement `b-dev`) hors du dépôt et renseigner `CLES_PUBLIQUES_APPLICATION_B` dans `.env.production`.
4. Vérifier : sans jeton, `GET /api/integration/v1/sante` et toute autre route refusent (401 `JETON_ABSENT`) ; avec un jeton de B, `/sante` répond 200. Documentation : `/api/docs/` (après avoir renseigné `DOCS_INTEGRATION_B_UTILISATEUR` / `DOCS_INTEGRATION_B_MOT_DE_PASSE` dans `.env.production`).
5. Communiquer à l'équipe de B : l'URL publique de l'API, le `kid` enregistré, la date d'application de la migration.

## Reste à réaliser (blocs suivants, à planifier ensemble)

- **Décision attendue** : procédure de correction d'une note APRÈS clôture d'un PV (aujourd'hui refusée sans exception) : qui l'autorise dans A, et comment rouvrir la délibération.
- Front-end : bouton « Clôturer le PV » (route POST ci-dessus) et affichage de la provenance dans l'écran PV React (le JSON porte déjà `source_note`, `provenance_notes`, `cloture`).
- Intégrer les autres types d'événements : emplois du temps publiés, supports, fiches enseignants, campagnes d'évaluation, service fait.
- Affichage dans l'espace étudiant : emploi du temps, supports, fiche enseignant, campagnes ; bouton du Délégué « Confirmer la tenue du cours » transmis à B.
- Délégués habilités (titulaire / suppléant, période) : n'existent pas dans A.
- Dashboard Fondateur : lecture de l'API KPI de B.

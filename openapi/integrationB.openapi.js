// ============================================================================
//  Documentation OpenAPI 3.0.3 des routes d'intégration MyIIPEA (A) ↔ Application B
//
//  Source unique de la documentation servie sous /api/docs/ (routes/docsIntegrationB.routes.js)
//  et du fichier généré openapi/integration-b.openapi.json
//  (`npm run docs:integration-b`). Rédigée d'après le code RÉEL de A :
//    routes/integrationB.routes.js, middleware/integrationB.middleware.js,
//    services/integrationB/{lecture,ressources,assiduite,evenements,controle,affectations,notes}.js
//  Le test tests/integration_b/openapi.test.js vérifie que chaque chemin documenté correspond
//  à une route réelle (et inversement) et que le fichier généré est à jour.
//
//  Aucune donnée réelle : identifiants et étudiants des exemples sont fictifs (DEMO-…).
// ============================================================================

const VERSION_CONTRAT = '0.2.0';

// --- Exemples fictifs --------------------------------------------------------------------

const EX = {
  annee: '0b3f5c2e-4d6a-4f1b-9c8e-1a2b3c4d5e01',
  campus: '0b3f5c2e-4d6a-4f1b-9c8e-1a2b3c4d5e02',
  ecole: '0b3f5c2e-4d6a-4f1b-9c8e-1a2b3c4d5e03',
  departement: '0b3f5c2e-4d6a-4f1b-9c8e-1a2b3c4d5e04',
  filiere: '0b3f5c2e-4d6a-4f1b-9c8e-1a2b3c4d5e05',
  niveau: '0b3f5c2e-4d6a-4f1b-9c8e-1a2b3c4d5e06',
  niveauSuivant: '0b3f5c2e-4d6a-4f1b-9c8e-1a2b3c4d5e07',
  classe: '0b3f5c2e-4d6a-4f1b-9c8e-1a2b3c4d5e08',
  groupe: '0b3f5c2e-4d6a-4f1b-9c8e-1a2b3c4d5e09',
  etudiant: '0b3f5c2e-4d6a-4f1b-9c8e-1a2b3c4d5e10',
  appartenance: '0b3f5c2e-4d6a-4f1b-9c8e-1a2b3c4d5e11',
  maquette: '0b3f5c2e-4d6a-4f1b-9c8e-1a2b3c4d5e12',
  ue: '0b3f5c2e-4d6a-4f1b-9c8e-1a2b3c4d5e13',
  module: '0b3f5c2e-4d6a-4f1b-9c8e-1a2b3c4d5e14',
  semestre: '0b3f5c2e-4d6a-4f1b-9c8e-1a2b3c4d5e15',
  reception: '7d1e9a40-2b6c-4e3f-8a1d-5c6b7a8f9e01',
  evenementB: '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c01',
  enseignant: '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c02',
  auteur: '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c03',
  validateur: '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c04',
  affectation: '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c05',
  lot: '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c06',
  date: '2026-10-27T08:00:00.000000Z',
};

// --- Briques réutilisables -----------------------------------------------------------------

const ref = (nom) => ({ $ref: `#/components/schemas/${nom}` });
const refParam = (nom) => ({ $ref: `#/components/parameters/${nom}` });
const refRep = (nom) => ({ $ref: `#/components/responses/${nom}` });

const uuid = (description) => ({ type: 'string', format: 'uuid', description });
const uuidNul = (description) => ({ ...uuid(description), nullable: true });
const dateHeure = (description) => ({ type: 'string', format: 'date-time', description });
const texte = (description, extra = {}) => ({ type: 'string', description, ...extra });
const texteNul = (description, extra = {}) => ({ ...texte(description, extra), nullable: true });

const ACTIF = {
  type: 'boolean',
  description: 'Toujours `true` dans cette version : un objet retiré de A apparaît dans `/suppressions`.',
};
const MODIFIE_LE = dateHeure("Dernière modification dans A (UTC). Sert à `modifie_depuis` et au tri des pages.");

/** Sécurité d'une opération : jeton machine d'un client déclaré, scope requis rappelé dans la description. */
const securite = [{ jetonMachine: [] }];
/** Clients autorisés sur les routes réservées (extension `x-clients-autorises`). */
const RESERVE_B = ['iipea-application-b'];

const reponsesAuth = {
  401: refRep('NonAuthentifie'),
  403: refRep('ScopeInsuffisant'),
};

/** Paramètres et réponses communs à toutes les lectures paginées. */
const PARAMETRES_PAGE = [refParam('Limite'), refParam('Curseur'), refParam('ModifieDepuis'), refParam('IfNoneMatch')];

function lecture({ tag, resume, description, schemaElement, filtres = [], scope, exemple }) {
  return {
    get: {
      tags: [tag],
      summary: resume,
      description: `${description}\n\n**Scope requis : \`${scope}\`.**\n\n`
        + 'Pagination par curseur, lecture différentielle (`modifie_depuis`) et `ETag` / `If-None-Match` : '
        + 'voir la description générale.',
      'x-scope-requis': scope,
      security: securite,
      parameters: [...PARAMETRES_PAGE, ...filtres.map(refParam)],
      responses: {
        200: {
          description: 'Une page de résultats.',
          headers: { ETag: { $ref: '#/components/headers/ETag' } },
          content: {
            'application/json': {
              schema: {
                allOf: [ref('PageBase'), {
                  type: 'object',
                  properties: { elements: { type: 'array', items: ref(schemaElement) } },
                }],
              },
              example: { elements: [exemple], curseur_suivant: null, genere_le: '2026-10-27T08:00:05.123Z' },
            },
          },
        },
        304: refRep('NonModifie'),
        400: refRep('RequeteInvalide'),
        ...reponsesAuth,
        503: refRep('Indisponible'),
      },
    },
  };
}

// --- Événements B → A ----------------------------------------------------------------------

const EVENEMENTS = [
  {
    route: 'affectations-publiees', type: 'affectation_publiee', scope: 'affectations:write',
    resume: 'Recevoir une affectation publiée', integre: true, schema: 'EvenementAffectationPubliee',
    description: "Affectation d'un enseignant de B à un module (matière), un groupe et une année de A. "
      + "B est l'unique source des affectations. Intégrée immédiatement dans `integration_b_affectation` "
      + '(version en vigueur) et `integration_b_affectation_version` (historique).\n\n'
      + '- version supérieure à celle en vigueur : mise à jour ;\n'
      + '- `donnees.active: false` : retrait (conservée, inactive, jamais supprimée) ;\n'
      + '- version inférieure ou égale : accusé `rejete`, code `VERSION_OBSOLETE` ;\n'
      + '- module, groupe ou année inconnus, ou module hors de la maquette du groupe : accusé `rejete` '
      + '(`MODULE_INCONNU`, `GROUPE_INCONNU`, `AUTRE`).',
  },
  {
    route: 'notes-validees', type: 'notes_validees', scope: 'notes:write',
    resume: 'Recevoir un lot de notes validé', integre: true, schema: 'EvenementNotesValidees',
    description: "Lot de notes visé par l'autorité académique de B, pour une composante (`note1`, `note2`, "
      + '`partiel`) d\'un module, d\'un groupe et d\'une année. Intégré immédiatement dans '
      + '`integration_b_lot_notes` / `integration_b_note`.\n\n'
      + '- lot entier rejeté si aucune affectation **active** du même enseignant n\'a été publiée sur ce '
      + 'module, ce groupe et cette année (`AFFECTATION_INCONNUE`), si le semestre diffère de celui de '
      + "l'affectation (`AUTRE`) ou si la version est obsolète (`VERSION_OBSOLETE`) ;\n"
      + '- refus **ligne par ligne** (les autres lignes sont intégrées, accusé `rejete_partiellement`) : '
      + '`MATRICULE_INCONNU`, `ETUDIANT_HORS_GROUPE`, `VALEUR_HORS_BAREME`, `NOTE_VERROUILLEE` '
      + '(note verrouillée par A ou couverte par un PV clôturé) ;\n'
      + '- chaque version est conservée ; la plus récente acceptée devient « officielle ».\n\n'
      + 'Aucune moyenne n\'est envoyée par B : A la recalcule avec ses propres règles.',
  },
  ...[
    ['edt-publie', 'edt_publie', 'edt:write', 'Recevoir un emploi du temps publié'],
    ['supports-publies', 'support_publie', 'supports:write', 'Recevoir un support de cours publié'],
    ['fiches-enseignants', 'fiche_enseignant', 'enseignants:write', 'Recevoir une fiche enseignant'],
    ['campagnes-evaluation', 'campagne_evaluation', 'evaluations:write', "Recevoir une campagne d'évaluation"],
    ['service-fait-valide', 'service_fait_valide', 'servicefait:write', 'Recevoir un service fait validé'],
  ].map(([route, type, scope, resume]) => ({
    route, type, scope, resume, integre: false, schema: 'EvenementNonIntegre',
    description: `Événement \`${type}\`. **Enregistré mais pas encore intégré par A** dans cette version : `
      + "A contrôle seulement que le corps est un objet JSON dont `type` vaut `" + type + '`, l\'enregistre '
      + '(statut `recu`) et répond 202. Le contenu de `donnees` suit le contrat d\'intégration v0.2 de B ; '
      + "A ne le valide pas encore. B peut relire l'accusé par `GET /evenements/{id_reception}`.",
  })),
];

function reception({ route, type, scope, resume, description, integre, schema }) {
  const reponses = {
    202: {
      description: 'Événement enregistré, statut `recu` (pas encore intégré, ou type sans traitement).',
      content: { 'application/json': { schema: ref('Accuse'), example: { ...accuseExemple('recu'), traite_le: null } } },
    },
    400: refRep('EvenementInvalide'),
    ...reponsesAuth,
    409: refRep('CleDejaUtilisee'),
    503: refRep('IntegrationIndisponible'),
  };
  if (integre) {
    reponses[200] = {
      description: "Événement traité (ou rejeu d'un événement déjà traité : l'accusé initial est renvoyé, "
        + 'sans nouvel effet). Statut `integre`, `rejete` ou `rejete_partiellement`.',
      content: {
        'application/json': {
          schema: ref('Accuse'),
          examples: {
            integre: { summary: 'Intégré', value: accuseExemple('integre') },
            rejete_partiellement: {
              summary: 'Rejeté partiellement (une ligne refusée)',
              value: {
                ...accuseExemple('rejete_partiellement'),
                rejets: [{ ligne: 'DEMO-2026-0002', code: 'VALEUR_HORS_BAREME', message: 'Note supérieure au barème (20).' }],
              },
            },
          },
        },
      },
    };
  }
  return {
    post: {
      tags: ['Événements B → A'],
      summary: resume,
      description: `${description}\n\n**Scope requis : \`${scope}\`.** Type attendu dans le corps : \`${type}\`. `
        + '**Réservé à l\'Application B** (`iipea-application-b`) : un autre client reçoit 403 `CLIENT_NON_AUTORISE`.',
      operationId: `recevoir_${type}`,
      'x-scope-requis': scope,
      'x-clients-autorises': RESERVE_B,
      security: securite,
      parameters: [refParam('IdempotencyKey')],
      requestBody: {
        required: true,
        content: { 'application/json': { schema: ref(schema), example: EXEMPLES_EVENEMENTS[type] || { type } } },
      },
      responses: Object.fromEntries(Object.entries(reponses).sort(([a], [b]) => a.localeCompare(b))),
    },
  };
}

function accuseExemple(statut) {
  return {
    id_reception: EX.reception,
    cle_idempotence: `affectation_publiee:${EX.affectation}:2`,
    statut,
    recu_le: '2026-10-27T08:00:01.000Z',
    traite_le: '2026-10-27T08:00:01.250Z',
    rejets: [],
  };
}

const ACTEUR = (reference, nom) => ({ reference, nom_affiche: nom });

const EXEMPLES_EVENEMENTS = {
  affectation_publiee: {
    identifiant: EX.evenementB,
    type: 'affectation_publiee',
    version: 2,
    horodatage: '2026-10-27T08:00:00Z',
    auteur: ACTEUR(EX.auteur, 'Coordonnateur Démo'),
    validateur: ACTEUR(EX.validateur, 'Responsable RH Démo'),
    donnees: {
      affectation_reference: EX.affectation,
      enseignant: ACTEUR(EX.enseignant, 'Enseignant Démo'),
      module_id: EX.module,
      groupe_id: EX.groupe,
      annee_id: EX.annee,
      semestre: 'S1',
      active: true,
    },
  },
  notes_validees: {
    identifiant: EX.evenementB,
    type: 'notes_validees',
    version: 1,
    horodatage: '2026-12-01T10:00:00Z',
    auteur: ACTEUR(EX.enseignant, 'Enseignant Démo'),
    validateur: ACTEUR(EX.validateur, 'Autorité académique Démo'),
    donnees: {
      lot: { reference: EX.lot, version: 1, version_remplacee: null },
      evaluation: {
        module_id: EX.module, groupe_id: EX.groupe, annee_id: EX.annee, semestre: 'S1',
        session_id: null, composante: 'partiel', bareme: 20,
      },
      enseignant_reference: EX.enseignant,
      valide_le: '2026-12-01T09:55:00Z',
      lignes: [
        { matricule_iipea: 'DEMO-2026-0001', etudiant_id: EX.etudiant, valeur: 14.5, motif_absence: null },
        { matricule_iipea: 'DEMO-2026-0002', etudiant_id: '0b3f5c2e-4d6a-4f1b-9c8e-1a2b3c4d5e16', valeur: null, motif_absence: 'ABJ' },
      ],
    },
  },
};

// --- Description générale ------------------------------------------------------------------

const DESCRIPTION = `
API **machine-à-machine** exposée par MyIIPEA (Application A, Node.js / Express, PostgreSQL) à ses
clients déclarés : l'**Application B** (ERP pédagogique IIPEA, Django) et l'**e-learning** IIPEA. Elle
est séparée des routes des écrans de A : préfixe unique \`/api/integration/v1\`, refus par défaut,
aucun jeton d'utilisateur accepté. Chaque client n'a accès qu'aux scopes qui lui sont accordés.

Cette documentation décrit **ce que A implémente réellement** (version du contrat : ${VERSION_CONTRAT}).
Le contrat de référence, plus large, est \`docs/architecture/contrat-api-a-b.yaml\` du dépôt de B.

## Authentification
Chaque appel porte \`Authorization: Bearer <jeton>\`, un **JWT RS256 signé par le client avec sa clé
privée** ; A le vérifie avec la clé publique de ce client, rangée dans sa configuration (A ne détient
aucun secret de ses clients ; retirer une clé publique révoque l'accès). Voir le schéma de sécurité
\`jetonMachine\`.

- En-tête du jeton : \`alg: RS256\`, \`kid\` (obligatoire : sélectionne la clé publique, rotation possible).
- Revendications vérifiées : \`iss\` = émetteur déclaré du client, \`aud = iipea-application-a-integration\`
  (la même pour tous), \`exp\`, \`iat\` et \`jti\` obligatoires, \`scope\` (liste séparée par des espaces).
- **Un jeton ne sert qu'une fois** : A enregistre chaque \`jti\` (par émetteur) jusqu'à son expiration et
  refuse un rejeu (401 \`JETON_REJOUE\`). Le client signe donc un jeton par requête.
- **Durée de vie : 5 minutes au plus** (\`exp - iat <= 300\`) ; un jeton plus long, ou dont \`iat\` est
  dans le futur (plus d'une minute d'avance), est refusé (401 \`JETON_INVALIDE\`).
- **Scopes effectifs = scopes demandés dans le jeton ET accordés au client** par A ; un scope demandé
  mais non accordé est ignoré (403 \`SCOPE_INSUFFISANT\` sur la route qui l'exige).
- Scopes : \`referentiel:read\`, \`etudiants:read\`, \`assiduite:read\` (lectures) ;
  \`etudiants:contact\` (contacts des étudiants) ; \`affectations:write\`, \`notes:write\`, \`edt:write\`,
  \`supports:write\`, \`enseignants:write\`, \`evaluations:write\`, \`servicefait:write\` (événements). Le scope
  requis est indiqué sur chaque route (extension \`x-scope-requis\`). \`/sante\` exige seulement un jeton valide.
- Routes réservées (extension \`x-clients-autorises\`) : les événements B → A et leurs accusés ne sont
  acceptés que de \`iipea-application-b\` (autre client : 403 \`CLIENT_NON_AUTORISE\`).

| Client | Émetteur (\`iss\`) | Scopes accordés |
|---|---|---|
| ERP pédagogique (B) | \`iipea-application-b\` | lectures, \`assiduite:read\`, événements — **jamais** \`etudiants:contact\` (contrat A ↔ B) |
| E-learning | \`iipea-elearning\` | \`referentiel:read\`, \`etudiants:read\`, \`etudiants:contact\` |

Les scopes accordés sont fixés par la configuration de A (\`CLIENTS_INTEGRATION\`) ; le tableau donne
la configuration prévue.

Exemple de charge utile (fictive) :
\`\`\`json
{ "iss": "iipea-application-b", "aud": "iipea-application-a-integration",
  "iat": 1793174400, "exp": 1793174700, "jti": "4f9c2d1e-6b7a-4c3d-9e8f-0a1b2c3d4e5f",
  "scope": "referentiel:read etudiants:read" }
\`\`\`

## Conventions
- JSON UTF-8 ; dates \`AAAA-MM-JJ\` ; dates-heures ISO 8601 en UTC.
- Identifiants : **UUID publics** de A (\`uuid_public\`), jamais ses clés internes.
- **Minimisation** : aucun mot de passe, donnée financière ni taux horaire n'est exposé. Les contacts
  (e-mail, téléphone de l'étudiant) ne figurent que dans \`/etudiants/contacts\`, scope
  \`etudiants:contact\` ; jamais de contact ni d'adresse des parents, ni de pièce d'identité.
  Les étudiants sans matricule IIPEA ne sont pas exposés.
- **Erreurs** : \`application/problem+json\` (RFC 9457) \`{ title, status, code, reessayable }\`.
  \`reessayable: true\` : B peut retenter plus tard avec la même requête.
  Exception : un corps JSON mal formé est refusé (400) par le serveur Express avant la route, au format
  \`{ "success": false, "message": … }\`.
- **Lectures paginées** : \`limite\` (1 à 500, 200 par défaut) et \`curseur\` opaque ; la réponse donne
  \`curseur_suivant\` (\`null\` sur la dernière page). Tri stable (date de modification, identifiant).
- **Lecture différentielle** : \`modifie_depuis\` renvoie les objets créés ou modifiés depuis cette date
  (bornée incluse) ; les objets supprimés se lisent dans \`/suppressions\`. B rejoue avec un chevauchement.
- **ETag** : chaque page renvoie un \`ETag\` ; renvoyé en \`If-None-Match\`, il donne 304 si la page n'a
  pas changé.
- **Filtres** : identifiants publics comparés à un champ de l'objet. Un filtre sans objet pour la
  ressource renvoie une liste vide ; seuls les filtres utiles sont listés sur chaque route.
- **Idempotence des événements** : en-tête \`Idempotency-Key\` (recommandé : \`type:reference:version\`).
  Même clé et même contenu : l'accusé initial est renvoyé, sans nouvel effet. Même clé, contenu
  différent : 409.
- **Débit** : limiteur global des routes \`/api/*\` de A (réponse 429 au format \`{ success, message }\`).
- Une route inconnue sous le préfixe répond 404 \`INTROUVABLE\` (sans authentification).

## Notifications émises par A (hors de cette API)
A **émet** aussi de simples avis signés (HMAC-SHA256, un secret par couple d'applications) ; le
destinataire relit ensuite le détail sur cette API. Ce sont des routes **des destinataires** : elles
ne sont pas décrites ici.

- **Application B** : \`POST https://{hote-b}/integration/a/notifications/\`, JSON
  \`{ id_evenement, type, emis_le, donnees }\`, en-tête \`X-IIPEA-Signature: t=<horodatage Unix>,v1=<HMAC-SHA256
  hexa de "<t>.<corps brut>">\`. Types : \`reference_modifiee\`, \`appartenance_modifiee\`,
  \`accuse_traitement\` (contrat A ↔ B, \`webhooks\`). Accusé attendu : 200 \`{ id_evenement, statut }\`.
- **E-learning** (contrat \`contrat-api-elearning.yaml\` v1.0.0, \`POST /evenements\`, sécurité
  \`signatureHmac\`) : \`POST https://iipea.tech/api/integration/v1/evenements\`, JSON
  \`{ id, type, donnees }\`, en-têtes \`X-IIPEA-Client: iipea-application-a\` et \`X-IIPEA-Signature:
  t=<horodatage Unix>,v1=<HMAC-SHA256 hexa de "<t>.<corps brut>">\` (même format que pour B ; le corps
  signé est envoyé tel quel). Type émis : \`etudiant.groupe_modifie\` (\`donnees\` : \`etudiant_id\`,
  \`groupe_id\`). Accusé : 202 \`{ statut: recu }\`, 200 \`{ statut: deja_recu }\` (même \`id\`) ;
  401 = signature ou horodatage refusés (écart toléré : 5 minutes).
- Un même avis garde son identifiant à chaque essai (le destinataire ignore un doublon). Sans réponse
  2xx : nouvel essai à 1 min, 5 min, 30 min, 2 h puis toutes les 6 h pendant 3 jours ; 400, 404,
  413 ou 422 arrêtent la reprise. A conserve l'accusé de réception de chaque avis.

## Environnements
Cette page est servie par le serveur qui la publie ; le serveur « relatif » ci-dessous désigne donc
l'instance consultée. La production (\`https://myiipea.ci/api/integration/v1\`) ne répondra qu'après le
déploiement de l'intégration et l'application de ses migrations.
`.trim();

// --- Document -----------------------------------------------------------------------------

const spec = {
  openapi: '3.0.3',
  info: {
    title: 'MyIIPEA — API d\'intégration (Application B, e-learning)',
    version: VERSION_CONTRAT,
    description: DESCRIPTION,
    contact: { name: 'Équipe MyIIPEA (Application A)' },
  },
  servers: [
    { url: '/api/integration/v1', description: 'Instance qui publie cette documentation' },
    { url: 'https://myiipea.ci/api/integration/v1', description: "Production (après déploiement de l'intégration)" },
  ],
  tags: [
    { name: 'Santé', description: "Disponibilité de l'API et version du contrat." },
    { name: 'Référentiel académique', description: 'Structure académique de A, en lecture (scope `referentiel:read`).' },
    { name: 'Étudiants', description: 'Étudiants et appartenances aux groupes, données minimisées (scope `etudiants:read`).' },
    { name: 'Contacts des étudiants', description: 'E-mail et téléphone des étudiants (scope `etudiants:contact`, accordé à l\'e-learning seulement).' },
    { name: 'Assiduité', description: "Résumé de présence lu dans l'application d'assiduité (scope `assiduite:read`)." },
    { name: 'Événements B → A', description: 'Réception idempotente des événements produits par B.' },
    { name: 'Accusés', description: "Suivi du traitement d'un événement reçu." },
  ],
  paths: {
    '/sante': {
      get: {
        tags: ['Santé'],
        summary: "État de l'API",
        description: "Vérifie que l'API répond et que le jeton du client est accepté. **Jeton valide requis**, "
          + 'aucun scope particulier. Aucun accès à la base hors contrôle du jeton. 503 si la configuration '
          + 'des clients de A est invalide.',
        operationId: 'sante',
        security: securite,
        responses: {
          200: {
            description: 'API disponible.',
            content: {
              'application/json': {
                schema: ref('Sante'),
                example: { statut: 'disponible', version_contrat: VERSION_CONTRAT, heure_serveur: '2026-10-27T08:00:00.000Z' },
              },
            },
          },
          401: refRep('NonAuthentifie'),
          503: refRep('Indisponible'),
        },
      },
    },
    '/annees-academiques': lecture({
      tag: 'Référentiel académique', resume: 'Années académiques', scope: 'referentiel:read',
      description: 'Années académiques de A, avec leur état sur chaque campus (en cours / terminée).',
      schemaElement: 'AnneeAcademique',
      exemple: {
        id: EX.annee, code: '2026-2027', libelle: 'Année académique 2026-2027', actif: true,
        etats_par_campus: [{ campus_id: EX.campus, etat: 'en_cours', ouverte_le: '2026-09-01T00:00:00Z', fermee_le: null }],
        modifie_le: EX.date,
      },
    }),
    '/semestres': lecture({
      tag: 'Référentiel académique', resume: 'Semestres', scope: 'referentiel:read',
      description: 'Semestres de A. A ne connaît pas les dates des semestres : `periodes` est toujours vide.',
      schemaElement: 'Semestre',
      exemple: { id: EX.semestre, code: 'S1', libelle: 'Semestre 1', code_semestre: 'S1', periodes: [], actif: true, modifie_le: EX.date },
    }),
    '/campus': lecture({
      tag: 'Référentiel académique', resume: 'Campus', scope: 'referentiel:read',
      description: 'Campus (sites) de A.',
      schemaElement: 'Campus',
      exemple: { id: EX.campus, code: null, libelle: 'Campus Démo', ville: 'Abidjan', campus_parent_id: null, actif: true, modifie_le: EX.date },
    }),
    '/ecoles': lecture({
      tag: 'Référentiel académique', resume: 'Écoles', scope: 'referentiel:read',
      description: 'Écoles de A.',
      schemaElement: 'Ecole',
      exemple: { id: EX.ecole, code: 'EDM', libelle: 'École Démo', actif: true, modifie_le: EX.date },
    }),
    '/departements': lecture({
      tag: 'Référentiel académique', resume: 'Départements', scope: 'referentiel:read',
      description: 'Départements de A, rattachés à une école.',
      schemaElement: 'Departement',
      exemple: { id: EX.departement, code: 'DSI', libelle: 'Département Démo', ecole_id: EX.ecole, actif: true, modifie_le: EX.date },
    }),
    '/filieres': lecture({
      tag: 'Référentiel académique', resume: 'Filières', scope: 'referentiel:read',
      description: 'Filières de A.',
      schemaElement: 'Filiere',
      exemple: {
        id: EX.filiere, code: 'SIC', libelle: 'Filière Démo', departement_id: EX.departement,
        filiere_mere_id: null, univers: 'grande_ecole', type_formation: 'initiale', actif: true, modifie_le: EX.date,
      },
    }),
    '/niveaux': lecture({
      tag: 'Référentiel académique', resume: 'Niveaux', scope: 'referentiel:read',
      description: "Niveaux de A (une filière, une année, un campus), avec un code normalisé `code_niveau` calculé à partir du libellé.",
      schemaElement: 'Niveau', filtres: ['FiltreFiliereId', 'FiltreAnneeId', 'FiltreCampusId'],
      exemple: {
        id: EX.niveau, code: null, libelle: 'LICENCE 1', filiere_id: EX.filiere, annee_id: EX.annee,
        campus_id: EX.campus, ordre: 1, niveau_suivant_id: EX.niveauSuivant, actif: true, modifie_le: EX.date, code_niveau: 'L1',
      },
    }),
    '/classes': lecture({
      tag: 'Référentiel académique', resume: 'Classes', scope: 'referentiel:read',
      description: 'Classes de A.',
      schemaElement: 'Classe', filtres: ['FiltreFiliereId', 'FiltreAnneeId'],
      exemple: { id: EX.classe, code: null, libelle: 'SIC L1', niveau_id: EX.niveau, filiere_id: EX.filiere, annee_id: EX.annee, actif: true, modifie_le: EX.date },
    }),
    '/groupes': lecture({
      tag: 'Référentiel académique', resume: 'Groupes', scope: 'referentiel:read',
      description: 'Groupes de A, rattachés à une classe.',
      schemaElement: 'Groupe', filtres: ['FiltreClasseId'],
      exemple: {
        id: EX.groupe, code: null, libelle: 'SIC L1-A', classe_id: EX.classe, niveau_id: EX.niveau,
        capacite_max: 40, principal: true, actif: true, modifie_le: EX.date,
      },
    }),
    '/groupes/{id}/effectif': {
      get: {
        tags: ['Référentiel académique'],
        summary: "Effectif officiel d'un groupe",
        description: "Effectif calculé par A à l'instant de l'appel : étudiants au statut « Inscrit » "
          + 'rattachés au groupe. Non paginé, sans ETag.\n\n**Scope requis : `referentiel:read`.**',
        operationId: 'lire_effectif_groupe',
        'x-scope-requis': 'referentiel:read',
        security: securite,
        parameters: [{ name: 'id', in: 'path', required: true, description: 'UUID public du groupe.', schema: { type: 'string', format: 'uuid' }, example: EX.groupe }],
        responses: {
          200: {
            description: 'Effectif du groupe.',
            content: {
              'application/json': {
                schema: ref('Effectif'),
                example: {
                  groupe_id: EX.groupe, effectif: 32, calcule_le: '2026-10-27T08:00:00.000Z',
                  regle: 'Étudiants au statut « Inscrit » rattachés au groupe à la date de calcul',
                },
              },
            },
          },
          ...reponsesAuth,
          404: refRep('Introuvable'),
          503: refRep('Indisponible'),
        },
      },
    },
    '/maquettes': lecture({
      tag: 'Référentiel académique', resume: 'Maquettes', scope: 'referentiel:read',
      description: 'Maquettes pédagogiques (UE, modules / ECUE, coefficients, crédits, volumes horaires). '
        + 'Les taux horaires des matières ne sont **jamais** transmis. `version` augmente à chaque modification '
        + 'de la maquette, de ses UE ou de ses matières.',
      schemaElement: 'Maquette', filtres: ['FiltreFiliereId', 'FiltreAnneeId'],
      exemple: {
        id: EX.maquette, code: null, libelle: 'Maquette SIC LICENCE 1 2026-2027', version: 3,
        filiere_id: EX.filiere, niveau_id: EX.niveau, annee_id: EX.annee, parcours: null,
        ues: [{
          id: EX.ue, code: 'UE101', libelle: 'UE Démo', semestre: 'S1',
          modules: [{
            id: EX.module, code: 'ECUE1011', libelle: 'Module Démo', coefficient: 2, credits: 3,
            volume_cm_heures: 20, volume_td_heures: 10, volume_tp_heures: 0, mode_evaluation: 'note_1_note_2_partiel',
          }],
        }],
        actif: true, modifie_le: EX.date,
      },
    }),
    '/suppressions': lecture({
      tag: 'Référentiel académique', resume: 'Suppressions', scope: 'referentiel:read',
      description: 'Journal des objets supprimés dans A (alimenté par déclencheur), pour que B ne perde '
        + "jamais la trace d'un objet. Une suppression d'UE ou de matière apparaît comme une modification "
        + 'de la maquette (`/maquettes`), pas ici.',
      schemaElement: 'Suppression', filtres: ['FiltreRessource'],
      exemple: { ressource: 'groupe', id: EX.groupe, supprime_le: EX.date },
    }),
    '/etudiants': lecture({
      tag: 'Étudiants', resume: 'Étudiants', scope: 'etudiants:read',
      description: 'Étudiants de A, **données minimisées** : identifiant public, matricule IIPEA, nom, '
        + "prénoms, statut d'inscription. Aucun contact, aucune donnée financière. Un étudiant sans matricule "
        + "IIPEA n'est pas exposé. Données personnelles : usage réservé aux clients déclarés (B, e-learning).",
      schemaElement: 'Etudiant', filtres: ['FiltreMatriculeIipea', 'FiltreGroupeIdEtudiants'],
      exemple: {
        id: EX.etudiant, matricule_iipea: 'DEMO-2026-0001', nom: 'DEMO', prenoms: 'Étudiant Un',
        statut_inscription: 'inscrit', actif: true, modifie_le: EX.date,
      },
    }),
    '/etudiants/contacts': lecture({
      tag: 'Contacts des étudiants', resume: 'Contacts des étudiants', scope: 'etudiants:contact',
      description: "E-mail et téléphone de chaque étudiant, pour que l'e-learning crée son compte et lui envoie "
        + "un lien d'activation. **Accordé à l'e-learning seulement** (le contrat A ↔ B exclut les contacts : "
        + 'A refuse de configurer ce scope pour B).\n\n'
        + '- `email` : adresse institutionnelle (colonne `email`), sinon adresse personnelle (`email_personnel`) ; '
        + '`null` si aucune.\n'
        + '- `telephone` : `telephone`, sinon `contact_etudiant` ; `null` si aucun.\n'
        + '- Jamais : mot de passe, contacts ou adresses des parents, pièces d\'identité, paiements.\n\n'
        + 'Même population et mêmes identifiants que `/etudiants` (un étudiant sans matricule IIPEA n\'est pas exposé). '
        + 'Chaque lecture est journalisée par A (client, nombre d\'étudiants ; jamais les valeurs).',
      schemaElement: 'ContactEtudiant', filtres: ['FiltreMatriculeIipea', 'FiltreGroupeIdEtudiants'],
      exemple: {
        id: EX.etudiant, matricule_iipea: 'DEMO-2026-0001', email: 'etudiant.demo@exemple.ci',
        telephone: '+2250700000000', modifie_le: EX.date,
      },
    }),
    '/appartenances': lecture({
      tag: 'Étudiants', resume: 'Appartenances aux groupes', scope: 'etudiants:read',
      description: "Historique daté des groupes de chaque étudiant (`date_fin` nulle : appartenance en cours).",
      schemaElement: 'Appartenance', filtres: ['FiltreEtudiantId', 'FiltreGroupeId'],
      exemple: {
        id: EX.appartenance, etudiant_id: EX.etudiant, groupe_id: EX.groupe, date_debut: '2026-09-15',
        date_fin: null, actif: true, modifie_le: EX.date,
      },
    }),
    '/presences': {
      get: {
        tags: ['Assiduité'],
        summary: 'Résumé de présence par étudiant',
        description: "Lit **en lecture seule** les appels de l'application d'assiduité (EduCheck), qui "
          + 'partage la base de A, et renvoie un résumé par étudiant et par groupe sur la période.\n\n'
          + '- seuls les appels soumis comptent ;\n'
          + '- `taux_presence` = présences ÷ cours appelés × 100 (une décimale) ; les absences justifiées '
          + 'sont comptées à part ;\n'
          + '- `retards` : non suivis par la source (toujours `null`) ;\n'
          + '- tant que les tables de l\'application d\'assiduité n\'existent pas : `source_disponible: false` '
          + 'et liste vide.\n\nNon paginé, sans ETag.\n\n**Scope requis : `assiduite:read`.**',
        operationId: 'lire_presences',
        'x-scope-requis': 'assiduite:read',
        security: securite,
        parameters: [
          { name: 'du', in: 'query', required: true, description: 'Début de période (inclus), `AAAA-MM-JJ`.', schema: { type: 'string', format: 'date' }, example: '2026-10-01' },
          { name: 'au', in: 'query', required: true, description: 'Fin de période (incluse), `AAAA-MM-JJ`.', schema: { type: 'string', format: 'date' }, example: '2026-10-31' },
          { name: 'groupe_id', in: 'query', required: false, description: 'UUID public du groupe. `groupe_id` ou `etudiant_id` est obligatoire (les deux peuvent être combinés).', schema: { type: 'string', format: 'uuid' } },
          { name: 'etudiant_id', in: 'query', required: false, description: "UUID public de l'étudiant.", schema: { type: 'string', format: 'uuid' } },
        ],
        responses: {
          200: {
            description: 'Résumé de présence (ou source indisponible).',
            content: {
              'application/json': {
                schema: ref('Presences'),
                examples: {
                  disponible: {
                    summary: 'Source disponible',
                    value: {
                      source_disponible: true,
                      elements: [{
                        etudiant_id: EX.etudiant, matricule_iipea: 'DEMO-2026-0001', groupe_id: EX.groupe,
                        du: '2026-10-01', au: '2026-10-31', cours_appeles: 20, presences: 17,
                        absences_justifiees: 2, absences_injustifiees: 1, retards: null, taux_presence: 85,
                        calcule_le: '2026-10-31T18:00:00.000Z',
                      }],
                      regle: 'Appels soumis ; taux = présences ÷ cours appelés ; retards non suivis par la source',
                      genere_le: '2026-10-31T18:00:00.000Z',
                    },
                  },
                  indisponible: {
                    summary: "Application d'assiduité pas encore déployée",
                    value: { source_disponible: false, elements: [], genere_le: '2026-10-31T18:00:00.000Z' },
                  },
                },
              },
            },
          },
          400: refRep('RequeteInvalide'),
          ...reponsesAuth,
          503: refRep('Indisponible'),
        },
      },
    },
    ...Object.fromEntries(EVENEMENTS.map((e) => [`/evenements/${e.route}`, reception(e)])),
    '/evenements/{id_reception}': {
      get: {
        tags: ['Accusés'],
        summary: "Accusé de réception d'un événement",
        description: "Relit l'accusé d'un événement reçu (identifiant `id_reception` renvoyé à la réception). "
          + "**Jeton valide requis**, aucun scope particulier. **Réservé à l'Application B** "
          + '(autre client : 403 `CLIENT_NON_AUTORISE`).',
        operationId: 'lire_accuse',
        'x-clients-autorises': RESERVE_B,
        security: securite,
        parameters: [{ name: 'id_reception', in: 'path', required: true, description: "Identifiant de réception attribué par A.", schema: { type: 'string', format: 'uuid' }, example: EX.reception }],
        responses: {
          200: { description: 'Accusé.', content: { 'application/json': { schema: ref('Accuse'), example: accuseExemple('integre') } } },
          401: refRep('NonAuthentifie'),
          403: refRep('ScopeInsuffisant'),
          404: refRep('Introuvable'),
          503: refRep('Indisponible'),
        },
      },
    },
  },
  components: {
    securitySchemes: {
      jetonMachine: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
        description: 'JWT RS256 signé par un client déclaré (Application B, e-learning) avec sa clé privée, à usage unique. '
          + 'En-tête : `kid` obligatoire. Revendications : `iss` = émetteur du client (`iipea-application-b`, '
          + '`iipea-elearning`), `aud` = `iipea-application-a-integration`, '
          + '`iat`, `exp` (5 minutes au plus après `iat`), `jti` (unique) et `scope`. '
          + 'Un jeton déjà présenté est refusé (`JETON_REJOUE`) : '
          + 'dans « Try it out », coller un jeton neuf pour chaque appel. Aucun jeton d\'utilisateur de A '
          + "n'est accepté.",
      },
    },
    headers: {
      ETag: {
        description: 'Empreinte SHA-256 de la page (éléments et curseur suivant). À renvoyer en `If-None-Match`.',
        schema: { type: 'string', example: '"5d41402abc4b2a76b9719d911017c592ae2b8f0e4d7c3b1a2f6e9d8c7b6a5f40"' },
      },
    },
    parameters: {
      Limite: { name: 'limite', in: 'query', required: false, description: "Taille de page (1 à 500). Valeur absente ou invalide : 200. Valeur hors bornes : ramenée dans l'intervalle.", schema: { type: 'integer', minimum: 1, maximum: 500, default: 200 } },
      Curseur: { name: 'curseur', in: 'query', required: false, description: 'Curseur opaque reçu dans `curseur_suivant` de la page précédente. Les autres paramètres doivent rester identiques.', schema: { type: 'string' } },
      ModifieDepuis: { name: 'modifie_depuis', in: 'query', required: false, description: 'Date-heure ISO 8601 : seuls les objets modifiés à partir de cette date (incluse) sont renvoyés.', schema: { type: 'string', format: 'date-time' }, example: '2026-10-27T08:00:00Z' },
      IfNoneMatch: { name: 'If-None-Match', in: 'header', required: false, description: '`ETag` reçu lors de la lecture précédente de la même page : 304 si rien n\'a changé.', schema: { type: 'string' } },
      FiltreAnneeId: { name: 'annee_id', in: 'query', required: false, description: "UUID public de l'année académique.", schema: { type: 'string', format: 'uuid' } },
      FiltreCampusId: { name: 'campus_id', in: 'query', required: false, description: 'UUID public du campus.', schema: { type: 'string', format: 'uuid' } },
      FiltreFiliereId: { name: 'filiere_id', in: 'query', required: false, description: 'UUID public de la filière.', schema: { type: 'string', format: 'uuid' } },
      FiltreClasseId: { name: 'classe_id', in: 'query', required: false, description: 'UUID public de la classe.', schema: { type: 'string', format: 'uuid' } },
      FiltreGroupeId: { name: 'groupe_id', in: 'query', required: false, description: 'UUID public du groupe.', schema: { type: 'string', format: 'uuid' } },
      FiltreGroupeIdEtudiants: { name: 'groupe_id', in: 'query', required: false, description: "UUID public du groupe : étudiants qui appartiennent **aujourd'hui** au groupe (historique daté).", schema: { type: 'string', format: 'uuid' } },
      FiltreEtudiantId: { name: 'etudiant_id', in: 'query', required: false, description: "UUID public de l'étudiant.", schema: { type: 'string', format: 'uuid' } },
      FiltreMatriculeIipea: { name: 'matricule_iipea', in: 'query', required: false, description: 'Matricule IIPEA exact.', schema: { type: 'string' }, example: 'DEMO-2026-0001' },
      FiltreRessource: { name: 'ressource', in: 'query', required: false, description: 'Ressource supprimée.', schema: ref('NomRessource') },
      IdempotencyKey: { name: 'Idempotency-Key', in: 'header', required: true, description: "Clé d'idempotence, 10 à 200 caractères. Recommandé : `type:reference:version`.", schema: { type: 'string', minLength: 10, maxLength: 200 }, example: `affectation_publiee:${EX.affectation}:2` },
    },
    responses: {
      NonModifie: { description: "Page inchangée depuis l'`ETag` fourni (corps vide)." },
      RequeteInvalide: {
        description: 'Paramètre invalide : `PARAMETRE_INVALIDE` (date, période, filtre obligatoire), `CURSEUR_INVALIDE`.',
        content: { 'application/problem+json': { schema: ref('Probleme'), example: { title: 'modifie_depuis doit être une date ISO 8601.', status: 400, code: 'PARAMETRE_INVALIDE', reessayable: false } } },
      },
      NonAuthentifie: {
        description: 'Jeton absent (`JETON_ABSENT`), invalide — signature, `kid`, émetteur, audience, expiration ou revendications — (`JETON_INVALIDE`) ou déjà utilisé (`JETON_REJOUE`).',
        content: { 'application/problem+json': { schema: ref('Probleme'), example: { title: 'Jeton absent', status: 401, code: 'JETON_ABSENT', reessayable: false } } },
      },
      ScopeInsuffisant: {
        description: "Le jeton n'a pas le scope requis par la route, ou ce scope n'est pas accordé au client "
          + '(`SCOPE_INSUFFISANT`) ; ou la route est réservée à un autre client (`CLIENT_NON_AUTORISE`).',
        content: { 'application/problem+json': { schema: ref('Probleme'), example: { title: 'Scope insuffisant', status: 403, code: 'SCOPE_INSUFFISANT', reessayable: false } } },
      },
      Introuvable: {
        description: 'Objet inconnu (`INTROUVABLE`).',
        content: { 'application/problem+json': { schema: ref('Probleme'), example: { title: 'Inconnu', status: 404, code: 'INTROUVABLE', reessayable: false } } },
      },
      Indisponible: {
        description: 'Erreur technique (base indisponible…) : `INDISPONIBLE`, réessayable.',
        content: { 'application/problem+json': { schema: ref('Probleme'), example: { title: 'Service momentanément indisponible', status: 503, code: 'INDISPONIBLE', reessayable: true } } },
      },
      EvenementInvalide: {
        description: "Corps hors contrat, **rien n'est enregistré** : `CLE_IDEMPOTENCE_ABSENTE`, `CORPS_INVALIDE` (le titre nomme le champ fautif), `TYPE_INVALIDE` (type incohérent avec la route).",
        content: { 'application/problem+json': { schema: ref('Probleme'), example: { title: 'Champ « donnees.semestre » : « S1 » ou « S2 » attendu.', status: 400, code: 'CORPS_INVALIDE', reessayable: false } } },
      },
      CleDejaUtilisee: {
        description: "La clé d'idempotence a déjà servi pour un contenu différent (`CLE_DEJA_UTILISEE`).",
        content: { 'application/problem+json': { schema: ref('Probleme'), example: { title: "Clé d'idempotence déjà utilisée.", status: 409, code: 'CLE_DEJA_UTILISEE', reessayable: false } } },
      },
      IntegrationIndisponible: {
        description: "L'événement est enregistré (`recu`) mais son intégration a échoué techniquement (`INDISPONIBLE`, réessayable) : renvoyer **la même requête avec la même clé** ; A peut aussi le reprendre seul.",
        content: { 'application/problem+json': { schema: ref('Probleme'), example: { title: "Intégration momentanément impossible : renvoyer l'événement.", status: 503, code: 'INDISPONIBLE', reessayable: true } } },
      },
    },
    schemas: {
      Probleme: {
        type: 'object',
        description: 'Erreur au format `application/problem+json` (RFC 9457).',
        required: ['title', 'status', 'code', 'reessayable'],
        properties: {
          title: texte('Message lisible.'),
          status: { type: 'integer', description: 'Code HTTP.' },
          code: texte('Code stable, exploitable par programme.', {
            enum: ['JETON_ABSENT', 'JETON_INVALIDE', 'JETON_REJOUE', 'SCOPE_INSUFFISANT', 'INTROUVABLE',
              'PARAMETRE_INVALIDE', 'CURSEUR_INVALIDE', 'CLE_IDEMPOTENCE_ABSENTE', 'CORPS_INVALIDE',
              'TYPE_INVALIDE', 'CLE_DEJA_UTILISEE', 'INDISPONIBLE'],
          }),
          reessayable: { type: 'boolean', description: 'Vrai : B peut retenter plus tard la même requête.' },
        },
      },
      Sante: {
        type: 'object',
        required: ['statut', 'version_contrat', 'heure_serveur'],
        properties: {
          statut: texte('Toujours `disponible` quand l\'API répond.', { enum: ['disponible'] }),
          version_contrat: texte('Version du contrat implémentée par A.', { example: VERSION_CONTRAT }),
          heure_serveur: dateHeure('Heure du serveur A (UTC), utile pour contrôler le décalage d\'horloge des jetons.'),
        },
      },
      PageBase: {
        type: 'object',
        required: ['elements', 'curseur_suivant', 'genere_le'],
        properties: {
          elements: { type: 'array', items: {} },
          curseur_suivant: texteNul('Curseur de la page suivante ; `null` sur la dernière page.'),
          genere_le: dateHeure('Heure de génération de la réponse.'),
        },
      },
      NomRessource: texte('Ressource du contrat.', {
        enum: ['campus', 'annee_academique', 'semestre', 'ecole', 'departement', 'filiere', 'niveau', 'classe', 'groupe', 'etudiant', 'maquette'],
      }),
      AnneeAcademique: {
        type: 'object',
        properties: {
          id: uuid('Identifiant public.'),
          code: texte('Libellé de l\'année dans A, par exemple `2026-2027`.'),
          libelle: texte('Libellé affichable.'),
          actif: ACTIF,
          etats_par_campus: {
            type: 'array',
            description: "État de l'année sur chaque campus.",
            items: {
              type: 'object',
              properties: {
                campus_id: uuid('Campus.'),
                etat: texte('`en_cours` ou `terminee`.', { enum: ['en_cours', 'terminee'] }),
                ouverte_le: texteNul("Date d'ouverture sur ce campus (ISO 8601).", { format: 'date-time' }),
                fermee_le: texteNul('Date de fermeture sur ce campus (ISO 8601).', { format: 'date-time' }),
              },
            },
          },
          modifie_le: MODIFIE_LE,
        },
      },
      Semestre: {
        type: 'object',
        properties: {
          id: uuid('Identifiant public.'),
          code: texte('Code `S1`, `S2`… déduit du libellé (libellé brut s\'il ne contient aucun chiffre).'),
          libelle: texte('Libellé dans A.'),
          code_semestre: texte('Identique à `code`.'),
          periodes: { type: 'array', items: {}, description: 'Toujours vide : A ne connaît pas les dates des semestres.' },
          actif: ACTIF,
          modifie_le: MODIFIE_LE,
        },
      },
      Campus: {
        type: 'object',
        properties: {
          id: uuid('Identifiant public.'),
          code: texteNul('Toujours `null` : A n\'a pas de code de campus.'),
          libelle: texte('Nom du site dans A.'),
          ville: texteNul('Adresse du site dans A.'),
          campus_parent_id: uuidNul('Toujours `null`.'),
          actif: ACTIF,
          modifie_le: MODIFIE_LE,
        },
      },
      Ecole: {
        type: 'object',
        properties: {
          id: uuid('Identifiant public.'),
          code: texteNul('Code de l\'école.'),
          libelle: texte('Nom.'),
          actif: { type: 'boolean', description: 'Vrai si le statut de l\'école est `actif` dans A.' },
          modifie_le: MODIFIE_LE,
        },
      },
      Departement: {
        type: 'object',
        properties: {
          id: uuid('Identifiant public.'),
          code: texteNul('Sigle.'),
          libelle: texte('Nom.'),
          ecole_id: uuidNul('École de rattachement.'),
          actif: ACTIF,
          modifie_le: MODIFIE_LE,
        },
      },
      Filiere: {
        type: 'object',
        properties: {
          id: uuid('Identifiant public.'),
          code: texteNul('Sigle.'),
          libelle: texte('Nom.'),
          departement_id: uuidNul('Département.'),
          filiere_mere_id: uuidNul('Filière mère éventuelle.'),
          univers: texteNul('Déduit du type de filière de A ; `null` si inconnu.', { enum: ['universite', 'grande_ecole', null] }),
          type_formation: texteNul('Déduit du type de filière de A ; `null` si inconnu.', { enum: ['initiale', 'continue', null] }),
          actif: ACTIF,
          modifie_le: MODIFIE_LE,
        },
      },
      Niveau: {
        type: 'object',
        properties: {
          id: uuid('Identifiant public.'),
          code: texteNul('Toujours `null` : utiliser `code_niveau`.'),
          libelle: texte('Libellé libre dans A (« LICENCE 1 », « LICENCE 2 PRO »…).'),
          filiere_id: uuidNul('Filière.'),
          annee_id: uuidNul('Année académique.'),
          campus_id: uuidNul('Campus.'),
          ordre: { type: 'integer', nullable: true, description: 'Ordre du niveau dans la filière.' },
          niveau_suivant_id: uuidNul('Niveau suivant.'),
          actif: ACTIF,
          modifie_le: MODIFIE_LE,
          code_niveau: texteNul('Code normalisé calculé à partir du libellé (`L1`…`L3`, `L1_PRO`…, `M1`, `M2`, `M1_PRO`…, `BTS1`, `BTS2`) ; `null` si le libellé n\'est pas reconnu.', { example: 'L2_PRO' }),
        },
      },
      Classe: {
        type: 'object',
        properties: {
          id: uuid('Identifiant public.'),
          code: texteNul('Toujours `null`.'),
          libelle: texte('Nom.'),
          niveau_id: uuidNul('Niveau.'),
          filiere_id: uuidNul('Filière.'),
          annee_id: uuidNul('Année académique.'),
          actif: ACTIF,
          modifie_le: MODIFIE_LE,
        },
      },
      Groupe: {
        type: 'object',
        properties: {
          id: uuid('Identifiant public.'),
          code: texteNul('Toujours `null`.'),
          libelle: texte('Nom.'),
          classe_id: uuidNul('Classe.'),
          niveau_id: uuidNul('Niveau de la classe.'),
          capacite_max: { type: 'integer', nullable: true, description: 'Capacité maximale.' },
          principal: { type: 'boolean', nullable: true, description: 'Groupe principal de la classe.' },
          actif: ACTIF,
          modifie_le: MODIFIE_LE,
        },
      },
      Etudiant: {
        type: 'object',
        description: 'Données minimisées : ni contact, ni date de naissance, ni donnée financière.',
        properties: {
          id: uuid('Identifiant public.'),
          matricule_iipea: texte('Matricule IIPEA, clé de rapprochement.'),
          nom: texte('Nom.'),
          prenoms: texteNul('Prénoms.'),
          statut_inscription: texte("Statut d'inscription normalisé (`inscrit`, `en_attente`, ou statut de A en minuscules avec `_`)."),
          actif: ACTIF,
          modifie_le: MODIFIE_LE,
        },
      },
      ContactEtudiant: {
        type: 'object',
        description: 'Contacts de l\'étudiant lui-même : jamais ceux des parents, ni mot de passe, pièce d\'identité ou paiement.',
        properties: {
          id: uuid('Identifiant public (le même que dans `/etudiants`).'),
          matricule_iipea: texte('Matricule IIPEA, clé de rapprochement.'),
          email: texteNul('E-mail institutionnel, sinon personnel ; `null` si aucun.', { format: 'email' }),
          telephone: texteNul('Téléphone de l\'étudiant (`telephone`, sinon `contact_etudiant`) ; `null` si aucun.'),
          modifie_le: MODIFIE_LE,
        },
      },
      Appartenance: {
        type: 'object',
        properties: {
          id: uuid('Identifiant public.'),
          etudiant_id: uuid('Étudiant.'),
          groupe_id: uuid('Groupe.'),
          date_debut: texte('Début (`AAAA-MM-JJ`).', { format: 'date' }),
          date_fin: texteNul('Fin (`AAAA-MM-JJ`) ; `null` : en cours.', { format: 'date' }),
          actif: ACTIF,
          modifie_le: MODIFIE_LE,
        },
      },
      Module: {
        type: 'object',
        description: 'Matière (ECUE) de A. Les taux horaires ne sont jamais transmis.',
        properties: {
          id: uuid('Identifiant public : `module_id` des événements.'),
          code: texteNul('Code ECUE.'),
          libelle: texte('Nom.'),
          coefficient: { type: 'number', nullable: true },
          credits: { type: 'number', nullable: true },
          volume_cm_heures: { type: 'number', description: 'Volume CM (0 si non renseigné).' },
          volume_td_heures: { type: 'number', description: 'Volume TD (0 si non renseigné).' },
          volume_tp_heures: { type: 'number', description: 'Toujours 0 : A ne gère pas les TP.' },
          mode_evaluation: texteNul('Mode d\'évaluation de la matière dans A.', {
            enum: ['note_1_note_2_partiel', 'note_1_partiel', 'note_2_partiel', 'partiel_only', 'note_1_note_2', 'note_1_only', 'note_2_only', null],
          }),
        },
      },
      UE: {
        type: 'object',
        properties: {
          id: uuid('Identifiant public.'),
          code: texteNul('Code UE.'),
          libelle: texteNul('Libellé.'),
          semestre: texteNul('Semestre (`S1`, `S2`…).'),
          modules: { type: 'array', items: ref('Module') },
        },
      },
      Maquette: {
        type: 'object',
        properties: {
          id: uuid('Identifiant public.'),
          code: texteNul('Toujours `null`.'),
          libelle: texte('Libellé construit : « Maquette <filière> <niveau> <année> ».'),
          version: { type: 'integer', description: 'Augmente à chaque modification de la maquette, de ses UE ou de ses matières.' },
          filiere_id: uuidNul('Filière.'),
          niveau_id: uuidNul('Niveau.'),
          annee_id: uuidNul('Année académique.'),
          parcours: texteNul('Parcours éventuel.'),
          ues: { type: 'array', items: ref('UE') },
          actif: ACTIF,
          modifie_le: MODIFIE_LE,
        },
      },
      Suppression: {
        type: 'object',
        properties: {
          ressource: ref('NomRessource'),
          id: uuid("Identifiant public de l'objet supprimé."),
          supprime_le: dateHeure('Date de suppression dans A.'),
        },
      },
      Effectif: {
        type: 'object',
        required: ['groupe_id', 'effectif', 'calcule_le', 'regle'],
        properties: {
          groupe_id: uuid('Groupe.'),
          effectif: { type: 'integer', minimum: 0 },
          calcule_le: dateHeure('Instant du calcul.'),
          regle: texte('Règle de calcul appliquée.'),
        },
      },
      Presences: {
        type: 'object',
        required: ['source_disponible', 'elements', 'genere_le'],
        properties: {
          source_disponible: { type: 'boolean', description: "Faux tant que l'application d'assiduité n'est pas déployée." },
          elements: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                etudiant_id: uuid('Étudiant.'),
                matricule_iipea: texte('Matricule IIPEA.'),
                groupe_id: uuid('Groupe des appels.'),
                du: texte('Début de période.', { format: 'date' }),
                au: texte('Fin de période.', { format: 'date' }),
                cours_appeles: { type: 'integer' },
                presences: { type: 'integer' },
                absences_justifiees: { type: 'integer' },
                absences_injustifiees: { type: 'integer' },
                retards: { type: 'integer', nullable: true, description: 'Toujours `null` : non suivis par la source.' },
                taux_presence: { type: 'number', nullable: true, description: 'Pourcentage à une décimale ; `null` si aucun cours appelé.' },
                calcule_le: dateHeure('Instant du calcul.'),
              },
            },
          },
          regle: texte('Règle de calcul (absente si la source est indisponible).'),
          genere_le: dateHeure('Heure de génération.'),
        },
      },
      Acteur: {
        type: 'object',
        required: ['reference', 'nom_affiche'],
        properties: {
          reference: uuid("Référence publique de la personne dans B."),
          nom_affiche: texte('Nom affiché (255 caractères au plus).', { maxLength: 255 }),
        },
      },
      EnveloppeEvenement: {
        type: 'object',
        description: 'Enveloppe commune des événements intégrés par A (contrôlée avant tout enregistrement).',
        required: ['identifiant', 'type', 'version', 'horodatage', 'auteur', 'donnees'],
        properties: {
          identifiant: uuid("Identifiant de l'événement dans B."),
          type: texte("Type d'événement, cohérent avec la route."),
          version: { type: 'integer', minimum: 1, description: "Version de l'objet publié." },
          horodatage: dateHeure('Date-heure de publication dans B.'),
          auteur: ref('Acteur'),
          validateur: ref('Acteur'),
          donnees: { type: 'object' },
        },
      },
      EvenementAffectationPubliee: {
        allOf: [ref('EnveloppeEvenement'), {
          type: 'object',
          required: ['validateur', 'donnees'],
          properties: {
            type: texte('Type.', { enum: ['affectation_publiee'] }),
            donnees: {
              type: 'object',
              required: ['affectation_reference', 'enseignant', 'module_id', 'groupe_id', 'annee_id', 'semestre', 'active'],
              properties: {
                affectation_reference: uuid("Référence stable de l'affectation dans B."),
                enseignant: ref('Acteur'),
                module_id: texte('UUID public du module (matière) de A, lu dans `/maquettes`.', { maxLength: 64 }),
                groupe_id: texte('UUID public du groupe de A.', { maxLength: 64 }),
                annee_id: texte("UUID public de l'année académique de A.", { maxLength: 64 }),
                semestre: texte('Semestre.', { enum: ['S1', 'S2'] }),
                active: { type: 'boolean', description: '`false` : retrait de l\'affectation.' },
              },
            },
          },
        }],
      },
      LigneNote: {
        type: 'object',
        description: 'Une note chiffrée (`valeur`, `motif_absence: null`) **ou** un motif d\'absence (`valeur: null`).',
        required: ['matricule_iipea', 'etudiant_id', 'valeur', 'motif_absence'],
        properties: {
          matricule_iipea: texte('Matricule IIPEA (doit correspondre à `etudiant_id`).', { maxLength: 64 }),
          etudiant_id: texte("UUID public de l'étudiant de A.", { maxLength: 64 }),
          valeur: { type: 'number', minimum: 0, nullable: true, description: 'Note sur `bareme`.' },
          motif_absence: texteNul('Motif quand il n\'y a pas de note : jamais converti en 0.', { enum: ['ABS', 'ABJ', 'DISP', 'NR', null] }),
        },
      },
      EvenementNotesValidees: {
        allOf: [ref('EnveloppeEvenement'), {
          type: 'object',
          required: ['validateur', 'donnees'],
          properties: {
            type: texte('Type.', { enum: ['notes_validees'] }),
            donnees: {
              type: 'object',
              required: ['lot', 'evaluation', 'enseignant_reference', 'valide_le', 'lignes'],
              properties: {
                lot: {
                  type: 'object',
                  required: ['reference', 'version', 'version_remplacee'],
                  properties: {
                    reference: uuid('Référence stable du lot dans B.'),
                    version: { type: 'integer', minimum: 1, description: "Égale à la `version` de l'enveloppe." },
                    version_remplacee: { type: 'integer', minimum: 1, nullable: true },
                  },
                },
                evaluation: {
                  type: 'object',
                  required: ['module_id', 'groupe_id', 'annee_id', 'semestre', 'composante', 'bareme'],
                  properties: {
                    module_id: texte('UUID public du module de A.', { maxLength: 64 }),
                    groupe_id: texte('UUID public du groupe de A.', { maxLength: 64 }),
                    annee_id: texte("UUID public de l'année de A.", { maxLength: 64 }),
                    semestre: texte('Semestre de l\'affectation.', { enum: ['S1', 'S2'] }),
                    session_id: texteNul('Session éventuelle.', { maxLength: 64 }),
                    composante: texte('Composante de la matière concernée par le lot.', { enum: ['note1', 'note2', 'partiel'] }),
                    bareme: { type: 'number', exclusiveMinimum: true, minimum: 0, description: 'Barème (> 0) ; A ramène les notes sur 20.' },
                  },
                },
                enseignant_reference: uuid("Référence de l'enseignant dans B (celui de l'affectation)."),
                valide_le: dateHeure('Date-heure du visa.'),
                lignes: { type: 'array', minItems: 1, description: 'Un étudiant au plus une fois.', items: ref('LigneNote') },
              },
            },
          },
        }],
      },
      EvenementNonIntegre: {
        type: 'object',
        description: 'Événement enregistré tel quel. A contrôle seulement `type` ; le reste suit le contrat de B.',
        required: ['type'],
        properties: { type: texte('Type attendu par la route.') },
        additionalProperties: true,
      },
      Rejet: {
        type: 'object',
        properties: {
          ligne: texte('Matricule IIPEA (refus d\'une ligne) ou référence du lot / de l\'affectation (refus global).'),
          code: texte('Code de refus.', {
            enum: ['VERSION_OBSOLETE', 'MODULE_INCONNU', 'GROUPE_INCONNU', 'AFFECTATION_INCONNUE', 'MATRICULE_INCONNU',
              'ETUDIANT_HORS_GROUPE', 'VALEUR_HORS_BAREME', 'NOTE_VERROUILLEE', 'AUTRE'],
          }),
          message: texte('Explication lisible.'),
        },
      },
      Accuse: {
        type: 'object',
        required: ['id_reception', 'cle_idempotence', 'statut', 'recu_le', 'traite_le', 'rejets'],
        properties: {
          id_reception: uuid('Identifiant de réception attribué par A.'),
          cle_idempotence: texte('Clé `Idempotency-Key` reçue.'),
          statut: texte('`recu` : enregistré, pas encore intégré ; `integre` ; `rejete` ; `rejete_partiellement`.', {
            enum: ['recu', 'integre', 'rejete', 'rejete_partiellement'],
          }),
          recu_le: dateHeure('Réception.'),
          traite_le: { ...dateHeure('Traitement ; `null` tant que le statut est `recu`.'), nullable: true },
          rejets: { type: 'array', items: ref('Rejet') },
        },
      },
    },
  },
};

// operationId des lectures paginées, dérivé du chemin : lire_annees_academiques, lire_niveaux…
for (const [chemin, operations] of Object.entries(spec.paths)) {
  for (const operation of Object.values(operations)) {
    if (!operation.operationId) operation.operationId = `lire_${chemin.slice(1).replace(/-/g, '_')}`;
  }
}

module.exports = { spec, VERSION_CONTRAT };

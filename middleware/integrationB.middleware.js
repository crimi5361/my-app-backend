// ============================================================================
//  Authentification machine des clients de l'API d'intégration (/api/integration/v1)
//  (contrat A ↔ B v0.2, décision T1 ; étape 2 du document « API que Boga doit intégrer »)
//
//  Chaque client (Application B, e-learning…) signe lui-même un JWT RS256 de 5 minutes avec sa
//  clé privée ; A le vérifie avec la clé publique du client, rangée dans sa configuration. A ne
//  stocke aucun secret ; retirer une clé révoque l'accès. Ces routes ne renseignent jamais
//  req.user : un client n'est pas un utilisateur.
//
//  Configuration (.env.local / .env.production) :
//    CLIENTS_INTEGRATION = chemin d'un fichier JSON, un objet par émetteur (`iss` du jeton) :
//      { "iipea-application-b": { "scopes": ["referentiel:read", …], "cles": { "<kid>": "<PEM>" } },
//        "iipea-elearning":     { "scopes": ["referentiel:read", "etudiants:read", "etudiants:contact"],
//                                 "cles": { "<kid>": "<PEM>" } } }
//      Les scopes ACCORDÉS sont vérifiés en plus de ceux demandés dans le jeton : un scope
//      demandé mais non accordé est ignoré.
//    Compatibilité (Application B seule, comme avant) : CLES_PUBLIQUES_APPLICATION_B = chemin
//      d'un fichier JSON { "<kid>": "<PEM>" } ou CLE_PUBLIQUE_APPLICATION_B (PEM seul, kid libre).
//      B reçoit alors les scopes de son contrat (jamais `etudiants:contact`). Ignorées si
//      CLIENTS_INTEGRATION décrit déjà `iipea-application-b`.
//  Une configuration invalide n'ouvre rien : toutes les routes répondent 503.
// ============================================================================

const crypto = require('crypto');
const fs = require('fs');
const jwt = require('jsonwebtoken');
const pool = require('../config/db.config');

const EMETTEUR = 'iipea-application-b';
const EMETTEUR_ELEARNING = 'iipea-elearning';
const AUDIENCE = 'iipea-application-a-integration';

/** Catalogue des scopes de l'API (tests/integration_b/jeton_local.test.js vérifie l'alignement). */
const SCOPES_LECTURE = ['referentiel:read', 'etudiants:read', 'assiduite:read'];
const SCOPES_EVENEMENTS = ['affectations:write', 'edt:write', 'notes:write', 'supports:write',
  'enseignants:write', 'evaluations:write', 'servicefait:write'];
const SCOPE_CONTACTS = 'etudiants:contact';
const SCOPES_CONNUS = new Set([...SCOPES_LECTURE, ...SCOPES_EVENEMENTS, SCOPE_CONTACTS]);
/** Scopes de B quand il est configuré par les anciennes variables : ceux du contrat A ↔ B. */
const SCOPES_APPLICATION_B = [...SCOPES_LECTURE, ...SCOPES_EVENEMENTS];

const JTI_LONGUEUR_MAX = 100;  // colonne integration_b_jeton_vu.jti
/** Durée de vie maximale d'un jeton (contrats A ↔ B et e-learning : 5 minutes, usage unique). */
const DUREE_VIE_MAX_S = 300;
/** Écart d'horloge toléré sur `iat` (jeton émis « dans le futur »). */
const ECART_HORLOGE_S = 60;

function probleme(res, statut, code, titre, reessayable = false) {
  return res
    .status(statut)
    .type('application/problem+json')
    .send(JSON.stringify({ title: titre, status: statut, code, reessayable }));
}

class ErreurConfiguration extends Error {}

function clePublique(emetteur, kid, pem) {
  if (typeof pem !== 'string' || !pem.trim()) {
    throw new ErreurConfiguration(`${emetteur} / ${kid} : clé vide.`);
  }
  const texte = pem.replace(/\\n/g, '\n');
  if (/PRIVATE KEY/.test(texte)) {
    throw new ErreurConfiguration(`${emetteur} / ${kid} : clé PRIVÉE fournie, seule la clé publique est attendue.`);
  }
  try {
    const cle = crypto.createPublicKey(texte);
    if (cle.asymmetricKeyType !== 'rsa') throw new Error('type');
  } catch (erreur) {
    throw new ErreurConfiguration(`${emetteur} / ${kid} : clé publique RSA illisible.`);
  }
  return texte;
}

/** Vérifie et normalise la déclaration d'un client. */
function normaliserClient(emetteur, declaration) {
  if (!/^[a-z0-9][a-z0-9.-]{2,99}$/.test(emetteur)) {
    throw new ErreurConfiguration(`émetteur « ${emetteur} » invalide.`);
  }
  if (!declaration || typeof declaration !== 'object') {
    throw new ErreurConfiguration(`${emetteur} : déclaration absente.`);
  }
  const { scopes, cles } = declaration;
  if (!Array.isArray(scopes) || !scopes.length) {
    throw new ErreurConfiguration(`${emetteur} : « scopes » doit être une liste non vide.`);
  }
  for (const scope of scopes) {
    if (!SCOPES_CONNUS.has(scope)) throw new ErreurConfiguration(`${emetteur} : scope inconnu « ${scope} ».`);
  }
  if (emetteur === EMETTEUR && scopes.includes(SCOPE_CONTACTS)) {
    // Contrat A ↔ B : minimisation, aucun contact d'étudiant pour B.
    throw new ErreurConfiguration(`${emetteur} : le scope ${SCOPE_CONTACTS} est exclu par le contrat A ↔ B.`);
  }
  if (!cles || typeof cles !== 'object' || Array.isArray(cles) || !Object.keys(cles).length) {
    throw new ErreurConfiguration(`${emetteur} : « cles » doit associer au moins un kid à une clé publique.`);
  }
  const verifiees = {};
  for (const [kid, pem] of Object.entries(cles)) {
    if (!kid || kid === '*') throw new ErreurConfiguration(`${emetteur} : kid « ${kid} » invalide.`);
    verifiees[kid] = clePublique(emetteur, kid, pem);
  }
  return { scopes: new Set(scopes), cles: verifiees };
}

function lireJson(fichier, variable) {
  try {
    return JSON.parse(fs.readFileSync(fichier, 'utf8'));
  } catch (erreur) {
    throw new ErreurConfiguration(`${variable} illisible (${erreur.code || 'JSON invalide'}).`);
  }
}

/** Lit la configuration des clients ; lève ErreurConfiguration si elle est invalide. */
function chargerClients(env = process.env) {
  const clients = Object.create(null);
  if (env.CLIENTS_INTEGRATION) {
    const brut = lireJson(env.CLIENTS_INTEGRATION, 'CLIENTS_INTEGRATION');
    if (!brut || typeof brut !== 'object' || Array.isArray(brut)) {
      throw new ErreurConfiguration('CLIENTS_INTEGRATION : objet JSON attendu.');
    }
    for (const [emetteur, declaration] of Object.entries(brut)) {
      clients[emetteur] = normaliserClient(emetteur, declaration);
    }
  }
  const anciennes = env.CLES_PUBLIQUES_APPLICATION_B || env.CLE_PUBLIQUE_APPLICATION_B;
  if (anciennes && clients[EMETTEUR]) {
    console.warn('[integration] CLES_PUBLIQUES_APPLICATION_B / CLE_PUBLIQUE_APPLICATION_B ignorées : '
      + `${EMETTEUR} est décrit dans CLIENTS_INTEGRATION.`);
  } else if (anciennes) {
    const cles = {};
    if (env.CLES_PUBLIQUES_APPLICATION_B) {
      const brut = lireJson(env.CLES_PUBLIQUES_APPLICATION_B, 'CLES_PUBLIQUES_APPLICATION_B');
      for (const [kid, pem] of Object.entries(brut || {})) cles[kid] = clePublique(EMETTEUR, kid, pem);
    }
    if (env.CLE_PUBLIQUE_APPLICATION_B) {
      cles['*'] = clePublique(EMETTEUR, '*', env.CLE_PUBLIQUE_APPLICATION_B);
    }
    clients[EMETTEUR] = { scopes: new Set(SCOPES_APPLICATION_B), cles };
  }
  return clients;
}

let clientsEnCache = null;

/** Clients configurés (lus une fois ; une erreur de configuration est aussi mémorisée). */
function clientsConfigures() {
  if (!clientsEnCache) {
    try {
      clientsEnCache = { clients: chargerClients() };
    } catch (erreur) {
      if (!(erreur instanceof ErreurConfiguration)) throw erreur;
      console.error('[integration] configuration des clients invalide :', erreur.message);
      clientsEnCache = { erreur };
    }
  }
  if (clientsEnCache.erreur) throw clientsEnCache.erreur;
  return clientsEnCache.clients;
}

/** Pour les tests : force la relecture de la configuration. */
function oublierCles() {
  clientsEnCache = null;
}

/** Enregistre la clé d'anti-rejeu ; faux si elle a déjà servi. Purge au passage les jetons expirés. */
async function premierUsage(cle, expireLe) {
  await pool.query('DELETE FROM integration_b_jeton_vu WHERE expire_le < now()');
  const resultat = await pool.query(
    'INSERT INTO integration_b_jeton_vu (jti, expire_le) VALUES ($1, $2) ON CONFLICT DO NOTHING',
    [cle, expireLe]
  );
  return resultat.rowCount === 1;
}

/**
 * Middleware : `authentifierClient('referentiel:read')`. Sans scope requis (santé), le jeton doit
 * seulement être valide. `emetteurs` réserve la route à certains clients (événements de B).
 */
function authentifierClient(scopeRequis = '', { emetteurs = null } = {}) {
  return async (req, res, next) => {
    const entete = req.headers.authorization || '';
    if (!entete.startsWith('Bearer ')) return probleme(res, 401, 'JETON_ABSENT', 'Jeton absent');
    const jeton = entete.slice('Bearer '.length);

    const decode = jwt.decode(jeton, { complete: true });
    const kid = decode && decode.header && decode.header.kid;
    if (!kid) return probleme(res, 401, 'JETON_INVALIDE', 'Identifiant de clé (kid) absent');

    let clients;
    try {
      clients = clientsConfigures();
    } catch (erreur) {
      return probleme(res, 503, 'INDISPONIBLE', 'Service momentanément indisponible', true);
    }
    const emetteur = decode.payload && typeof decode.payload.iss === 'string' ? decode.payload.iss : '';
    const client = clients[emetteur];
    if (!client) return probleme(res, 401, 'JETON_INVALIDE', 'Émetteur inconnu');
    const cle = client.cles[kid] || client.cles['*'];
    if (!cle) return probleme(res, 401, 'JETON_INVALIDE', 'Clé inconnue');

    let charge;
    try {
      charge = jwt.verify(jeton, cle, {
        algorithms: ['RS256'],
        issuer: emetteur,
        audience: AUDIENCE,
      });
    } catch (erreur) {
      return probleme(res, 401, 'JETON_INVALIDE', 'Jeton invalide');
    }
    if (!charge.jti || typeof charge.jti !== 'string' || !charge.exp || !charge.iat) {
      return probleme(res, 401, 'JETON_INVALIDE', 'Revendications obligatoires absentes');
    }
    // Jeton court : au plus 5 minutes entre iat et exp, iat pas dans le futur.
    if (typeof charge.iat !== 'number' || charge.exp - charge.iat > DUREE_VIE_MAX_S
        || charge.iat > Math.floor(Date.now() / 1000) + ECART_HORLOGE_S) {
      return probleme(res, 401, 'JETON_INVALIDE', 'Jeton trop long (plus de 5 minutes) ou émis dans le futur');
    }
    // Anti-rejeu par émetteur ; les jti de B restent enregistrés tels quels (comme avant).
    const cleRejeu = emetteur === EMETTEUR ? charge.jti : `${emetteur}|${charge.jti}`;
    if (cleRejeu.length > JTI_LONGUEUR_MAX) {
      return probleme(res, 401, 'JETON_INVALIDE', 'jti trop long');
    }
    try {
      if (!(await premierUsage(cleRejeu, new Date(charge.exp * 1000)))) {
        return probleme(res, 401, 'JETON_REJOUE', 'Jeton déjà utilisé');
      }
    } catch (erreur) {
      return next(erreur);
    }
    if (emetteurs && !emetteurs.includes(emetteur)) {
      return probleme(res, 403, 'CLIENT_NON_AUTORISE', "Route réservée à d'autres clients");
    }
    // Scopes effectifs : demandés dans le jeton ET accordés au client.
    const scopes = String(charge.scope || '').split(' ').filter((s) => s && client.scopes.has(s));
    if (scopeRequis && !scopes.includes(scopeRequis)) {
      return probleme(res, 403, 'SCOPE_INSUFFISANT', 'Scope insuffisant');
    }
    req.client = { emetteur, kid, scopes };
    if (emetteur === EMETTEUR) req.applicationB = { kid, scopes };  // compatibilité
    return next();
  };
}

module.exports = {
  authentifierClient,
  authentifierApplicationB: authentifierClient,  // ancien nom, conservé
  chargerClients,
  ErreurConfiguration,
  oublierCles,
  probleme,
  EMETTEUR,
  EMETTEUR_ELEARNING,
  AUDIENCE,
  SCOPES_LECTURE,
  SCOPES_EVENEMENTS,
  SCOPE_CONTACTS,
  SCOPES_APPLICATION_B,
  DUREE_VIE_MAX_S,
};

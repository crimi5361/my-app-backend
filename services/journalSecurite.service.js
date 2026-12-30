// Journalisation de sécurité des vérifications PUBLIQUES de documents — Lot 1.
//
// OBJECTIF : permettre d'identifier les adresses IP qui effectuent un volume
// anormal de vérifications, sans jamais consigner de donnée personnelle d'étudiant.
//
// ─────────────────────────────────────────────────────────────────────────────
// CE QUI N'EST JAMAIS JOURNALISÉ — règle absolue
// ─────────────────────────────────────────────────────────────────────────────
// Aucun `id`, `code_unique`, `matricule` ni `token`. Aucune URL, aucune chaîne de
// requête, aucun paramètre de route. Aucun corps de réponse, aucun extrait de
// réponse. Aucun champ d'erreur PostgreSQL susceptible de contenir des valeurs
// (`detail`, `where`, `hint`, `internalQuery`, `query`, `parameters`), aucune
// pile d'appel. La seule chaîne libre consignée est le User-Agent, fourni par le
// client lui-même et tronqué.
//
// Deux mécanismes garantissent cette règle plutôt qu'une simple discipline :
//   1. `emettre` n'accepte qu'un jeu de champs construit explicitement ici ;
//      rien n'est recopié depuis la requête.
//   2. `journaliserErreur` RETIRE activement du message d'erreur les valeurs des
//      paramètres sensibles de la requête en cours, avant écriture.
//
// ÉVOLUTION PAR RAPPORT À D-6 : l'arbitrage D-6 interdisait de journaliser l'IP.
// La consigne du 2026-11-03 la demande explicitement, afin de pouvoir repérer les
// abus. L'IP est donc consignée ici — c'est une donnée personnelle, d'où la
// politique de conservation bornée documentée dans le compte rendu. Tout le reste
// de D-6 (ni paramètres, ni URL, ni données personnelles) demeure appliqué.
//
// ─────────────────────────────────────────────────────────────────────────────
// FORMAT : une ligne par événement, préfixe `[SECU] ` suivi d'un objet JSON.
// ─────────────────────────────────────────────────────────────────────────────
// Le préfixe rend les lignes filtrables (`docker logs … | grep '^\[SECU\]'`) et
// le corps JSON les rend exploitables avec `jq`. La ligne est produite par
// `JSON.stringify`, ce qui échappe guillemets et retours à la ligne : un
// User-Agent forgé ne peut donc pas fabriquer une fausse ligne de journal.

// Adresses qui ne désignent PAS un client : elles appartiennent à l'infrastructure
// (conteneur, boucle locale, réseau interne). Les voir dans `req.ip` signifie qu'on
// regarde un saut de proxy et non un visiteur.
const ADRESSES_PRIVEES = [
  /^127\./,                       // boucle locale
  /^10\./,                        // RFC 1918
  /^192\.168\./,                  // RFC 1918
  /^172\.(1[6-9]|2\d|3[01])\./,   // RFC 1918
  /^169\.254\./,                  // lien-local
  /^::1$/,                        // boucle locale IPv6
  /^f[cd]/i,                      // fc00::/7 — unique local
  /^fe80:/i                       // lien-local IPv6
];

// CGNAT (RFC 6598, 100.64.0.0/10) : c'est une VRAIE adresse de client — celle que
// présente une sortie opérateur, typiquement mobile. Elle est donc utilisable pour
// le quota et la journalisation, mais partagée par de nombreux abonnés : un blocage
// la concernant touche potentiellement des utilisateurs innocents. D'où un drapeau
// `ip_partagee` distinct, et non un classement en « non fiable ».
const ADRESSES_CGNAT = [
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./,
  /^2001:2:0:/i                   // plage de test partagée, même traitement
];

// Noms de paramètres dont la VALEUR ne doit jamais atteindre un journal.
// `t` : jeton de vérification d'un document délivré (/api/verification-documents?t=).
const PARAMS_SENSIBLES = ['id', 'code_unique', 'matricule', 'token', 'etudiant_id', 't'];

function entier(nom, defaut, min, max) {
  const brut = process.env[nom];
  if (brut === undefined || brut === '') return defaut;
  const valeur = Number.parseInt(brut, 10);
  if (!Number.isInteger(valeur) || valeur < min || valeur > max) {
    // Une faute de frappe ne doit jamais désactiver silencieusement un quota.
    console.warn(`[SECU] ${new Date().toISOString()} config_ignoree variable=${nom} bornes=${min}..${max} defaut_applique=${defaut}`);
    return defaut;
  }
  return valeur;
}

const FENETRE_MIN = entier('VERIF_FENETRE_MIN', 15, 1, 1440);

// ─────────────────────────────────────────────────────────────────────────────
// CONFIGURATION CENTRALISÉE — source unique pour le quota ET la détection.
// ─────────────────────────────────────────────────────────────────────────────
// Toutes les valeurs sont surchargeables par variable d'environnement, donc
// ajustables sans modifier le code ni reconstruire l'image. Le limiteur dédié
// (middleware/verificationLimiter.middleware.js) lit QUOTA_MAX et FENETRE_MS ici,
// afin qu'il n'existe qu'un seul endroit à modifier.
//
//   VERIF_FENETRE_MIN    fenêtre d'observation, en minutes            (15)
//   VERIF_QUOTA_MAX      requêtes autorisées par IP et par route      (150)
//   VERIF_SEUIL_VOLUME   volume jugé anormal, avant blocage            (80)
//   VERIF_SEUIL_ECHECS   vérifications infructueuses (404) répétées    (20)
//   VERIF_SEUIL_4XX      série de réponses 400/404                     (40)
//   VERIF_MAX_CLES       bornage mémoire du compteur                 (5000)
//   VERIF_AGREGAT        'true' pour résumer aussi le trafic normal  (false)
//
// Les seuils de détection sont volontairement INFÉRIEURS au quota : ils alertent
// avant que l'utilisateur ne soit bloqué, ce qui laisse le temps d'observer.
const CONFIG = Object.freeze({
  FENETRE_MIN,
  FENETRE_MS: FENETRE_MIN * 60 * 1000,
  QUOTA_MAX: entier('VERIF_QUOTA_MAX', 150, 1, 100000),
  SEUIL_VOLUME: entier('VERIF_SEUIL_VOLUME', 80, 1, 100000),
  SEUIL_ECHECS: entier('VERIF_SEUIL_ECHECS', 20, 1, 100000),
  SEUIL_4XX: entier('VERIF_SEUIL_4XX', 40, 1, 100000),
  MAX_CLES: entier('VERIF_MAX_CLES', 5000, 100, 200000),
  AGREGAT: process.env.VERIF_AGREGAT === 'true',
  UA_MAX: 120
});

function emettre(champs) {
  console.warn('[SECU] ' + JSON.stringify({ ts: new Date().toISOString(), ...champs }));
}

// ─────────────────────────────────────────────────────────────────────────────
// Classification de l'adresse source
// ─────────────────────────────────────────────────────────────────────────────
// `req.ip` honore `app.set('trust proxy', 1)` (server.js), ce qui signifie :
// Express retient l'entrée la PLUS À DROITE de X-Forwarded-For, celle que nginx a
// lui-même ajoutée. Un client qui forge `X-Forwarded-For: 1.1.1.1` est donc ignoré
// (mesuré). Ce réglage est exact pour UN saut de proxy, et uniquement un.
//
// Cinq provenances, volontairement distinctes — « fiable / pas fiable » mélangeait
// des situations qui n'appellent pas la même lecture :
//
//   client_via_proxy   adresse publique transmise par le proxy de confiance.
//                      Identifie un client. Utilisable, non partagée.
//   cgnat_via_proxy    adresse CGNAT transmise par le proxy de confiance. C'est une
//                      vraie adresse de client (sortie opérateur, souvent mobile) :
//                      UTILISABLE pour le quota et la journalisation, mais PARTAGÉE
//                      par de nombreux abonnés. Un blocage touche des tiers.
//   privee             adresse d'infrastructure : on regarde un saut de proxy, pas
//                      un visiteur. Inutilisable comme identité de client — si nginx
//                      cesse de transmettre l'en-tête, TOUT le trafic retombe ici et
//                      le quota devient commun à tous. À voir dans le journal plutôt
//                      qu'à découvrir par une panne.
//   non_verifiable     adresse publique, mais AUCUN X-Forwarded-For : la requête n'est
//                      pas passée par le proxy de confiance. Soit le backend est joint
//                      directement (port exposé, cf. compte rendu), soit le proxy ne
//                      transmet plus l'en-tête. Utilisable faute de mieux, mais la
//                      provenance n'est pas attestée.
//   absente            `req.ip` indéfini : connexion rompue ou mauvaise configuration.
//
// LIMITE ASSUMÉE : aucune de ces provenances ne détecte l'ajout d'un saut PUBLIC en
// amont (un CDN devant nginx), car l'adresse vue resterait publique et porteuse d'un
// X-Forwarded-For. Ce cas se traite en ajustant `trust proxy`, et seulement sur preuve
// de la topologie réelle — voir le compte rendu, section « réserves réseau ».
const PROVENANCES = Object.freeze({
  CLIENT: 'client_via_proxy',
  CGNAT: 'cgnat_via_proxy',
  PRIVEE: 'privee',
  NON_VERIFIABLE: 'non_verifiable',
  ABSENTE: 'absente'
});

function ipSource(req) {
  const brute = req && req.ip;
  if (!brute) {
    return { ip: null, provenance: PROVENANCES.ABSENTE, utilisable: false, partagee: false };
  }
  const ip = String(brute).replace(/^::ffff:/, '');
  const viaProxy = Boolean(req.headers && req.headers['x-forwarded-for']);

  if (ADRESSES_PRIVEES.some(r => r.test(ip))) {
    // Partagée par construction : c'est l'adresse d'un intermédiaire.
    return { ip, provenance: PROVENANCES.PRIVEE, utilisable: false, partagee: true };
  }
  if (ADRESSES_CGNAT.some(r => r.test(ip))) {
    return {
      ip,
      provenance: viaProxy ? PROVENANCES.CGNAT : PROVENANCES.NON_VERIFIABLE,
      utilisable: true,
      partagee: true
    };
  }
  if (!viaProxy) {
    return { ip, provenance: PROVENANCES.NON_VERIFIABLE, utilisable: true, partagee: false };
  }
  return { ip, provenance: PROVENANCES.CLIENT, utilisable: true, partagee: false };
}

function userAgent(req) {
  const valeur = req && req.headers && req.headers['user-agent'];
  if (!valeur) return null;
  return String(valeur).slice(0, CONFIG.UA_MAX);
}

// ─────────────────────────────────────────────────────────────────────────────
// Compteurs par (adresse, route) sur la fenêtre courante
// ─────────────────────────────────────────────────────────────────────────────
// En mémoire du processus, comme le limiteur lui-même : un seul processus Node
// sert l'API (`node server.js`, aucun cluster, aucun pm2 — vérifié), donc un
// compteur local est cohérent avec le compteur du limiteur. Conséquence assumée :
// un redémarrage remet les compteurs à zéro.
//
// Bornage mémoire : une rotation d'adresses pourrait faire croître la table
// indéfiniment. Au-delà de MAX_CLES, aucune nouvelle clé n'est créée et
// l'événement `journal_sature` est émis — le compteur ne peut pas devenir un
// vecteur d'épuisement mémoire. Le balayage est paresseux (aucun `setInterval`,
// donc aucune minuterie qui maintiendrait le processus en vie).
const compteurs = new Map();
let observations = 0;
let derniereSaturation = 0;

function resumer(cle, compteur) {
  const [ip, route] = cle.split('|');
  emettre({
    evt: 'agregat', route, ip,
    fenetre_min: CONFIG.FENETRE_MIN,
    total: compteur.total, echecs: compteur.echecs, reponses_4xx: compteur.quatrecents
  });
}

function balayer(maintenant) {
  for (const [cle, compteur] of compteurs) {
    if (maintenant - compteur.debut >= CONFIG.FENETRE_MS) {
      if (CONFIG.AGREGAT) resumer(cle, compteur);
      compteurs.delete(cle);
    }
  }
}

function etat(cle, maintenant) {
  let compteur = compteurs.get(cle);
  if (compteur && maintenant - compteur.debut >= CONFIG.FENETRE_MS) {
    if (CONFIG.AGREGAT) resumer(cle, compteur);
    compteurs.delete(cle);
    compteur = undefined;
  }
  if (!compteur) {
    if (compteurs.size >= CONFIG.MAX_CLES) return null;
    compteur = { debut: maintenant, total: 0, echecs: 0, quatrecents: 0, emis: new Set() };
    compteurs.set(cle, compteur);
  }
  return compteur;
}

function uneFoisParFenetre(compteur, marque) {
  if (compteur.emis.has(marque)) return false;
  compteur.emis.add(marque);
  return true;
}

// Intergiciel d'observation. Posé AVANT le limiteur afin de voir aussi les 429 :
// `res.on('finish')` est appelé quel que soit l'intergiciel qui a conclu la réponse.
function creerObservateur(etiquetteRoute) {
  return (req, res, next) => {
    const depart = process.hrtime.bigint();
    res.on('finish', () => {
      try {
        const duree_ms = Math.round(Number(process.hrtime.bigint() - depart) / 1e6);
        const statut = res.statusCode;
        const source = ipSource(req);
        const maintenant = Date.now();

        if (++observations % 500 === 0) balayer(maintenant);

        const compteur = etat(`${source.ip}|${etiquetteRoute}`, maintenant);
        if (!compteur) {
          if (maintenant - derniereSaturation >= CONFIG.FENETRE_MS) {
            derniereSaturation = maintenant;
            emettre({ evt: 'journal_sature', route: etiquetteRoute, cles: compteurs.size });
          }
          return;
        }

        compteur.total++;
        if (statut === 404) compteur.echecs++;
        if (statut >= 400 && statut < 500) compteur.quatrecents++;

        const base = {
          route: etiquetteRoute,
          ip: source.ip,
          ip_provenance: source.provenance,
          ip_utilisable: source.utilisable,
          ip_partagee: source.partagee,
          statut,
          n_fenetre: compteur.total,
          fenetre_min: CONFIG.FENETRE_MIN,
          ua: userAgent(req),
          duree_ms
        };

        // Un dépassement de quota est journalisé à chaque occurrence : c'est
        // l'événement que l'on veut pouvoir compter. Les trois autres ne sont
        // émis qu'une fois par fenêtre, pour ne pas noyer le journal.
        if (statut === 429) {
          emettre({ evt: 'quota_depasse', ...base });
        }
        if (compteur.total >= CONFIG.SEUIL_VOLUME && uneFoisParFenetre(compteur, 'volume')) {
          emettre({ evt: 'volume_anormal', seuil: CONFIG.SEUIL_VOLUME, ...base });
        }
        if (compteur.echecs >= CONFIG.SEUIL_ECHECS && uneFoisParFenetre(compteur, 'echecs')) {
          emettre({ evt: 'echecs_repetes', seuil: CONFIG.SEUIL_ECHECS, n_echecs: compteur.echecs, ...base });
        }
        if (compteur.quatrecents >= CONFIG.SEUIL_4XX && uneFoisParFenetre(compteur, '4xx')) {
          emettre({ evt: 'serie_4xx', seuil: CONFIG.SEUIL_4XX, n_4xx: compteur.quatrecents, ...base });
        }
      } catch (erreur) {
        // L'observation ne doit jamais faire échouer une requête déjà servie.
        console.warn(`[SECU] ${new Date().toISOString()} observation_impossible route=${etiquetteRoute}`);
      }
    });
    next();
  };
}

// Retire d'un texte les valeurs sensibles de la requête en cours. On connaît ces
// valeurs : les retirer est donc une garantie, et non une heuristique.
function rediger(texte, valeurs) {
  let sortie = texte;
  for (const valeur of valeurs) sortie = sortie.split(valeur).join('[REDIGE]');
  return sortie;
}

// Remplace `console.error(..., error)` dans les handlers publics.
//
// Consigner l'objet d'erreur entier est une fuite : une erreur PostgreSQL porte
// `detail` et `where`, qui peuvent contenir des VALEURS de colonnes. Ici seuls
// `name`, `code` et `message` sont retenus, le message est tronqué, puis les
// valeurs des paramètres sensibles de la requête en sont retirées.
function journaliserErreur(etiquetteRoute, erreur, req) {
  const source = ipSource(req);
  const valeurs = [];
  for (const nom of PARAMS_SENSIBLES) {
    for (const bac of [req && req.query, req && req.params]) {
      const valeur = bac && bac[nom];
      if (typeof valeur === 'string' && valeur.length >= 3) valeurs.push(valeur);
    }
  }
  const message = rediger(String((erreur && erreur.message) || '').slice(0, 300), valeurs);
  emettre({
    evt: 'erreur_applicative',
    route: etiquetteRoute,
    ip: source.ip,
    ip_provenance: source.provenance,
    ip_partagee: source.partagee,
    err_nom: (erreur && erreur.name) || null,
    err_code: (erreur && erreur.code) || null,
    err_message: message
  });
}

// `_reinitialiser` n'existe que pour les tests : il rend les compteurs
// déterministes d'un scénario à l'autre. Aucun appel en production.
function _reinitialiser() {
  compteurs.clear();
  observations = 0;
  derniereSaturation = 0;
}

module.exports = {
  CONFIG,
  PARAMS_SENSIBLES,
  PROVENANCES,
  ipSource,
  creerObservateur,
  journaliserErreur,
  rediger,
  _reinitialiser
};

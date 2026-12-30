// Sessions de jury des attestations (migration 047).
//
// ─────────────────────────────────────────────────────────────────────────────
// PÉRIMÈTRE — mêmes axes que le reste du module (attestationData.service.js) :
//   - site  : celui du JETON, imposé à la création ; une session d'un autre site est
//             introuvable (404), jamais « interdite » (403) — on ne révèle pas qu'elle existe ;
//   - école : une session porte une école (une seule) ou NULL (toutes les écoles du site).
//     · agent restreint à l'école E : voit les sessions de E et celles du site entier, peut
//       UTILISER les deux, mais ne crée et ne gère (modifier, ouvrir, clôturer) que celles de E ;
//     · agent sans école : voit, utilise et gère toutes les sessions de son site.
// Décision de l'établissement (2026-12-09) : les jurys sont organisés PAR SITE (session sans
// école, cas par défaut), avec la possibilité de créer une session spécifique à une école.
//
// CYCLE DE VIE : BROUILLON → OUVERTE → CLOTUREE.
//   - BROUILLON : tout est modifiable (sauf le site) ; aucune génération possible ;
//   - OUVERTE   : génération possible ; année et école figées ; intitulé et date modifiables
//                 tant qu'aucun document n'est rattaché ; observations toujours modifiables ;
//   - CLOTUREE  : IMMUABLE. Plus aucune modification ni génération ni réimpression.
// Ces règles sont vérifiées ici pour répondre proprement, ET par le déclencheur
// `session_jury_garde` en base : aucun chemin de code ne peut les contourner.
// Chaque opération est journalisée dans `session_jury_evenement` (ajout seul).
// ─────────────────────────────────────────────────────────────────────────────

const db = require('../config/db.config');

const STATUTS = Object.freeze({ BROUILLON: 'BROUILLON', OUVERTE: 'OUVERTE', CLOTUREE: 'CLOTUREE' });
const INTITULE_MAX = 150;

// Valeurs qui ne sont pas des intitulés : une session nommée « À RENSEIGNER » ferait
// imprimer un marqueur d'attente sur un document officiel.
const MARQUEURS_ATTENTE = ['a renseigner', 'a definir', 'a completer', 'tbd', 'xxx'];
const estMarqueurAttente = (valeur) => {
  const n = String(valeur || '').normalize('NFD').replace(/[̀-ͯ]/g, '').trim().toLowerCase();
  return n === '' || MARQUEURS_ATTENTE.includes(n);
};

function erreur(statut, message, details) {
  const e = new Error(message);
  e.statusCode = statut;
  if (details) e.details = details;
  return e;
}

const entier = (v) => {
  if (v === undefined || v === null || v === '') return null;
  return /^\d{1,9}$/.test(String(v)) ? Number(v) : NaN;
};

// Traduit les refus du déclencheur en réponses métier (filet de sécurité : le service
// les anticipe normalement avant d'écrire).
function traduireErreurBase(e) {
  const m = String(e.message || '');
  if (/SESSION_JURY_IMMUABLE|SESSION_JURY_TRANSITION/.test(m)) {
    return erreur(409, 'Opération refusée : la session de jury ne peut plus être modifiée de cette façon.');
  }
  if (e.code === '23505') {
    return erreur(409, 'Une session portant cet intitulé existe déjà pour cette année, ce site et cette école.');
  }
  if (e.code === '23503') {
    return erreur(400, 'Référence invalide (année, école ou utilisateur inexistant).');
  }
  return e;
}

// `filtreEcole` : restriction facultative du COMPTAGE des documents (voir selectionBornee).
const selectionSql = (filtreEcole = '') => `
  SELECT s.id, s.intitule, s.annee_academique_id, a.annee AS annee_libelle,
         s.site_id, si.nom AS site_nom, s.ecole_id, ec.nom AS ecole_nom, ec.code AS ecole_code,
         to_char(s.date_session, 'YYYY-MM-DD') AS date_session, s.observations, s.statut,
         s.cree_par, uc.nom AS cree_par_nom, s.cree_le,
         s.modifie_par, s.modifie_le, s.ouverte_par, s.ouverte_le,
         s.cloturee_par, ucl.nom AS cloturee_par_nom, s.cloturee_le,
         (SELECT count(*)::int FROM document_delivre d WHERE d.session_jury_id = s.id${filtreEcole}) AS nombre_documents
  FROM session_jury s
  JOIN anneeacademique a ON a.id = s.annee_academique_id
  JOIN site si           ON si.id = s.site_id
  LEFT JOIN ecole ec     ON ec.id = s.ecole_id
  LEFT JOIN utilisateur uc  ON uc.id = s.cree_par
  LEFT JOIN utilisateur ucl ON ucl.id = s.cloturee_par
`;
// Comptage global (toutes écoles) : base des règles métier (champs figés, journal de clôture).
const SELECTION = selectionSql();
// Comptage AFFICHÉ, borné à l'école d'un agent restreint : il ne voit pas les documents des
// autres écoles d'une session de site. Agent global (ecoleScope null) : identique à SELECTION.
const selectionBornee = (params, ecoleScope) => {
  if (ecoleScope === null || ecoleScope === undefined) return SELECTION;
  params.push(ecoleScope);
  return selectionSql(` AND d.ecole_id = $${params.length}`);
};

// Visible = même site, et école compatible avec celle de l'agent.
const conditionVisible = (alias, p, params) => {
  params.push(p.siteId);
  let sql = `${alias}.site_id = $${params.length}`;
  if (p.ecoleScope !== null) {
    params.push(p.ecoleScope);
    sql += ` AND (${alias}.ecole_id IS NULL OR ${alias}.ecole_id = $${params.length})`;
  }
  return sql;
};

// Gérable (créer, modifier, ouvrir, clôturer) = visible, et pour un agent restreint à une
// école, uniquement les sessions de cette école — jamais celles du site entier.
const peutGerer = (session, p) => p.ecoleScope === null || session.ecole_id === p.ecoleScope;

async function listerSessions(perimetre, { anneeAcademiqueId = null, statut = null } = {}) {
  const params = [];
  let where = conditionVisible('s', perimetre, params);
  const annee = entier(anneeAcademiqueId);
  if (annee !== null) {
    if (Number.isNaN(annee)) throw erreur(400, 'anneeAcademiqueId invalide.');
    params.push(annee); where += ` AND s.annee_academique_id = $${params.length}`;
  }
  if (statut) {
    if (!STATUTS[statut]) throw erreur(400, `statut invalide : attendu ${Object.keys(STATUTS).join(', ')}.`);
    params.push(statut); where += ` AND s.statut = $${params.length}`;
  }
  const { rows } = await db.query(`${selectionBornee(params, perimetre.ecoleScope)} WHERE ${where}
    ORDER BY a.annee DESC, CASE s.statut WHEN 'OUVERTE' THEN 0 WHEN 'BROUILLON' THEN 1 ELSE 2 END, s.cree_le DESC`, params);
  return rows.map(r => ({ ...r, gerable: peutGerer(r, perimetre) }));
}

async function lireSession(executant, id, perimetre, { verrou = null, comptageBorne = false } = {}) {
  const n = entier(id);
  if (n === null || Number.isNaN(n)) return null;
  const params = [n];
  const where = `s.id = $1 AND ${conditionVisible('s', perimetre, params)}`;
  // Le verrou porte sur la ligne de session_jury seulement (OF s).
  const suffixe = verrou ? ` FOR ${verrou} OF s` : '';
  const selection = comptageBorne ? selectionBornee(params, perimetre.ecoleScope) : SELECTION;
  const { rows } = await executant.query(`${selection} WHERE ${where}${suffixe}`, params);
  return rows[0] || null;
}

async function obtenirSession(id, perimetre) {
  const session = await lireSession(db, id, perimetre, { comptageBorne: true });
  if (!session) throw erreur(404, 'Session de jury introuvable.');
  const { rows: evenements } = await db.query(`
    SELECT e.id, e.type_evenement, e.anciennes_valeurs, e.nouvelles_valeurs, e.motif, e.cree_le,
           e.utilisateur_id, u.nom AS utilisateur_nom
    FROM session_jury_evenement e LEFT JOIN utilisateur u ON u.id = e.utilisateur_id
    WHERE e.session_jury_id = $1 ORDER BY e.cree_le, e.id`, [session.id]);
  return { ...session, gerable: peutGerer(session, perimetre), evenements };
}

// Valide et normalise les champs saisissables. `partiel` : seuls les champs présents comptent.
async function validerChamps(corps, perimetre, { partiel }) {
  const champs = {};
  const erreurs = [];

  if (!partiel || corps.intitule !== undefined) {
    const intitule = String(corps.intitule ?? '').trim().replace(/\s+/g, ' ');
    if (estMarqueurAttente(intitule)) erreurs.push("intitulé obligatoire (un marqueur d'attente n'est pas un intitulé)");
    else if (intitule.length > INTITULE_MAX) erreurs.push(`intitulé trop long (${INTITULE_MAX} caractères au plus)`);
    else champs.intitule = intitule;
  }
  if (!partiel || corps.anneeAcademiqueId !== undefined) {
    const annee = entier(corps.anneeAcademiqueId);
    if (annee === null || Number.isNaN(annee)) erreurs.push('année académique obligatoire');
    else {
      const { rowCount } = await db.query('SELECT 1 FROM anneeacademique WHERE id = $1', [annee]);
      if (!rowCount) erreurs.push('année académique inexistante');
      else champs.annee_academique_id = annee;
    }
  }
  if (corps.dateSession !== undefined) {
    const d = corps.dateSession;
    if (d === null || d === '') champs.date_session = null;
    else if (!/^\d{4}-\d{2}-\d{2}$/.test(String(d)) || Number.isNaN(Date.parse(d))) erreurs.push('date de session invalide (AAAA-MM-JJ)');
    else champs.date_session = String(d);
  }
  if (corps.observations !== undefined) {
    const o = corps.observations === null ? null : String(corps.observations).trim();
    if (o && o.length > 2000) erreurs.push('observations trop longues (2000 caractères au plus)');
    else champs.observations = o || null;
  }
  if (!partiel || corps.ecoleId !== undefined) {
    const demandee = entier(corps.ecoleId);
    if (Number.isNaN(demandee)) erreurs.push('école invalide');
    else if (perimetre.ecoleScope !== null) {
      // Un agent restreint ne crée que pour son école : toute autre valeur, y compris
      // « toutes les écoles », sortirait de son périmètre.
      if (demandee !== null && demandee !== perimetre.ecoleScope) {
        throw erreur(403, 'École hors de votre périmètre.');
      }
      champs.ecole_id = perimetre.ecoleScope;
    } else if (demandee !== null) {
      const { rowCount } = await db.query("SELECT 1 FROM ecole WHERE id = $1 AND statut = 'actif'", [demandee]);
      if (!rowCount) erreurs.push('école inexistante ou inactive');
      else champs.ecole_id = demandee;
    } else {
      champs.ecole_id = null;
    }
  }
  if (erreurs.length) throw erreur(400, 'Session de jury invalide.', erreurs);
  return champs;
}

async function dansTransaction(fn) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const resultat = await fn(client);
    await client.query('COMMIT');
    return resultat;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw traduireErreurBase(e);
  } finally {
    client.release();
  }
}

const journaliser = (client, sessionId, type, utilisateurId, { anciennes = null, nouvelles = null, motif = null } = {}) =>
  client.query(`INSERT INTO session_jury_evenement
      (session_jury_id, type_evenement, anciennes_valeurs, nouvelles_valeurs, motif, utilisateur_id)
    VALUES ($1, $2, $3, $4, $5, $6)`,
  [sessionId, type, anciennes && JSON.stringify(anciennes), nouvelles && JSON.stringify(nouvelles), motif, utilisateurId]);

async function creerSession(perimetre, utilisateurId, corps) {
  const champs = await validerChamps(corps, perimetre, { partiel: false });
  const id = await dansTransaction(async (client) => {
    const { rows: [s] } = await client.query(`
      INSERT INTO session_jury (intitule, annee_academique_id, site_id, ecole_id, date_session, observations, cree_par)
      VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [champs.intitule, champs.annee_academique_id, perimetre.siteId, champs.ecole_id,
     champs.date_session ?? null, champs.observations ?? null, utilisateurId]);
    await journaliser(client, s.id, 'CREATION', utilisateurId, {
      nouvelles: { ...champs, site_id: perimetre.siteId, statut: STATUTS.BROUILLON }
    });
    return s.id;
  });
  return obtenirSession(id, perimetre);
}

// Charge la session à gérer, verrouillée, et applique les contrôles communs.
async function sessionAGerer(client, id, perimetre) {
  const s = await lireSession(client, id, perimetre, { verrou: 'UPDATE' });
  if (!s) throw erreur(404, 'Session de jury introuvable.');
  if (!peutGerer(s, perimetre)) {
    throw erreur(403, "Cette session couvre toutes les écoles du site : seul un agent sans restriction d'école peut la gérer.");
  }
  if (s.statut === STATUTS.CLOTUREE) {
    throw erreur(409, 'Session clôturée : elle est immuable et ne peut plus être modifiée.');
  }
  return s;
}

async function modifierSession(id, perimetre, utilisateurId, corps) {
  const champs = await validerChamps(corps, perimetre, { partiel: true });
  await dansTransaction(async (client) => {
    const s = await sessionAGerer(client, id, perimetre);
    const figes = [];
    if (s.statut === STATUTS.OUVERTE) figes.push('annee_academique_id', 'ecole_id');
    if (s.nombre_documents > 0) figes.push('intitule', 'date_session');

    const anciennes = {}; const nouvelles = {};
    for (const [cle, valeur] of Object.entries(champs)) {
      const avant = s[cle] ?? null;
      if (String(avant ?? '') === String(valeur ?? '')) continue;
      if (figes.includes(cle)) {
        throw erreur(409, s.nombre_documents > 0 && ['intitule', 'date_session'].includes(cle)
          ? `« ${cle} » est figé : ${s.nombre_documents} document(s) ont déjà été émis dans cette session.`
          : `« ${cle} » est figé depuis l'ouverture de la session.`);
      }
      anciennes[cle] = avant; nouvelles[cle] = valeur;
    }
    if (Object.keys(nouvelles).length === 0) return;

    const sets = Object.keys(nouvelles).map((c, i) => `${c} = $${i + 2}`);
    await client.query(
      `UPDATE session_jury SET ${sets.join(', ')}, modifie_par = $${sets.length + 2}, modifie_le = now() WHERE id = $1`,
      [s.id, ...Object.values(nouvelles), utilisateurId]);
    await journaliser(client, s.id, 'MODIFICATION', utilisateurId, { anciennes, nouvelles });
  });
  return obtenirSession(id, perimetre);
}

async function ouvrirSession(id, perimetre, utilisateurId) {
  await dansTransaction(async (client) => {
    const s = await sessionAGerer(client, id, perimetre);
    if (s.statut !== STATUTS.BROUILLON) throw erreur(409, `Session déjà ${s.statut === STATUTS.OUVERTE ? 'ouverte' : 'clôturée'}.`);
    await client.query(
      "UPDATE session_jury SET statut = 'OUVERTE', ouverte_par = $2, ouverte_le = now() WHERE id = $1",
      [s.id, utilisateurId]);
    await journaliser(client, s.id, 'OUVERTURE', utilisateurId, {
      anciennes: { statut: s.statut }, nouvelles: { statut: STATUTS.OUVERTE }
    });
  });
  return obtenirSession(id, perimetre);
}

// Clôture : irréversible. Exige une confirmation explicite, comme la génération.
async function cloturerSession(id, perimetre, utilisateurId, corps = {}) {
  if (corps.confirmation !== true && String(corps.confirmation) !== 'true') {
    throw erreur(400, 'Clôture non confirmée : elle est irréversible et exige confirmation=true.');
  }
  const motif = corps.motif ? String(corps.motif).trim().slice(0, 2000) : null;
  await dansTransaction(async (client) => {
    const s = await sessionAGerer(client, id, perimetre);
    if (s.statut !== STATUTS.OUVERTE) throw erreur(409, 'Seule une session ouverte peut être clôturée.');
    await client.query(
      "UPDATE session_jury SET statut = 'CLOTUREE', cloturee_par = $2, cloturee_le = now() WHERE id = $1",
      [s.id, utilisateurId]);
    await journaliser(client, s.id, 'CLOTURE', utilisateurId, {
      anciennes: { statut: s.statut },
      nouvelles: { statut: STATUTS.CLOTUREE, nombre_documents: s.nombre_documents },
      motif
    });
  });
  return obtenirSession(id, perimetre);
}

// Session utilisable pour une génération (ou un aperçu). `executant` est le client de la
// transaction de génération : la session y est verrouillée en partage, ce qui empêche une
// clôture concurrente de passer avant la fin de la génération.
//   - introuvable ou hors périmètre                 → 404 (indiscernables)
//   - autre année académique                         → 409
//   - école de la session ≠ école de la population  → 409
//   - statut : OUVERTE pour générer ; BROUILLON ou OUVERTE pour un aperçu.
async function sessionPourGeneration(executant, id, perimetre, { anneeAcademiqueId, ecoleId, apercu = false }) {
  const s = await lireSession(executant, id, perimetre, { verrou: apercu ? null : 'SHARE' });
  if (!s) {
    const e = erreur(404, 'Session de jury introuvable.');
    e.code = 'SESSION_INTROUVABLE';
    throw e;
  }
  if (Number(s.annee_academique_id) !== Number(anneeAcademiqueId)) {
    throw erreur(409, `La session « ${s.intitule} » concerne l'année ${s.annee_libelle}, pas l'année demandée.`);
  }
  if (ecoleId !== undefined && s.ecole_id !== null && Number(s.ecole_id) !== Number(ecoleId)) {
    throw erreur(409, `La session « ${s.intitule} » est réservée à l'école ${s.ecole_nom} : elle ne couvre pas cette filière.`);
  }
  if (s.statut === STATUTS.CLOTUREE) {
    throw erreur(409, `La session « ${s.intitule} » est clôturée : aucune génération n'y est plus possible.`);
  }
  if (s.statut === STATUTS.BROUILLON && !apercu) {
    throw erreur(409, `La session « ${s.intitule} » est encore en brouillon : ouvrez-la avant de générer.`);
  }
  return s;
}

module.exports = {
  STATUTS,
  estMarqueurAttente,
  listerSessions,
  obtenirSession,
  creerSession,
  modifierSession,
  ouvrirSession,
  cloturerSession,
  sessionPourGeneration,
  traduireErreurBase
};

// Registre des attestations délivrées (migration 047, tables document_delivre*).
//
// ─────────────────────────────────────────────────────────────────────────────
// PRINCIPES
// ─────────────────────────────────────────────────────────────────────────────
// - Un document délivré = une ligne de `document_delivre`, avec sa référence unique
//   (`numero_document`, celle imprimée), sa session de jury, son étudiant, son année, son
//   site et son école HISTORIQUES, son lot, son émetteur et un INSTANTANÉ de ce qui a été
//   imprimé (`contenu_instantane`) avec son empreinte SHA-256.
// - Une réimpression ne crée pas de nouveau document : elle rend l'instantané à l'identique
//   et s'inscrit au journal (`document_delivre_evenement`, REIMPRESSION). Un document émis
//   n'est donc jamais « regénéré » avec des données qui auraient changé depuis.
// - Au plus un document « delivre » par (étudiant, type, année) : la mention « il n'est
//   délivré qu'une seule attestation » est garantie par un index unique en base.
// - Référence : format déjà imprimé jusqu'ici, `IIPEA-AR|AU-<année>-<MATRICULE>`, inchangé
//   pour la version 1. Une future rectification (version 2+) recevra `-V<n>`, ce qui garde la
//   référence unique sans jamais réattribuer une référence déjà émise.
// - Lecture du registre bornée au périmètre de l'agent : site du jeton, et école si l'agent
//   y est restreint. Hors périmètre = introuvable (404), comme pour les étudiants.
// - Lecture du registre bornée aussi aux TYPES de l'appelant (option `types`, alias → code ;
//   défaut : les deux attestations) : un diplôme n'apparaît jamais au registre des attestations.
// ─────────────────────────────────────────────────────────────────────────────

const crypto = require('crypto');
const db = require('../config/db.config');

const TYPE_CODES = Object.freeze({ reussite: 'ATTESTATION_REUSSITE', authenticite: 'ATTESTATION_AUTHENTICITE' });
const TYPE_PAR_CODE = Object.freeze({ ATTESTATION_REUSSITE: 'reussite', ATTESTATION_AUTHENTICITE: 'authenticite' });
const VERSION_SCHEMA_INSTANTANE = 1;

function erreur(statut, message, details) {
  const e = new Error(message);
  e.statusCode = statut;
  if (details) e.details = details;
  return e;
}

// Sérialisation CANONIQUE (clés triées à tous les niveaux) : PostgreSQL réordonne les clés
// d'un jsonb, une empreinte calculée sur JSON.stringify ne se retrouverait pas à la relecture.
const canonique = (v) => {
  if (Array.isArray(v)) return `[${v.map(canonique).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort().filter(k => v[k] !== undefined)
      .map(k => `${JSON.stringify(k)}:${canonique(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v === undefined ? null : v);
};
const empreinte = (instantane) =>
  crypto.createHash('sha256').update(canonique(instantane)).digest('hex');

// Jeton de vérification (plan §3.1) : aléatoire, cryptographique, jamais dérivé de
// l'identité. Imprimé en QR (services/qrDocument.service.js) ; vérifié par
// GET /api/verification-documents (services/verificationDocument.service.js).
const nouveauJeton = () => crypto.randomBytes(24).toString('base64url');

const numeroVersionne = (base, version) => (version > 1 ? `${base}-V${version}` : base);
// Référence de base d'une lignée : la référence de la version 1, sans suffixe -V<n>.
const baseReference = (numero) => String(numero).replace(/-V\d+$/, '');

// Dernier document de chaque lignée (étudiant × type × année), quel que soit son statut.
// Le dernier est « delivre » (en vigueur) ou « annule » ; un document « remplace » a toujours
// un successeur, il n'est donc jamais le dernier.
async function etatLignees(executant, { etudiantIds, typeCode, anneeAcademiqueId }) {
  if (!etudiantIds.length) return new Map();
  const { rows } = await executant.query(`
    SELECT DISTINCT ON (d.etudiant_id)
           d.id, d.numero_document, d.etudiant_id, d.version, d.statut, d.session_jury_id, d.contenu_instantane,
           s.intitule AS session_intitule, s.statut AS session_statut,
           -- 049 : autorisation administrative de réémission posée sur un document annulé.
           (SELECT max(ev.id) FROM document_delivre_evenement ev
             WHERE ev.document_id = d.id AND ev.type_evenement = 'REEMISSION_AUTORISEE') AS autorisation_reemission_id
    FROM document_delivre d
    JOIN session_jury s ON s.id = d.session_jury_id
    WHERE d.etudiant_id = ANY($1::int[]) AND d.type_code = $2 AND d.annee_academique_id = $3
    ORDER BY d.etudiant_id, d.version DESC`,
  [etudiantIds, typeCode, anneeAcademiqueId]);
  return new Map(rows.map(r => [Number(r.etudiant_id), r]));
}

// Documents actifs déjà délivrés à ces étudiants pour ce type et cette année.
async function documentsExistants(executant, { etudiantIds, typeCode, anneeAcademiqueId }) {
  if (!etudiantIds.length) return new Map();
  const { rows } = await executant.query(`
    SELECT d.id, d.numero_document, d.etudiant_id, d.session_jury_id, d.contenu_instantane,
           s.intitule AS session_intitule, s.statut AS session_statut
    FROM document_delivre d
    JOIN session_jury s ON s.id = d.session_jury_id
    WHERE d.etudiant_id = ANY($1::int[]) AND d.type_code = $2
      AND d.annee_academique_id = $3 AND d.statut = 'delivre'`,
  [etudiantIds, typeCode, anneeAcademiqueId]);
  return new Map(rows.map(r => [Number(r.etudiant_id), r]));
}

// Instantané d'un document : tout ce qui a été imprimé, et de quoi le rattacher.
function construireInstantane({ type, numero, document, rendu, contexte, session }) {
  return {
    version_schema: VERSION_SCHEMA_INSTANTANE,
    type,
    numero_document: numero,
    document,
    rendu,
    contexte: {
      annee_academique: contexte.annee_academique,
      annee_academique_id: contexte.annee_academique_id,
      filiere: contexte.filiere,
      filiere_sigle: contexte.filiere_sigle,
      type_filiere: contexte.type_filiere,
      niveau: contexte.niveau,
      filiere_id: contexte.filiere_id,
      niveau_id: contexte.niveau_id,
      site_id: contexte.site_id,
      ecole_id: contexte.ecole_id
    },
    session: { id: session.id, intitule: session.intitule, date_session: session.date_session }
  };
}

// Écrit le lot dans la transaction de l'appelant : une ligne de lot, une ligne par nouveau
// document, un événement par document (EMISSION ou REIMPRESSION). Aucun COMMIT ici.
async function enregistrerLot(client, { typeCode, session, contexte, utilisateurId, nouveaux, reimpressions }) {
  const { rows: [lot] } = await client.query(`
    INSERT INTO lot_generation (type_code, session_jury_id, annee_academique_id, filiere_id, niveau_id,
                                demande_par, total, nouveaux, reimpressions)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
  [typeCode, session.id, contexte.annee_academique_id, contexte.filiere_id, contexte.niveau_id,
   utilisateurId, nouveaux.length + reimpressions.length, nouveaux.length, reimpressions.length]);

  const emis = [];
  for (const n of nouveaux) {
    // Normalisé par un aller-retour JSON avant empreinte : ce qui est haché est exactement ce
    // qui est stocké (dates en chaînes, clés `undefined` retirées).
    const instantane = JSON.parse(JSON.stringify(n.instantane));
    // Version 1, ou version suivante d'une lignée dont le dernier document a été ANNULÉ
    // (réémission : nouvelle référence -V<n>, jamais la réutilisation d'une ancienne ; la
    // migration 048 vérifie la succession et la forme de la référence).
    const { rows: [d] } = await client.query(`
      INSERT INTO document_delivre
        (numero_document, jeton_verification, type_code, etudiant_id, annee_academique_id, site_id, ecole_id,
         filiere_id, niveau_id, session_jury_id, lot_id, version, remplace_document_id,
         contenu_instantane, empreinte, signataire, emis_par)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
      RETURNING id, numero_document`,
    [n.numero, nouveauJeton(), typeCode, n.etudiantId, contexte.annee_academique_id, contexte.site_id,
     contexte.ecole_id, contexte.filiere_id, contexte.niveau_id, session.id, lot.id,
     n.version || 1, n.remplaceId || null,
     JSON.stringify(instantane), empreinte(instantane), instantane.rendu.signataire, utilisateurId]);
    await client.query(`INSERT INTO document_delivre_evenement (document_id, type_evenement, lot_id, utilisateur_id, details)
                        VALUES ($1, 'EMISSION', $2, $3, $4)`,
    [d.id, lot.id, utilisateurId, n.remplaceId
      ? JSON.stringify({ reemission_apres_annulation: n.numeroAnnule, autorisation_id: n.autorisationId })
      : null]);
    emis.push(d.numero_document);
  }
  for (const r of reimpressions) {
    await client.query(`INSERT INTO document_delivre_evenement (document_id, type_evenement, lot_id, utilisateur_id)
                        VALUES ($1, 'REIMPRESSION', $2, $3)`, [r.id, lot.id, utilisateurId]);
  }
  return { lotId: Number(lot.id), emis, reimprimes: reimpressions.map(r => r.numero_document) };
}

// ─── Consultation ────────────────────────────────────────────────────────────
const conditionPerimetre = (p, params) => {
  params.push(p.siteId);
  let sql = `d.site_id = $${params.length}`;
  if (p.ecoleScope !== null) { params.push(p.ecoleScope); sql += ` AND d.ecole_id = $${params.length}`; }
  return sql;
};

const SELECTION = `
  SELECT d.id, d.numero_document, d.type_code, t.libelle AS type_libelle, d.statut, d.version,
         d.etudiant_id, e.nom AS etudiant_nom, e.prenoms AS etudiant_prenoms, e.matricule_iipea,
         d.annee_academique_id, a.annee AS annee_libelle,
         d.site_id, si.nom AS site_nom, d.ecole_id, ec.nom AS ecole_nom,
         d.filiere_id, f.nom AS filiere_nom, f.sigle AS filiere_sigle, d.niveau_id, n.libelle AS niveau_libelle,
         d.session_jury_id, s.intitule AS session_intitule, s.statut AS session_statut,
         d.lot_id, d.signataire, d.emis_le, d.emis_par, u.nom AS emis_par_nom,
         (SELECT count(*)::int FROM document_delivre_evenement ev
           WHERE ev.document_id = d.id AND ev.type_evenement = 'REIMPRESSION') AS reimpressions
  FROM document_delivre d
  JOIN type_document_delivre t ON t.code = d.type_code
  JOIN etudiant e         ON e.id = d.etudiant_id
  JOIN anneeacademique a  ON a.id = d.annee_academique_id
  JOIN site si            ON si.id = d.site_id
  LEFT JOIN ecole ec      ON ec.id = d.ecole_id
  LEFT JOIN filiere f     ON f.id = d.filiere_id
  LEFT JOIN niveau n      ON n.id = d.niveau_id
  LEFT JOIN session_jury s ON s.id = d.session_jury_id
  LEFT JOIN utilisateur u ON u.id = d.emis_par
`;

const entierOuNull = (v) => (v === undefined || v === null || v === '' ? null
  : (/^\d{1,9}$/.test(String(v)) ? Number(v) : NaN));

// ─── Bornage par type de document ────────────────────────────────────────────
// Le registre est partagé (document_delivre) : attestations aujourd'hui, diplômes demain.
// Chaque lecture est TOUJOURS bornée aux types de l'appelant, passés sous forme de
// dictionnaire alias → code (ex. { reussite: 'ATTESTATION_REUSSITE' }). Par défaut : les
// deux attestations. Le filtre `type` de la recherche est traduit par ce dictionnaire.
function typesValides(types) {
  const codes = types && typeof types === 'object' ? Object.values(types) : [];
  if (!codes.length || codes.some(c => typeof c !== 'string' || !c)) {
    throw new Error('Registre : dictionnaire de types invalide (alias → code attendu).');
  }
  return codes;
}
const conditionTypes = (types, params) => {
  params.push(typesValides(types));
  return `d.type_code = ANY($${params.length}::text[])`;
};

// ─── Normalisation des recherches textuelles ─────────────────────────────────
// L'extension `unaccent` n'est pas installée (vérifié : seules plpgsql et pg_trgm le sont) :
// les accents sont retirés par translate(), avec la même table côté JavaScript.
const LETTRES_ACCENTUEES = 'ÀÁÂÃÄÅàáâãäåÇçÈÉÊËèéêëÌÍÎÏìíîïÑñÒÓÔÕÖòóôõöÙÚÛÜùúûüÝýÿ';
const LETTRES_SANS_ACCENT = LETTRES_ACCENTUEES.normalize('NFD').replace(/[̀-ͯ]/g, '');
const sansAccent = (s) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
// Échappe les jokers de LIKE : un « % » ou un « _ » saisi est cherché tel quel.
const echapperLike = (s) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

const STATUTS_DOCUMENT = ['delivre', 'annule', 'remplace'];
const TAILLE_DEFAUT = 20;
const TAILLE_MAX = 100;
// Tri : liste blanche (aucune colonne n'est reprise de la requête).
const TRIS = Object.freeze({
  emis_le: ['d.emis_le'],
  reference: ['d.numero_document'],
  etudiant: ['e.nom', 'e.prenoms'],
  statut: ['d.statut']
});

// Contrat de GET /registre (paramètres de requête, tous facultatifs) :
//   reference, etudiant (texte ≤ 100) ; type (alias du dictionnaire `types`) ;
//   statut (delivre|annule|remplace) ; anneeAcademiqueId, sessionId, filiereId, niveauId,
//   ecoleId (entiers — ecoleId restreint le périmètre, ne l'élargit jamais) ;
//   emisDu, emisAu (AAAA-MM-JJ, bornes incluses) ; page (≥ 1, défaut 1) ;
//   taille (1..100, défaut 20 ; `limite` accepté comme ancien alias, borné à 1..500) ;
//   tri (emis_le|reference|etudiant|statut, défaut emis_le) ; ordre (asc|desc, défaut desc).
// Toute valeur invalide → 400 « Recherche invalide. » avec la liste des erreurs.
// Réponse : { total, page, taille, pages, limite (= taille), documents }.
async function rechercher(perimetre, filtres = {}, { types = TYPE_CODES } = {}) {
  const params = [];
  const conditions = [conditionPerimetre(perimetre, params), conditionTypes(types, params)];
  const erreurs = [];

  // Un paramètre répété (?type=a&type=b) arrive en tableau : refusé plutôt que deviné.
  const lire = (cle) => {
    const v = filtres[cle];
    if (Array.isArray(v) || (v !== null && typeof v === 'object')) { erreurs.push(`${cle} invalide`); return undefined; }
    return v;
  };
  const texte = (cle) => String(lire(cle) ?? '').trim().slice(0, 100);

  const reference = texte('reference');
  if (reference) {
    params.push(`%${echapperLike(reference)}%`);
    conditions.push(`d.numero_document ILIKE $${params.length} ESCAPE '\\'`);
  }
  // Étudiant : chaque mot saisi doit figurer dans « nom prénoms matricule », espaces
  // multiples réduits, casse et accents ignorés — l'ordre des mots ne compte pas.
  const mots = sansAccent(texte('etudiant')).split(/\s+/).filter(Boolean).slice(0, 6);
  if (mots.length) {
    params.push(LETTRES_ACCENTUEES, LETTRES_SANS_ACCENT);
    const champ = `lower(translate(regexp_replace(concat_ws(' ', e.nom, e.prenoms, e.matricule_iipea), '\\s+', ' ', 'g'), $${params.length - 1}, $${params.length}))`;
    for (const mot of mots) {
      params.push(`%${echapperLike(mot)}%`);
      conditions.push(`${champ} LIKE $${params.length} ESCAPE '\\'`);
    }
  }
  for (const [cle, colonne] of [['sessionId', 'd.session_jury_id'], ['anneeAcademiqueId', 'd.annee_academique_id'],
    ['filiereId', 'd.filiere_id'], ['niveauId', 'd.niveau_id'], ['ecoleId', 'd.ecole_id']]) {
    const v = entierOuNull(lire(cle));
    if (Number.isNaN(v)) erreurs.push(`${cle} invalide`);
    else if (v !== null) { params.push(v); conditions.push(`${colonne} = $${params.length}`); }
  }
  const type = lire('type');
  if (type !== undefined && type !== null && type !== '') {
    const code = Object.prototype.hasOwnProperty.call(types, type) ? types[type] : null;
    if (!code) erreurs.push('type invalide');
    else { params.push(code); conditions.push(`d.type_code = $${params.length}`); }
  }
  const statut = lire('statut');
  if (statut !== undefined && statut !== null && statut !== '') {
    if (!STATUTS_DOCUMENT.includes(statut)) erreurs.push('statut invalide');
    else { params.push(statut); conditions.push(`d.statut = $${params.length}`); }
  }
  for (const [cle, operateur, decalage] of [['emisDu', '>=', ''], ['emisAu', '<', " + interval '1 day'"]]) {
    const v = lire(cle);
    if (v === undefined || v === null || v === '') continue;
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(v)) ? new Date(`${v}T00:00:00Z`) : null;
    if (!date || Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== String(v)) {
      erreurs.push(`${cle} invalide`);
    } else { params.push(v); conditions.push(`d.emis_le ${operateur} $${params.length}::date${decalage}`); }
  }

  // Pagination : `taille` est strict ; l'ancien `limite` reste accepté (borné, sans erreur).
  const pageBrute = entierOuNull(lire('page'));
  const tailleBrute = entierOuNull(lire('taille'));
  const limiteBrute = entierOuNull(lire('limite'));
  if (Number.isNaN(pageBrute) || pageBrute === 0) erreurs.push('page invalide');
  if (Number.isNaN(tailleBrute) || (tailleBrute !== null && (tailleBrute < 1 || tailleBrute > TAILLE_MAX))) {
    erreurs.push(`taille invalide (1 à ${TAILLE_MAX})`);
  }
  const tri = lire('tri') || 'emis_le';
  if (!Object.prototype.hasOwnProperty.call(TRIS, tri)) erreurs.push('tri invalide');
  const ordre = String(lire('ordre') || 'desc').toLowerCase();
  if (!['asc', 'desc'].includes(ordre)) erreurs.push('ordre invalide');
  if (erreurs.length) throw erreur(400, 'Recherche invalide.', erreurs);

  const page = pageBrute || 1;
  const taille = tailleBrute !== null ? tailleBrute
    : (limiteBrute ? Math.min(Math.max(limiteBrute, 1), 500) : TAILLE_DEFAUT);
  const sens = ordre === 'asc' ? 'ASC' : 'DESC';
  const orderBy = [...TRIS[tri], 'd.id'].map(c => `${c} ${sens}`).join(', ');
  const where = conditions.join(' AND ');
  const [{ rows }, { rows: [compte] }] = await Promise.all([
    db.query(`${SELECTION} WHERE ${where} ORDER BY ${orderBy} LIMIT ${taille} OFFSET ${(page - 1) * taille}`, params),
    db.query(`SELECT count(*)::int AS total FROM document_delivre d JOIN etudiant e ON e.id = d.etudiant_id WHERE ${where}`, params)
  ]);
  return {
    total: compte.total, page, taille, pages: Math.ceil(compte.total / taille), limite: taille, documents: rows
  };
}

// Valeurs réellement présentes au registre du périmètre (et des types de l'appelant), avec
// leur nombre de documents : alimente les listes de filtres, toujours cohérentes avec ce que
// la recherche peut renvoyer.
async function optionsRegistre(perimetre, { types = TYPE_CODES } = {}) {
  const params = [];
  const where = `${conditionPerimetre(perimetre, params)} AND ${conditionTypes(types, params)}`;
  const q = (sql) => db.query(sql, params).then(r => r.rows);
  const [annees, sessions, ecoles, filieres, niveaux, typesPresents, statuts] = await Promise.all([
    q(`SELECT a.id, a.annee, count(*)::int AS nombre FROM document_delivre d
         JOIN anneeacademique a ON a.id = d.annee_academique_id WHERE ${where}
        GROUP BY a.id, a.annee ORDER BY a.annee DESC`),
    q(`SELECT s.id, s.intitule, s.statut, s.annee_academique_id, a.annee AS annee_libelle, count(*)::int AS nombre
         FROM document_delivre d JOIN session_jury s ON s.id = d.session_jury_id
         JOIN anneeacademique a ON a.id = s.annee_academique_id WHERE ${where}
        GROUP BY s.id, s.intitule, s.statut, s.annee_academique_id, a.annee ORDER BY a.annee DESC, s.intitule`),
    q(`SELECT ec.id, ec.nom, count(*)::int AS nombre FROM document_delivre d
         JOIN ecole ec ON ec.id = d.ecole_id WHERE ${where} GROUP BY ec.id, ec.nom ORDER BY ec.nom`),
    q(`SELECT f.id, f.nom, f.sigle, count(*)::int AS nombre FROM document_delivre d
         JOIN filiere f ON f.id = d.filiere_id WHERE ${where} GROUP BY f.id, f.nom, f.sigle ORDER BY f.nom`),
    q(`SELECT n.id, n.libelle, count(*)::int AS nombre FROM document_delivre d
         JOIN niveau n ON n.id = d.niveau_id WHERE ${where} GROUP BY n.id, n.libelle ORDER BY n.libelle`),
    q(`SELECT t.code, t.libelle, count(d.id)::int AS nombre FROM type_document_delivre t
         LEFT JOIN document_delivre d ON d.type_code = t.code AND ${where}
        WHERE t.code = ANY($${params.length}::text[]) GROUP BY t.code, t.libelle ORDER BY t.libelle`),
    q(`SELECT d.statut AS valeur, count(*)::int AS nombre FROM document_delivre d WHERE ${where}
        GROUP BY d.statut ORDER BY d.statut`)
  ]);
  const aliasParCode = Object.fromEntries(Object.entries(types).map(([alias, code]) => [code, alias]));
  return {
    ecole_restreinte: perimetre.ecoleScope !== null,
    annees, sessions, ecoles, filieres, niveaux, statuts,
    types: typesPresents.map(t => ({ valeur: aliasParCode[t.code], code: t.code, libelle: t.libelle, nombre: t.nombre }))
  };
}

// Fiche complète d'un document à partir de sa référence imprimée.
async function detail(reference, perimetre, { types = TYPE_CODES } = {}) {
  const params = [String(reference || '').trim()];
  const where = `d.numero_document = $1 AND ${conditionPerimetre(perimetre, params)} AND ${conditionTypes(types, params)}`;
  const { rows: [doc] } = await db.query(`${SELECTION} WHERE ${where}`, params);
  if (!doc) throw erreur(404, 'Aucun document ne correspond à cette référence dans votre périmètre.');

  const [{ rows: evenements }, { rows: [complement] }] = await Promise.all([
    db.query(`
      SELECT ev.id, ev.type_evenement, ev.lot_id, ev.motif, ev.details, ev.cree_le,
             ev.utilisateur_id, u.nom AS utilisateur_nom
      FROM document_delivre_evenement ev LEFT JOIN utilisateur u ON u.id = ev.utilisateur_id
      WHERE ev.document_id = $1 ORDER BY ev.cree_le, ev.id`, [doc.id]),
    db.query(`SELECT d.contenu_instantane, d.empreinte, d.motif_annulation, d.annule_le, d.annule_par,
                     d.remplace_document_id
              FROM document_delivre d WHERE d.id = $1`, [doc.id])
  ]);
  const inst = complement.contenu_instantane || {};
  return {
    ...doc,
    empreinte: complement.empreinte,
    // L'empreinte recalculée doit retrouver celle de l'émission : sinon l'instantané a été altéré.
    integrite_verifiee: empreinte(inst) === complement.empreinte,
    motif_annulation: complement.motif_annulation,
    annule_le: complement.annule_le,
    remplace_document_id: complement.remplace_document_id,
    // Ce qui a été imprimé, tel qu'émis.
    imprime: {
      titulaire: inst.document?.titulaire || null,
      cursus: inst.document?.cursus || null,
      resultat: inst.document?.resultat || null,
      date_delivrance: inst.rendu?.date_delivrance || null,
      signataire: inst.rendu?.signataire || null,
      representant: inst.rendu?.representant || null,
      session_jury: inst.rendu?.session_jury || null
    },
    evenements
  };
}

module.exports = {
  TYPE_CODES,
  TYPE_PAR_CODE,
  empreinte,
  numeroVersionne,
  baseReference,
  etatLignees,
  canonique,
  documentsExistants,
  construireInstantane,
  enregistrerLot,
  rechercher,
  optionsRegistre,
  detail
};

// Registre fonctionnel des diplômes : recherche, fiche, consultation, réimpression, remise,
// annulation, autorisation de réémission.
//
// Lit et écrit les MÊMES tables que les attestations (document_delivre, document_delivre_evenement,
// lot_generation — migrations 047-049), restreintes aux types `DIPLOME_%`, plus `diplome_remise` (050).
// Les règles d'intégrité sont garanties par les déclencheurs en base (immutabilité, transitions,
// motifs, session OUVERTE pour une réimpression ordinaire, autorisation de réémission, remise sur
// un diplôme en vigueur seulement) : ce service les anticipe pour répondre proprement.
//
// Annulation et autorisation de réémission : enveloppes fines propres au module. Elles appliquent
// les mêmes règles que services/cycleVieAttestations.service.js (motif ≥ 10 caractères,
// confirmation, administrateur) ; elles seront remplacées par cycleVie dès que son option `types`
// existera (demande transmise à l'Agent 4 par le coordinateur).
//
// Correction d'un diplôme (nouvelle version régénérée) : NON disponible dans cet incrément.
//
// Droits (provisoires, décision D12) : consultation, fiche et remise : admin + scolarité ;
// réimpression, annulation, autorisation de réémission : administrateur seul.
// Périmètre : site et école HISTORIQUES du document, comparés au jeton ; hors périmètre = 404.

const db = require('../config/db.config');
const registre = require('./registreAttestations.service');
const generation = require('./diplomeGeneration.service');
const { qrDataUrlDocument } = require('./qrDocument.service');

const MOTIF_MIN = 10;
const FILTRE_TYPE = "left(d.type_code, 8) = 'DIPLOME_'";

function erreur(statut, message, details) {
  const e = new Error(message);
  e.statusCode = statut;
  if (details) e.details = details;
  return e;
}
const estAdmin = (role) => role === 'admin';
const exigerAdmin = (role, operation) => { if (!estAdmin(role)) throw erreur(403, `${operation} : opération réservée à l'administration.`); };
const exigerMotif = (motif) => {
  const m = String(motif || '').trim().replace(/\s+/g, ' ');
  if (m.length < MOTIF_MIN) throw erreur(400, `Motif obligatoire (${MOTIF_MIN} caractères au moins).`);
  return m.slice(0, 2000);
};
const exigerConfirmation = (corps) => {
  if (corps.confirmation !== true && String(corps.confirmation) !== 'true') throw erreur(400, 'Opération non confirmée : elle exige confirmation=true.');
};
const entierOuNull = (v) => (v === undefined || v === null || v === '' ? null : (/^\d{1,9}$/.test(String(v)) ? Number(v) : NaN));

function conditionPerimetre(p, params) {
  params.push(p.siteId);
  let sql = `d.site_id = $${params.length}`;
  if (p.ecoleScope !== null) { params.push(p.ecoleScope); sql += ` AND d.ecole_id = $${params.length}`; }
  return `${FILTRE_TYPE} AND ${sql}`;
}

function traduire(e) {
  if (e.statusCode) return e;
  const m = String(e.message || '');
  if (e.code === '23505' || /VERSION_INVALIDE/.test(m)) return erreur(409, 'Conflit : une autre opération a modifié ce diplôme au même moment. Rechargez la fiche.');
  if (/DOCUMENT_IMMUABLE|DOCUMENT_TRANSITION|DOCUMENT_NON_VALIDE|SESSION_JURY_NON_OUVERTE|EVENEMENT_INCOHERENT|REMISE_INVALIDE|JOURNAL_AJOUT_SEUL/.test(m)) {
    return erreur(409, "Opération refusée : l'état du diplôme ne la permet pas.");
  }
  if (/MOTIF_OBLIGATOIRE|ANNULATION_INCOMPLETE/.test(m)) return erreur(400, 'Motif obligatoire.');
  if (e.code === '23503') return erreur(403, 'Votre compte utilisateur est introuvable.');
  if (e.code === '23514') return erreur(400, 'Données de remise invalides.');
  return e;
}

async function dansTransaction(fn) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const r = await fn(client);
    await client.query('COMMIT');
    return r;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw traduire(e);
  } finally {
    client.release();
  }
}

const journaliser = (client, documentId, type, utilisateurId, { motif = null, details = null } = {}) =>
  client.query(`INSERT INTO document_delivre_evenement (document_id, type_evenement, utilisateur_id, motif, details)
                VALUES ($1, $2, $3, $4, $5)`, [documentId, type, utilisateurId, motif, details ? JSON.stringify(details) : null]);

const SELECTION = `
  SELECT d.id, d.numero_document, d.type_code, t.libelle AS type_libelle, d.statut, d.version,
         d.etudiant_id, e.nom AS etudiant_nom, e.prenoms AS etudiant_prenoms, e.matricule_iipea,
         d.annee_academique_id, a.annee AS annee_libelle,
         d.site_id, si.nom AS site_nom, d.ecole_id, ec.nom AS ecole_nom,
         d.filiere_id, f.nom AS filiere_nom, f.sigle AS filiere_sigle, d.niveau_id, n.libelle AS niveau_libelle,
         d.session_jury_id, s.intitule AS session_intitule, s.statut AS session_statut,
         d.lot_id, d.signataire, d.emis_le, d.emis_par, u.nom AS emis_par_nom,
         d.contenu_instantane->>'parametrage_source' AS parametrage_source,
         (r.id IS NOT NULL) AS remis, r.remis_le::text AS remis_le,
         (SELECT count(*)::int FROM document_delivre_evenement ev
           WHERE ev.document_id = d.id AND ev.type_evenement IN ('REIMPRESSION', 'REIMPRESSION_EXCEPTIONNELLE')) AS reimpressions
  FROM document_delivre d
  JOIN type_document_delivre t ON t.code = d.type_code
  JOIN etudiant e         ON e.id = d.etudiant_id
  JOIN anneeacademique a  ON a.id = d.annee_academique_id
  JOIN site si            ON si.id = d.site_id
  LEFT JOIN ecole ec      ON ec.id = d.ecole_id
  LEFT JOIN filiere f     ON f.id = d.filiere_id
  LEFT JOIN niveau n      ON n.id = d.niveau_id
  JOIN session_jury s     ON s.id = d.session_jury_id
  LEFT JOIN utilisateur u ON u.id = d.emis_par
  LEFT JOIN diplome_remise r ON r.document_id = d.id
`;

async function rechercher(perimetre, filtres = {}) {
  const params = [];
  const conditions = [conditionPerimetre(perimetre, params)];
  const erreurs = [];
  const texte = (v) => String(v || '').trim().slice(0, 100);
  const reference = texte(filtres.reference);
  if (reference) { params.push(`%${reference}%`); conditions.push(`d.numero_document ILIKE $${params.length}`); }
  const etudiant = texte(filtres.etudiant);
  if (etudiant) {
    params.push(`%${etudiant}%`);
    conditions.push(`(concat_ws(' ', e.nom, e.prenoms) ILIKE $${params.length} OR e.matricule_iipea ILIKE $${params.length})`);
  }
  for (const [cle, colonne] of [['sessionId', 'd.session_jury_id'], ['anneeAcademiqueId', 'd.annee_academique_id'],
    ['filiereId', 'd.filiere_id'], ['niveauId', 'd.niveau_id']]) {
    const v = entierOuNull(filtres[cle]);
    if (Number.isNaN(v)) erreurs.push(`${cle} invalide`);
    else if (v !== null) { params.push(v); conditions.push(`${colonne} = $${params.length}`); }
  }
  if (filtres.type) {
    if (!/^DIPLOME_[A-Z_]{1,30}$/.test(String(filtres.type))) erreurs.push('type invalide');
    else { params.push(String(filtres.type)); conditions.push(`d.type_code = $${params.length}`); }
  }
  if (filtres.statut) {
    if (!['delivre', 'annule', 'remplace'].includes(filtres.statut)) erreurs.push('statut invalide');
    else { params.push(filtres.statut); conditions.push(`d.statut = $${params.length}`); }
  }
  if (filtres.remis !== undefined && filtres.remis !== '') {
    if (!['true', 'false'].includes(String(filtres.remis))) erreurs.push('remis invalide (true | false)');
    else conditions.push(String(filtres.remis) === 'true' ? 'r.id IS NOT NULL' : 'r.id IS NULL');
  }
  if (erreurs.length) throw erreur(400, 'Recherche invalide.', erreurs);
  const limite = Math.min(Math.max(entierOuNull(filtres.limite) || 100, 1), 500);
  const where = conditions.join(' AND ');
  const [{ rows }, { rows: [compte] }, { rows: synthese }] = await Promise.all([
    db.query(`${SELECTION} WHERE ${where} ORDER BY d.emis_le DESC, d.id DESC LIMIT ${limite}`, params),
    db.query(`SELECT count(*)::int AS total FROM document_delivre d JOIN etudiant e ON e.id = d.etudiant_id
              LEFT JOIN diplome_remise r ON r.document_id = d.id WHERE ${where}`, params),
    db.query(`SELECT d.statut, (r.id IS NOT NULL) AS remis, count(*)::int AS n FROM document_delivre d
              JOIN etudiant e ON e.id = d.etudiant_id LEFT JOIN diplome_remise r ON r.document_id = d.id
              WHERE ${where} GROUP BY 1, 2`, params)
  ]);
  const somme = (f) => synthese.filter(f).reduce((s, x) => s + x.n, 0);
  return {
    total: compte.total, limite, documents: rows,
    synthese: {
      en_vigueur: somme(x => x.statut === 'delivre'),
      remis: somme(x => x.statut === 'delivre' && x.remis),
      a_remettre: somme(x => x.statut === 'delivre' && !x.remis),
      annules: somme(x => x.statut === 'annule'),
      remplaces: somme(x => x.statut === 'remplace')
    }
  };
}

async function lireDocument(executant, reference, perimetre, { verrou = false } = {}) {
  const params = [String(reference || '').trim()];
  const where = `d.numero_document = $1 AND ${conditionPerimetre(perimetre, params)}`;
  const { rows: [d] } = await executant.query(`
    SELECT d.*, s.intitule AS session_intitule, s.statut AS session_statut, s.date_session::text AS session_date
    FROM document_delivre d JOIN session_jury s ON s.id = d.session_jury_id
    WHERE ${where}${verrou ? ' FOR UPDATE OF d' : ''}`, params);
  if (!d) throw erreur(404, 'Aucun diplôme ne correspond à cette référence dans votre périmètre.');
  return d;
}

async function fiche(reference, perimetre, role) {
  const params = [String(reference || '').trim()];
  const { rows: [doc] } = await db.query(`${SELECTION} WHERE d.numero_document = $1 AND ${conditionPerimetre(perimetre, params)}`, params);
  if (!doc) throw erreur(404, 'Aucun diplôme ne correspond à cette référence dans votre périmètre.');

  const [{ rows: [complement] }, { rows: versions }, { rows: [remise] }] = await Promise.all([
    db.query('SELECT contenu_instantane, empreinte, motif_annulation, annule_le, remplace_document_id FROM document_delivre WHERE id = $1', [doc.id]),
    db.query(`SELECT d.id, d.numero_document, d.version, d.statut, d.remplace_document_id, d.emis_le, u.nom AS emis_par_nom,
                     d.motif_annulation, d.annule_le, ua.nom AS annule_par_nom
                FROM document_delivre d LEFT JOIN utilisateur u ON u.id = d.emis_par LEFT JOIN utilisateur ua ON ua.id = d.annule_par
               WHERE d.etudiant_id = $1 AND d.type_code = $2 AND d.annee_academique_id = $3 ORDER BY d.version`,
    [doc.etudiant_id, doc.type_code, doc.annee_academique_id]),
    db.query(`SELECT r.id, r.remis_le::text AS remis_le, r.beneficiaire, r.mandataire_nom, r.piece_presentee, r.observations,
                     r.enregistre_le, u.nom AS enregistre_par_nom
                FROM diplome_remise r LEFT JOIN utilisateur u ON u.id = r.enregistre_par WHERE r.document_id = $1`, [doc.id])
  ]);
  const { rows: historique } = await db.query(`
    SELECT ev.id, ev.document_id, d.numero_document, d.version, ev.type_evenement, ev.lot_id, ev.motif, ev.details, ev.cree_le,
           u.nom AS utilisateur_nom
      FROM document_delivre_evenement ev JOIN document_delivre d ON d.id = ev.document_id
      LEFT JOIN utilisateur u ON u.id = ev.utilisateur_id
     WHERE ev.document_id = ANY($1::bigint[]) ORDER BY ev.cree_le, ev.id`, [versions.map(v => v.id)]);

  const inst = complement.contenu_instantane || {};
  const valide = doc.statut === 'delivre';
  const ouverte = doc.session_statut === 'OUVERTE';
  const admin = estAdmin(role);
  const successeur = versions.find(v => Number(v.remplace_document_id) === Number(doc.id)) || null;
  const autorisation = historique.find(e => Number(e.document_id) === Number(doc.id) && e.type_evenement === 'REEMISSION_AUTORISEE') || null;
  return {
    ...doc,
    empreinte: complement.empreinte,
    integrite_verifiee: registre.empreinte(inst) === complement.empreinte,
    motif_annulation: complement.motif_annulation,
    annule_le: complement.annule_le,
    imprime: {
      titulaire: inst.document?.titulaire || null,
      cursus: inst.document?.cursus || null,
      resultat: inst.document?.resultat || null,
      date_delivrance: inst.rendu?.date_delivrance || null,
      date_deliberation: inst.rendu?.date_deliberation || null,
      signataires: inst.rendu?.signataires || null,
      session_jury: inst.rendu?.session_jury || null,
      annule_et_remplace: inst.document?.annule_et_remplace || null
    },
    conditions: inst.document?.conditions || null,
    versions,
    historique,
    remise: remise || null,
    reemission: doc.statut !== 'annule' ? null : {
      statut: successeur ? 'REEMISE' : autorisation ? 'AUTORISEE' : 'NON_AUTORISEE',
      autorisation: autorisation && { id: autorisation.id, motif: autorisation.motif, par: autorisation.utilisateur_nom, le: autorisation.cree_le },
      nouvelle_version: successeur ? successeur.numero_document : null
    },
    actions: {
      consulter: true,
      reimprimer: valide && ouverte && admin,
      reimprimer_exceptionnellement: valide && !ouverte && admin,
      remettre: valide && !remise,
      annuler: valide && admin,
      autoriser_reemission: admin && doc.statut === 'annule' && !successeur && !autorisation,
      corriger: false,
      corriger_raison: 'Correction d\'un diplôme : non disponible dans cet incrément (prévue à l\'incrément 2). '
        + 'En cas d\'erreur, annuler puis réémettre sur autorisation.'
    }
  };
}

async function pageDepuisInstantane(d) {
  const inst = d.contenu_instantane;
  return { ...inst.document, rendu: inst.rendu, qr_data_url: await qrDataUrlDocument(d.jeton_verification) };
}

async function consultation(reference, perimetre, rendre) {
  const d = await lireDocument(db, reference, perimetre);
  const manques = ['copie de consultation — sans valeur officielle'];
  if (d.statut === 'annule') manques.push(`diplôme ANNULÉ le ${new Date(d.annule_le).toLocaleDateString('fr-FR')} : ${d.motif_annulation}`);
  if (d.statut === 'remplace') {
    const { rows: [succ] } = await db.query('SELECT numero_document FROM document_delivre WHERE remplace_document_id = $1', [d.id]);
    manques.push(`diplôme REMPLACÉ par ${succ?.numero_document || 'une version ultérieure'}`);
  }
  const mention = d.statut === 'annule' ? 'ANNULÉ' : d.statut === 'remplace' ? 'REMPLACÉ' : null;
  const page = await pageDepuisInstantane(d);
  return rendre(generation.GABARIT, generation.locales({
    titre: d.contenu_instantane.document?.cursus?.diplome || 'Diplôme', contexte: d.contenu_instantane.contexte,
    pages: [page], manques, mentionFiligrane: mention, specimen: d.contenu_instantane.parametrage_source === 'TEST'
  }));
}

// Réimpression : à l'identique depuis l'instantané (jamais régénérée).
async function reimprimer(reference, perimetre, utilisateurId, role, corps, rendre) {
  exigerAdmin(role, 'Réimpression d\'un diplôme');
  return dansTransaction(async (client) => {
    const d = await lireDocument(client, reference, perimetre, { verrou: true });
    if (d.statut !== 'delivre') throw erreur(409, `Ce diplôme est ${d.statut === 'annule' ? 'annulé' : 'remplacé'} : il ne se réimprime pas.`);
    let type = 'REIMPRESSION'; let motif = null;
    if (d.session_statut !== 'OUVERTE') {
      if (corps.exceptionnelle !== true && String(corps.exceptionnelle) !== 'true') {
        throw erreur(409, 'Session clôturée : la réimpression relève de la procédure exceptionnelle (exceptionnelle=true, motif).');
      }
      motif = exigerMotif(corps.motif);
      type = 'REIMPRESSION_EXCEPTIONNELLE';
    }
    const page = await pageDepuisInstantane(d);
    const html = await rendre(generation.GABARIT, generation.locales({
      titre: d.contenu_instantane.document?.cursus?.diplome || 'Diplôme', contexte: d.contenu_instantane.contexte,
      pages: [page], manques: [], specimen: d.contenu_instantane.parametrage_source === 'TEST'
    }));
    await journaliser(client, d.id, type, utilisateurId, { motif, details: type === 'REIMPRESSION' ? null : { session_statut: d.session_statut } });
    return { html, numero: d.numero_document, type };
  });
}

const dateIso = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) && !Number.isNaN(Date.parse(v));

async function remettre(reference, perimetre, utilisateurId, role, corps) {
  exigerConfirmation(corps);
  const erreurs = [];
  if (!dateIso(corps.remis_le)) erreurs.push('date de remise invalide (AAAA-MM-JJ)');
  else if (new Date(corps.remis_le) > new Date()) erreurs.push('date de remise dans le futur');
  const beneficiaire = String(corps.beneficiaire || '').toUpperCase();
  if (!['TITULAIRE', 'MANDATAIRE'].includes(beneficiaire)) erreurs.push('bénéficiaire : TITULAIRE ou MANDATAIRE');
  const mandataire = String(corps.mandataire_nom || '').trim().slice(0, 150) || null;
  if (beneficiaire === 'MANDATAIRE' && !mandataire) erreurs.push('nom du mandataire obligatoire');
  if (beneficiaire === 'TITULAIRE' && mandataire) erreurs.push('pas de mandataire pour une remise au titulaire');
  if (erreurs.length) throw erreur(400, 'Remise invalide.', erreurs);
  await dansTransaction(async (client) => {
    const d = await lireDocument(client, reference, perimetre, { verrou: true });
    if (d.statut !== 'delivre') throw erreur(409, 'Seul un diplôme en vigueur peut être remis.');
    const { rowCount } = await client.query('SELECT 1 FROM diplome_remise WHERE document_id = $1', [d.id]);
    if (rowCount) throw erreur(409, 'La remise de ce diplôme est déjà enregistrée.');
    await client.query(`INSERT INTO diplome_remise (document_id, remis_le, beneficiaire, mandataire_nom, piece_presentee, observations, enregistre_par)
                        VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [d.id, corps.remis_le, beneficiaire, mandataire,
      String(corps.piece_presentee || '').trim().slice(0, 150) || null,
      String(corps.observations || '').trim().slice(0, 2000) || null, utilisateurId]);
  });
  return fiche(reference, perimetre, role);
}

async function annuler(reference, perimetre, utilisateurId, role, corps) {
  exigerAdmin(role, 'Annulation');
  exigerConfirmation(corps);
  const motif = exigerMotif(corps.motif);
  await dansTransaction(async (client) => {
    const d = await lireDocument(client, reference, perimetre, { verrou: true });
    if (d.statut !== 'delivre') throw erreur(409, `Diplôme déjà ${d.statut === 'annule' ? 'annulé' : 'remplacé'}.`);
    await client.query(`UPDATE document_delivre SET statut = 'annule', motif_annulation = $2, annule_le = now(), annule_par = $3
                        WHERE id = $1`, [d.id, motif, utilisateurId]);
    await journaliser(client, d.id, 'ANNULATION', utilisateurId, { motif, details: { session_statut: d.session_statut, module: 'diplomes' } });
  });
  return fiche(reference, perimetre, role);
}

async function autoriserReemission(reference, perimetre, utilisateurId, role, corps) {
  exigerAdmin(role, 'Autorisation de réémission');
  exigerConfirmation(corps);
  const motif = exigerMotif(corps.motif);
  await dansTransaction(async (client) => {
    const d = await lireDocument(client, reference, perimetre, { verrou: true });
    if (d.statut !== 'annule') throw erreur(409, 'Seul un diplôme annulé peut faire l\'objet d\'une réémission.');
    const { rows: [deja] } = await client.query(`SELECT
        (SELECT numero_document FROM document_delivre WHERE remplace_document_id = $1) AS successeur,
        (SELECT count(*)::int FROM document_delivre_evenement WHERE document_id = $1 AND type_evenement = 'REEMISSION_AUTORISEE') AS autorisations`, [d.id]);
    if (deja.successeur) throw erreur(409, `Ce diplôme a déjà été réémis (${deja.successeur}).`);
    if (deja.autorisations > 0) throw erreur(409, 'Une autorisation de réémission est déjà en attente pour ce diplôme.');
    await journaliser(client, d.id, 'REEMISSION_AUTORISEE', utilisateurId, { motif, details: { session_origine: d.session_intitule, module: 'diplomes' } });
  });
  return fiche(reference, perimetre, role);
}

module.exports = { MOTIF_MIN, rechercher, fiche, consultation, reimprimer, remettre, annuler, autoriserReemission };

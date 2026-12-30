// Éligibilité aux diplômes et constitution des données d'un diplôme.
//
// ─────────────────────────────────────────────────────────────────────────────
// PRINCIPE : aucun second moteur.
// ─────────────────────────────────────────────────────────────────────────────
// La population, le périmètre (site et école HISTORIQUES), la décision du moteur PV,
// l'identifiant officiel et le diagnostic des données viennent de
// `attestationData.listerEligibles` — exactement ceux des attestations. Ce service y
// ajoute seulement les CONDITIONS propres au diplôme, chacune qualifiée :
//   OK              condition remplie (ou non exigée par une règle décidée) ;
//   KO              condition non remplie alors que la règle l'exige ;
//   NON_DECIDE      la règle n'est pas décidée par l'établissement (diplomeRegles) ;
//   NON_VERIFIABLE  la donnée nécessaire n'existe pas en base.
// Être inscrit en dernière année n'est JAMAIS une condition suffisante : sans
// décision ADMIS du moteur, aucun étudiant n'est éligible.

const db = require('../config/db.config');
const attestations = require('./attestationData.service');
const regles = require('./diplomeRegles.service');

const STATUT = Object.freeze({
  ELIGIBLE: 'ELIGIBLE',
  EN_ATTENTE_DECISION: 'EN_ATTENTE_DECISION',
  A_COMPLETER: 'A_COMPLETER',
  INDETERMINABLE: 'INDETERMINABLE',
  NON_ELIGIBLE: 'NON_ELIGIBLE'
});
// Statuts qui autorisent un APERÇU (jamais une génération) : le seul obstacle est une
// règle que l'établissement n'a pas encore tranchée.
const STATUTS_APERCU = [STATUT.ELIGIBLE, STATUT.EN_ATTENTE_DECISION];

const CONDITIONS_ACADEMIQUES = ['DECISION', 'NOTES_COMPLETES', 'SOUTENANCE_NOTEE', 'MEMOIRE_VALIDE',
  'SCOLARITE_SOLDEE', 'ANNEES_ANTERIEURES'];

function erreur(statut, message, details) {
  const e = new Error(message);
  e.statusCode = statut;
  if (details) e.details = details;
  return e;
}

// Applique une règle (true / false / null) à un fait (true / false / null = inconnu).
function appliquer(code, libelle, regle, fait, { detailOk = null, detailKo = null, detailInconnu = null } = {}) {
  const c = (statut, detail) => ({ code, libelle, statut, detail });
  if (regle === false) return c('OK', 'non exigé (règle décidée)');
  if (fait === true) return c('OK', detailOk);
  if (fait === null || fait === undefined) {
    return regle === true ? c('NON_VERIFIABLE', detailInconnu) : c('NON_DECIDE', `${detailInconnu || 'donnée absente'} ; règle non décidée`);
  }
  return regle === true ? c('KO', detailKo) : c('NON_DECIDE', `${detailKo} ; exigence non décidée`);
}

function conditionDecision(ligne, r) {
  const d = ligne.decision;
  const c = (statut, detail) => ({ code: 'DECISION', libelle: 'Décision du jury (moteur PV)', statut, detail });
  if (d === 'ADMIS') return c('OK', 'ADMIS');
  if (d === 'DÉROGÉ') {
    if (r.admet_deroges === true) return c('OK', 'DÉROGÉ, admis par la règle décidée');
    if (r.admet_deroges === false) return c('KO', 'DÉROGÉ, non admis par la règle décidée');
    return c('NON_DECIDE', "DÉROGÉ : l'admission des dérogés au diplôme n'est pas décidée (D3)");
  }
  if (d === 'AJOURNÉ') return c('KO', 'AJOURNÉ');
  return c('NON_VERIFIABLE', ligne.motif || `résultat non établi (${d ?? 'aucune décision'})`);
}

function qualifierDiplome(ligne, extra, r) {
  const diag = ligne.diagnostic || null;
  const conditions = [conditionDecision(ligne, r)];

  conditions.push(appliquer('NOTES_COMPLETES', 'Toutes les matières notées', r.exige_notes_completes,
    diag ? diag.matieres_sans_note === 0 : null,
    { detailOk: diag ? `${diag.matieres_total} matière(s) notée(s)` : null,
      detailKo: diag ? `${diag.matieres_sans_note} matière(s) sans note sur ${diag.matieres_total}` : null,
      detailInconnu: 'détail des notes indisponible' }));

  const soutenances = diag ? diag.soutenances : [];
  conditions.push(appliquer('SOUTENANCE_NOTEE', 'Soutenance notée', r.exige_soutenance_notee,
    !diag || soutenances.length === 0 ? null : soutenances.every(s => s.notee),
    { detailOk: soutenances.map(s => s.nom).join(', '),
      detailKo: `soutenance sans note : ${soutenances.filter(s => !s.notee).map(s => s.nom).join(', ')}`,
      detailInconnu: 'aucune matière de soutenance repérée dans la maquette (repérage par libellé)' }));

  conditions.push(appliquer('MEMOIRE_VALIDE', 'Mémoire validé', r.exige_memoire_valide,
    extra.memoire ? extra.memoire === 'valide' : false,
    { detailOk: 'mémoire au statut « valide »',
      detailKo: extra.memoire ? `mémoire au statut « ${extra.memoire} »` : 'aucun mémoire déposé pour cette année' }));

  conditions.push(appliquer('SCOLARITE_SOLDEE', 'Scolarité soldée', r.exige_scolarite_soldee,
    extra.statut_paiement ? extra.statut_paiement === 'SOLDE' : null,
    { detailOk: 'SOLDE', detailKo: `statut « ${extra.statut_paiement} »`, detailInconnu: 'statut de paiement absent' }));

  // Aucune donnée des années antérieures n'existe (notes 2025-2026 seulement) : le fait
  // est toujours inconnu.
  conditions.push(appliquer('ANNEES_ANTERIEURES', 'Validation des années antérieures du cycle', r.exige_annees_anterieures,
    null, { detailInconnu: 'aucun résultat des années antérieures en base' }));

  const dossier = (code, libelle, ok, detailKo) => ({ code, libelle, statut: ok ? 'OK' : 'KO', detail: ok ? null : detailKo });
  conditions.push(dossier('IDENTIFIANT', 'Identifiant officiel (IP Ministère ou code unique)', !!ligne.identifiant,
    'ni IP Ministère ni code unique'));
  conditions.push(dossier('MATRICULE', 'Matricule IIPEA (clé de la référence)', !!String(ligne.matricule || '').trim(),
    'matricule IIPEA absent'));
  conditions.push(dossier('ETAT_CIVIL', 'Date et lieu de naissance', !!(extra.date_naissance && String(extra.lieu_naissance || '').trim()),
    'date ou lieu de naissance absent'));
  conditions.push(dossier('SITE_COHERENT', 'Rattachement de site cohérent', !ligne.site_incoherent,
    "site du dossier différent du site du niveau de l'année"));

  const de = (codes, statut) => conditions.some(c => codes.includes(c.code) && c.statut === statut);
  const tous = conditions.map(c => c.code);
  let statut = STATUT.ELIGIBLE;
  if (de(CONDITIONS_ACADEMIQUES, 'KO')) statut = STATUT.NON_ELIGIBLE;
  else if (de(tous, 'NON_VERIFIABLE')) statut = STATUT.INDETERMINABLE;
  else if (de(tous, 'KO')) statut = STATUT.A_COMPLETER;
  else if (de(tous, 'NON_DECIDE')) statut = STATUT.EN_ATTENTE_DECISION;

  const motif = conditions.filter(c => c.statut !== 'OK')
    .map(c => `${c.libelle} : ${c.statut}${c.detail ? ` (${c.detail})` : ''}`).join(' ; ') || null;
  return { statut, motif, conditions };
}

// Données complémentaires, lues en une requête par nature pour toute la population.
async function complements(ids, anneeAcademiqueId, typeCode) {
  if (!ids.length) return new Map();
  const [paiement, memoires, civil, diplomes] = await Promise.all([
    db.query(`SELECT id, statut_paiement FROM vue_position_academique
               WHERE id = ANY($1::int[]) AND annee_academique_id = $2`, [ids, anneeAcademiqueId]),
    // Meilleur statut de mémoire de l'année : valide > en_attente > encours > rejete.
    db.query(`SELECT DISTINCT ON (etudiant_id) etudiant_id, statut FROM memoire
               WHERE etudiant_id = ANY($1::int[]) AND annee_academique_id = $2
               ORDER BY etudiant_id, CASE statut WHEN 'valide' THEN 0 WHEN 'en_attente' THEN 1 WHEN 'encours' THEN 2 ELSE 3 END, id DESC`,
    [ids, anneeAcademiqueId]),
    attestations.etatCivil(ids),
    // Diplôme de CE type déjà en vigueur, quelle que soit l'année (unicité D17 provisoire).
    db.query(`SELECT d.etudiant_id, d.numero_document, d.annee_academique_id, d.filiere_id, d.session_jury_id,
                     (r.id IS NOT NULL) AS remis
                FROM document_delivre d LEFT JOIN diplome_remise r ON r.document_id = d.id
               WHERE d.etudiant_id = ANY($1::int[]) AND d.type_code = $2 AND d.statut = 'delivre'`, [ids, typeCode])
  ]);
  const m = new Map(ids.map(id => [Number(id), { diplomes: [] }]));
  for (const r of paiement.rows) m.get(Number(r.id)).statut_paiement = r.statut_paiement;
  for (const r of memoires.rows) m.get(Number(r.etudiant_id)).memoire = r.statut;
  for (const [id, c] of civil) Object.assign(m.get(Number(id)), { date_naissance: c.date_naissance, lieu_naissance: c.lieu_naissance, sexe: c.sexe });
  for (const r of diplomes.rows) m.get(Number(r.etudiant_id)).diplomes.push(r);
  return m;
}

async function niveauLibelle(niveauId) {
  const { rows: [n] } = await db.query('SELECT libelle FROM niveau WHERE id = $1', [niveauId]);
  return n ? n.libelle : null;
}

// Type de diplôme d'une combinaison, avant tout calcul lourd.
async function typeDeLaCombinaison(niveauId) {
  const libelle = await niveauLibelle(niveauId);
  const typeCode = regles.typePourNiveau(libelle);
  if (!typeCode) {
    throw erreur(400, `Niveau « ${libelle ?? niveauId} » : aucun diplôme n'est défini pour ce niveau.`,
      { niveaux_diplomants: regles.NIVEAUX_DIPLOMANTS });
  }
  return typeCode;
}

async function listerEligibles({ anneeAcademiqueId, filiereId, niveauId, perimetre }) {
  const typeCode = await typeDeLaCombinaison(niveauId);
  const r = regles.reglesDuType(typeCode);
  const base = await attestations.listerEligibles({ anneeAcademiqueId, filiereId, niveauId, perimetre });

  const ids = base.population.map(l => l.etudiant_id);
  const extra = await complements(ids, anneeAcademiqueId, typeCode);
  const population = base.population.map(l => {
    const x = extra.get(Number(l.etudiant_id)) || { diplomes: [] };
    const q = qualifierDiplome(l, x, r);
    const existant = x.diplomes.find(d => Number(d.filiere_id) === Number(filiereId)) || null;
    return {
      etudiant_id: l.etudiant_id,
      matricule: l.matricule,
      identifiant: l.identifiant,
      nom: l.nom,
      prenoms: l.prenoms,
      groupe: l.groupe,
      decision: l.decision,
      moyenne_generale: l.moyenne_generale ?? null,
      credits_valides: l.credits_valides ?? null,
      credits_total: l.credits_total ?? null,
      type_traitement: l.type_traitement ?? null,
      site_incoherent: l.site_incoherent,
      statut_diplome: q.statut,
      motif: q.motif,
      conditions: q.conditions,
      diagnostic: l.diagnostic,
      diplome_existant: existant && { numero: existant.numero_document, annee_academique_id: existant.annee_academique_id,
        session_jury_id: existant.session_jury_id, remis: existant.remis }
    };
  });
  const compte = (s) => population.filter(l => l.statut_diplome === s).length;
  return {
    type_code: typeCode,
    grade: regles.TYPES[typeCode].grade,
    parametrage_source: regles.source(),
    manques_parametrage: regles.manquesParametrage(typeCode),
    contexte: base.contexte,
    population,
    recapitulatif: {
      total: population.length,
      eligibles: compte(STATUT.ELIGIBLE),
      en_attente_decision: compte(STATUT.EN_ATTENTE_DECISION),
      a_completer: compte(STATUT.A_COMPLETER),
      indeterminables: compte(STATUT.INDETERMINABLE),
      non_eligibles: compte(STATUT.NON_ELIGIBLE),
      deja_delivres: population.filter(l => l.diplome_existant).length
    }
  };
}

const prefixes = async () => {
  const { rows } = await db.query("SELECT code, prefixe_numero, libelle FROM type_document_delivre WHERE left(code, 8) = 'DIPLOME_'");
  return new Map(rows.map(r => [r.code, r]));
};

// Référence provisoire (D10) : même convention que les attestations, préfixe du type.
function referenceDiplome(prefixe, contexte, matricule) {
  const annee = String(contexte.annee_academique || '').replace(/[^0-9]/g, '').slice(0, 8);
  return `IIPEA-${prefixe}-${annee}-${String(matricule).trim().toUpperCase()}`;
}

// Population qualifiée + contrôle de la sélection. `pourApercu` élargit aux statuts
// bloqués seulement par une règle non décidée — jamais pour une génération.
async function donneesDiplomes({ anneeAcademiqueId, filiereId, niveauId, etudiantIds, perimetre, pourApercu = false }) {
  const liste = await listerEligibles({ anneeAcademiqueId, filiereId, niveauId, perimetre });
  if (!liste.contexte) throw erreur(404, 'Aucun étudiant inscrit pour cette combinaison année / filière / niveau.');

  const demandes = new Set(etudiantIds.map(Number));
  const introuvables = [...demandes].filter(id => !liste.population.some(l => l.etudiant_id === id));
  if (introuvables.length) {
    const e = erreur(400, 'Des étudiants demandés ne font pas partie de cette population.', { etudiant_ids: introuvables });
    e.code = 'HORS_POPULATION';
    throw e;
  }
  const retenus = liste.population.filter(l => demandes.has(l.etudiant_id));
  const acceptes = pourApercu ? STATUTS_APERCU : [STATUT.ELIGIBLE];
  const refuses = retenus.filter(l => !acceptes.includes(l.statut_diplome));
  if (refuses.length) {
    throw erreur(409, pourApercu
      ? 'Aperçu refusé : des étudiants sélectionnés ne remplissent pas les conditions établies.'
      : 'Génération refusée : des étudiants sélectionnés ne sont pas éligibles au diplôme.', {
      refuses: refuses.map(l => ({ etudiant_id: l.etudiant_id, matricule: l.matricule, nom: `${l.nom} ${l.prenoms}`,
        statut: l.statut_diplome, decision: l.decision, motif: l.motif }))
    });
  }

  const typeCode = liste.type_code;
  const r = regles.reglesDuType(typeCode);
  const type = (await prefixes()).get(typeCode);
  const civil = await attestations.etatCivil(retenus.map(l => l.etudiant_id));
  const ctx = liste.contexte;

  const documents = retenus.map(l => {
    const etat = civil.get(l.etudiant_id) || {};
    const matricule = String(l.matricule || '').trim();
    return {
      etudiant_id: l.etudiant_id,
      reference: matricule ? referenceDiplome(type.prefixe_numero, ctx, matricule) : null,
      titulaire: {
        nom: l.nom,
        prenoms: l.prenoms,
        identifiant: l.identifiant,
        matricule: l.matricule,
        civilite: attestations.civilite(etat.sexe),
        date_naissance: attestations.dateFr(etat.date_naissance),
        lieu_naissance: etat.lieu_naissance || null
      },
      cursus: {
        annee_academique: ctx.annee_academique,
        filiere: ctx.filiere,
        filiere_sigle: ctx.filiere_sigle,
        niveau: ctx.niveau,
        type_filiere: ctx.type_filiere,
        type_code: typeCode,
        grade: regles.TYPES[typeCode].grade,
        diplome: type.libelle,
        intitule: attestations.intituleDiplome(ctx)
      },
      resultat: {
        decision: l.decision,
        moyenne_generale: l.moyenne_generale,
        credits_valides: l.credits_valides,
        credits_total: l.credits_total,
        mention: regles.mention(r.regle_mention, l.moyenne_generale),
        regle_mention: r.regle_mention ?? null
      },
      // Non imprimé : sur quelles conditions le diplôme a été établi.
      conditions: l.conditions,
      statut_diplome: l.statut_diplome,
      diagnostic: l.diagnostic
    };
  });

  return {
    type_code: typeCode,
    type_libelle: type.libelle,
    contexte: ctx,
    documents,
    regles: r,
    institution: attestations.INSTITUTION,
    manques: [
      ...regles.manquesParametrage(typeCode),
      ...(pourApercu ? [...new Set(retenus.flatMap(l => l.conditions.filter(c => c.statut === 'NON_DECIDE').map(c => `${c.libelle} : règle non décidée`)))] : [])
    ]
  };
}

// Périmètre d'un étudiant pour une année : site historique (niveau) et école (filière).
async function positionDansPerimetre(etudiantId, anneeAcademiqueId, perimetre) {
  const { rows: [p] } = await db.query(`
    SELECT v.id, v.nom, v.prenoms, v.matricule_iipea, v.niveau_id, v.id_filiere AS filiere_id, n.libelle AS niveau_libelle,
           f.nom AS filiere_nom, d.ecole_id, n.site_id, v.statut_paiement, v.scolarite_restante, g.nom AS groupe_nom
      FROM vue_position_academique v
      JOIN niveau n ON n.id = v.niveau_id
      LEFT JOIN filiere f ON f.id = v.id_filiere
      LEFT JOIN departement d ON d.id = f.departement_id
      LEFT JOIN groupe g ON g.id = v.groupe_id
     WHERE v.id = $1 AND v.annee_academique_id = $2 AND v.standing = 'Inscrit'
       AND n.site_id = $3 AND ($4::int IS NULL OR d.ecole_id = $4)`,
  [etudiantId, anneeAcademiqueId, perimetre.siteId, perimetre.ecoleScope]);
  return p || null;
}

// Situation académique d'un étudiant : lecture seule, rien n'est calculé ici.
async function situation(etudiantId, anneeAcademiqueId, perimetre) {
  const pos = await positionDansPerimetre(etudiantId, anneeAcademiqueId, perimetre);
  if (!pos) throw erreur(404, 'Aucun étudiant correspondant dans votre périmètre.');
  const pv = require('../controllers/PV.controller');
  let resultat = null; let erreurCalcul = null;
  try {
    const r = await pv.calculerResultatsAnnuelsEtudiant(Number(etudiantId), Number(anneeAcademiqueId));
    resultat = {
      type_traitement: r.type_traitement, decision: r.decision, moyenne_generale: r.moyenne_generale,
      credits_valides: r.credits_valides, credits_total: r.credits_total,
      s1: { moyenne: r.moyenne_s1, credits: r.credits_s1, credits_total: r.credits_s1_total, decision: r.decision_s1 },
      s2: { moyenne: r.moyenne_s2, credits: r.credits_s2, credits_total: r.credits_s2_total, decision: r.decision_s2 },
      ues: (r.ues || []).map(u => ({
        ue_id: u.ue_id, libelle: u.ue_libelle || u.libelle, semestre_id: u.semestre_id, credits: u.credits,
        credits_valides: u.credits_valides, moyenne: u.moyenne, valide: u.valide,
        matieres: (u.matieres || []).map(m => ({ nom: m.nom, coefficient: m.coefficient, moyenne: m.moyenne, a_note: m.a_note, valide: m.valide, non_classe: !!m.non_classe }))
      }))
    };
  } catch (e) { erreurCalcul = e.message; }
  const [{ rows: memoires }, { rows: documents }] = await Promise.all([
    db.query('SELECT id, theme, statut, date_depot, date_traitement FROM memoire WHERE etudiant_id = $1 AND annee_academique_id = $2 ORDER BY id DESC', [etudiantId, anneeAcademiqueId]),
    db.query(`SELECT d.numero_document, d.type_code, t.libelle AS type_libelle, d.statut, d.version, d.emis_le,
                     a.annee AS annee_libelle, (r.id IS NOT NULL) AS remis
                FROM document_delivre d JOIN type_document_delivre t ON t.code = d.type_code
                JOIN anneeacademique a ON a.id = d.annee_academique_id
                LEFT JOIN diplome_remise r ON r.document_id = d.id
               WHERE d.etudiant_id = $1 AND d.site_id = $2 AND ($3::int IS NULL OR d.ecole_id = $3)
               ORDER BY d.emis_le DESC`, [etudiantId, perimetre.siteId, perimetre.ecoleScope])
  ]);
  return {
    etudiant: { id: pos.id, nom: pos.nom, prenoms: pos.prenoms, matricule: pos.matricule_iipea, groupe: pos.groupe_nom },
    position: { niveau_id: pos.niveau_id, niveau: pos.niveau_libelle, filiere_id: pos.filiere_id, filiere: pos.filiere_nom },
    scolarite: { statut_paiement: pos.statut_paiement, reste: pos.scolarite_restante },
    resultat,
    erreur_calcul: erreurCalcul,
    memoires,
    documents
  };
}

module.exports = {
  STATUT,
  STATUTS_APERCU,
  qualifierDiplome,
  typeDeLaCombinaison,
  listerEligibles,
  donneesDiplomes,
  referenceDiplome,
  situation
};

// ============================================================================
//  Événement `notes_validees` (B → A, contrat v0.2)
//
//  Seul le visa de l'autorité académique de B émet cet événement : une note non validée dans B
//  n'arrive jamais dans A. A enregistre le lot dans `integration_b_lot_notes` et ses lignes dans
//  `integration_b_note` (migration 002), sans `professeur` ni `enseignement` : le lot est
//  rattaché à l'affectation publiée par B (`integration_b_affectation`).
//
//  Règles :
//  - le lot exige une affectation ACTIVE du même enseignant de B sur ce module, ce groupe et
//    cette année (sinon AFFECTATION_INCONNUE, lot entier rejeté) ;
//  - refus ligne par ligne : MATRICULE_INCONNU, ETUDIANT_HORS_GROUPE, VALEUR_HORS_BAREME,
//    NOTE_VERROUILLEE (ligne en vigueur verrouillée par A, ou étudiant/matière/année couvert par
//    un PV clôturé dans A — migration 003) ; les autres lignes sont intégrées ;
//  - versions : chaque version est conservée ; la plus récente acceptée devient « officielle »
//    et la précédente « remplacée ». Pour chaque étudiant, la ligne en vigueur est la dernière
//    acceptée : une ligne refusée laisse la précédente en vigueur. Une version plus ancienne
//    que la version officielle est rejetée (VERSION_OBSOLETE).
// ============================================================================

const { controle, ErreurEvenement } = require('./controle');
const referentiel = require('./referentielA');
const affectations = require('./affectations');
const pvCloture = require('../pvCloture.service');

const MOTIFS = new Set(['ABS', 'ABJ', 'DISP', 'NR']);
const COMPOSANTES = new Set(['note1', 'note2', 'partiel']);

function valider(corps) {
  controle.enveloppe(corps, { validateur: true });
  const d = corps.donnees;
  controle.objet(d.lot, 'donnees.lot');
  controle.uuid(d.lot.reference, 'donnees.lot.reference');
  controle.entier(d.lot.version, 'donnees.lot.version');
  if (d.lot.version_remplacee !== null) controle.entier(d.lot.version_remplacee, 'donnees.lot.version_remplacee');
  if (d.lot.version !== corps.version) {
    throw new ErreurEvenement(400, 'CORPS_INVALIDE', 'La version de l’enveloppe diffère de celle du lot.');
  }
  const e = controle.objet(d.evaluation, 'donnees.evaluation');
  controle.idA(e.module_id, 'donnees.evaluation.module_id');
  controle.idA(e.groupe_id, 'donnees.evaluation.groupe_id');
  controle.idA(e.annee_id, 'donnees.evaluation.annee_id');
  controle.semestre(e.semestre, 'donnees.evaluation.semestre');
  if (e.session_id != null) controle.idA(e.session_id, 'donnees.evaluation.session_id');
  if (!COMPOSANTES.has(e.composante)) {
    throw new ErreurEvenement(400, 'CORPS_INVALIDE', 'Champ « donnees.evaluation.composante » hors contrat.');
  }
  if (typeof e.bareme !== 'number' || !(e.bareme > 0)) {
    throw new ErreurEvenement(400, 'CORPS_INVALIDE', 'Champ « donnees.evaluation.bareme » : nombre > 0 attendu.');
  }
  controle.uuid(d.enseignant_reference, 'donnees.enseignant_reference');
  controle.dateHeure(d.valide_le, 'donnees.valide_le');
  if (!Array.isArray(d.lignes) || d.lignes.length === 0) {
    throw new ErreurEvenement(400, 'CORPS_INVALIDE', 'Champ « donnees.lignes » : au moins une ligne.');
  }
  const vus = new Set();
  d.lignes.forEach((l, i) => {
    const chemin = `donnees.lignes[${i}]`;
    controle.objet(l, chemin);
    controle.texte(l.matricule_iipea, `${chemin}.matricule_iipea`, { max: 64 });
    controle.idA(l.etudiant_id, `${chemin}.etudiant_id`);
    const avecValeur = typeof l.valeur === 'number' && l.valeur >= 0 && l.motif_absence === null;
    const avecMotif = l.valeur === null && MOTIFS.has(l.motif_absence);
    if (!avecValeur && !avecMotif) {
      throw new ErreurEvenement(400, 'CORPS_INVALIDE', `${chemin} : une valeur OU un motif d’absence.`);
    }
    if (vus.has(l.etudiant_id)) throw new ErreurEvenement(400, 'CORPS_INVALIDE', `${chemin} : étudiant en double.`);
    vus.add(l.etudiant_id);
  });
}

const surVingt = (valeur, bareme) => Math.round((valeur * 2000) / bareme) / 100;

async function traiter(client, corps, evenement) {
  const d = corps.donnees;
  const e = d.evaluation;
  const reference = d.lot.reference.toLowerCase();
  const enseignantReference = d.enseignant_reference.toLowerCase();

  // Aucune note ne s'intègre pendant la clôture d'un PV (verrou consultatif partagé, migration 003).
  await pvCloture.attendreClotureEnCours(client);
  const { cible, rejet } = await referentiel.resoudreCible(client, e, reference);
  if (rejet) return { statut: 'rejete', rejets: [rejet] };
  const affectation = await affectations.enVigueur(client, {
    enseignantReference, matiereId: cible.matiereId, groupeId: cible.groupeId, anneeId: cible.anneeId,
  });
  if (!affectation) {
    return { statut: 'rejete', rejets: [{ ligne: reference, code: 'AFFECTATION_INCONNUE',
      message: "Aucune affectation active de cet enseignant sur ce module et ce groupe n'a été publiée." }] };
  }
  if (affectation.semestre !== e.semestre) {
    return { statut: 'rejete', rejets: [{ ligne: reference, code: 'AUTRE',
      message: `Semestre ${e.semestre} différent de celui de l'affectation (${affectation.semestre}).` }] };
  }

  // Versions du lot, verrouillées pour toute la durée du traitement.
  const { rows: versions } = await client.query(
    'SELECT id, version, statut FROM integration_b_lot_notes WHERE reference = $1 ORDER BY version FOR UPDATE',
    [reference]
  );
  const officiel = versions.find((v) => v.statut === 'officiel') || null;
  if (versions.some((v) => v.version === d.lot.version) || (officiel && officiel.version > d.lot.version)) {
    return { statut: 'rejete', rejets: [{ ligne: reference, code: 'VERSION_OBSOLETE',
      message: `Version ${d.lot.version} reçue ; la version ${officiel ? officiel.version : '?'} est en vigueur.` }] };
  }

  // Lignes en vigueur de ce lot (toutes versions confondues), par étudiant.
  const { rows: enVigueur } = await client.query(
    `SELECT n.id, n.etudiant_id, n.verrouillee_le
       FROM integration_b_note n JOIN integration_b_lot_notes l ON l.id = n.lot_id
      WHERE l.reference = $1 AND n.officielle`, [reference]
  );
  const vigueurParEtudiant = new Map(enVigueur.map((n) => [n.etudiant_id, n]));

  const rejets = [];
  const lignes = [];
  for (const l of d.lignes) {
    const etudiant = await referentiel.etudiant(client, l.etudiant_id);
    if (!etudiant || etudiant.matricule_iipea !== l.matricule_iipea) {
      rejets.push({ ligne: l.matricule_iipea, code: 'MATRICULE_INCONNU',
        message: 'Étudiant inconnu de MyIIPEA ou matricule différent.' });
      continue;
    }
    const ligne = {
      etudiantId: etudiant.id, etudiantUuid: etudiant.uuid, matricule: etudiant.matricule_iipea,
      valeur: l.valeur, surVingt: l.valeur === null ? null : surVingt(l.valeur, e.bareme),
      motif: l.motif_absence, rejet: null,
    };
    const precedente = vigueurParEtudiant.get(etudiant.id);
    if (!(await referentiel.appartientAuGroupe(client, etudiant.id, cible.groupeId))) {
      ligne.rejet = { code: 'ETUDIANT_HORS_GROUPE', message: "L'étudiant n'appartient pas à ce groupe dans MyIIPEA." };
    } else if (l.valeur !== null && l.valeur > e.bareme) {
      ligne.rejet = { code: 'VALEUR_HORS_BAREME', message: `Note supérieure au barème (${e.bareme}).` };
    } else if (precedente && precedente.verrouillee_le) {
      ligne.rejet = { code: 'NOTE_VERROUILLEE',
        message: 'Note déjà verrouillée dans MyIIPEA (utilisée dans un PV ou validée) : la correction est refusée.' };
    } else if (await pvCloture.perimetreClos(client,
      { etudiantId: etudiant.id, matiereId: cible.matiereId, anneeId: cible.anneeId })) {
      ligne.rejet = { code: 'NOTE_VERROUILLEE',
        message: 'PV clôturé dans MyIIPEA pour cet étudiant, cette matière et cette année : la note est refusée.' };
    }
    if (ligne.rejet) rejets.push({ ligne: l.matricule_iipea, ...ligne.rejet });
    lignes.push(ligne);
  }
  const acceptees = lignes.filter((l) => !l.rejet);
  if (acceptees.length === 0) return { statut: 'rejete', rejets };

  // Remplacement de la version officielle, puis enregistrement de la nouvelle.
  if (officiel) {
    await client.query(
      "UPDATE integration_b_lot_notes SET statut = 'remplace', remplace_le = now() WHERE id = $1", [officiel.id]
    );
  }
  const { rows: [lot] } = await client.query(
    `INSERT INTO integration_b_lot_notes (reference, version, version_remplacee, statut, affectation_id,
       enseignant_reference, module_uuid, matiere_id, groupe_uuid, groupe_id, annee_uuid,
       anneeacademique_id, semestre, session_ref, composante, bareme, valide_le,
       validateur_reference, validateur_nom_affiche, evenement_id)
     VALUES ($1, $2, $3, 'officiel', $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)
     RETURNING id`,
    [reference, d.lot.version, d.lot.version_remplacee, affectation.id, enseignantReference,
      e.module_id, cible.matiereId, e.groupe_id, cible.groupeId, e.annee_id, cible.anneeId,
      e.semestre, e.session_id ?? null, e.composante, e.bareme, d.valide_le,
      corps.validateur.reference.toLowerCase(), corps.validateur.nom_affiche.trim(), evenement.id]
  );
  for (const l of lignes) {
    // Une valeur hors barème n'a pas d'équivalent sur 20 valide (contrainte 0–20) : elle n'est
    // pas enregistrée comme note. Elle reste tracée dans l'événement reçu (integration_b_evenement)
    // et dans les rejets renvoyés à B ; sans ce saut, tout le lot échouait sur la contrainte.
    if (l.rejet && l.rejet.code === 'VALEUR_HORS_BAREME') continue;
    const precedente = vigueurParEtudiant.get(l.etudiantId);
    if (!l.rejet && precedente) {
      await client.query('UPDATE integration_b_note SET officielle = false WHERE id = $1', [precedente.id]);
    }
    await client.query(
      `INSERT INTO integration_b_note (lot_id, etudiant_id, etudiant_uuid, matricule_iipea, valeur,
         valeur_sur_20, motif_absence, officielle, rejet_code)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [lot.id, l.etudiantId, l.etudiantUuid, l.matricule, l.valeur, l.surVingt, l.motif,
        !l.rejet, l.rejet ? l.rejet.code : null]
    );
  }
  return { statut: rejets.length ? 'rejete_partiellement' : 'integre', rejets };
}

/**
 * Verrou posé par A sur des notes en vigueur (utilisées dans un PV, validées par un jury…) :
 * toute correction ultérieure de B sur ces lignes est refusée (NOTE_VERROUILLEE). Jamais levé.
 */
async function verrouiller(client, { lotReference, etudiantIds = null, motif }) {
  if (!motif || !String(motif).trim()) throw new Error('Le motif du verrou est obligatoire.');
  const { rowCount } = await client.query(
    `UPDATE integration_b_note n SET verrouillee_le = now(), verrou_motif = $3
       FROM integration_b_lot_notes l
      WHERE l.id = n.lot_id AND l.reference = $1 AND n.officielle AND n.verrouillee_le IS NULL
        AND ($2::int[] IS NULL OR n.etudiant_id = ANY($2::int[]))`,
    [lotReference, etudiantIds, String(motif).trim()]
  );
  return rowCount;
}

module.exports = { valider, traiter, verrouiller };

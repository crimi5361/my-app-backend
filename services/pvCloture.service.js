// ============================================================================
//  Clôture des PV et verrouillage des notes utilisées (migration 003)
//
//  La consultation d'un PV (GET) reste sans effet de bord. La CLÔTURE est un acte explicite
//  (POST, rôles admin ou scolarite, motif obligatoire) qui, dans une seule transaction :
//  1. prend le verrou consultatif exclusif des notes (aucune écriture de note de A ou de B ne
//     peut s'intercaler : les déclencheurs de la migration 003 prennent ce verrou en partagé) ;
//  2. recalcule le PV avec exactement le calcul de la consultation ;
//  3. enregistre l'instantané des résultats et son empreinte SHA-256 (pv_cloture) ;
//  4. enregistre les notes utilisées (pv_cloture_note) et leur périmètre (pv_cloture_perimetre) ;
//  5. pose verrouillee_le sur les notes de B utilisées (jamais levé : migration 002).
//  Ensuite, la base refuse toute modification ou suppression d'une note utilisée et toute
//  nouvelle note (A ou B) sur le même (étudiant, matière, année) — même en SQL direct.
// ============================================================================

const crypto = require('crypto');

const CLE_VERROU = '4823150917'; // = pv_cloture_cle_verrou() (migration 003)
const ROLES_AUTORISES = ['admin', 'scolarite'];
const MOTIF_MAX = 1000;

class ErreurCloture extends Error {
  constructor(statut, code, message) {
    super(message);
    this.statut = statut;
    this.code = code;
  }
}

const DUREE_CACHE_MS = 60 * 1000;
let presence = { valeur: null, le: 0 };

/** Migration 003 appliquée ? (mémorisé 60 s ; sans elle, A se comporte comme avant). */
async function tablesDisponibles(executeur) {
  if (presence.valeur !== null && Date.now() - presence.le < DUREE_CACHE_MS) return presence.valeur;
  const { rows } = await executeur.query(
    "SELECT to_regclass('public.pv_cloture_perimetre') IS NOT NULL AS ok"
  );
  presence = { valeur: rows[0].ok, le: Date.now() };
  return presence.valeur;
}

function reinitialiserCache() {
  presence = { valeur: null, le: 0 };
}

const matieresDe = (resultatsEtudiants) => {
  const liste = [];
  for (const etudiant of resultatsEtudiants || []) {
    for (const ue of etudiant.ues || []) {
      for (const matiere of ue.matieres || []) liste.push({ etudiant, matiere });
    }
  }
  return liste;
};

/** Décompte des provenances de notes d'un PV (affichage et contrôle). */
function compterProvenance(resultatsEtudiants) {
  const total = { notes_a: 0, notes_b: 0, notes_mixtes: 0, absences_b: 0 };
  for (const { matiere } of matieresDe(resultatsEtudiants)) {
    if (matiere.source_note === 'A' && matiere.a_note) total.notes_a += 1;
    else if (matiere.source_note === 'B' && matiere.a_note) total.notes_b += 1;
    else if (matiere.source_note === 'A+B') total.notes_mixtes += 1;
    if (matiere.motifs_absence && Object.keys(matiere.motifs_absence).length > 0) total.absences_b += 1;
  }
  return total;
}

async function lireCloture(executeur, groupeId, semestreId = null) {
  if (!(await tablesDisponibles(executeur))) return null;
  const { rows } = await executeur.query(
    `SELECT id, cloture_le, cloture_par_id, cloture_par_role, motif, nb_etudiants, nb_notes_a,
            nb_notes_b, empreinte
       FROM pv_cloture WHERE groupe_id = $1 AND COALESCE(semestre_id, 0) = COALESCE($2::int, 0)`,
    [groupeId, semestreId === null || semestreId === undefined ? null : parseInt(semestreId, 10)]
  );
  return rows[0] || null;
}

/** Notes réellement utilisées par un PV calculé, et leur périmètre (étudiant, matière, année). */
function collecterNotesUtilisees(resultatsEtudiants) {
  const notesA = new Set();
  const notesB = new Set();
  const perimetre = new Map();
  const sansAnnee = new Set();
  for (const { etudiant, matiere } of matieresDe(resultatsEtudiants)) {
    const notesDeB = matiere.notes_b || [];
    if (!matiere.a_note && notesDeB.length === 0) continue;
    if (matiere.note_a_id) notesA.add(String(matiere.note_a_id));
    for (const nb of notesDeB) notesB.add(String(nb.note_id));
    if (!etudiant.annee_academique_id) {
      sansAnnee.add(etudiant.matricule_iipea || etudiant.etudiant_id);
      continue;
    }
    const k = `${etudiant.etudiant_id}|${matiere.matiere_id}|${etudiant.annee_academique_id}`;
    perimetre.set(k, [etudiant.etudiant_id, matiere.matiere_id, etudiant.annee_academique_id]);
  }
  return { notesA: [...notesA], notesB: [...notesB], perimetre: [...perimetre.values()], sansAnnee: [...sansAnnee] };
}

/**
 * Clôture d'un PV de groupe. `construirePV` : () => payload du PV (même fonction que le GET).
 * Erreurs : ErreurCloture (403 ROLE, 400 MOTIF, 404 GROUPE, 409 PV_DEJA_CLOTURE / PV_VIDE /
 * ANNEE_INCONNUE / NOTE_B_REMPLACEE, 503 MIGRATION_003_ABSENTE).
 */
async function cloturer(pool, { groupeId, semestreId = null, motif, utilisateur, construirePV }) {
  if (!utilisateur || !ROLES_AUTORISES.includes(utilisateur.role)) {
    throw new ErreurCloture(403, 'ROLE', 'Clôture d’un PV réservée aux rôles admin et scolarite.');
  }
  const motifNet = typeof motif === 'string' ? motif.trim() : '';
  if (!motifNet || motifNet.length > MOTIF_MAX) {
    throw new ErreurCloture(400, 'MOTIF', `Motif obligatoire (référence de la délibération), ${MOTIF_MAX} caractères au plus.`);
  }
  if (!Number.isInteger(groupeId) || (semestreId !== null && ![1, 2].includes(semestreId))) {
    throw new ErreurCloture(400, 'PARAMETRES', 'Groupe ou semestre invalide.');
  }
  if (!(await tablesDisponibles(pool))) {
    throw new ErreurCloture(503, 'MIGRATION_003_ABSENTE', 'La clôture des PV exige la migration 003.');
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [CLE_VERROU]);

    const deja = await lireCloture(client, groupeId, semestreId);
    if (deja) {
      throw new ErreurCloture(409, 'PV_DEJA_CLOTURE',
        `PV déjà clôturé (n° ${deja.id}, le ${new Date(deja.cloture_le).toISOString()}).`);
    }

    const pv = await construirePV();
    if (!pv) throw new ErreurCloture(404, 'GROUPE', `Groupe ${groupeId} non trouvé.`);
    if (!pv.etudiants || pv.etudiants.length === 0) {
      throw new ErreurCloture(409, 'PV_VIDE', 'Aucun étudiant inscrit dans ce groupe : rien à clôturer.');
    }
    const { notesA, notesB, perimetre, sansAnnee } = collecterNotesUtilisees(pv.etudiants);
    if (sansAnnee.length > 0) {
      throw new ErreurCloture(409, 'ANNEE_INCONNUE',
        `Année académique inconnue pour : ${sansAnnee.join(', ')} — verrou impossible, clôture refusée.`);
    }

    // Sous le verrou exclusif, les notes lues ne peuvent pas avoir changé ; contrôle défensif.
    if (notesB.length > 0) {
      const { rows } = await client.query(
        'SELECT id::text AS id FROM integration_b_note WHERE id = ANY($1::bigint[]) AND officielle FOR UPDATE',
        [notesB]
      );
      if (rows.length !== notesB.length) {
        throw new ErreurCloture(409, 'NOTE_B_REMPLACEE', 'Une note de B a changé pendant le calcul : relancez la clôture.');
      }
    }
    if (notesA.length > 0) {
      await client.query('SELECT id FROM note WHERE id = ANY($1::int[]) FOR UPDATE', [notesA]);
    }

    const { cloture: _ignore, ...instantane } = pv;
    const resultat = JSON.stringify(instantane);
    const empreinte = crypto.createHash('sha256').update(resultat).digest('hex');
    const { rows: [cloture] } = await client.query(
      `INSERT INTO pv_cloture (groupe_id, semestre_id, cloture_par_id, cloture_par_role, motif,
         nb_etudiants, nb_notes_a, nb_notes_b, resultat, empreinte)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::json, $10)
       RETURNING id, cloture_le, empreinte`,
      [groupeId, semestreId, utilisateur.id, utilisateur.role, motifNet, pv.etudiants.length,
        notesA.length, notesB.length, resultat, empreinte]
    );
    // Une note déjà verrouillée par une clôture antérieure (ex. S1 puis annuel) garde la première.
    await client.query(
      `INSERT INTO pv_cloture_note (source, note_id, pv_cloture_id)
       SELECT 'A', unnest($1::bigint[]), $3::bigint UNION ALL SELECT 'B', unnest($2::bigint[]), $3::bigint
       ON CONFLICT (source, note_id) DO NOTHING`,
      [notesA, notesB, cloture.id]
    );
    await client.query(
      `INSERT INTO pv_cloture_perimetre (etudiant_id, matiere_id, anneeacademique_id, pv_cloture_id)
       SELECT * , $4::bigint FROM unnest($1::int[], $2::int[], $3::int[])
       ON CONFLICT (etudiant_id, matiere_id, anneeacademique_id) DO NOTHING`,
      [perimetre.map((p) => p[0]), perimetre.map((p) => p[1]), perimetre.map((p) => p[2]), cloture.id]
    );
    const verrouB = notesB.length === 0 ? { rowCount: 0 } : await client.query(
      `UPDATE integration_b_note SET verrouillee_le = now(), verrou_motif = $2
        WHERE id = ANY($1::bigint[]) AND officielle AND verrouillee_le IS NULL`,
      [notesB, `PV clôturé n° ${cloture.id} (groupe ${groupeId}${semestreId ? `, S${semestreId}` : ', annuel'}) : ${motifNet}`]
    );
    await client.query('COMMIT');
    console.log(`🔒 PV clôturé n° ${cloture.id} (groupe ${groupeId}, ${semestreId ? `S${semestreId}` : 'annuel'}) par l'utilisateur ${utilisateur.id} (${utilisateur.role}) : ${notesA.length} note(s) A, ${notesB.length} note(s) B, ${perimetre.length} périmètre(s).`);
    return {
      cloture: { id: Number(cloture.id), cloture_le: cloture.cloture_le, empreinte: cloture.empreinte },
      notes_verrouillees: { a: notesA.length, b: notesB.length, b_nouvellement_verrouillees: verrouB.rowCount },
      perimetre: perimetre.length,
      provenance_notes: compterProvenance(pv.etudiants),
    };
  } catch (erreur) {
    await client.query('ROLLBACK').catch(() => {});
    throw erreur;
  } finally {
    client.release();
  }
}

/**
 * Pour l'import de notes de A (chargementNote.js) : étudiants dont la note de cette matière est
 * verrouillée par un PV clôturé (note utilisée, ou périmètre de l'année de la session).
 */
async function etudiantsVerrouilles(executeur, { matiereId, sessionId, etudiantIds }) {
  if (!etudiantIds || etudiantIds.length === 0) return new Set();
  if (!(await tablesDisponibles(executeur))) return new Set();
  const { rows } = await executeur.query(
    `SELECT DISTINCT e.id
       FROM etudiant e
      WHERE e.id = ANY($1::int[]) AND (
        EXISTS (SELECT 1 FROM pv_cloture_perimetre p
                 WHERE p.etudiant_id = e.id AND p.matiere_id = $2
                   AND p.anneeacademique_id = COALESCE(
                         (SELECT annee_academique_id FROM session WHERE id = $3), e.annee_academique_id))
        OR EXISTS (SELECT 1 FROM note n JOIN enseignement en ON en.id = n.enseignement_id
                     JOIN pv_cloture_note c ON c.source = 'A' AND c.note_id = n.id
                    WHERE n.etudiant_id = e.id AND en.matiere_id = $2))`,
    [etudiantIds, matiereId, sessionId || null]
  );
  return new Set(rows.map((r) => r.id));
}

/** Pour la réception des notes de B : (étudiant, matière, année) couvert par un PV clôturé ? */
async function perimetreClos(executeur, { etudiantId, matiereId, anneeId }) {
  if (!(await tablesDisponibles(executeur))) return false;
  const { rows } = await executeur.query(
    `SELECT 1 FROM pv_cloture_perimetre
      WHERE etudiant_id = $1 AND matiere_id = $2 AND anneeacademique_id = $3`,
    [etudiantId, matiereId, anneeId]
  );
  return rows.length > 0;
}

/** Verrou consultatif partagé (écritures de notes) : attend la fin d'une clôture en cours. */
async function attendreClotureEnCours(client) {
  await client.query('SELECT pg_advisory_xact_lock_shared($1::bigint)', [CLE_VERROU]);
}

module.exports = {
  ROLES_AUTORISES,
  ErreurCloture,
  tablesDisponibles,
  reinitialiserCache,
  compterProvenance,
  lireCloture,
  collecterNotesUtilisees,
  cloturer,
  etudiantsVerrouilles,
  perimetreClos,
  attendreClotureEnCours,
};

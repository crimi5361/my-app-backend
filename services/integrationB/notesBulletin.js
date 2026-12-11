// ============================================================================
//  Notes officielles de B dans les bulletins et PV de A (seconde source de notes)
//
//  A lit ses notes historiques dans `note` (via enseignement → matière → UE → maquette) ; ce
//  module y ajoute les notes VALIDÉES dans B, lues dans la vue `integration_b_notes_officielles`
//  (migration 002), sans jamais passer par `professeur` ni `enseignement`.
//
//  Règles :
//  - seules les lignes en vigueur (« officielle ») d'un lot validé dans B sont lues : une note
//    refusée, remplacée par une correction, ou jamais validée n'arrive pas dans cette vue ;
//  - correspondances : étudiant (id A), matière de la maquette de l'étudiant, année académique
//    de l'étudiant pour le document ; le semestre du lot doit être celui de l'UE de la matière
//    (sinon la note est écartée et signalée) ;
//  - priorité par composante (note1, note2, partiel) : une note officielle de B n'est JAMAIS
//    écrasée par une note historique de A ; une composante absente de B garde la note de A ;
//  - une matière sans note de B garde sa ligne de A strictement inchangée (moyenne enregistrée
//    par A comprise) : un bulletin historique ne change pas ;
//  - une matière touchée par B voit sa moyenne recalculée avec les règles de A
//    (`calculerMoyenneNote`, identique à `calculerMoyenne` de chargementNote.js) ;
//  - un motif d'absence de B (ABS, ABJ, DISP, NR) n'est jamais converti en 0 (règle de B,
//    « jamais 0 par défaut ») : la composante reste non saisie et le motif est affiché.
// ============================================================================

const COMPOSANTES = ['note1', 'note2', 'partiel'];

// Durée pendant laquelle la présence de la vue (migration 002 appliquée ou non) est mémorisée.
const DUREE_CACHE_MS = 60 * 1000;
let presenceVue = { valeur: null, le: 0 };

async function vueDisponible(executeur) {
  if (presenceVue.valeur !== null && Date.now() - presenceVue.le < DUREE_CACHE_MS) return presenceVue.valeur;
  const { rows } = await executeur.query(
    "SELECT to_regclass('public.integration_b_notes_officielles') IS NOT NULL AS ok"
  );
  presenceVue = { valeur: rows[0].ok, le: Date.now() };
  return presenceVue.valeur;
}

function reinitialiserCache() {
  presenceVue = { valeur: null, le: 0 };
}

const nombreOuNull = (v) => (v !== null && v !== undefined ? parseFloat(v) : null);
const arrondi = (v) => Math.round(v * 100) / 100;

// Pondérations universitaires de A selon le type d'évaluation de la matière.
const PONDERATIONS = {
  note_1_note_2_partiel: { note1: 0.2, note2: 0.2, partiel: 0.6 },
  note_1_partiel: { note1: 0.4, partiel: 0.6 },
  note_2_partiel: { note2: 0.4, partiel: 0.6 },
  note_1_note_2: { note1: 0.5, note2: 0.5 },
};
const COMPOSANTE_UNIQUE = { partiel_only: 'partiel', note_1_only: 'note1', note_2_only: 'note2' };

/**
 * Moyenne d'une matière selon les règles de A (chargementNote.js › calculerMoyenne), sans effet
 * de bord : null = non saisie (ignorée, avec renormalisation des poids), un nombre (même 0) compte.
 */
function calculerMoyenneNote(note1, note2, partiel, typeEvaluation, typeTraitement) {
  const valeurs = { note1: nombreOuNull(note1), note2: nombreOuNull(note2), partiel: nombreOuNull(partiel) };
  const moyenneSimple = () => {
    const presentes = COMPOSANTES.map((c) => valeurs[c]).filter((v) => v !== null);
    if (presentes.length === 0) return 0;
    return arrondi(presentes.reduce((s, v) => s + v, 0) / presentes.length);
  };
  if (typeTraitement !== 'universitaire') return moyenneSimple();

  if (COMPOSANTE_UNIQUE[typeEvaluation]) {
    const v = valeurs[COMPOSANTE_UNIQUE[typeEvaluation]];
    return v !== null ? arrondi(v) : 0;
  }
  const poids = PONDERATIONS[typeEvaluation];
  if (!poids) return moyenneSimple();
  let totalPondere = 0;
  let poidsTotal = 0;
  for (const c of COMPOSANTES) {
    if (poids[c] === undefined || valeurs[c] === null) continue;
    totalPondere += valeurs[c] * poids[c];
    poidsTotal += poids[c];
  }
  if (poidsTotal === 0) return 0;
  return arrondi(poidsTotal === 1.0 ? totalPondere : totalPondere / poidsTotal);
}

/** Composantes réellement comptées par A pour ce type d'évaluation (en traitement universitaire). */
function composantesActives(typeEvaluation) {
  if (COMPOSANTE_UNIQUE[typeEvaluation]) return [COMPOSANTE_UNIQUE[typeEvaluation]];
  if (PONDERATIONS[typeEvaluation]) return Object.keys(PONDERATIONS[typeEvaluation]);
  return COMPOSANTES;
}

/**
 * Notes officielles de B des étudiants donnés, pour la maquette donnée, chacun pour SON année
 * académique. `couples` : [{ etudiantId, anneeId }] — un étudiant sans année connue n'a aucune
 * note de B (la correspondance d'année est obligatoire).
 */
async function lireNotesOfficielles(executeur, { couples, maquetteId }) {
  const retenus = (couples || []).filter((c) => c.etudiantId && c.anneeId);
  if (retenus.length === 0 || !maquetteId) return [];
  if (!(await vueDisponible(executeur))) return [];
  const { rows } = await executeur.query(
    `SELECT v.note_id::text AS note_id, v.etudiant_id, v.matiere_id, mat.ue_id,
            mat.type_evaluation::text AS type_evaluation, mat.coefficient AS coefficient_matiere,
            ue.semestre_id, v.anneeacademique_id, v.groupe_id, v.semestre, v.session_ref,
            v.composante, v.bareme, v.valeur, v.valeur_sur_20, v.motif_absence,
            v.verrouillee_le, v.lot_reference::text AS lot_reference, v.lot_version,
            v.validateur_reference::text AS validateur_reference, v.valide_le
       FROM integration_b_notes_officielles v
       JOIN unnest($1::int[], $2::int[]) AS c(etudiant_id, annee_id)
         ON c.etudiant_id = v.etudiant_id AND c.annee_id = v.anneeacademique_id
       JOIN matiere mat ON mat.id = v.matiere_id
       JOIN ue ON ue.id = mat.ue_id
      WHERE ue.maquette_id = $3
      ORDER BY v.etudiant_id, v.matiere_id, v.composante, v.valide_le, v.note_id`,
    [retenus.map((c) => c.etudiantId), retenus.map((c) => c.anneeId), maquetteId]
  );
  return rows;
}

const cle = (etudiantId, matiereId) => `${etudiantId}|${matiereId}`;

function construireLigneFusionnee(a, groupe) {
  const meta = groupe.meta;
  const ligne = {
    id: a ? a.id : null,
    etudiant_id: meta.etudiant_id,
    matiere_id: meta.matiere_id,
    ue_id: meta.ue_id,
    enseignement_id: a ? a.enseignement_id : null,
    statut: a ? a.statut : 'officielle_b',
    coefficient: a ? a.coefficient : meta.coefficient_matiere,
    moyenne: a ? a.moyenne : null,
    type_evaluation: meta.type_evaluation,
    moyenne_a_recalculer: true,
    provenance: {},
    motifs_absence: {},
    notes_b: [],
  };
  for (const c of COMPOSANTES) {
    const b = groupe.composantes[c];
    if (b) {
      ligne[c] = b.valeur_sur_20 === null ? null : parseFloat(b.valeur_sur_20);
      ligne.provenance[c] = 'B';
      if (b.motif_absence) ligne.motifs_absence[c] = b.motif_absence;
      ligne.notes_b.push({
        note_id: b.note_id,
        composante: c,
        valeur: b.valeur === null ? null : parseFloat(b.valeur),
        bareme: parseFloat(b.bareme),
        valeur_sur_20: ligne[c],
        motif_absence: b.motif_absence,
        lot_reference: b.lot_reference,
        lot_version: b.lot_version,
        session_ref: b.session_ref,
        valide_le: b.valide_le,
        verrouillee: Boolean(b.verrouillee_le),
      });
    } else if (a && a[c] !== null && a[c] !== undefined) {
      ligne[c] = a[c];
      ligne.provenance[c] = 'A';
    } else {
      ligne[c] = null;
      ligne.provenance[c] = null;
    }
  }
  const sources = new Set(Object.values(ligne.provenance).filter(Boolean));
  ligne.source = sources.has('A') && sources.has('B') ? 'A+B' : (sources.has('A') ? 'A' : 'B');
  // La ligne de A n'est « utilisée » (donc verrouillable) que si elle fournit encore une composante.
  ligne.note_a_id = a && sources.has('A') ? a.id : null;
  // Uniquement des motifs d'absence : aucune note chiffrée, la matière n'est pas notée.
  ligne.sans_valeur = COMPOSANTES.every((c) => ligne[c] === null);
  return ligne;
}

/**
 * Fusionne les lignes historiques de A (telles que lues par le PV) et les notes officielles de B.
 * Retourne { lignes, anomalies } ; une ligne de A d'une matière non couverte par B est rendue
 * telle quelle (seuls `source` et `note_a_id` sont ajoutés, sans effet sur les calculs).
 */
function fusionner(lignesA, lignesB) {
  const anomalies = [];
  const groupes = new Map();
  for (const b of lignesB || []) {
    if (b.semestre !== `S${parseInt(b.semestre_id, 10)}`) {
      anomalies.push({ code: 'SEMESTRE_DIFFERENT', etudiant_id: b.etudiant_id, matiere_id: b.matiere_id,
        note_id: b.note_id, message: `Lot ${b.lot_reference} (${b.semestre}) sur une UE du semestre ${b.semestre_id} : note écartée.` });
      continue;
    }
    const k = cle(b.etudiant_id, b.matiere_id);
    if (!groupes.has(k)) groupes.set(k, { meta: b, composantes: {} });
    const groupe = groupes.get(k);
    const precedente = groupe.composantes[b.composante];
    if (precedente) {
      // Deux lots officiels distincts pour la même composante (ex. autre session) : la plus
      // récemment validée l'emporte (tri par valide_le), le doublon est signalé.
      anomalies.push({ code: 'COMPOSANTE_EN_DOUBLE', etudiant_id: b.etudiant_id, matiere_id: b.matiere_id,
        note_id: precedente.note_id, message: `Composante ${b.composante} : lot ${precedente.lot_reference} remplacé par le lot ${b.lot_reference}, validé plus tard.` });
    }
    groupe.composantes[b.composante] = b;
  }

  const derniereA = new Map();
  (lignesA || []).forEach((a, i) => derniereA.set(cle(a.etudiant_id, a.matiere_id), i));

  const lignes = [];
  const utilises = new Set();
  (lignesA || []).forEach((a, i) => {
    const k = cle(a.etudiant_id, a.matiere_id);
    const groupe = groupes.get(k);
    if (!groupe) {
      lignes.push({ ...a, source: 'A', note_a_id: a.id });
      return;
    }
    // Seule la DERNIÈRE ligne de A d'une matière compte (règle historique du PV) : les plus
    // anciennes sont déjà ignorées par le calcul, elles ne sont pas fusionnées.
    if (derniereA.get(k) !== i) return;
    lignes.push(construireLigneFusionnee(a, groupe));
    utilises.add(k);
  });
  for (const [k, groupe] of groupes) {
    if (!utilises.has(k)) lignes.push(construireLigneFusionnee(null, groupe));
  }

  for (const l of lignes) {
    if (!l.moyenne_a_recalculer || !l.type_evaluation) continue;
    const actives = composantesActives(l.type_evaluation);
    for (const nb of l.notes_b) {
      if (!actives.includes(nb.composante)) {
        anomalies.push({ code: 'COMPOSANTE_HORS_MODE', etudiant_id: l.etudiant_id, matiere_id: l.matiere_id,
          note_id: nb.note_id, message: `Composante ${nb.composante} hors du mode d'évaluation « ${l.type_evaluation} » de la matière (non comptée en traitement universitaire).` });
      }
    }
  }
  return { lignes, anomalies };
}

module.exports = {
  COMPOSANTES,
  calculerMoyenneNote,
  composantesActives,
  lireNotesOfficielles,
  fusionner,
  vueDisponible,
  reinitialiserCache,
};

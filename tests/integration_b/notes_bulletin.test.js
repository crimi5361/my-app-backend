// ============================================================================
//  Tests unitaires (sans base) : notes de B dans les bulletins et PV de A
//    - calculerMoyenneNote ≡ calculerMoyenne de chargementNote.js (grille exhaustive) ;
//    - fusion A + B : priorité de B par composante, jamais l'inverse ; lignes de A inchangées ;
//      motifs d'absence jamais convertis en 0 ; anomalies de correspondance signalées ;
//    - NON-RÉGRESSION : l'ancien calcul (PV.controller.js du commit de base, lu dans git) et le
//      nouveau donnent des résultats identiques, champ par champ, sur des notes de A seules ;
//    - calculs complets avec des notes des deux sources (moyennes, crédits, décisions).
// ============================================================================

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');

const notesBulletin = require('../../services/integrationB/notesBulletin');

const RACINE = path.resolve(__dirname, '../..');

// --- Chargement d'un contrôleur dans un bac à sable, fonctions internes exposées ---------------
function chargerControleur(source, exposer) {
  const requireBac = (module) => {
    if (module === '../config/db.config') {
      return { query: () => { throw new Error('Aucun accès base dans ce test.'); } };
    }
    if (module.startsWith('.')) return require(path.resolve(RACINE, 'controllers', module));
    return require(module);
  };
  const contexte = {
    require: requireBac, exports: {}, module: { exports: {} }, console: { log() {}, warn() {}, error() {} },
    process, setImmediate, Promise, Date, Math, JSON, Map, Set, Number, String, Array, Object, Error,
    parseFloat, parseInt, isNaN, __dirname: path.join(RACINE, 'controllers'),
  };
  vm.createContext(contexte);
  vm.runInContext(`${source}\n;globalThis.__interne = { ${exposer.join(', ')} };`, contexte);
  return contexte.__interne;
}

const INTERNES = ['calculerResultatsUEAvecDetailsFonction', 'appliquerRepechageCredits',
  'calculerRecapitulatifComplet', 'calculerTotauxFonction'];
const ancienPV = chargerControleur(
  execFileSync('git', ['show', 'HEAD:controllers/PV.controller.js'], { cwd: RACINE, encoding: 'utf8', maxBuffer: 1 << 26 }),
  INTERNES
);
const nouveauPV = chargerControleur(fs.readFileSync(path.join(RACINE, 'controllers/PV.controller.js'), 'utf8'), INTERNES);

// calculerMoyenne de chargementNote.js, extraite telle quelle.
const sourceChargement = fs.readFileSync(path.join(RACINE, 'controllers/chargementNote.js'), 'utf8');
const debut = sourceChargement.indexOf('function calculerMoyenne(');
const fin = sourceChargement.indexOf('// Vérifier si une note existe déjà', debut);
const contexteMoyenne = { console: { log() {} }, Math, parseFloat };
vm.createContext(contexteMoyenne);
vm.runInContext(`${sourceChargement.slice(debut, fin)}\n;globalThis.f = calculerMoyenne;`, contexteMoyenne);
const calculerMoyenneHistorique = contexteMoyenne.f;

// --- Générateur pseudo-aléatoire déterministe -----------------------------------------------
function generateur(graine) {
  let etat = graine >>> 0;
  const suivant = () => { etat = (etat * 1664525 + 1013904223) >>> 0; return etat / 2 ** 32; };
  return {
    reel: suivant,
    entier: (min, max) => min + Math.floor(suivant() * (max - min + 1)),
    note: () => (suivant() < 0.2 ? null : Math.round(suivant() * 2000) / 100),
    choix: (liste) => liste[Math.floor(suivant() * liste.length)],
  };
}

const TYPES = ['note_1_note_2_partiel', 'note_1_partiel', 'note_2_partiel', 'partiel_only',
  'note_1_note_2', 'note_1_only', 'note_2_only', null, 'inconnu'];

test('calculerMoyenneNote : identique à calculerMoyenne de chargementNote.js (grille complète)', () => {
  const valeurs = [null, undefined, 0, 4.25, 9.99, 10, 13.37, 20, '12.5'];
  let cas = 0;
  for (const type of TYPES) {
    for (const traitement of ['universitaire', 'professionnel']) {
      for (const n1 of valeurs) for (const n2 of valeurs) for (const p of valeurs) {
        assert.equal(notesBulletin.calculerMoyenneNote(n1, n2, p, type, traitement),
          calculerMoyenneHistorique(n1, n2, p, type, traitement), `${type}/${traitement}/${n1}/${n2}/${p}`);
        cas += 1;
      }
    }
  }
  assert.equal(cas, TYPES.length * 2 * 9 ** 3);
});

// --- Fusion ------------------------------------------------------------------------------------
const ligneA = (id, etudiant, matiere, ue, n1, n2, p, moyenne) => ({
  id, note1: n1, note2: n2, partiel: p, moyenne: String(moyenne), statut: 'active', coefficient: '1',
  enseignement_id: 900 + id, etudiant_id: etudiant, matiere_id: matiere, ue_id: ue,
});
const noteB = (o) => ({
  note_id: String(o.id), etudiant_id: o.etudiant, matiere_id: o.matiere, ue_id: o.ue ?? 1,
  type_evaluation: o.type ?? 'note_1_note_2_partiel', coefficient_matiere: '2.00', semestre_id: o.semestreUe ?? 1,
  anneeacademique_id: 1, groupe_id: 1, semestre: o.semestre ?? 'S1', session_ref: null,
  composante: o.composante, bareme: String(o.bareme ?? 20), valeur: o.valeur === null ? null : String(o.valeur),
  valeur_sur_20: o.sur20 === undefined ? (o.valeur === null ? null : String(o.valeur)) : o.sur20,
  motif_absence: o.motif ?? null, verrouillee_le: null, lot_reference: o.lot ?? `lot-${o.id}`,
  lot_version: o.version ?? 1, validateur_reference: 'v', valide_le: o.valideLe ?? new Date(2026, 11, 1),
});

test('fusion : sans note de B, chaque ligne de A est rendue inchangée', () => {
  const a = [ligneA(1, 10, 1, 1, 12, 13, 14, '13.60'), ligneA(2, 10, 2, 1, null, 8, 9, '8.75')];
  const { lignes, anomalies } = notesBulletin.fusionner(a, []);
  assert.equal(anomalies.length, 0);
  assert.equal(lignes.length, 2);
  lignes.forEach((l, i) => {
    const { source, note_a_id: idA, ...reste } = l;
    assert.deepEqual(reste, a[i]);
    assert.equal(source, 'A');
    assert.equal(idA, a[i].id);
  });
});

test('fusion : B prioritaire par composante, la composante absente de B garde la note de A', () => {
  const a = [ligneA(1, 10, 1, 1, 12, 13, 14, '13.60')];
  const b = [noteB({ id: 50, etudiant: 10, matiere: 1, composante: 'partiel', valeur: 16 })];
  const { lignes } = notesBulletin.fusionner(a, b);
  assert.equal(lignes.length, 1);
  const l = lignes[0];
  assert.deepEqual([l.note1, l.note2, l.partiel], [12, 13, 16]);
  assert.deepEqual(l.provenance, { note1: 'A', note2: 'A', partiel: 'B' });
  assert.equal(l.source, 'A+B');
  assert.equal(l.note_a_id, 1);
  assert.equal(l.moyenne_a_recalculer, true);
  // 0,2 × 12 + 0,2 × 13 + 0,6 × 16 = 14,60 (la moyenne 13,60 enregistrée par A n'est plus utilisée)
  assert.equal(notesBulletin.calculerMoyenneNote(l.note1, l.note2, l.partiel, l.type_evaluation, 'universitaire'), 14.6);
});

test('fusion : une note de B n’est jamais écrasée par une note de A, ni par une ancienne ligne de A', () => {
  const a = [ligneA(1, 10, 1, 1, 5, 5, 5, '5'), ligneA(7, 10, 1, 1, 6, 6, 6, '6')];  // deux imports A
  const b = ['note1', 'note2', 'partiel'].map((c, i) => noteB({ id: 60 + i, etudiant: 10, matiere: 1, composante: c, valeur: 15 }));
  const { lignes } = notesBulletin.fusionner(a, b);
  assert.equal(lignes.length, 1, 'une seule ligne par étudiant et matière');
  assert.deepEqual([lignes[0].note1, lignes[0].note2, lignes[0].partiel], [15, 15, 15]);
  assert.equal(lignes[0].source, 'B');
  assert.equal(lignes[0].note_a_id, null, 'la ligne de A, entièrement remplacée, n’est pas « utilisée »');
});

test('fusion : B seul, barème converti sur 20, motif d’absence jamais converti en 0', () => {
  const b = [
    noteB({ id: 70, etudiant: 11, matiere: 2, composante: 'partiel', valeur: 8, bareme: 10, sur20: '16.00' }),
    noteB({ id: 71, etudiant: 11, matiere: 1, composante: 'partiel', valeur: null, motif: 'ABJ' }),
  ];
  const { lignes } = notesBulletin.fusionner([], b);
  const m2 = lignes.find((l) => l.matiere_id === 2);
  const m1 = lignes.find((l) => l.matiere_id === 1);
  assert.equal(m2.partiel, 16);
  assert.equal(m2.notes_b[0].valeur, 8);
  assert.equal(m2.notes_b[0].bareme, 10);
  assert.equal(m1.partiel, null);
  assert.equal(m1.sans_valeur, true);
  assert.deepEqual(m1.motifs_absence, { partiel: 'ABJ' });
});

test('fusion : anomalies de correspondance signalées (semestre, doublon, composante hors mode)', () => {
  const b = [
    noteB({ id: 80, etudiant: 12, matiere: 1, composante: 'note1', valeur: 10, semestre: 'S2', semestreUe: 1 }),
    noteB({ id: 81, etudiant: 12, matiere: 2, composante: 'partiel', valeur: 9, lot: 'l-a', valideLe: new Date(2026, 10, 1) }),
    noteB({ id: 82, etudiant: 12, matiere: 2, composante: 'partiel', valeur: 13, lot: 'l-b', valideLe: new Date(2026, 10, 5) }),
    noteB({ id: 83, etudiant: 12, matiere: 3, composante: 'note2', valeur: 11, type: 'note_1_partiel' }),
  ];
  const { lignes, anomalies } = notesBulletin.fusionner([], b);
  assert.deepEqual(anomalies.map((a) => a.code).sort(), ['COMPOSANTE_EN_DOUBLE', 'COMPOSANTE_HORS_MODE', 'SEMESTRE_DIFFERENT']);
  assert.equal(lignes.find((l) => l.matiere_id === 1), undefined, 'note d’un autre semestre écartée');
  assert.equal(lignes.find((l) => l.matiere_id === 2).partiel, 13, 'la plus récemment validée l’emporte');
});

// --- Non-régression : ancien calcul ≡ nouveau calcul sur des notes de A seules ---------------
const SANS_CHAMPS_B = new Set(['source_note', 'provenance_notes', 'motifs_absence', 'notes_b', 'note_a_id']);
const nettoyer = (valeur) => JSON.parse(JSON.stringify(valeur, (cle, v) => (SANS_CHAMPS_B.has(cle) ? undefined : v)));

function jeuAleatoire(g) {
  const ues = [];
  let matiereId = 1;
  const nbUe = g.entier(1, 5);
  for (let u = 1; u <= nbUe; u += 1) {
    const matieres = [];
    const nbMat = g.entier(1, 4);
    for (let m = 0; m < nbMat; m += 1) {
      const nom = g.reel() < 0.15 ? g.choix(['ESPAGNOL', 'ALLEMAND']) : `ECUE ${matiereId}`;
      matieres.push({ matiere_id: matiereId, nom, code_ecue: `E${matiereId}`, coefficient: g.entier(1, 4), type_evaluation: g.choix(TYPES) });
      matiereId += 1;
    }
    ues.push({ ue_id: u, libelle: `UE ${u}`, code_ue: `U${u}`, semestre_id: g.reel() < 0.5 ? 1 : 2, matieres });
  }
  const notes = [];
  let id = 1;
  for (const ue of ues) {
    for (const m of ue.matieres) {
      const nb = g.reel() < 0.2 ? 0 : (g.reel() < 0.15 ? 2 : 1);
      for (let k = 0; k < nb; k += 1) {
        notes.push(ligneA(id, 1, m.matiere_id, ue.ue_id, g.note(), g.note(), g.note(), g.reel() < 0.1 ? null : Math.round(g.reel() * 2000) / 100));
        id += 1;
      }
    }
  }
  return { ues, notes };
}

async function calculComplet(moteur, ues, notes, traitement, niveau, groupe) {
  const resultats = [];
  for (const ue of ues) resultats.push(await moteur.calculerResultatsUEAvecDetailsFonction(ue, notes, traitement));
  const s1 = resultats.filter((u) => u.semestre_id === 1);
  const s2 = resultats.filter((u) => u.semestre_id === 2);
  const credits = (liste) => liste.reduce((s, u) => s + u.credits, 0) || 30;
  const r1 = moteur.appliquerRepechageCredits(s1, credits(s1), 1, niveau, groupe).ues;
  const r2 = moteur.appliquerRepechageCredits(s2, credits(s2), 2, niveau, groupe).ues;
  return { ues: resultats, recap: moteur.calculerRecapitulatifComplet([...r1, ...r2], traitement, niveau, groupe) };
}

test('NON-RÉGRESSION : 600 dossiers de notes A seules — ancien et nouveau calcul identiques', async () => {
  const g = generateur(20261210);
  const profils = [['universitaire', 'LICENCE 1', 'SIC L1-A'], ['universitaire', 'LICENCE 3', 'L3'],
    ['professionnel', 'BTS 1', 'BTS 1 A'], ['professionnel', 'BTS 2', 'BTS 2 B'], ['universitaire', 'MASTER 1', 'M1']];
  for (let i = 0; i < 600; i += 1) {
    const { ues, notes } = jeuAleatoire(g);
    const [traitement, niveau, groupe] = profils[i % profils.length];
    const ancien = await calculComplet(ancienPV, structuredClone(ues), structuredClone(notes), traitement, niveau, groupe);
    // Le nouveau chemin passe, comme en production, par la fusion (sans aucune note de B).
    const { lignes } = notesBulletin.fusionner(structuredClone(notes), []);
    const nouveau = await calculComplet(nouveauPV, structuredClone(ues), lignes, traitement, niveau, groupe);
    assert.deepEqual(nettoyer(nouveau), nettoyer(ancien), `dossier ${i}`);
  }
});

// --- Calcul complet avec les deux sources -----------------------------------------------------
test('calcul : UE avec une note de A, une note de B et une matière A+B — moyennes, crédits, décision', async () => {
  const ue = { ue_id: 1, libelle: 'UE 1', code_ue: 'U1', semestre_id: 1, matieres: [
    { matiere_id: 1, nom: 'M1', code_ecue: 'E1', coefficient: 2, type_evaluation: 'note_1_note_2_partiel' },
    { matiere_id: 2, nom: 'M2', code_ecue: 'E2', coefficient: 1, type_evaluation: 'note_1_note_2_partiel' },
    { matiere_id: 3, nom: 'M3', code_ecue: 'E3', coefficient: 3, type_evaluation: 'note_1_note_2_partiel' },
  ] };
  const a = [ligneA(1, 10, 1, 1, 10, 12, 11, '11.00'),   // A seul : moyenne enregistrée 11,00
    ligneA(2, 10, 3, 1, 8, 8, 4, '5.60')];             // A + B (partiel remplacé)
  const b = [
    ...['note1', 'note2', 'partiel'].map((c, i) => noteB({ id: 90 + i, etudiant: 10, matiere: 2, composante: c, valeur: [14, 16, 15][i] })),
    noteB({ id: 95, etudiant: 10, matiere: 3, composante: 'partiel', valeur: 14 }),
  ];
  const { lignes } = notesBulletin.fusionner(a, b);
  const r = await nouveauPV.calculerResultatsUEAvecDetailsFonction(ue, lignes, 'universitaire');
  const [m1, m2, m3] = r.matieres;
  assert.equal(m1.moyenne, 11);       // A : moyenne enregistrée inchangée
  assert.equal(m1.source_note, 'A');
  assert.equal(m2.moyenne, 15);       // B : 0,2×14 + 0,2×16 + 0,6×15 = 15
  assert.equal(m2.source_note, 'B');
  assert.equal(m3.moyenne, 11.6);     // A+B : 0,2×8 + 0,2×8 + 0,6×14 = 11,6 (et non 5,60)
  assert.equal(m3.source_note, 'A+B');
  // UE : (11×2 + 15×1 + 11,6×3) / 6 = 71,8 / 6 = 11,966… → 11,97
  assert.equal(r.moyenne, 11.97);
  assert.equal(r.valide, true);
  assert.equal(r.credits_valides, 6);
  assert.deepEqual(m3.notes_b.map((n) => n.note_id), ['95']);
  assert.equal(m3.note_a_id, 2);
});

test('calcul : une matière avec seulement un motif d’absence de B n’est pas notée (jamais 0)', async () => {
  const ue = { ue_id: 1, libelle: 'UE 1', code_ue: 'U1', semestre_id: 1, matieres: [
    { matiere_id: 1, nom: 'M1', code_ecue: 'E1', coefficient: 1, type_evaluation: 'partiel_only' },
    { matiere_id: 2, nom: 'M2', code_ecue: 'E2', coefficient: 1, type_evaluation: 'partiel_only' },
  ] };
  const b = [noteB({ id: 100, etudiant: 10, matiere: 1, composante: 'partiel', valeur: 12 }),
    noteB({ id: 101, etudiant: 10, matiere: 2, composante: 'partiel', valeur: null, motif: 'ABJ' })];
  const { lignes } = notesBulletin.fusionner([], b);
  const r = await nouveauPV.calculerResultatsUEAvecDetailsFonction(ue, lignes, 'universitaire');
  assert.equal(r.matieres[1].a_note, false);
  assert.deepEqual(r.matieres[1].motifs_absence, { partiel: 'ABJ' });
  assert.deepEqual(r.matieres[1].notes_b.map((n) => n.note_id), ['101']);
  assert.equal(r.moyenne, 12, 'moyenne de l’UE sur la seule matière notée (un 0 aurait donné 6)');
});

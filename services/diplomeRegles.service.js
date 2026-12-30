// Règles métier du module Diplômes — paramétrage et décisions.
//
// ─────────────────────────────────────────────────────────────────────────────
// PRINCIPE : une règle non décidée vaut `null`, et `null` bloque.
// ─────────────────────────────────────────────────────────────────────────────
// Au 2026-12-22, l'établissement n'a arrêté AUCUNE règle propre au diplôme. Seuls
// existent les intitulés des quatre grades (décision du 2026-11-06, reprise de
// `LIBELLE_DIPLOME`, services/attestationData.service.js). Tout le reste — conditions
// académiques, mention, signataires, numérotation, mention légale — est à `null` dans
// le paramétrage de PRODUCTION ci-dessous :
//   - la liste d'éligibilité affiche chaque condition non décidée comme « NON_DECIDE » ;
//   - l'aperçu porte le filigrane « DOCUMENT NON VALIDÉ » et nomme ce qui manque ;
//   - la génération définitive est REFUSÉE (409, `manques`).
// Aucune valeur n'est donc inventée : décider = remplacer un `null` ici (changement
// de code, tracé dans git), puis redéployer.
//
// Les décisions D1 à D17 sont listées dans le rapport de l'Agent 1 (chantier documents).
//
// ─────────────────────────────────────────────────────────────────────────────
// PARAMÉTRAGE DE TEST — `DIPLOME_PARAMETRAGE_TEST`
// ─────────────────────────────────────────────────────────────────────────────
// Chemin d'un fichier JSON de même forme que `PRODUCTION` (clés `commun` et/ou `types`),
// fusionné par-dessus. Sert UNIQUEMENT aux tests sur données fictives :
//   - refusé si NODE_ENV === 'production' (ignoré, erreur explicite au chargement) ;
//   - tout document produit sous ce paramétrage porte le filigrane « SPÉCIMEN —
//     PARAMÉTRAGE DE TEST » et son instantané enregistre `parametrage_source: 'TEST'`.

const fs = require('fs');
const { LIBELLE_DIPLOME } = require('./attestationData.service');

// Niveau terminal → type de diplôme. Pas de BTS (décision D1 non tranchée).
const TYPES = Object.freeze({
  DIPLOME_LICENCE:     Object.freeze({ niveau: 'LICENCE 3',     grade: LIBELLE_DIPLOME['LICENCE 3'] }),
  DIPLOME_LICENCE_PRO: Object.freeze({ niveau: 'LICENCE 3 PRO', grade: LIBELLE_DIPLOME['LICENCE 3 PRO'] }),
  DIPLOME_MASTER:      Object.freeze({ niveau: 'MASTER 2',      grade: LIBELLE_DIPLOME['MASTER 2'] }),
  DIPLOME_MASTER_PRO:  Object.freeze({ niveau: 'MASTER 2 PRO',  grade: LIBELLE_DIPLOME['MASTER 2 PRO'] })
});
const NIVEAUX_DIPLOMANTS = Object.freeze(Object.values(TYPES).map(t => t.niveau));

// Règles, avec leur libellé et la décision qui les tranchera.
const REGLES = Object.freeze([
  { cle: 'admet_deroges',            decision: 'D3',  libelle: 'Admission des étudiants DÉROGÉ' },
  { cle: 'exige_notes_completes',    decision: 'D4',  libelle: 'Toutes les matières notées' },
  { cle: 'exige_soutenance_notee',   decision: 'D4',  libelle: 'Soutenance notée' },
  { cle: 'exige_memoire_valide',     decision: 'D4',  libelle: 'Mémoire validé' },
  { cle: 'exige_scolarite_soldee',   decision: 'D5',  libelle: 'Scolarité soldée' },
  { cle: 'exige_annees_anterieures', decision: 'D2',  libelle: 'Validation des années antérieures du cycle' },
  { cle: 'regle_mention',            decision: 'D7',  libelle: 'Règle de mention' },
  { cle: 'signataires',              decision: 'D8',  libelle: 'Signataires du diplôme' },
  { cle: 'format_numero',            decision: 'D10', libelle: 'Format de numérotation' },
  { cle: 'mention_legale',           decision: 'D9',  libelle: 'Mention légale imprimée (chaîne vide = aucune)' }
]);

const REGLES_MENTION = ['AUCUNE', 'BAREME_BULLETIN'];
const FORMATS_NUMERO = ['ANNEE_MATRICULE'];

// PRODUCTION : rien n'est décidé.
const PRODUCTION = Object.freeze({
  commun: Object.freeze(Object.fromEntries(REGLES.map(r => [r.cle, null]))),
  types: Object.freeze({})
});

let SOURCE = 'PRODUCTION';
let ERREUR_TEST = null;
let SURCHARGE = null;

function chargerParametrageTest() {
  const chemin = process.env.DIPLOME_PARAMETRAGE_TEST;
  if (!chemin) return;
  if (process.env.NODE_ENV === 'production') {
    ERREUR_TEST = 'DIPLOME_PARAMETRAGE_TEST est refusé en production : paramétrage de test IGNORÉ.';
    console.error(`❌ Diplômes : ${ERREUR_TEST}`);
    return;
  }
  try {
    const brut = JSON.parse(fs.readFileSync(chemin, 'utf8'));
    if (!brut || typeof brut !== 'object') throw new Error('contenu non objet');
    SURCHARGE = brut;
    SOURCE = 'TEST';
    console.warn(`⚠️  Diplômes : PARAMÉTRAGE DE TEST chargé (${chemin}) — documents marqués SPÉCIMEN.`);
  } catch (e) {
    ERREUR_TEST = `paramétrage de test illisible (${e.message}) : IGNORÉ.`;
    console.error(`❌ Diplômes : ${ERREUR_TEST}`);
  }
}
chargerParametrageTest();

const source = () => SOURCE;
const erreurParametrageTest = () => ERREUR_TEST;

function typePourNiveau(niveauLibelle) {
  const n = String(niveauLibelle || '').trim().toUpperCase();
  return Object.keys(TYPES).find(code => TYPES[code].niveau === n) || null;
}

// Règles effectives d'un type : production, puis surcharge de test (commun, puis type).
function reglesDuType(typeCode) {
  const regles = { ...PRODUCTION.commun };
  if (SURCHARGE) {
    Object.assign(regles, SURCHARGE.commun || {});
    Object.assign(regles, (SURCHARGE.types || {})[typeCode] || {});
  }
  return regles;
}

// Ce qui empêche un diplôme définitif de ce type, indépendamment de l'étudiant.
function manquesParametrage(typeCode) {
  if (!TYPES[typeCode]) return [`type de diplôme inconnu « ${typeCode} »`];
  const r = reglesDuType(typeCode);
  const manques = [];
  for (const regle of REGLES) {
    const v = r[regle.cle];
    if (v === null || v === undefined) manques.push(`${regle.libelle} — non décidé (${regle.decision})`);
  }
  if (r.regle_mention !== null && r.regle_mention !== undefined && !REGLES_MENTION.includes(r.regle_mention)) {
    manques.push(`règle de mention invalide « ${r.regle_mention} »`);
  }
  if (r.format_numero !== null && r.format_numero !== undefined && !FORMATS_NUMERO.includes(r.format_numero)) {
    manques.push(`format de numérotation invalide « ${r.format_numero} »`);
  }
  if (Array.isArray(r.signataires)) {
    if (r.signataires.length === 0 || r.signataires.some(s => !s || !String(s.nom || '').trim() || !String(s.qualite || '').trim())) {
      manques.push('signataires incomplets (nom et qualité de chacun)');
    }
  } else if (r.signataires !== null && r.signataires !== undefined) {
    manques.push('signataires : liste attendue');
  }
  if (!TYPES[typeCode].grade) manques.push('intitulé du grade');
  return manques;
}

// Barème déjà appliqué par les bulletins (Views/Bulletin_multiple.ejs, getMentionECUE).
// Appliqué seulement si la règle BAREME_BULLETIN est décidée.
function mention(regleMention, moyenne) {
  if (regleMention !== 'BAREME_BULLETIN') return null;
  const m = Number(moyenne);
  if (!Number.isFinite(m)) return null;
  if (m >= 16) return 'Très bien';
  if (m >= 14) return 'Bien';
  if (m >= 12) return 'Assez bien';
  if (m >= 10) return 'Passable';
  return null;
}

// Vue publique (lecture seule) du paramétrage, pour l'interface « Règles ».
function etatParametrage() {
  return {
    source: SOURCE,
    erreur_parametrage_test: ERREUR_TEST,
    types: Object.entries(TYPES).map(([code, t]) => {
      const r = reglesDuType(code);
      return {
        code, niveau: t.niveau, grade: t.grade,
        regles: REGLES.map(x => ({ cle: x.cle, libelle: x.libelle, decision: x.decision, valeur: r[x.cle] ?? null })),
        manques: manquesParametrage(code)
      };
    })
  };
}

module.exports = {
  TYPES,
  NIVEAUX_DIPLOMANTS,
  REGLES,
  source,
  erreurParametrageTest,
  typePourNiveau,
  reglesDuType,
  manquesParametrage,
  mention,
  etatParametrage
};

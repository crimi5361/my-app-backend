// Vérification PUBLIQUE des documents délivrés (attestations, diplômes) — chantier documents, Agent 4.
//
// ─────────────────────────────────────────────────────────────────────────────
// CE QUE CE MODULE GARANTIT
// ─────────────────────────────────────────────────────────────────────────────
// - Le QR imprimé encode `https://myiipea.ci/verification-document?t=<jeton>` (services/
//   qrDocument.service.js). La page publique appelle `GET /api/verification-documents?t=<jeton>`,
//   qui répond ici. Le jeton est le SEUL paramètre : ni numéro de document (devinable, il
//   contient le matricule), ni identifiant d'étudiant.
// - Le jeton (`document_delivre.jeton_verification`) est aléatoire (192 bits), UNIQUE en base et
//   immuable (déclencheur 048/049). Une réimpression garde le jeton ; une correction ou une
//   réémission crée un NOUVEAU document, donc un nouveau jeton. L'ancien jeton continue de
//   répondre — « remplacé » ou « annulé » — car c'est précisément ce que doit apprendre celui
//   qui tient l'ancien papier.
// - Anti-énumération : jeton absent, mal formé, de forme valide mais inconnu → MÊME corps,
//   MÊME code (404). Le format est contrôlé avant toute requête.
// - Données minimales : ce qui figure déjà sur le papier et suffit à le comparer. Jamais :
//   date ou lieu de naissance, identifiant officiel, matricule, motif d'annulation,
//   signataire, session, empreinte, identifiants internes. Les valeurs proviennent de
//   l'INSTANTANÉ (ce qui a été imprimé), pas de la fiche actuelle de l'étudiant.
// - `success: true` signifie « document trouvé au registre », PAS « document valide » : c'est
//   `statut` qui dit s'il est authentique, annulé ou remplacé.
// ─────────────────────────────────────────────────────────────────────────────

const crypto = require('crypto');
const db = require('../config/db.config');
const { qrDataUrlDocument } = require('./qrDocument.service');
const { initialesPrenoms } = require('./verificationPublique.service');

const FORMAT_JETON = /^[A-Za-z0-9_-]{20,64}$/;

// Jeton d'un NOUVEAU document délivré (attestation, diplôme) : même formule que le registre
// des attestations — 24 octets aléatoires en base64url (32 caractères).
const nouveauJetonVerification = () => crypto.randomBytes(24).toString('base64url');

const STATUT_PUBLIC = Object.freeze({ delivre: 'authentique', annule: 'annule', remplace: 'remplace' });

const MESSAGES = Object.freeze({
  authentique: "Ce document a été délivré par l'IIPEA et il est en vigueur. "
    + 'Vérifiez que les informations ci-dessous correspondent au document présenté.',
  annule: "Ce document a été délivré par l'IIPEA puis ANNULÉ : il n'a plus de valeur.",
  remplace: "Ce document a été délivré par l'IIPEA puis REMPLACÉ par une version corrigée : "
    + 'seule la version en vigueur fait foi.'
});

// Réponse unique de tout échec de vérification — figée, jamais enrichie.
const INTROUVABLE = Object.freeze({
  success: false,
  statut: 'introuvable',
  document: null,
  message: "Aucun document délivré par l'IIPEA ne correspond à ce code de vérification."
});

const lireJeton = (brut) => (typeof brut === 'string' && FORMAT_JETON.test(brut) ? brut : null);
const texte = (v) => (v === undefined || v === null || String(v).trim() === '' ? null : String(v).trim());
const dateIso = (d) => (d ? new Date(d).toISOString().slice(0, 10) : null);

// Vérifie un jeton. Renvoie le corps de la réponse publique, ou null (→ INTROUVABLE, 404).
async function verifierJeton(brut) {
  const jeton = lireJeton(brut);
  if (!jeton) return null;

  const { rows: [d] } = await db.query(`
    SELECT d.numero_document, d.type_code, t.libelle AS type_libelle, d.statut, d.version, d.emis_le,
           d.contenu_instantane, a.annee AS annee_libelle, f.nom AS filiere_nom, n.libelle AS niveau_libelle,
           e.nom AS etudiant_nom, e.prenoms AS etudiant_prenoms,
           (SELECT s.numero_document FROM document_delivre s WHERE s.remplace_document_id = d.id) AS successeur
    FROM document_delivre d
    JOIN type_document_delivre t ON t.code = d.type_code
    JOIN etudiant e ON e.id = d.etudiant_id
    LEFT JOIN anneeacademique a ON a.id = d.annee_academique_id
    LEFT JOIN filiere f ON f.id = d.filiere_id
    LEFT JOIN niveau n ON n.id = d.niveau_id
    WHERE d.jeton_verification = $1`, [jeton]);
  if (!d) return null;

  const statut = STATUT_PUBLIC[d.statut];
  if (!statut) return null;   // statut inconnu : rien n'est affirmé

  // Valeurs IMPRIMÉES d'abord (instantané), jointures en repli.
  const inst = d.contenu_instantane || {};
  const document = inst.document || {};
  const titulaire = document.titulaire || {};
  const cursus = document.cursus || {};
  const contexte = inst.contexte || {};

  const corps = {
    success: true,
    statut,
    message: MESSAGES[statut],
    document: {
      type_code: d.type_code,
      type_libelle: d.type_libelle,
      numero_document: d.numero_document,
      emis_le: dateIso(d.emis_le),
      version: Number(d.version),
      annee_academique: texte(cursus.annee_academique) || texte(contexte.annee_academique) || texte(d.annee_libelle),
      filiere: texte(contexte.filiere) || texte(d.filiere_nom),
      niveau: texte(contexte.niveau) || texte(cursus.niveau) || texte(d.niveau_libelle),
      // Champs facultatifs (null si absents de l'instantané) : déjà imprimés sur le papier.
      diplome: texte(cursus.diplome),
      date_delivrance: texte(inst.rendu && inst.rendu.date_delivrance),
      titulaire: {
        nom: texte(titulaire.nom) || texte(d.etudiant_nom),
        prenoms_initiales: initialesPrenoms(texte(titulaire.prenoms) || texte(d.etudiant_prenoms))
      }
    }
  };
  if (d.successeur) corps.remplace_par_numero = d.successeur;
  corps.date_verification = new Date().toISOString();
  return corps;
}

// Ajoute `qr_data_url` à des pages à imprimer, à partir du jeton enregistré de chaque document
// (clé de jointure : `page.reference` = `document_delivre.numero_document`). À appeler dans la
// transaction qui vient d'enregistrer les documents, avant le COMMIT. Renvoie des COPIES : les
// objets reçus (et donc les instantanés) ne sont jamais modifiés. Un document délivré sans QR
// est impossible : une page sans jeton fait échouer l'appel (→ ROLLBACK de l'appelant).
async function joindreQr(executant, pages) {
  const numeros = pages.map(p => p && p.reference);
  if (numeros.some(n => !n)) throw new Error('joindreQr : page sans référence de document.');
  const { rows } = await executant.query(
    'SELECT numero_document, jeton_verification FROM document_delivre WHERE numero_document = ANY($1::text[])',
    [numeros]);
  const parNumero = new Map(rows.map(r => [r.numero_document, r.jeton_verification]));
  return Promise.all(pages.map(async (p) => {
    const jeton = parNumero.get(p.reference);
    if (!jeton) throw new Error(`joindreQr : aucun jeton de vérification pour ${p.reference}.`);
    return { ...p, qr_data_url: await qrDataUrlDocument(jeton) };
  }));
}

module.exports = {
  FORMAT_JETON,
  INTROUVABLE,
  STATUT_PUBLIC,
  nouveauJetonVerification,
  verifierJeton,
  joindreQr
};

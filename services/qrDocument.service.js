// QR de vérification des documents délivrés (attestations, diplômes).
//
// Contrat commun du chantier documents — posé par le coordinateur, consommé par
// le module attestations (Agent 4) et le module diplômes (Agent 1). Les noms et
// signatures exportés ne changent pas sans accord du coordinateur.
//
// Le QR encode l'URL de la PAGE PUBLIQUE frontend, jamais l'API : un tiers qui
// scanne doit tomber sur une page lisible. Cette page interroge ensuite
// `GET /api/verification-documents?t=<jeton>`.
//
// ⚠️ `API_URL` n'est volontairement pas utilisée : elle vaut
// `http://localhost:5173/` jusque dans `.env.production` (même piège que les
// cartes, config/carteEtudiante.config.js). Repli sur le domaine public réel.

const QRCode = require('qrcode');

const CHEMIN_PUBLIC = '/verification-document';

function baseVerification() {
  return (
    process.env.DOCUMENT_VERIF_BASE ||
    process.env.CARTE_VERIF_BASE ||
    'https://myiipea.ci'
  ).replace(/\/+$/, '');
}

// URL encodée dans le QR et imprimée sous celui-ci.
function urlVerificationDocument(jeton) {
  if (!jeton) throw new Error('Jeton de vérification manquant.');
  return `${baseVerification()}${CHEMIN_PUBLIC}?t=${encodeURIComponent(jeton)}`;
}

// Étiquette lisible imprimée sous le QR (sans le jeton).
function etiquetteVerificationDocument() {
  return (baseVerification() + CHEMIN_PUBLIC).replace(/^https?:\/\//, '');
}

// Image PNG en data URL, directement insérable dans un gabarit EJS
// (<img src="...">) : aucune ressource externe, donc rendue telle quelle par
// Puppeteer et par l'impression navigateur.
async function qrDataUrlDocument(jeton) {
  return QRCode.toDataURL(urlVerificationDocument(jeton), {
    errorCorrectionLevel: 'M',
    margin: 1,
    width: 300,
  });
}

module.exports = {
  CHEMIN_PUBLIC,
  baseVerification,
  urlVerificationDocument,
  etiquetteVerificationDocument,
  qrDataUrlDocument,
};

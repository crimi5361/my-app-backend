// Vérification PUBLIQUE des documents délivrés (attestations, diplômes) — cible du QR imprimé.
// Monté sur /api/verification-documents (server.js). Aucune authentification.
// Logique et projection minimale : services/verificationDocument.service.js.
const express = require('express');
const { creerVerificationPublique } = require('../middleware/verificationLimiter.middleware');
const { journaliserErreur } = require('../services/journalSecurite.service');
const verification = require('../services/verificationDocument.service');

const router = express.Router();

// Quota et journalisation propres à cette route (compteur dédié : 150 / 15 min / IP par défaut).
const ROUTE_VERIFY = 'document_delivre/verify';
const verificationPublique = creerVerificationPublique(ROUTE_VERIFY);

/**
 * @swagger
 * /api/verification-documents:
 *   get:
 *     summary: Vérification PUBLIQUE d'un document délivré (attestation, diplôme) — cible du QR code
 *     description: >
 *       Le jeton imprimé dans le QR est le seul paramètre. Réponse minimale : type, numéro,
 *       date d'émission, version, année, filière, niveau, diplôme et date de délivrance imprimés,
 *       nom et initiales des prénoms du titulaire, statut (authentique, annule, remplace).
 *       Jeton absent, mal formé ou inconnu : même réponse 404, volontairement indiscernable.
 *     tags: [Vérification des documents]
 *     parameters:
 *       - in: query
 *         name: t
 *         required: true
 *         schema: { type: string }
 *         description: Jeton de vérification porté par le QR code
 *     responses:
 *       200: { description: "Document trouvé au registre (statut authentique, annule ou remplace)" }
 *       404: { description: "Aucun document (cause volontairement indiscernable)" }
 *       429: { description: Trop de vérifications }
 */
router.get('/', verificationPublique, async (req, res) => {
  // Réponse propre à un jeton : jamais mise en cache, jamais indexée.
  res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' });
  try {
    const corps = await verification.verifierJeton(req.query.t);
    if (!corps) return res.status(404).json(verification.INTROUVABLE);
    return res.json(corps);
  } catch (erreur) {
    journaliserErreur(ROUTE_VERIFY, erreur, req);
    return res.status(500).json({ success: false, message: 'Vérification momentanément indisponible.' });
  }
});

module.exports = router;

const rateLimit = require('express-rate-limit');
const { CONFIG, creerObservateur } = require('../services/journalSecurite.service');

// Protection des endpoints PUBLICS de vérification de documents.
//
// Fabrique : chaque route reçoit SA propre instance, donc son propre compteur
// (chaque appel à `rateLimit()` crée son propre MemoryStore — vérifié) et sa propre
// étiquette de journal. Appliqué route par route, et non au montage, afin de ne pas
// modifier server.js ni le limiteur global de l'application.
//
// ─────────────────────────────────────────────────────────────────────────────
// QUOTA : 150 requêtes / 15 min / IP / route
// ─────────────────────────────────────────────────────────────────────────────
// Valeurs lues dans services/journalSecurite.service.js (CONFIG), seul endroit à
// modifier, surchargeables par VERIF_QUOTA_MAX et VERIF_FENETRE_MIN.
//
// Usage légitime : 1 à 3 appels par document contrôlé. 150 appels laissent place à
// un service d'accueil ou une entreprise qui contrôle plusieurs dossiers depuis une
// même sortie réseau, ainsi qu'aux réseaux partagés (CGNAT mobile, université).
// Le balayage reste impraticable : parcourir les 8 323 identifiants demanderait
// ~14 heures d'appels continus depuis une même adresse — et ne donnerait rien sans
// le code_unique correspondant.
//
// LIMITES ASSUMÉES : le filtrage par IP ne résiste pas à un parc d'adresses. Ce
// limiteur gagne du temps et rend l'abus visible dans le journal ; il ne remplace
// pas le jeton aléatoire par document du Lot 4.
//
// ─────────────────────────────────────────────────────────────────────────────
// IDENTIFICATION DE L'APPELANT
// ─────────────────────────────────────────────────────────────────────────────
// Aucun `keyGenerator` personnalisé : celui de la version 8.5.2 fait déjà
// exactement ce qu'il faut (vérifié dans le code du paquet) — il part de `req.ip`,
// valide le réglage `trust proxy`, refuse une IP absente ou invalide, et regroupe
// les adresses IPv6 par /56 pour qu'un client IPv6 ne puisse pas contourner le
// quota en changeant d'adresse dans son propre préfixe. En écrire un ici n'aurait
// fait qu'ajouter un risque d'erreur.
//
// ─────────────────────────────────────────────────────────────────────────────
// JOURNALISATION
// ─────────────────────────────────────────────────────────────────────────────
// Entièrement déléguée à l'observateur, qui voit le statut final de la réponse —
// y compris le 429 produit ici. Un seul format pour tous les événements, et aucun
// `console.warn` concurrent dans ce fichier. L'observateur est placé AVANT le
// limiteur dans le tableau retourné, pour que le dépassement soit observé.

function creerVerificationLimiter() {
  return rateLimit({
    windowMs: CONFIG.FENETRE_MS,
    limit: CONFIG.QUOTA_MAX,  // `limit` est le nom courant ; `max` est déprécié en 8.x
    standardHeaders: true,    // 8.5.2 : émet RateLimit-Limit / -Remaining / -Reset / -Policy
    legacyHeaders: false,     // 8.5.2 : supprime bien les X-RateLimit-* (vérifié)
    handler: (req, res) => {
      res.status(429).json({
        success: false,
        message: `Trop de tentatives de vérification. Réessayez dans ${CONFIG.FENETRE_MIN} minutes.`
      });
    }
  });
}

// À poser sur une route publique de vérification : observation puis quota.
function creerVerificationPublique(etiquetteRoute) {
  if (!etiquetteRoute) throw new Error('creerVerificationPublique : etiquetteRoute est obligatoire');
  return [creerObservateur(etiquetteRoute), creerVerificationLimiter()];
}

module.exports = {
  creerVerificationPublique,
  creerVerificationLimiter,
  FENETRE_MS: CONFIG.FENETRE_MS,
  PLAFOND: CONFIG.QUOTA_MAX
};

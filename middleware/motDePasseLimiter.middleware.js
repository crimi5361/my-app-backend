const rateLimit = require('express-rate-limit');

// Protection de l'endpoint de changement de mot de passe — Phase 0 (2026-11-11).
//
// ─────────────────────────────────────────────────────────────────────────────
// POURQUOI UN LIMITEUR DÉDIÉ
// ─────────────────────────────────────────────────────────────────────────────
// L'endpoint vérifie l'ANCIEN mot de passe : il permet donc de le deviner par
// essais successifs, depuis un compte déjà authentifié. Le limiteur global de
// l'application (middleware/limiter.middleware.js) ne protège pas ce cas — sa
// fenêtre et son quota sont trop larges pour cela (constaté : 100 000 requêtes).
//
// Instance propre à cette route, créée à l'appel : son compteur n'est partagé
// avec aucun autre endpoint, et server.js n'a pas à être modifié.
//
// ─────────────────────────────────────────────────────────────────────────────
// QUOTA : 10 tentatives / 15 min / IP
// ─────────────────────────────────────────────────────────────────────────────
// Un changement de mot de passe légitime demande une ou deux tentatives : se
// tromper dix fois de suite sur son propre mot de passe actuel n'arrive pas.
// Le quota laisse malgré tout de la marge aux réseaux partagés (une même sortie
// réseau pour un campus), car il ne bloque qu'une route et non la connexion.
//
// LIMITE ASSUMÉE : le comptage par IP ne résiste pas à un parc d'adresses. Il
// rend l'essai en force lent et visible, il ne le rend pas impossible.
const CONFIG = Object.freeze({
  FENETRE_MIN: Number(process.env.MOTDEPASSE_FENETRE_MIN) || 15,
  QUOTA_MAX: Number(process.env.MOTDEPASSE_QUOTA_MAX) || 10,
});

function creerMotDePasseLimiter() {
  return rateLimit({
    windowMs: CONFIG.FENETRE_MIN * 60 * 1000,
    limit: CONFIG.QUOTA_MAX,
    standardHeaders: true,
    legacyHeaders: false,
    // Une tentative réussie ne doit pas consommer le quota : seul l'échec compte.
    skipSuccessfulRequests: true,
    handler: (req, res) => {
      console.warn(`[motdepasse] quota dépassé depuis ${req.ip}`);
      res.status(429).json({
        success: false,
        message: `Trop de tentatives. Réessayez dans ${CONFIG.FENETRE_MIN} minutes.`,
      });
    },
  });
}

module.exports = { creerMotDePasseLimiter, CONFIG };

const db = require('../config/db.config');

// Cloisonnement des dossiers étudiants — Phase 0, lot A (2026-11-11).
//
// ─────────────────────────────────────────────────────────────────────────────
// LE PROBLÈME CORRIGÉ
// ─────────────────────────────────────────────────────────────────────────────
// Les endpoints de l'espace étudiant étaient paramétrés par un identifiant pris
// dans l'URL, sans qu'aucun contrôleur ne le compare à celui du jeton. Mesuré au
// navigateur et par requête le 2026-11-10 : avec son propre jeton, un étudiant
// lisait le dossier complet de n'importe quel autre (état civil, filiation,
// contacts, scolarité, paiements), et les deux endpoints d'écriture étaient
// atteints sans aucun contrôle d'autorisation.
//
// ─────────────────────────────────────────────────────────────────────────────
// LA RÈGLE, EN UN SEUL ENDROIT
// ─────────────────────────────────────────────────────────────────────────────
// Un étudiant n'accède qu'à SON dossier. Toute autre personne authentifiée
// (scolarité, comptabilité, caisse, administration…) passe sans changement : le
// contrôle de rôle reste du ressort d'`authorizeRoles`, qui s'applique en amont
// là où il existe. Ce middleware ne RETIRE aucun accès au personnel — c'est une
// condition posée par la demande, le reçu individuel et les reçus de groupe en
// dépendent.
//
// Posé en déclaration de route plutôt que dans les contrôleurs : une seule
// source de vérité, visible à la lecture du fichier de routes, et impossible à
// oublier dans une branche d'un contrôleur.

/** Un jeton d'étudiant porte `userType: 'etudiant'` ET `role: 'etudiant'`.
 *  Les deux sont testés : un jeton ancien ou forgé auquel il manquerait l'un des
 *  deux ne doit pas échapper au cloisonnement. */
const estEtudiant = (utilisateur) =>
  utilisateur?.userType === 'etudiant' || utilisateur?.role === 'etudiant';

const refus = (res) => res.status(403).json({
  success: false,
  message: "Accès refusé : vous ne pouvez consulter que votre propre dossier."
});

/**
 * Exige que le paramètre d'URL désigne l'étudiant connecté.
 *
 * @param {string} nomParam nom du paramètre portant l'identifiant de l'étudiant
 *                          (`id` ou `etudiant_id` selon les routes).
 */
function proprietaireDossier(nomParam = 'id') {
  return (req, res, next) => {
    if (!estEtudiant(req.user)) return next();

    const demande = Number(req.params[nomParam]);
    const connecte = Number(req.user.id);
    // Un identifiant non numérique ne peut pas désigner le dossier de l'appelant :
    // on refuse plutôt que de laisser passer une comparaison NaN === NaN (false).
    if (!Number.isInteger(demande) || !Number.isInteger(connecte) || demande !== connecte) {
      return refus(res);
    }
    return next();
  };
}

/**
 * Variante pour les routes paramétrées par un identifiant de PAIEMENT et non
 * d'étudiant : le propriétaire réel est lu en base avant toute réponse.
 *
 * Sans cela, parcourir les identifiants de paiement donnait accès aux règlements
 * de toute l'école (constaté : paiement n° 1379, appartenant à l'étudiant 1072,
 * renvoyé à l'étudiant 1).
 */
function proprietairePaiement(nomParam = 'id') {
  return async (req, res, next) => {
    if (!estEtudiant(req.user)) return next();

    const paiementId = Number(req.params[nomParam]);
    if (!Number.isInteger(paiementId)) return refus(res);

    try {
      const { rows } = await db.query(
        'SELECT etudiant_id FROM paiement WHERE id = $1',
        [paiementId]
      );
      // Paiement inexistant : on répond comme pour un paiement d'autrui. Distinguer
      // les deux cas permettrait de savoir quels identifiants existent.
      if (rows.length === 0 || Number(rows[0].etudiant_id) !== Number(req.user.id)) {
        return refus(res);
      }
      return next();
    } catch (e) {
      console.error('[dossierEtudiant] vérification du propriétaire du paiement :', e.message);
      return res.status(500).json({ success: false, message: 'Erreur serveur.' });
    }
  };
}

module.exports = { proprietaireDossier, proprietairePaiement, estEtudiant };

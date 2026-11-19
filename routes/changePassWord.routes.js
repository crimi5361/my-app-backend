const express = require('express');
const router = express.Router();
const changePassWordController = require('../controllers/changePassWord.controller');
const authenticateToken = require('../middleware/auth.middleware');
// Quota propre à cette route (Phase 0) : l'endpoint vérifie l'ancien mot de passe,
// il permet donc de le deviner par essais successifs. Posé AVANT l'authentification
// pour que les tentatives au jeton invalide soient comptées elles aussi.
const { creerMotDePasseLimiter } = require('../middleware/motDePasseLimiter.middleware');

/**
 * @swagger
 * /api/change_Password/changePassword:
 *   post:
 *     summary: Change le mot de passe du compte connecté (agent ou étudiant)
 *     tags: [Sécurité]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [oldPassword, newPassword]
 *             properties:
 *               oldPassword: { type: string }
 *               newPassword: { type: string }
 *     responses:
 *       200: { description: Mot de passe modifié }
 *       400: { description: Champs manquants, règles non respectées, ou nouveau mot de passe identique à l'ancien }
 *       401: { description: Jeton absent/expiré, ou ancien mot de passe incorrect }
 *       403: { description: Compte inactif }
 *       429: { description: Trop de tentatives }
 */
router.post(
  '/changePassword',
  creerMotDePasseLimiter(),
  authenticateToken,
  changePassWordController.changePassword
);

module.exports = router;

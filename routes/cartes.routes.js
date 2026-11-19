// routes/cartes.routes.js
const express = require('express');
const router = express.Router();
const carteController = require('../controllers/cartes.controller');
const authenticateToken = require('../middleware/auth.middleware');
const authorizeRoles = require('../middleware/authorize.middleware');

// Routes d'administration pour la gestion et l'export des photos/cartes (strictement réservé ADMIN)
const adminUniquement = [authenticateToken, authorizeRoles('admin')];

router.get('/classes', adminUniquement, carteController.getClasses);
router.get('/classes/:classe_id/groupes', adminUniquement, carteController.getGroupesByClasse);
router.get('/groupes/:groupe_id/etudiants', adminUniquement, carteController.getEtudiantsByGroupe);
router.get('/etudiants/:etudiant_id', adminUniquement, carteController.getEtudiantDetails);
router.get('/annees', adminUniquement, carteController.getAnneesAcademiques);
router.get('/initial-data', adminUniquement, carteController.getCarteInitialData);

module.exports = router;
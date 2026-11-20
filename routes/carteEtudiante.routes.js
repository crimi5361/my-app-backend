const express = require('express');
const router = express.Router();

const controleur = require('../controllers/carteEtudiante.controller');
const authenticateToken = require('../middleware/auth.middleware');
const authorizeRoles = require('../middleware/authorize.middleware');
const { creerVerificationPublique } = require('../middleware/verificationLimiter.middleware');

// Accès administratif aux cartes : strictement réservé au rôle ADMIN.
const adminUniquement = [authenticateToken, authorizeRoles('admin')];

/**
 * Contrôle d'accès pour la consultation d'une carte désignée :
 * - Un compte administrateur peut consulter la carte de n'importe quel étudiant.
 * - Un compte étudiant ne peut consulter que sa propre carte (id demandé === id connecté).
 * - Tous les autres rôles (scolarité, comptabilité, caisse, etc.) reçoivent un HTTP 403.
 */
const autoriserAdminOuEtudiantProprietaire = (req, res, next) => {
  const estEtudiant = req.user?.userType === 'etudiant' || req.user?.role === 'etudiant';
  if (estEtudiant) {
    const demandeId = Number(req.params.id);
    const connecteId = Number(req.user.id);
    if (!Number.isInteger(demandeId) || !Number.isInteger(connecteId) || demandeId !== connecteId) {
      return res.status(403).json({
        success: false,
        message: "Accès refusé : vous ne pouvez consulter que votre propre carte."
      });
    }
    return next();
  }

  // Côté personnel, seul le rôle admin est autorisé
  if (req.user?.role !== 'admin') {
    return res.status(403).json({
      success: false,
      message: "Accès refusé : rôle insuffisant. Seul l'administrateur peut accéder à cette ressource.",
      roleRequis: ['admin']
    });
  }

  return next();
};

// Quota et journalisation propres à cette route publique — instance dédiée, donc
// compteur dédié : un abus sur la vérification des cartes ne consomme pas le
// quota de celle des certificats.
const verificationPublique = creerVerificationPublique('carte_etudiante/verify');

/**
 * @swagger
 * tags:
 *   name: Cartes étudiantes
 *   description: Consultation, génération et vérification des cartes étudiantes
 */

/**
 * @swagger
 * /api/cartes-etudiantes/verifier:
 *   get:
 *     summary: Vérification PUBLIQUE d'une carte (cible du QR code)
 *     description: >
 *       Confirme que le code a été émis par l'IIPEA et correspond à une
 *       inscription. N'atteste pas de l'état de l'exemplaire physique : perte,
 *       vol et retrait ne sont pas suivis (registre des documents, Lot 4).
 *       Aucune authentification. Réponse volontairement minimale.
 *     tags: [Cartes étudiantes]
 *     parameters:
 *       - in: query
 *         name: c
 *         required: true
 *         schema: { type: string }
 *         description: Jeton signé porté par le QR code
 *     responses:
 *       200: { description: La carte correspond à une inscription }
 *       404: { description: Aucune correspondance (cause volontairement indiscernable) }
 *       429: { description: Trop de vérifications }
 */
router.get('/verifier', verificationPublique, controleur.verifierCarte);

/**
 * @swagger
 * /api/cartes-etudiantes/ma-carte:
 *   get:
 *     summary: Carte de l'étudiant connecté
 *     description: >
 *       L'identifiant vient du jeton et d'aucun paramètre : il n'y a rien à
 *       modifier pour atteindre la carte d'un autre étudiant.
 *     tags: [Cartes étudiantes]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Carte de l'étudiant }
 *       403: { description: Le compte n'est pas un compte étudiant }
 *       404: { description: Aucune inscription en cours }
 */
router.get('/ma-carte', authenticateToken, controleur.getMaCarte);

/**
 * @swagger
 * /api/cartes-etudiantes/configuration:
 *   get:
 *     summary: Identités visuelles, coordonnées et format physique
 *     description: Source unique consommée par le rendu — le frontend ne redéclare ni couleur ni coordonnée.
 *     tags: [Cartes étudiantes]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Configuration des cartes }
 */
router.get('/configuration', authenticateToken, controleur.getConfiguration);

/**
 * @swagger
 * /api/cartes-etudiantes/etudiant/{id}:
 *   get:
 *     summary: Carte d'un étudiant désigné
 *     description: >
 *       Le personnel accède à tout étudiant de son périmètre. Un étudiant
 *       connecté ne peut viser que son propre identifiant (`proprietaireDossier`).
 *     tags: [Cartes étudiantes]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: integer }
 *       - in: query
 *         name: annee_id
 *         schema: { type: integer }
 *         description: Année académique ; par défaut l'inscription en cours
 *     responses:
 *       200: { description: Carte }
 *       403: { description: Dossier d'un autre étudiant }
 *       404: { description: Aucune carte }
 */
router.get(
  '/etudiant/:id',
  authenticateToken,
  autoriserAdminOuEtudiantProprietaire,
  controleur.getCarteEtudiant
);

// ─── Filtres en cascade et génération : réservés exclusivement à l'ADMIN ─────

/**
 * @swagger
 * /api/cartes-etudiantes/filtres/annees:
 *   get:
 *     summary: Années académiques comptant au moins un inscrit
 *     tags: [Cartes étudiantes]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Liste des années }
 */
router.get('/filtres/annees', adminUniquement, controleur.getAnnees);

/**
 * @swagger
 * /api/cartes-etudiantes/filtres/ecoles:
 *   get:
 *     summary: Écoles ayant des inscrits sur l'année choisie
 *     tags: [Cartes étudiantes]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: annee_id
 *         schema: { type: integer }
 *     responses:
 *       200: { description: Liste des écoles, avec leur sigle imprimé et leur effectif }
 */
router.get('/filtres/ecoles', adminUniquement, controleur.getEcoles);

/**
 * @swagger
 * /api/cartes-etudiantes/filtres/filieres:
 *   get:
 *     summary: Filières de l'école choisie
 *     tags: [Cartes étudiantes]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: annee_id
 *         schema: { type: integer }
 *       - in: query
 *         name: ecole_id
 *         schema: { type: integer }
 *     responses:
 *       200: { description: Liste des filières }
 */
router.get('/filtres/filieres', adminUniquement, controleur.getFilieres);

/**
 * @swagger
 * /api/cartes-etudiantes/filtres/niveaux:
 *   get:
 *     summary: Niveaux disponibles, regroupés par libellé
 *     tags: [Cartes étudiantes]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: annee_id
 *         schema: { type: integer }
 *       - in: query
 *         name: ecole_id
 *         schema: { type: integer }
 *       - in: query
 *         name: filiere_id
 *         schema: { type: integer }
 *     responses:
 *       200: { description: Liste des niveaux }
 */
router.get('/filtres/niveaux', adminUniquement, controleur.getNiveaux);

/**
 * @swagger
 * /api/cartes-etudiantes/filtres/groupes:
 *   get:
 *     summary: Groupes correspondant aux filtres amont
 *     description: >
 *       Dernier niveau de la cascade : année → école → filière → niveau → groupe.
 *       Les groupes sont déduits des étudiants réellement présents, donc un groupe
 *       listé produit toujours au moins une carte. Le groupe reste facultatif :
 *       on peut imprimer une filière ou un niveau entier sans en choisir un.
 *     tags: [Cartes étudiantes]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: annee_id
 *         schema: { type: integer }
 *       - in: query
 *         name: ecole_id
 *         schema: { type: integer }
 *       - in: query
 *         name: filiere_id
 *         schema: { type: integer }
 *       - in: query
 *         name: niveau_ids
 *         schema: { type: string }
 *         description: Identifiants de niveau séparés par des virgules (un libellé en recouvre plusieurs)
 *     responses:
 *       200: { description: Liste des groupes, avec leur libellé court et leur effectif }
 */
router.get('/filtres/groupes', adminUniquement, controleur.getGroupes);

/**
 * @swagger
 * /api/cartes-etudiantes/etudiants:
 *   get:
 *     summary: Étudiants correspondant aux filtres, prêts pour la sélection
 *     tags: [Cartes étudiantes]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: annee_id
 *         required: true
 *         schema: { type: integer }
 *       - in: query
 *         name: ecole_id
 *         schema: { type: integer }
 *       - in: query
 *         name: filiere_id
 *         schema: { type: integer }
 *       - in: query
 *         name: niveau_ids
 *         schema: { type: string }
 *         description: Identifiants de niveau séparés par des virgules (`niveau_id` reste accepté)
 *       - in: query
 *         name: groupe_id
 *         schema: { type: integer }
 *         description: Facultatif — sans lui, toute la filière ou tout le niveau est retenu
 *       - in: query
 *         name: recherche
 *         schema: { type: string }
 *         description: Nom, prénoms, numéro étudiant ou matricule IP
 *     responses:
 *       200: { description: Liste des étudiants }
 *       400: { description: Année académique manquante }
 */
router.get('/etudiants', adminUniquement, controleur.getEtudiants);

/**
 * @swagger
 * /api/cartes-etudiantes/lot:
 *   post:
 *     summary: Cartes d'un lot, prêtes à imprimer
 *     description: >
 *       POST et non GET : une sélection de plusieurs centaines d'identifiants ne
 *       tient pas dans une URL. Sans `etudiant_ids`, le lot est l'ensemble des
 *       étudiants filtrés.
 *     tags: [Cartes étudiantes]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [annee_id]
 *             properties:
 *               annee_id:    { type: integer }
 *               ecole_id:    { type: integer }
 *               filiere_id:  { type: integer }
 *               niveau_ids:
 *                 type: array
 *                 items: { type: integer }
 *               groupe_id:   { type: integer }
 *               etudiant_ids:
 *                 type: array
 *                 items: { type: integer }
 *     responses:
 *       200: { description: Cartes du lot, avec le nombre de pages PDF attendu }
 *       400: { description: Année manquante, sélection vide ou lot au-delà du plafond }
 */
router.post('/lot', adminUniquement, controleur.postLot);

// ─── Verrouillage et déverrouillage global des photos étudiantes ─────────────

/**
 * @swagger
 * /api/cartes-etudiantes/photos/verrouillage:
 *   get:
 *     summary: Obtenir le statut actuel du verrouillage des photos
 *     tags: [Cartes étudiantes]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Statut du verrouillage }
 *   post:
 *     summary: Verrouiller ou déverrouiller la modification des photos (ADMIN uniquement)
 *     tags: [Cartes étudiantes]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [verrouille]
 *             properties:
 *               verrouille: { type: boolean }
 *     responses:
 *       200: { description: État mis à jour }
 *       400: { description: Paramètre manquant }
 *       403: { description: Rôle insuffisant (seul ADMIN autorisé) }
 */
router.get('/photos/verrouillage', authenticateToken, controleur.getStatutVerrouillagePhotos);
router.post('/photos/verrouillage', adminUniquement, controleur.postVerrouillagePhotos);

module.exports = router;

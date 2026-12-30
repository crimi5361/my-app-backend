// Listes transmises au ministère (Agent 2) : consultation et export Excel des étudiants
// d'une année, filtrés par école, filière, niveau et statut d'affectation.
//
// Accès : admin et scolarite (le jeton de page « Etudiant » du menu ne couvre que ces
// deux rôles, voir src/lib/access.ts côté frontend).
// Périmètre : site du jeton (obligatoire) et école du jeton (null = toutes les écoles
// du site), cumulés (docs/architecture-permissions-ecole.md). Les paramètres
// `site_id` / `ecole_id` ne peuvent que restreindre ce périmètre : hors périmètre, 403.
//
// Le tableau (GET /) et l'export (GET /export) passent par la même fonction de
// population (services/listesMinistere.service.js::construirePopulation).
const express = require('express');
const authenticateToken = require('../middleware/auth.middleware');
const authorizeRoles = require('../middleware/authorize.middleware');
const { getEcoleScopeFromUser } = require('../services/ecoleScope.service');
const { getSiteFromUser } = require('../controllers/filieres.controller');
const listes = require('../services/listesMinistere.service');
const excel = require('../services/listesMinistereExcel.service');

const router = express.Router();

const accesListes = [authenticateToken, authorizeRoles('admin', 'scolarite')];

const perimetreAgent = (req) => {
  let siteId;
  try {
    siteId = getSiteFromUser(req);
  } catch {
    const e = new Error("Votre compte n'est rattaché à aucun site : accès aux listes impossible.");
    e.statusCode = 403;
    throw e;
  }
  return { siteId: Number(siteId), ecoleScope: getEcoleScopeFromUser(req) };
};

// Aucun nom d'étudiant dans les journaux : seul le message technique est tracé.
const envoyerErreur = (res, e, defaut) => {
  const statut = e.statusCode || 500;
  if (statut >= 500) console.error('❌ Listes ministère :', e.message);
  return res.status(statut).json({ success: false, message: statut >= 500 ? defaut : e.message });
};

/**
 * @swagger
 * /api/listes-ministere/filtres:
 *   get:
 *     summary: Référentiel des filtres (années, écoles, filières, niveaux, statuts) dans le périmètre de l'agent
 *     tags: [Listes ministère]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: annee_academique_id, schema: { type: integer }, description: "Par défaut : année en cours du site" }
 *     responses:
 *       200: { description: Référentiel, effectifs et en-tête du fichier (établissement, CODE EP) }
 *       403: { description: Rôle insuffisant ou compte sans site }
 */
router.get('/filtres', accesListes, async (req, res) => {
  try {
    res.json({ success: true, ...(await listes.referentielFiltres(req.query, perimetreAgent(req))) });
  } catch (e) {
    envoyerErreur(res, e, 'Erreur lors du chargement des filtres.');
  }
});

/**
 * @swagger
 * /api/listes-ministere:
 *   get:
 *     summary: Liste paginée des étudiants (IDENT. PERM (IP) = ip_ministere, sinon code_unique), avec effectifs et anomalies
 *     tags: [Listes ministère]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: annee_academique_id, required: true, schema: { type: integer } }
 *       - { in: query, name: ecole_id,  schema: { type: integer } }
 *       - { in: query, name: filiere_id, schema: { type: integer } }
 *       - { in: query, name: niveau, schema: { type: string }, description: "Libellé du niveau (ex. BTS 1)" }
 *       - { in: query, name: statut, schema: { type: string, enum: ["Affecté", "Non affecté", "tous"] }, description: "Par défaut : Affecté" }
 *       - { in: query, name: search, schema: { type: string } }
 *       - { in: query, name: page,  schema: { type: integer, default: 1 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 50, maximum: 200 } }
 *       - { in: query, name: tri,   schema: { type: string, enum: [nom, prenoms, identifiant, date_naissance, lieu_naissance, filiere, niveau, ecole] } }
 *       - { in: query, name: ordre, schema: { type: string, enum: [asc, desc] } }
 *     responses:
 *       200: { description: "Page d'étudiants, pagination, effectifs par liste et anomalies" }
 *       400: { description: Paramètre invalide }
 *       403: { description: Rôle insuffisant, compte sans site, site ou école hors périmètre }
 *       404: { description: Année académique introuvable }
 */
router.get('/', accesListes, async (req, res) => {
  try {
    res.json({ success: true, ...(await listes.listerPage(req.query, perimetreAgent(req))) });
  } catch (e) {
    envoyerErreur(res, e, 'Erreur lors du chargement de la liste.');
  }
});

/**
 * @swagger
 * /api/listes-ministere/export:
 *   get:
 *     summary: Export .xlsx au modèle ministériel (une feuille par filière × niveau), mêmes filtres que la liste
 *     tags: [Listes ministère]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: annee_academique_id, required: true, schema: { type: integer } }
 *       - { in: query, name: ecole_id,  schema: { type: integer } }
 *       - { in: query, name: filiere_id, schema: { type: integer } }
 *       - { in: query, name: niveau, schema: { type: string } }
 *       - { in: query, name: statut, schema: { type: string, enum: ["Affecté", "Non affecté", "tous"] } }
 *       - { in: query, name: search, schema: { type: string } }
 *       - { in: query, name: inclure_anomalies, schema: { type: string, enum: ["0", "1"], default: "0" }, description: "Ajoute la feuille interne ANOMALIES" }
 *     responses:
 *       200:
 *         description: Classeur Excel
 *         content: { application/vnd.openxmlformats-officedocument.spreadsheetml.sheet: {} }
 *       404: { description: Aucun étudiant pour ces filtres }
 *       413: { description: Trop d'étudiants pour un seul export }
 */
router.get('/export', accesListes, async (req, res) => {
  try {
    const filtres = listes.lireFiltres(req.query, perimetreAgent(req));
    const { annee, lignes } = await listes.construirePopulation(filtres);
    if (lignes.length === 0) {
      return res.status(404).json({ success: false, message: 'Aucun étudiant ne correspond à ces filtres.' });
    }
    const entete = listes.enteteFichier();
    const inclureAnomalies = ['1', 'true', 'oui'].includes(String(req.query.inclure_anomalies || '').toLowerCase());
    const groupes = listes.regrouperParListe(lignes);
    const { workbook, feuilles, anomalies } = excel.construireClasseur(groupes, entete, { inclureAnomalies });
    const tampon = await workbook.xlsx.writeBuffer();

    const unique = (valeurs) => (new Set(valeurs).size === 1 ? valeurs[0] : null);
    const nom = excel.nomFichier({
      annee: annee.annee,
      site: await listes.nomSite(filtres.siteId),
      filiere: filtres.filiereId ? unique(groupes.map(g => g.filiere_sigle || g.filiere_nom)) : null,
      niveau: filtres.niveau ? unique(groupes.map(g => g.niveau_libelle)) : null,
      statut: filtres.statut === null ? 'TOUS' : (filtres.statut === listes.STATUTS.AFFECTE ? 'AFFECTES' : 'NON-AFFECTES'),
    });

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${nom}"; filename*=UTF-8''${encodeURIComponent(nom)}`);
    res.setHeader('Content-Length', tampon.length);
    res.setHeader('Cache-Control', 'no-store');
    console.log(`Listes ministère : export de ${lignes.length} étudiant(s), ${feuilles.length} feuille(s), ${anomalies} anomalie(s).`);
    return res.end(Buffer.from(tampon));
  } catch (e) {
    return envoyerErreur(res, e, "Erreur lors de l'export Excel.");
  }
});

module.exports = router;

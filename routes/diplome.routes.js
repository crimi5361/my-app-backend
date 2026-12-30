// Module Diplômes — Agent 1 (chantier documents).
//
// Module DISTINCT des attestations en masse, mais adossé au même socle : sessions de jury,
// registre des documents délivrés et ses garde-fous en base (migrations 047-050).
// Les règles propres au diplôme ne sont pas encore décidées par l'établissement : tant qu'une
// règle vaut `null` (services/diplomeRegles.service.js), la génération définitive est refusée
// (409, `manques`) — la liste, la situation académique, l'aperçu et le registre restent utilisables.
//
// Périmètre de l'agent : lu dans le JETON uniquement (site = departement_id, école = ecole_id),
// comme pour les attestations. Hors périmètre = introuvable (404).
const express = require('express');
const authenticateToken = require('../middleware/auth.middleware');
const authorizeRoles = require('../middleware/authorize.middleware');
const attestations = require('../services/attestationData.service');
const sessions = require('../services/sessionJury.service');
const regles = require('../services/diplomeRegles.service');
const diplomes = require('../services/diplomeData.service');
const generation = require('../services/diplomeGeneration.service');
const registreDiplomes = require('../services/diplomeRegistre.service');
const schema = require('../services/diplomeSchema.service');
const { getEcoleScopeFromUser } = require('../services/ecoleScope.service');
const { getSiteFromUser } = require('../controllers/filieres.controller');

const router = express.Router();

const perimetreAgent = (req) => {
    let siteId;
    try {
        siteId = getSiteFromUser(req);
    } catch {
        const e = new Error("Votre compte n'est rattaché à aucun site : accès aux diplômes impossible.");
        e.statusCode = 403;
        throw e;
    }
    return { siteId, ecoleScope: getEcoleScopeFromUser(req) };
};

const staffOnly = [authenticateToken, authorizeRoles('admin', 'scolarite')];
// Génération par formulaire POST (onglet d'impression) : le jeton arrive dans le corps.
// Express 5 : req.query n'est pas mutable, on passe par un en-tête.
const bodyTokenToHeader = (req, res, next) => {
    if (req.body?.token && !req.headers['x-access-token']) req.headers['x-access-token'] = req.body.token;
    next();
};
const staffOnlyFromBody = [bodyTokenToHeader, authenticateToken, authorizeRoles('admin', 'scolarite')];

const envoyerErreur = (res, e, defaut) => {
    const statut = e.statusCode || 500;
    if (statut >= 500) console.error('❌ Diplômes :', e.message);
    // 503 « module non installé » : message construit par nous (aucun détail SQL), donc affichable.
    const exposer = statut < 500 || e.details?.code === 'MODULE_DIPLOMES_NON_INSTALLE';
    return res.status(statut).json({
        success: false,
        message: exposer ? e.message : defaut,
        ...(e.details ? { details: e.details } : {})
    });
};
const entierStrict = (v) => (/^\d{1,9}$/.test(String(v ?? '')) ? Number(v) : null);
// Toute route (sauf /referentiel, qui RAPPORTE l'état d'installation) exige le schéma 047-050 :
// sur une base non migrée, 503 explicite nommant les migrations manquantes au lieu d'un 500.
// Filet de sécurité : une erreur PostgreSQL « objet absent » levée plus loin reçoit le même 503.
const gerer = (fn, defaut, { sansControleSchema = false } = {}) => async (req, res) => {
    try {
        const perimetre = perimetreAgent(req);
        if (!sansControleSchema) await schema.exigerInstallation();
        return await fn(req, res, perimetre, entierStrict(req.user?.id), req.user?.role);
    } catch (e) {
        if (schema.estErreurSchema(e)) {
            console.error('❌ Diplômes : schéma incomplet —', e.message);
            try { await schema.exigerInstallation(); } catch (e503) { return envoyerErreur(res, e503, defaut); }
        }
        return envoyerErreur(res, e, defaut);
    }
};
const rendreHtml = (res) => (gabarit, locales) => new Promise((ok, ko) => {
    res.render(gabarit, locales, (err, html) => (err ? ko(err) : ok(html)));
});
const envoyerHtml = (res, html, entetes = {}) => { res.set(entetes); return res.type('html').send(html); };
const exigerEntiers = (source, noms) => {
    for (const nom of noms) {
        if (entierStrict(source[nom]) === null) {
            const e = new Error(`Le paramètre ${nom} est obligatoire et doit être un entier.`);
            e.statusCode = 400;
            throw e;
        }
    }
};

/**
 * @swagger
 * /api/diplomes/referentiel:
 *   get:
 *     summary: Combinaisons année × filière × niveau diplômants du périmètre, et état du paramétrage des diplômes
 *     tags: [Diplômes]
 *     security: [{ bearerAuth: [] }]
 */
router.get('/referentiel', staffOnly, gerer(async (req, res, p) => {
    const { perimetre, ecoles, annees, combinaisons } = await attestations.referentielPerimetre(p);
    const parametrage = regles.etatParametrage();
    const installation = await schema.etatInstallation();
    if (!installation.complete) console.error('❌ Diplômes :', schema.MESSAGE(installation));
    return res.json({
        success: true,
        installation,
        perimetre, ecoles, annees,
        combinaisons: combinaisons
            .map(c => ({ ...c, type_code: regles.typePourNiveau(c.niveau_libelle) }))
            .filter(c => c.type_code),
        niveaux_diplomants: regles.NIVEAUX_DIPLOMANTS,
        lot_max: generation.LOT_MAX,
        parametrage,
        droits: { generer: req.user?.role === 'admin', administrer: req.user?.role === 'admin' }
    });
}, 'Erreur lors du chargement du référentiel des diplômes', { sansControleSchema: true }));

/**
 * @swagger
 * /api/diplomes/eligibles:
 *   get:
 *     summary: Étudiants d'une combinaison et leur situation au regard du diplôme (conditions OK / KO / NON_DECIDE / NON_VERIFIABLE)
 *     tags: [Diplômes]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: anneeAcademiqueId, required: true, schema: { type: integer } }
 *       - { in: query, name: filiereId,         required: true, schema: { type: integer } }
 *       - { in: query, name: niveauId,          required: true, schema: { type: integer } }
 */
router.get('/eligibles', staffOnly, gerer(async (req, res, p) => {
    exigerEntiers(req.query, ['anneeAcademiqueId', 'filiereId', 'niveauId']);
    const r = await diplomes.listerEligibles({
        anneeAcademiqueId: Number(req.query.anneeAcademiqueId), filiereId: Number(req.query.filiereId),
        niveauId: Number(req.query.niveauId), perimetre: p
    });
    return res.json({ success: true, ...r, date_calcul: new Date().toISOString() });
}, "Erreur lors du calcul de l'éligibilité aux diplômes"));

/**
 * @swagger
 * /api/diplomes/etudiants/{id}/situation:
 *   get:
 *     summary: Situation académique d'un étudiant pour une année (lecture seule)
 *     tags: [Diplômes]
 *     security: [{ bearerAuth: [] }]
 */
router.get('/etudiants/:id/situation', staffOnly, gerer(async (req, res, p) => {
    exigerEntiers({ ...req.query, id: req.params.id }, ['id', 'anneeAcademiqueId']);
    return res.json({ success: true, situation: await diplomes.situation(Number(req.params.id), Number(req.query.anneeAcademiqueId), p) });
}, 'Erreur lors du chargement de la situation académique'));

/**
 * @swagger
 * /api/diplomes/sessions:
 *   get:
 *     summary: Sessions de jury du périmètre (mêmes sessions que les attestations — services/sessionJury.service.js)
 *     tags: [Diplômes]
 *     security: [{ bearerAuth: [] }]
 */
router.get('/sessions', staffOnly, gerer(async (req, res, p) => res.json({
    success: true,
    sessions: await sessions.listerSessions(p, { anneeAcademiqueId: req.query.anneeAcademiqueId, statut: req.query.statut })
}), 'Erreur lors du chargement des sessions de jury'));

/**
 * @swagger
 * /api/diplomes/apercu:
 *   get:
 *     summary: Aperçu filigrané (jamais enregistré) — etudiant_ids séparés par des virgules, sessionJuryId facultatif
 *     tags: [Diplômes]
 *     security: [{ bearerAuth: [] }]
 */
router.get('/apercu', staffOnly, gerer(async (req, res, p) =>
    envoyerHtml(res, await generation.apercu(p, req.query, rendreHtml(res))),
'Erreur lors de la prévisualisation du diplôme'));

/**
 * @swagger
 * /api/diplomes/generation:
 *   post:
 *     summary: Génération définitive (administrateur) — inscrit les diplômes au registre et renvoie le HTML à imprimer
 *     tags: [Diplômes]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: HTML ; en-têtes X-Diplomes-Lot, X-Diplomes-Emis, X-Diplomes-Reimprimes, X-Diplomes-Session }
 *       400: { description: Demande invalide }
 *       403: { description: Rôle non administrateur }
 *       404: { description: Combinaison ou session introuvable dans le périmètre }
 *       409: { description: Règles non décidées (details.manques), étudiants refusés (details.refuses), session non ouverte }
 */
router.post('/generation', staffOnlyFromBody, gerer(async (req, res, p, u, role) => {
    const r = await generation.generer(p, u, role, req.body || {}, rendreHtml(res));
    console.log(`🎓 Diplômes — lot ${r.lotId} : ${r.emis.length} émis, ${r.reimprimes.length} réimprimé(s), ${r.typeCode}, session ${r.sessionId}`);
    return envoyerHtml(res, r.html, {
        'X-Diplomes-Lot': String(r.lotId), 'X-Diplomes-Emis': String(r.emis.length),
        'X-Diplomes-Reimprimes': String(r.reimprimes.length), 'X-Diplomes-Session': String(r.sessionId)
    });
}, 'Erreur lors de la génération des diplômes'));

// ─── Registre des diplômes ──────────────────────────────────────────────────
/**
 * @swagger
 * /api/diplomes/registre:
 *   get:
 *     summary: Registre des diplômes (reference, etudiant, type, anneeAcademiqueId, sessionId, filiereId, niveauId, statut, remis, limite)
 *     tags: [Diplômes]
 *     security: [{ bearerAuth: [] }]
 * /api/diplomes/registre/{reference}:
 *   get:
 *     summary: Fiche d'un diplôme — versions, historique, remise, actions permises
 *     tags: [Diplômes]
 *     security: [{ bearerAuth: [] }]
 */
router.get('/registre', staffOnly, gerer(async (req, res, p) => res.json({
    success: true, ...(await registreDiplomes.rechercher(p, req.query))
}), 'Erreur lors de la consultation du registre des diplômes'));

router.get('/registre/:reference', staffOnly, gerer(async (req, res, p, u, role) => res.json({
    success: true, document: await registreDiplomes.fiche(req.params.reference, p, role)
}), 'Erreur lors de la consultation du diplôme'));

router.get('/registre/:reference/consultation', staffOnly, gerer(async (req, res, p) =>
    envoyerHtml(res, await registreDiplomes.consultation(req.params.reference, p, rendreHtml(res))),
'Erreur lors de la consultation du diplôme'));

router.post('/registre/:reference/reimpression', staffOnly, gerer(async (req, res, p, u, role) => {
    const r = await registreDiplomes.reimprimer(req.params.reference, p, u, role, req.body || {}, rendreHtml(res));
    return envoyerHtml(res, r.html, { 'X-Diplomes-Operation': r.type, 'X-Diplomes-Reference': r.numero });
}, 'Erreur lors de la réimpression du diplôme'));

router.post('/registre/:reference/remise', staffOnly, gerer(async (req, res, p, u, role) => res.status(201).json({
    success: true, document: await registreDiplomes.remettre(req.params.reference, p, u, role, req.body || {})
}), 'Erreur lors de l\'enregistrement de la remise'));

router.post('/registre/:reference/annulation', staffOnly, gerer(async (req, res, p, u, role) => res.json({
    success: true, document: await registreDiplomes.annuler(req.params.reference, p, u, role, req.body || {})
}), 'Erreur lors de l\'annulation du diplôme'));

router.post('/registre/:reference/reemission-autorisation', staffOnly, gerer(async (req, res, p, u, role) => res.json({
    success: true, document: await registreDiplomes.autoriserReemission(req.params.reference, p, u, role, req.body || {})
}), 'Erreur lors de l\'autorisation de réémission'));

module.exports = router;

const express = require('express');
const router = express.Router();
const authenticateToken = require('../middleware/auth.middleware');
const authorizeRoles = require('../middleware/authorize.middleware');
const attestations = require('../services/attestationData.service');
const sessions = require('../services/sessionJury.service');
const registre = require('../services/registreAttestations.service');
const cycleVie = require('../services/cycleVieAttestations.service');
const verificationDocument = require('../services/verificationDocument.service');
const { etiquetteVerificationDocument } = require('../services/qrDocument.service');
const db = require('../config/db.config');
const { getEcoleScopeFromUser } = require('../services/ecoleScope.service');
const { getSiteFromUser } = require('../controllers/filieres.controller');

// Périmètre de l'agent connecté, lu dans le JETON uniquement (site + école,
// cumulés — docs/architecture-permissions-ecole.md). Aucun paramètre de requête
// n'y contribue : un `site_id` ou un `ecole_id` ajouté à la main est ignoré.
// Un compte sans site ne reçoit rien plutôt qu'une vue de tous les campus.
const perimetreAgent = (req) => {
    let siteId;
    try {
        siteId = getSiteFromUser(req);
    } catch {
        const e = new Error("Votre compte n'est rattaché à aucun site : accès aux attestations impossible.");
        e.statusCode = 403;
        throw e;
    }
    return { siteId, ecoleScope: getEcoleScopeFromUser(req) };
};

const staffOnly = [authenticateToken, authorizeRoles('admin', 'scolarite')];

// Transport du jeton par le corps d'un formulaire POST — mécanisme du Lot 1, repris
// tel quel (middleware/verificationLimiter.middleware.js n'est pas concerné ici : ces
// routes ne sont pas publiques).
//
// EXPRESS 5 : `req.query` est un accesseur recalculé à chaque lecture, donc non
// mutable. On recopie le jeton dans un en-tête, qui l'est. Sans cela ces routes
// répondraient « Token manquant » à une soumission de formulaire, exactement comme
// les routes de certificats avant leur correction.
const bodyTokenToHeader = (req, res, next) => {
    if (req.body?.token && !req.headers['x-access-token']) {
        req.headers['x-access-token'] = req.body.token;
    }
    next();
};
const staffOnlyFromBody = [bodyTokenToHeader, authenticateToken, authorizeRoles('admin', 'scolarite')];

const TYPES = {
    reussite: { gabarit: 'attestation_reussite', libelle: 'Attestation de réussite' },
    authenticite: { gabarit: 'attestation_authenticite', libelle: "Attestation d'authenticité" }
};

const envoyerErreur = (res, e, defaut) => {
    const statut = e.statusCode || 500;
    if (statut >= 500) console.error('❌ Attestations :', e.message);
    return res.status(statut).json({
        success: false,
        message: statut >= 500 ? defaut : e.message,
        ...(e.details ? { details: e.details } : {})
    });
};

/**
 * @swagger
 * /api/attestations/referentiel:
 *   get:
 *     summary: Années, filières et niveaux ouverts aux attestations de réussite
 *     tags: [Attestations]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Référentiel de sélection }
 */
router.get('/referentiel', staffOnly, async (req, res) => {
    try {
        // Seules les combinaisons filière × niveau qui portent réellement des étudiants
        // inscrits sur l'un des quatre parcours, DANS le site et l'école de l'agent ;
        // et seules les années qui portent au moins une de ces combinaisons.
        const { perimetre, ecoles, annees, combinaisons } =
            await attestations.referentielPerimetre(perimetreAgent(req));

        return res.json({
            success: true,
            types_document: Object.entries(TYPES).map(([code, t]) => ({ code, libelle: t.libelle })),
            parcours_autorises: attestations.PARCOURS_AUTORISES,
            lot_max: attestations.LOT_MAX,
            perimetre,
            ecoles,
            annees,
            combinaisons
        });
    } catch (e) {
        return envoyerErreur(res, e, 'Erreur lors du chargement du référentiel');
    }
});

/**
 * @swagger
 * /api/attestations/eligibles:
 *   get:
 *     summary: Étudiants d'une population et leur éligibilité, avec diagnostic des données manquantes
 *     tags: [Attestations]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: anneeAcademiqueId, required: true, schema: { type: integer } }
 *       - { in: query, name: filiereId,         required: true, schema: { type: integer } }
 *       - { in: query, name: niveauId,          required: true, schema: { type: integer } }
 *     responses:
 *       200: { description: Population qualifiée }
 *       400: { description: Paramètres manquants ou niveau hors périmètre }
 */
router.get('/eligibles', staffOnly, async (req, res) => {
    try {
        const { anneeAcademiqueId, filiereId, niveauId } = req.query;
        for (const [nom, valeur] of [['anneeAcademiqueId', anneeAcademiqueId],
                                     ['filiereId', filiereId], ['niveauId', niveauId]]) {
            if (!/^\d{1,9}$/.test(String(valeur || ''))) {
                return res.status(400).json({
                    success: false,
                    message: `Le paramètre ${nom} est obligatoire et doit être un entier.`
                });
            }
        }

        // Une combinaison hors périmètre renvoie une population vide, exactement
        // comme une combinaison sans inscrit : rien n'indique qu'elle existe ailleurs.
        const resultat = await attestations.listerEligibles({
            anneeAcademiqueId, filiereId, niveauId, perimetre: perimetreAgent(req)
        });
        return res.json({ success: true, ...resultat, date_generation: new Date().toISOString() });
    } catch (e) {
        return envoyerErreur(res, e, "Erreur lors du calcul de l'éligibilité");
    }
});

// Contrôles communs aux deux voies de génération. Objectif : rendre une génération
// accidentelle impossible, et un document incomplet impossible.
function validerDemande(corps) {
    const erreurs = [];
    const type = String(corps.type || '').toLowerCase();
    if (!TYPES[type]) erreurs.push(`type inconnu : attendu ${Object.keys(TYPES).join(' ou ')}`);

    const ids = Array.isArray(corps.etudiant_ids)
        ? corps.etudiant_ids
        : String(corps.etudiant_ids || '').split(',').map(s => s.trim()).filter(Boolean);

    if (ids.length === 0) erreurs.push('aucun étudiant sélectionné');
    if (ids.some(id => !/^\d{1,9}$/.test(String(id)))) erreurs.push('identifiant étudiant invalide');
    if (ids.length > attestations.LOT_MAX) {
        erreurs.push(`lot de ${ids.length} documents : le plafond est de ${attestations.LOT_MAX}`);
    }

    // Double confirmation : un drapeau explicite ET l'effectif attendu. Un appel
    // involontaire, ou un effectif qui a changé depuis l'affichage de la liste,
    // est refusé plutôt que généré.
    if (corps.confirmation !== true && String(corps.confirmation) !== 'true') {
        erreurs.push('confirmation absente : la génération exige confirmation=true');
    }
    const attendu = Number(corps.effectif_attendu);
    if (!Number.isInteger(attendu) || attendu !== ids.length) {
        erreurs.push(`effectif_attendu (${corps.effectif_attendu}) ne correspond pas aux ${ids.length} étudiants transmis`);
    }

    return { erreurs, type, ids };
}

// ─────────────────────────────────────────────────────────────────────────────
// Données communes au rendu d'un lot
// ─────────────────────────────────────────────────────────────────────────────
const dateDelivranceDuJour = () => new Date().toLocaleDateString('fr-FR', {
    day: '2-digit', month: '2-digit', year: 'numeric'
});

const parametresPopulation = (source) => {
    const { anneeAcademiqueId, filiereId, niveauId } = source;
    for (const [nom, valeur] of [['anneeAcademiqueId', anneeAcademiqueId],
                                 ['filiereId', filiereId], ['niveauId', niveauId]]) {
        if (!/^\d{1,9}$/.test(String(valeur || ''))) {
            const e = new Error(`Le paramètre ${nom} est obligatoire.`);
            e.statusCode = 400;
            throw e;
        }
    }
    return { anneeAcademiqueId: Number(anneeAcademiqueId), filiereId: Number(filiereId), niveauId: Number(niveauId) };
};

// `res.render` avec rappel : le HTML est produit DANS la transaction, avant le COMMIT, et il
// n'est envoyé qu'APRÈS le COMMIT. Un rendu qui échoue annule donc tout (ROLLBACK).
const rendreHtml = (res, gabarit, locales) => new Promise((ok, ko) => {
    res.render(gabarit, locales, (err, html) => (err ? ko(err) : ok(html)));
});

const entierStrict = (v) => (/^\d{1,9}$/.test(String(v ?? '')) ? Number(v) : null);

// ─────────────────────────────────────────────────────────────────────────────
// Génération en masse : session de jury OBLIGATOIRE, registre TRANSACTIONNEL
// ─────────────────────────────────────────────────────────────────────────────
// Déroulé :
//   1. contrôles de la demande (type, identifiants, plafond, double confirmation, session) ;
//   2. contrôle préalable de la session (existe, périmètre, année, statut) — avant le calcul ;
//   3. population, éligibilité, identifiant officiel, site : `donneesDocuments` (inchangé) ;
//   4. TRANSACTION : session reverrouillée (FOR SHARE, une clôture concurrente attend) et
//      recontrôlée ; documents déjà délivrés relus ; refus s'ils l'ont été dans une autre
//      session ; écriture du lot, des documents, des événements ; jetons relus et QR joints ;
//      rendu HTML ; COMMIT ;
//   5. envoi du HTML.
// Toute erreur entre 4 et le COMMIT annule tout : ni ligne orpheline, ni document envoyé.
async function genererMasse(req, res, source) {
    const { erreurs, type, ids } = validerDemande(source);
    const sessionId = entierStrict(source.session_jury_id);
    if (sessionId === null) {
        erreurs.push('session_jury_id obligatoire : aucun document ne se génère sans session de jury valide');
    }
    if (erreurs.length > 0) {
        return res.status(400).json({ success: false, message: 'Demande invalide', details: erreurs });
    }
    const { anneeAcademiqueId, filiereId, niveauId } = parametresPopulation(source);
    const perimetre = perimetreAgent(req);
    const utilisateurId = entierStrict(req.user?.id);
    const typeCode = registre.TYPE_CODES[type];

    const prealable = await sessions.sessionPourGeneration(db, sessionId, perimetre, { anneeAcademiqueId });

    const debut = Date.now();
    const donnees = await attestations.donneesDocuments({
        anneeAcademiqueId, filiereId, niveauId,
        etudiantIds: ids, type,
        inclureDeroges: source.inclure_deroges === true || String(source.inclure_deroges) === 'true',
        // Chaque identifiant reçu est confronté à la population du périmètre de
        // l'agent : la liste envoyée par le navigateur n'autorise rien.
        perimetre,
        intituleSession: prealable.intitule
    });

    // Un document incomplet n'entre pas au registre : là où l'aperçu affiche un
    // filigrane, la génération refuse.
    if (donnees.manques.length > 0) {
        const e = new Error('Génération refusée : paramétrage incomplet pour un document définitif.');
        e.statusCode = 409;
        e.details = { manques: donnees.manques };
        throw e;
    }

    const client = await db.connect();
    let html; let bilan;
    try {
        await client.query('BEGIN');
        const session = await sessions.sessionPourGeneration(client, sessionId, perimetre, {
            anneeAcademiqueId, ecoleId: donnees.contexte.ecole_id
        });
        if (session.intitule !== prealable.intitule) {
            const e = new Error('La session de jury a été modifiée pendant la génération : relancez-la.');
            e.statusCode = 409;
            throw e;
        }

        // Dernier document de chaque lignée (phase 3) : en vigueur → réimpression dans la même
        // session, refus dans une autre ; ANNULÉ → réémission sous la version suivante.
        const lignees = await registre.etatLignees(client, {
            etudiantIds: donnees.documents.map(d => d.etudiant_id), typeCode, anneeAcademiqueId
        });
        const enVigueur = (id) => { const x = lignees.get(id); return x && x.statut === 'delivre' ? x : null; };
        const ailleurs = donnees.documents
            .map(d => ({ d, x: enVigueur(d.etudiant_id) }))
            .filter(({ x }) => x && Number(x.session_jury_id) !== session.id);
        if (ailleurs.length > 0) {
            const e = new Error("Génération refusée : des attestations ont déjà été délivrées dans une autre session de jury. "
                + "Il n'est délivré qu'une seule attestation ; un duplicata ou une rectification relève d'une procédure distincte.");
            e.statusCode = 409;
            e.details = {
                refuses: ailleurs.map(({ d, x }) => ({
                    etudiant_id: d.etudiant_id, matricule: d.titulaire.matricule,
                    nom: `${d.titulaire.nom} ${d.titulaire.prenoms}`, statut: 'DEJA_DELIVRE', decision: d.resultat.decision,
                    motif: `Déjà délivrée sous la référence ${x.numero_document}, session « ${x.session_intitule} ».`
                }))
            };
            throw e;
        }

        // Décision du 2026-12-09 (migration 049) : une attestation ANNULÉE n'est jamais réémise
        // par une simple génération en masse. Il faut l'autorisation explicite d'un administrateur,
        // posée sur la fiche du document annulé ; sans elle, le lot entier est refusé.
        const nonAutorises = donnees.documents
            .map(d => ({ d, x: lignees.get(d.etudiant_id) }))
            .filter(({ x }) => x && x.statut === 'annule' && !x.autorisation_reemission_id);
        if (nonAutorises.length > 0) {
            const e = new Error('Génération refusée : des attestations de cette sélection ont été annulées. '
                + "Leur réémission exige l'autorisation préalable d'un administrateur, depuis la fiche du document annulé.");
            e.statusCode = 409;
            e.details = {
                refuses: nonAutorises.map(({ d, x }) => ({
                    etudiant_id: d.etudiant_id, matricule: d.titulaire.matricule,
                    nom: `${d.titulaire.nom} ${d.titulaire.prenoms}`, statut: 'REEMISSION_NON_AUTORISEE', decision: d.resultat.decision,
                    motif: `Attestation ${x.numero_document} annulée : réémission non autorisée.`
                }))
            };
            throw e;
        }

        // Valeurs figées pour chaque NOUVEAU document ; les réimpressions reprennent les leurs.
        const renduDuJour = {
            date_delivrance: dateDelivranceDuJour(),
            signataire: donnees.signataire,
            representant: donnees.representant,
            session_jury: session.intitule,
            institution: donnees.institution
        };
        const nouveaux = []; const reimpressions = []; const pages = [];
        for (const d of donnees.documents) {
            const x = enVigueur(d.etudiant_id);
            if (x) {
                reimpressions.push(x);
                pages.push({ ...x.contenu_instantane.document, rendu: x.contenu_instantane.rendu });
            } else {
                const annule = lignees.get(d.etudiant_id) || null;
                const version = annule ? Number(annule.version) + 1 : 1;
                const numero = registre.numeroVersionne(annule ? registre.baseReference(annule.numero_document) : d.reference, version);
                // Réémission autorisée : la nouvelle version imprime qu'elle annule et remplace l'annulée.
                const document = annule
                    ? { ...d, reference: numero, annule_et_remplace: annule.numero_document }
                    : { ...d, reference: numero };
                nouveaux.push({
                    etudiantId: d.etudiant_id, numero, version,
                    remplaceId: annule ? annule.id : null, numeroAnnule: annule ? annule.numero_document : null,
                    autorisationId: annule ? Number(annule.autorisation_reemission_id) : null,
                    instantane: registre.construireInstantane({
                        type, numero, document, rendu: renduDuJour, contexte: donnees.contexte, session
                    })
                });
                pages.push({ ...document, rendu: renduDuJour });
            }
        }

        bilan = await registre.enregistrerLot(client, {
            typeCode, session, contexte: donnees.contexte, utilisateurId, nouveaux, reimpressions
        });

        // QR de vérification : le jeton de chaque document (nouveau ou réimprimé) est relu dans
        // CETTE transaction, juste après l'écriture du lot ; le rendu suit, avant le COMMIT.
        // Une page sans jeton, ou un rendu qui échoue, annule tout le lot.
        const pagesAvecQr = await verificationDocument.joindreQr(client, pages);
        html = await rendreHtml(res, TYPES[type].gabarit, {
            titre: TYPES[type].libelle,
            contexte: donnees.contexte,
            attestations: pagesAvecQr,
            genere_le: new Date().toISOString(),
            date_delivrance: renduDuJour.date_delivrance,
            institution: donnees.institution,
            signataire: donnees.signataire,
            representant: donnees.representant,
            session_jury: session.intitule,
            manques: [],
            afficher_qr: true,
            etiquette_verification: etiquetteVerificationDocument()
        });
        await client.query('COMMIT');
    } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        if (e.code === '23505') {
            const c = new Error('Conflit : une attestation de cette sélection vient d\'être enregistrée par une autre génération. Rechargez la liste puis relancez.');
            c.statusCode = 409;
            throw c;
        }
        if (e.code === '23503') {
            const c = new Error('Votre compte utilisateur est introuvable : génération impossible.');
            c.statusCode = 403;
            throw c;
        }
        throw sessions.traduireErreurBase(e);
    } finally {
        client.release();
    }

    console.log(`🎓 Lot ${bilan.lotId} — ${bilan.emis.length} émis, ${bilan.reimprimes.length} réimprimé(s), `
        + `${TYPES[type].libelle}, session ${sessionId}, ${Date.now() - debut}ms`);
    res.set({
        'X-Attestations-Lot': String(bilan.lotId),
        'X-Attestations-Emis': String(bilan.emis.length),
        'X-Attestations-Reimprimes': String(bilan.reimprimes.length),
        'X-Attestations-Session': String(sessionId)
    });
    return res.type('html').send(html);
}

// Aperçu : JAMAIS enregistré. Session facultative (brouillon ou ouverte) ; le document porte
// toujours le filigrane « DOCUMENT NON VALIDÉ », un aperçu imprimé ne valant pas original.
async function rendreApercu(req, res, source) {
    const { erreurs, type, ids } = validerDemande(source);
    if (erreurs.length > 0) {
        return res.status(400).json({ success: false, message: 'Demande invalide', details: erreurs });
    }
    const { anneeAcademiqueId, filiereId, niveauId } = parametresPopulation(source);
    const perimetre = perimetreAgent(req);

    let session = null;
    if (source.sessionJuryId !== undefined && source.sessionJuryId !== '') {
        const id = entierStrict(source.sessionJuryId);
        if (id === null) return res.status(400).json({ success: false, message: 'sessionJuryId invalide.' });
        session = await sessions.sessionPourGeneration(db, id, perimetre, { anneeAcademiqueId, apercu: true });
    }

    const donnees = await attestations.donneesDocuments({
        anneeAcademiqueId, filiereId, niveauId, etudiantIds: ids, type,
        inclureDeroges: source.inclure_deroges === true || String(source.inclure_deroges) === 'true',
        perimetre,
        intituleSession: session ? session.intitule : null
    });
    if (session) {
        await sessions.sessionPourGeneration(db, session.id, perimetre, {
            anneeAcademiqueId, ecoleId: donnees.contexte.ecole_id, apercu: true
        });
    }

    return res.render(TYPES[type].gabarit, {
        titre: TYPES[type].libelle,
        contexte: donnees.contexte,
        attestations: donnees.documents,
        genere_le: new Date().toISOString(),
        date_delivrance: dateDelivranceDuJour(),
        institution: donnees.institution,
        signataire: donnees.signataire,
        representant: donnees.representant,
        session_jury: donnees.session_jury,
        manques: [...donnees.manques, 'aperçu : document non enregistré au registre, sans valeur officielle'],
        afficher_qr: false
    });
}

/**
 * @swagger
 * /api/attestations/masse:
 *   post:
 *     summary: Génère en masse les attestations dans une session de jury, et les inscrit au registre
 *     tags: [Attestations]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Document HTML prêt à imprimer ; en-têtes X-Attestations-* (lot, émis, réimprimés) }
 *       400: { description: Demande invalide (dont session_jury_id absent) }
 *       404: { description: Combinaison ou session de jury introuvable dans le périmètre }
 *       409: { description: Étudiants non éligibles, déjà délivrés ailleurs, session non ouverte ou incompatible }
 */
router.post('/masse', staffOnlyFromBody, async (req, res) => {
    try {
        return await genererMasse(req, res, req.body || {});
    } catch (e) {
        return envoyerErreur(res, e, 'Erreur lors de la génération des attestations');
    }
});

/**
 * @swagger
 * /api/attestations/apercu:
 *   get:
 *     summary: Prévisualisation d'un document unique, jamais enregistrée au registre
 *     tags: [Attestations]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Document HTML, marqué « DOCUMENT NON VALIDÉ » }
 */
router.get('/apercu', staffOnly, async (req, res) => {
    try {
        // La prévisualisation d'un seul étudiant n'est pas une génération de masse :
        // la double confirmation est donc satisfaite d'office, sur un effectif de 1.
        return await rendreApercu(req, res, {
            ...req.query,
            etudiant_ids: [req.query.etudiantId],
            confirmation: 'true',
            effectif_attendu: 1
        });
    } catch (e) {
        // Étudiant inexistant, hors périmètre, ou hors de la combinaison indiquée :
        // une seule réponse, 404, sans rien sur l'étudiant — même convention que la
        // consultation d'une carte étudiante par identifiant.
        if (e.code === 'HORS_POPULATION' || (e.statusCode === 404 && e.code !== 'SESSION_INTROUVABLE')) {
            return res.status(404).json({
                success: false,
                message: 'Aucun étudiant correspondant dans votre périmètre.'
            });
        }
        return envoyerErreur(res, e, "Erreur lors de la prévisualisation de l'attestation");
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// Sessions de jury (services/sessionJury.service.js)
// ─────────────────────────────────────────────────────────────────────────────
// Le site d'une session est TOUJOURS celui du jeton ; un `site_id` envoyé est ignoré.
// Hors périmètre = 404. Une session clôturée répond 409 à toute tentative d'écriture.
const avecPerimetre = (fn, defaut) => async (req, res) => {
    try {
        return await fn(req, res, perimetreAgent(req), entierStrict(req.user?.id));
    } catch (e) {
        return envoyerErreur(res, e, defaut);
    }
};

/**
 * @swagger
 * /api/attestations/sessions:
 *   get:
 *     summary: Sessions de jury du périmètre de l'agent (filtres anneeAcademiqueId, statut)
 *     tags: [Attestations]
 *     security: [{ bearerAuth: [] }]
 *   post:
 *     summary: Crée une session de jury (statut BROUILLON) sur le site de l'agent
 *     tags: [Attestations]
 *     security: [{ bearerAuth: [] }]
 */
router.get('/sessions', staffOnly, avecPerimetre(async (req, res, p) => res.json({
    success: true,
    sessions: await sessions.listerSessions(p, { anneeAcademiqueId: req.query.anneeAcademiqueId, statut: req.query.statut })
}), 'Erreur lors du chargement des sessions de jury'));

router.post('/sessions', staffOnly, avecPerimetre(async (req, res, p, u) => res.status(201).json({
    success: true, session: await sessions.creerSession(p, u, req.body || {})
}), 'Erreur lors de la création de la session de jury'));

/**
 * @swagger
 * /api/attestations/sessions/{id}:
 *   get:
 *     summary: Détail d'une session de jury et son journal
 *     tags: [Attestations]
 *     security: [{ bearerAuth: [] }]
 *   put:
 *     summary: Modifie une session non clôturée (champs figés selon le statut et les documents émis)
 *     tags: [Attestations]
 *     security: [{ bearerAuth: [] }]
 */
router.get('/sessions/:id', staffOnly, avecPerimetre(async (req, res, p) => res.json({
    success: true, session: await sessions.obtenirSession(req.params.id, p)
}), 'Erreur lors du chargement de la session de jury'));

router.put('/sessions/:id', staffOnly, avecPerimetre(async (req, res, p, u) => res.json({
    success: true, session: await sessions.modifierSession(req.params.id, p, u, req.body || {})
}), 'Erreur lors de la modification de la session de jury'));

/**
 * @swagger
 * /api/attestations/sessions/{id}/ouvrir:
 *   post:
 *     summary: Ouvre une session en brouillon (les générations deviennent possibles)
 *     tags: [Attestations]
 *     security: [{ bearerAuth: [] }]
 * /api/attestations/sessions/{id}/cloturer:
 *   post:
 *     summary: Clôture définitivement une session ouverte (exige confirmation=true)
 *     tags: [Attestations]
 *     security: [{ bearerAuth: [] }]
 */
router.post('/sessions/:id/ouvrir', staffOnly, avecPerimetre(async (req, res, p, u) => res.json({
    success: true, session: await sessions.ouvrirSession(req.params.id, p, u)
}), "Erreur lors de l'ouverture de la session de jury"));

router.post('/sessions/:id/cloturer', staffOnly, avecPerimetre(async (req, res, p, u) => res.json({
    success: true, session: await sessions.cloturerSession(req.params.id, p, u, req.body || {})
}), 'Erreur lors de la clôture de la session de jury'));

// ─────────────────────────────────────────────────────────────────────────────
// Registre des attestations délivrées (services/registreAttestations.service.js)
// ─────────────────────────────────────────────────────────────────────────────
/**
 * @swagger
 * /api/attestations/registre:
 *   get:
 *     summary: Recherche paginée dans le registre des attestations (contrat complet dans services/registreAttestations.service.js)
 *     description: "Filtres : reference, etudiant, type (reussite|authenticite), statut (delivre|annule|remplace), anneeAcademiqueId, sessionId, filiereId, niveauId, ecoleId, emisDu, emisAu (AAAA-MM-JJ). Pagination : page (défaut 1), taille (1..100, défaut 20 ; limite = ancien alias). Tri : tri (emis_le|reference|etudiant|statut), ordre (asc|desc). Réponse : total, page, taille, pages, documents."
 *     tags: [Attestations]
 *     security: [{ bearerAuth: [] }]
 * /api/attestations/registre/options:
 *   get:
 *     summary: Valeurs présentes au registre du périmètre (années, sessions, écoles, filières, niveaux, types, statuts) pour les listes de filtres
 *     tags: [Attestations]
 *     security: [{ bearerAuth: [] }]
 * /api/attestations/registre/{reference}:
 *   get:
 *     summary: Fiche d'un document délivré, son instantané et son journal
 *     tags: [Attestations]
 *     security: [{ bearerAuth: [] }]
 */
router.get('/registre', staffOnly, avecPerimetre(async (req, res, p) => res.json({
    success: true, ...(await registre.rechercher(p, req.query))
}), 'Erreur lors de la consultation du registre'));

// Déclarée AVANT /registre/:reference, qui capturerait sinon « options » comme une référence.
router.get('/registre/options', staffOnly, avecPerimetre(async (req, res, p) => res.json({
    success: true, ...(await registre.optionsRegistre(p))
}), 'Erreur lors du chargement des filtres du registre'));

// ─────────────────────────────────────────────────────────────────────────────
// Cycle de vie d'un document délivré (phase 3 — services/cycleVieAttestations.service.js)
// ─────────────────────────────────────────────────────────────────────────────
// Droits vérifiés par le service : scolarité + admin pour consulter, réimprimer (session
// ouverte) et demander une rectification ; admin seul pour corriger, annuler, classer une
// demande et pour toute opération exceptionnelle (session clôturée). Périmètre : site et école
// historiques du document, comparés au jeton (hors périmètre = 404).
const avecRole = (fn, defaut) => avecPerimetre(
    (req, res, p, u) => fn(req, res, p, u, req.user?.role), defaut);
const rendu = (res) => (gabarit, locales) => rendreHtml(res, gabarit, locales);
const envoyerHtml = (res, html, entetes = {}) => { res.set(entetes); return res.type('html').send(html); };

/**
 * @swagger
 * /api/attestations/registre/{reference}:
 *   get:
 *     summary: Fiche d'un document — versions de la lignée, historique complet, demandes en attente, actions permises
 *     tags: [Attestations]
 *     security: [{ bearerAuth: [] }]
 */
/**
 * @swagger
 * /api/attestations/registre/demandes:
 *   get:
 *     summary: Demandes de rectification du périmètre, avec statut (EN_ATTENTE, TRAITEE, CLASSEE)
 *     tags: [Attestations]
 *     security: [{ bearerAuth: [] }]
 * /api/attestations/registre/demandes/resume:
 *   get:
 *     summary: Nombre de demandes en attente — notification de l'interface administrative
 *     tags: [Attestations]
 *     security: [{ bearerAuth: [] }]
 */
// Déclarées AVANT /registre/:reference, qui capturerait sinon « demandes » comme une référence.
router.get('/registre/demandes', staffOnly, avecPerimetre(async (req, res, p) => res.json({
    success: true, demandes: await cycleVie.listeDemandes(p, { statut: req.query.statut || null })
}), 'Erreur lors du chargement des demandes'));

router.get('/registre/demandes/resume', staffOnly, avecRole(async (req, res, p, u, role) => res.json({
    success: true, ...(await cycleVie.resumeDemandes(p, role))
}), 'Erreur lors du chargement des demandes'));

router.get('/registre/:reference', staffOnly, avecRole(async (req, res, p, u, role) => res.json({
    success: true, document: await cycleVie.fiche(req.params.reference, p, role)
}), 'Erreur lors de la consultation du document'));

/**
 * @swagger
 * /api/attestations/registre/{reference}/consultation:
 *   get:
 *     summary: Copie de consultation d'une version (toujours filigranée, jamais une délivrance)
 *     tags: [Attestations]
 *     security: [{ bearerAuth: [] }]
 */
router.get('/registre/:reference/consultation', staffOnly, avecPerimetre(async (req, res, p) =>
    envoyerHtml(res, await cycleVie.consultation(req.params.reference, p, rendu(res))),
'Erreur lors de la consultation du document'));

/**
 * @swagger
 * /api/attestations/registre/{reference}/reimpression:
 *   post:
 *     summary: Réimpression identique depuis l'instantané (session ouverte) ou exceptionnelle (session clôturée, admin, motif)
 *     tags: [Attestations]
 *     security: [{ bearerAuth: [] }]
 */
router.post('/registre/:reference/reimpression', staffOnly, avecRole(async (req, res, p, u, role) => {
    const r = await cycleVie.reimprimer(req.params.reference, p, u, role, req.body || {}, rendu(res));
    return envoyerHtml(res, r.html, { 'X-Attestations-Operation': r.type, 'X-Attestations-Reference': r.numero });
}, 'Erreur lors de la réimpression'));

/**
 * @swagger
 * /api/attestations/registre/{reference}/correction:
 *   get:
 *     summary: Proposition de correction — version proposée et différences avec la version en vigueur (aucune écriture)
 *     tags: [Attestations]
 *     security: [{ bearerAuth: [] }]
 *   post:
 *     summary: Crée la nouvelle version (admin ; motif, confirmation ; exceptionnelle=true si la session est clôturée)
 *     tags: [Attestations]
 *     security: [{ bearerAuth: [] }]
 */
router.get('/registre/:reference/correction', staffOnly, avecPerimetre(async (req, res, p) => res.json({
    success: true, proposition: await cycleVie.propositionCorrection(req.params.reference, p, req.query)
}), 'Erreur lors de la préparation de la correction'));

router.get('/registre/:reference/correction/apercu', staffOnly, avecPerimetre(async (req, res, p) =>
    envoyerHtml(res, await cycleVie.apercuCorrection(req.params.reference, p, req.query, rendu(res))),
'Erreur lors de l\'aperçu de la correction'));

router.post('/registre/:reference/correction', staffOnly, avecRole(async (req, res, p, u, role) => {
    const r = await cycleVie.creerCorrection(req.params.reference, p, u, role, req.body || {}, rendu(res));
    return envoyerHtml(res, r.html, {
        'X-Attestations-Reference': r.numero, 'X-Attestations-Remplace': r.remplace,
        'X-Attestations-Exceptionnelle': String(r.exceptionnelle)
    });
}, 'Erreur lors de la correction'));

/**
 * @swagger
 * /api/attestations/registre/{reference}/annulation:
 *   post:
 *     summary: Annule un document en vigueur (admin ; motif et confirmation obligatoires) — le document reste au registre
 *     tags: [Attestations]
 *     security: [{ bearerAuth: [] }]
 * /api/attestations/registre/{reference}/demandes:
 *   post:
 *     summary: Demande de rectification ou d'annulation (scolarité ou admin ; motif obligatoire)
 *     tags: [Attestations]
 *     security: [{ bearerAuth: [] }]
 * /api/attestations/registre/{reference}/demandes/{id}/classement:
 *   post:
 *     summary: Classe une demande sans suite (admin ; motif obligatoire)
 *     tags: [Attestations]
 *     security: [{ bearerAuth: [] }]
 */
router.post('/registre/:reference/annulation', staffOnly, avecRole(async (req, res, p, u, role) => res.json({
    success: true, document: await cycleVie.annuler(req.params.reference, p, u, role, req.body || {})
}), 'Erreur lors de l\'annulation'));

/**
 * @swagger
 * /api/attestations/registre/{reference}/reemission-autorisation:
 *   post:
 *     summary: Autorise la réémission d'un document annulé (admin ; motif et confirmation obligatoires)
 *     tags: [Attestations]
 *     security: [{ bearerAuth: [] }]
 */
router.post('/registre/:reference/reemission-autorisation', staffOnly, avecRole(async (req, res, p, u, role) => res.json({
    success: true, document: await cycleVie.autoriserReemission(req.params.reference, p, u, role, req.body || {})
}), 'Erreur lors de l\'autorisation de réémission'));

router.post('/registre/:reference/demandes', staffOnly, avecRole(async (req, res, p, u, role) => res.status(201).json({
    success: true, document: await cycleVie.demander(req.params.reference, p, u, role, req.body || {})
}), 'Erreur lors de l\'enregistrement de la demande'));

router.post('/registre/:reference/demandes/:id/classement', staffOnly, avecRole(async (req, res, p, u, role) => res.json({
    success: true, document: await cycleVie.classerDemande(req.params.reference, req.params.id, p, u, role, req.body || {})
}), 'Erreur lors du classement de la demande'));

module.exports = router;

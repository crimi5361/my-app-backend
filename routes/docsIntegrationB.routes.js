// ============================================================================
//  Documentation Swagger des routes d'intégration avec l'Application B — préfixe /api/docs
//
//    GET /api/docs/              Swagger UI
//    GET /api/docs/openapi.json  document OpenAPI 3.0.3 (source : openapi/integrationB.openapi.js)
//
//  Lecture seule : aucune base, aucun secret. Les routes documentées gardent leur propre
//  authentification (jeton RS256 de B), inchangée.
//
//  Accès à la documentation (variables d'environnement, hors dépôt) :
//    DOCS_INTEGRATION_B_UTILISATEUR + DOCS_INTEGRATION_B_MOT_DE_PASSE renseignés
//        → authentification HTTP Basic exigée ;
//    sinon, NODE_ENV=production → documentation fermée (404) : rien n'est publié par défaut ;
//    sinon (poste local)        → ouverte.
//  En production, « Try it out » n'est proposé que pour les lectures (GET) : aucun événement ne
//  peut être envoyé depuis la page.
// ============================================================================

const crypto = require('crypto');
const express = require('express');
const swaggerUi = require('swagger-ui-express');
const { spec } = require('../openapi/integrationB.openapi');

const ROYAUME = 'Documentation integration MyIIPEA';

/** Comparaison en temps constant (empreintes de même longueur). */
function egal(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

/** Contrôle d'accès décrit en tête de fichier ; relit l'environnement à chaque requête. */
function controlerAcces(req, res, next) {
  res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' });
  const utilisateur = process.env.DOCS_INTEGRATION_B_UTILISATEUR;
  const motDePasse = process.env.DOCS_INTEGRATION_B_MOT_DE_PASSE;
  if (utilisateur && motDePasse) {
    const [type, valeur] = String(req.headers.authorization || '').split(' ');
    const [u, ...reste] = type === 'Basic' && valeur
      ? Buffer.from(valeur, 'base64').toString('utf8').split(':')
      : [];
    // Les deux comparaisons sont toujours faites (pas de court-circuit révélateur).
    const ok = [egal(u || '', utilisateur), egal(reste.join(':'), motDePasse)].every(Boolean);
    if (!ok) {
      res.set('WWW-Authenticate', `Basic realm="${ROYAUME}", charset="UTF-8"`);
      return res.status(401).type('text/plain').send('Authentification requise.');
    }
    return next();
  }
  if (process.env.NODE_ENV === 'production') {
    return res.status(404).type('text/plain').send('Introuvable.');
  }
  return next();
}

const enProduction = () => process.env.NODE_ENV === 'production';

const optionsUi = () => ({
  customSiteTitle: "MyIIPEA — API d'intégration (Application B)",
  customCss: '.swagger-ui .topbar { display: none }',
  swaggerOptions: {
    docExpansion: 'list',
    defaultModelsExpandDepth: 1,
    displayOperationId: true,
    persistAuthorization: false,
    tryItOutEnabled: false,
    supportedSubmitMethods: enProduction() ? ['get'] : ['get', 'post'],
  },
});

const router = express.Router();
router.use(controlerAcces);

router.get('/openapi.json', (req, res) => res.json(spec));

// Sans barre finale, les ressources relatives de Swagger UI seraient cherchées sous /api/.
router.get('/', (req, res, next) => {
  if (!req.originalUrl.split('?')[0].endsWith('/')) return res.redirect(301, `${req.baseUrl}/`);
  return next();
});

// serveFiles (et non serve) : instance propre, distincte de la documentation générale /api-docs.
router.use('/', swaggerUi.serveFiles(spec, optionsUi()), swaggerUi.setup(spec, optionsUi()));

module.exports = router;
module.exports.controlerAcces = controlerAcces;

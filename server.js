// ============================================================
//  app.js  –  Point d'entrée principal du serveur Express
// ============================================================

const path    = require('path');
const express = require('express');
const cors    = require('cors');

// Bascule PostgreSQL local / Neon (production) : NODE_ENV=production charge .env.production
// (DATABASE_URL Neon), sinon .env.local (DB_HOST/DB_USER/... PostgreSQL local) — voir
// config/db.config.js pour la logique de connexion correspondante.
const envFile = `.env.${process.env.NODE_ENV === 'production' ? 'production' : 'local'}`;
require('dotenv').config({ path: path.resolve(__dirname, envFile) });
console.log(`🔧 Environnement chargé : ${envFile}`);

// Swagger
const swaggerJsdoc = require('swagger-jsdoc');
const swaggerUi    = require('swagger-ui-express');

// Middleware personnalisés
const apiLimiter = require('./middleware/limiter.middleware');

// ✅ PERF : le log HTTP par requête (ci-dessous) écrit de façon synchrone dès que stdout n'est
// pas un terminal interactif (cas de la production) — coût minime par requête mais systématique
// sur 100% du trafic. Silencieux par défaut ; activable via DEBUG_HTTP_LOG=true.
const DEBUG_HTTP_LOG = process.env.DEBUG_HTTP_LOG === 'true';

const app = express();

// ─────────────────────────────────────────────────────────────
//  CONFIGURATION GÉNÉRALE
// ─────────────────────────────────────────────────────────────
app.set('trust proxy', 1);
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'Views'));

// ─────────────────────────────────────────────────────────────
//  CORS
// ─────────────────────────────────────────────────────────────
const corsOptions = {
  origin: [
    'https://iipea.com',
    'https://www.iipea.com',
    'https://myiipea.ci',
    'https://www.myiipea.ci',
  ],
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept', 'Origin'],
  exposedHeaders: ['Authorization', 'Content-Disposition', 'Content-Length'],
};

app.use(cors(corsOptions));

// ─────────────────────────────────────────────────────────────
//  RATE LIMITING  (appliqué à toutes les routes /api/*)
// ─────────────────────────────────────────────────────────────
app.use('/api/', apiLimiter);

// ─────────────────────────────────────────────────────────────
//  FICHIERS STATIQUES
// ─────────────────────────────────────────────────────────────
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));
app.use('/public',  express.static(path.join(__dirname, 'public')));

// ─────────────────────────────────────────────────────────────
//  PARSING DU BODY
//  • multipart/form-data → laissé à Multer (pas de parsing ici)
//  • JSON / URL-encoded  → parsé normalement
// ─────────────────────────────────────────────────────────────
app.use((req, res, next) => {
  if (DEBUG_HTTP_LOG) console.log(`\n${new Date().toISOString()} - ${req.method} ${req.originalUrl}`);

  const contentType = req.headers['content-type'] || '';

  if (contentType.includes('multipart/form-data')) {
    if (DEBUG_HTTP_LOG) console.log('📂 FormData détecté – parsing délégué à Multer');
    return next();
  }

  // JSON
  express.json({ limit: '50mb' })(req, res, (err) => {
    if (err) return next(err);
    // URL-encoded
    express.urlencoded({ extended: true, limit: '50mb' })(req, res, next);
  });
});

// ─────────────────────────────────────────────────────────────
//  ROUTES API
// ─────────────────────────────────────────────────────────────
console.log('\n🔍 Chargement des routes...');

const apiRoutes = [
  // Auth & droits
  { path: '/api/auth',              route: require('./routes/auth.routes') },
  { path: '/api/permissions',       route: require('./routes/permission.routes') },
  { path: '/api/rolepermissions',   route: require('./routes/rolePermission.routes') },
  { path: '/api/roles',             route: require('./routes/role.routes') },
  { path: '/api/utilisateurs',      route: require('./routes/user.routes') },
  { path: '/api/admin',             route: require('./routes/nettoyageAdmin.routes') },

  // Structure académique
  { path: '/api/ecoles',            route: require('./routes/ecole.routes') },
  { path: '/api/sites',             route: require('./routes/site.routes') },
  { path: '/api/departements',      route: require('./routes/departement.routes') },
  { path: '/api/etablissements-origine', route: require('./routes/etablissementOrigine.routes') },
  { path: '/api/typesfiliere',      route: require('./routes/typesFiliere.routes') },
  { path: '/api/filieres',          route: require('./routes/filieres.routes') },
  { path: '/api/annees',            route: require('./routes/anne.routes') },
  { path: '/api/curcus',            route: require('./routes/curcus.routes') },
  { path: '/api/niveaux',           route: require('./routes/niveau.routes') },
  { path: '/api/classes',           route: require('./routes/classes.routes') },
  { path: '/api/decoupage',         route: require('./routes/divisionGroupe.routes') },
  { path: '/api/projections-groupes', route: require('./routes/projectionGroupes.routes') },
  { path: '/api/semestres',         route: require('./routes/semestre.routes') },
  { path: '/api/maquettes',         route: require('./routes/maquette.routes') },
  { path: '/api/categorie',         route: require('./routes/categorie.routes') },
  { path: '/api/ues',               route: require('./routes/ue.routes') },
  { path: '/api/matiere',           route: require('./routes/matiere.routes') },
  { path: '/api/tarifs',            route: require('./routes/tarif.routes') },
  { path: '/api/CarteEtudiante',    route: require('./routes/cartes.routes') },
  // Module « cartes étudiantes » (12/11/2026) : rendu recto/verso, impression en
  // masse et vérification publique. Distinct de /api/CarteEtudiante ci-dessus,
  // qui reste en place — celui-ci ne produit aucune carte, il liste des étudiants
  // par classe et groupe, et alimente encore la page d'export photo.
  { path: '/api/cartes-etudiantes', route: require('./routes/carteEtudiante.routes') },

  // Étudiants & inscriptions
  { path: '/api/etudiants',         route: require('./routes/etudiant.routes') },
  { path: '/api/operations-admin',  route: require('./routes/operationsAdmin.routes') },
  { path: '/api/reinscription',     route: require('./routes/reinscription.routes') },
  { path: '/api/orientations-reinscription', route: require('./routes/orientationReinscription.routes') },
  { path: '/api/verification',      route: require('./routes/verification.routes') },
  { path: '/api/caisse',            route: require('./routes/caisse.routes') },
  { path: '/api/effectifs',         route: require('./routes/effectifs.routes') },
  { path: '/api/StatsInscriptions', route: require('./routes/StatsInscriptions.routes') },

  // Paiements
  { path: '/api/paiements',                 route: require('./routes/payement.routes') },
  { path: '/api/priseEnCharge',             route: require('./routes/priseEnCharge.routes') },
  { path: '/api/depenses',                  route: require('./routes/depense.routes') },
  { path: '/api/kit',                       route: require('./routes/kit.routes') },
  { path: '/api/etudiant-payement-espace',  route: require('./routes/PaiementEespaceetudiant.routes') },

  // Certificats & documents
  { path: '/api/CertificatScolarite',       route: require('./routes/CertificatScolarite.routes') },
  { path: '/api/CertificaFrentation',       route: require('./routes/CertificatFrequentation.routes') },
  { path: '/api/Certificat_Scolarite',      route: require('./routes/Certificat_scolarite.routes') },
  { path: '/api/certificats-frequentation', route: require('./routes/Certificat_frequentation.routes') },
  { path: '/api/attestations',              route: require('./routes/attestation.routes') },
  { path: '/api/diplomes',                  route: require('./routes/diplome.routes') },
  { path: '/api/verification-documents',    route: require('./routes/verificationDocument.routes') },
  { path: '/api/listes-ministere',          route: require('./routes/listesMinistere.routes') },

  // Évaluations & notes
  { path: '/api/notes',       route: require('./routes/notes.routes') },
  { path: '/api/evaluation',  route: require('./routes/evaluation.routes') },
  { path: '/api/PV',          route: require('./routes/PV.routes') },
  { path: '/api/professeur',  route: require('./routes/professeur.routes') },

  // Statistiques & tableaux de bord
  { path: '/api/data',            route: require('./routes/data.routes') },
  { path: '/api/StatDashboard',   route: require('./routes/StatDashboard.routes') },
  { path: '/api/dashboard/scolarite', route: require('./routes/dashboardScolarite.routes') },
  { path: '/api/dashboard/comptabilite', route: require('./routes/dashboardComptabilite.routes') },
  { path: '/api/dashboard/administrateur', route: require('./routes/dashboardAdministrateur.routes') },
  { path: '/api/dashboard/fondateur', route: require('./routes/dashboardFondateur.routes') },
  { path: '/api/dashboard/moyens-generaux', route: require('./routes/dashboardMoyensGeneraux.routes') },
  { path: '/api/moyens-generaux/accessoires', route: require('./routes/accessoire.routes') },
  { path: '/api/moyens-generaux/categories-accessoire', route: require('./routes/categorieAccessoire.routes') },
  { path: '/api/moyens-generaux/regles-distribution', route: require('./routes/regleDistribution.routes') },
  { path: '/api/moyens-generaux/demandes-surplus', route: require('./routes/demandeSurplus.routes') },
  { path: '/api/moyens-generaux/transferts', route: require('./routes/transfertStock.routes') },
  { path: '/api/moyens-generaux/fournisseurs', route: require('./routes/fournisseur.routes') },
  { path: '/api/moyens-generaux/commandes', route: require('./routes/commandeFournisseur.routes') },
  { path: '/api/moyens-generaux/stock', route: require('./routes/stock.routes') },
  { path: '/api/moyens-generaux/distribution', route: require('./routes/distribution.routes') },
  { path: '/api/statistiques',    route: require('./routes/StatistiqueGeneral.routes') },

  // Espace étudiant
  { path: '/api/donneeespaceetudiant',    route: require('./routes/donneeespaceetudiant.routes') },
  { path: '/api/detailaffichageMaquette', route: require('./routes/DetailAffichageMaquette.routes') },
  { path: '/api/memoire',                 route: require('./routes/memoire.routes') },
  { path: '/api/equivalence',             route: require('./routes/equivalence.routes') },

  // Emploi du temps & divers
  { path: '/api/emploiDuTemps',   route: require('./routes/EDT.routes') },
  { path: '/api/public',          route: require('./routes/public.routes') },
  { path: '/api/change_Password', route: require('./routes/changePassWord.routes') },
];

apiRoutes.forEach(({ path: routePath, route }) => {
  app.use(routePath, route);
  console.log(`  ✅ ${routePath}`);
});

console.log('\n🎉 Toutes les routes API sont chargées !\n');

// ─────────────────────────────────────────────────────────────
//  ROUTES UTILITAIRES
// ─────────────────────────────────────────────────────────────

/** Santé du serveur */
app.get('/health', (req, res) => {
  res.status(200).json({ status: 'healthy', timestamp: new Date().toISOString() });
});

/** Vérification des chemins d'images publiques */
app.get('/test-images', (req, res) => {
  const base = process.env.API_URL || 'http://localhost:5000';
  res.json({
    logo:      `${base}/public/logo.png`,
    photoroom: `${base}/public/IIPEA-Photoroom.png`,
    baseUrl:   base,
  });
});

/** Test de réception FormData (développement uniquement) */
app.post('/api/test-formdata', (req, res) => {
  res.json({
    success:     true,
    message:     'Test endpoint opérationnel',
    contentType: req.headers['content-type'],
    bodyKeys:    Object.keys(req.body || {}),
    hasFile:     !!req.file,
  });
});

// ─────────────────────────────────────────────────────────────
//  SWAGGER – Documentation interactive
//  Accessible via : https://myiipea.ci/api-docs/
// ─────────────────────────────────────────────────────────────
const swaggerSpec = swaggerJsdoc({
  definition: {
    openapi: '3.0.0',
    info: {
      title:       'API IIPEA',
      version:     '1.0.0',
      description: 'Documentation interactive du backend IIPEA',
    },
    servers: [
      { url: process.env.API_URL || 'https://myiipea.ci', description: 'Production' },
      { url: 'http://localhost:5000',                      description: 'Local direct' },
    ],
  },
  apis: ['./routes/*.js'],
});

app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerSpec));

// ─────────────────────────────────────────────────────────────
//  GESTIONNAIRE D'ERREURS GLOBAL
// ─────────────────────────────────────────────────────────────
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error(`[ERROR] ${err.stack}`);
  res.status(err.status || 500).json({
    success: false,
    message: err.message || 'Erreur interne du serveur',
  });
});

// ─────────────────────────────────────────────────────────────
//  DÉMARRAGE DU SERVEUR
// ─────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 5000;

app.listen(PORT, () => {
  console.log(`🚀 Serveur démarré  → http://localhost:${PORT}`);
  console.log(`📖 Swagger UI       → http://localhost:${PORT}/api-docs`);
  console.log(`🌐 Production       → ${process.env.API_URL || 'https://myiipea.ci'}/api-docs`);
});

module.exports = app; // utile pour les tests (Jest / Supertest)
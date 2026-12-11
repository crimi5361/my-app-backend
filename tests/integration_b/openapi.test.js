// ============================================================================
//  Documentation OpenAPI / Swagger des routes d'intégration (node --test)
//
//  - le document est un OpenAPI 3.0.3 valide et le fichier généré est à jour ;
//  - chaque chemin documenté est une route réelle du routeur, et inversement ;
//  - chaque opération documentée répond réellement : 401 sans jeton, 403 sans le scope
//    documenté, et avec ce scope un code prévu par la documentation. Les événements sont
//    envoyés avec un type incohérent (400 TYPE_INVALIDE) : rien n'est enregistré ;
//  - Swagger UI se charge sous /api/docs/ ; contrôle d'accès (Basic, fermé en production) ;
//  - aucun secret ni donnée réelle dans le document.
//  Base LOCALE de test requise (jetons à usage unique) : voir integration.test.js.
// ============================================================================

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');

process.env.DB_DATABASE = process.env.DB_DATABASE || 'myiipea_local';
process.env.DB_HOST = process.env.DB_HOST || 'localhost';

const os = require('node:os');
const path = require('node:path');

// Deux clients déclarés (CLIENTS_INTEGRATION) : B et l'e-learning, avec les scopes prévus.
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const { privateKey: clePriveeElearning, publicKey: clePubliqueElearning } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = (cle) => cle.export({ type: 'spki', format: 'pem' });
const DOSSIER_CLIENTS = fs.mkdtempSync(path.join(os.tmpdir(), 'openapi-clients-'));
const FICHIER_CLIENTS = path.join(DOSSIER_CLIENTS, 'clients.json');
fs.writeFileSync(FICHIER_CLIENTS, JSON.stringify({
  'iipea-application-b': {
    scopes: ['referentiel:read', 'etudiants:read', 'assiduite:read', 'affectations:write', 'edt:write', 'notes:write',
      'supports:write', 'enseignants:write', 'evaluations:write', 'servicefait:write'],
    cles: { 'b-test': pem(publicKey) },
  },
  'iipea-elearning': { scopes: ['referentiel:read', 'etudiants:read', 'etudiants:contact'], cles: { 'elearning-test': pem(clePubliqueElearning) } },
}));
process.env.CLIENTS_INTEGRATION = FICHIER_CLIENTS;
delete process.env.CLE_PUBLIQUE_APPLICATION_B;
delete process.env.CLES_PUBLIQUES_APPLICATION_B;

const express = require('express');
const jwt = require('jsonwebtoken');
const SwaggerParser = require('swagger-parser');
const pool = require('../../config/db.config');
const routeurIntegration = require('../../routes/integrationB.routes');
const routeurDocs = require('../../routes/docsIntegrationB.routes');
const { spec } = require('../../openapi/integrationB.openapi');
const generation = require('../../scripts/genererOpenApiIntegrationB');
const { verifierBaseDeTest } = require('./outils');

const PREFIXE = '/api/integration/v1';
let serveur;
let base;

/** Jeton de B ; pour le scope des contacts (jamais accordé à B), jeton de l'e-learning. */
function jeton(scope) {
  const elearning = scope === 'etudiants:contact';
  return jwt.sign({ scope, jti: crypto.randomUUID() }, elearning ? clePriveeElearning : privateKey, {
    algorithm: 'RS256', expiresIn: '5m', issuer: elearning ? 'iipea-elearning' : 'iipea-application-b',
    audience: 'iipea-application-a-integration', keyid: elearning ? 'elearning-test' : 'b-test',
  });
}

before(async () => {
  await verifierBaseDeTest(pool);
  const app = express();
  app.use(express.json());
  app.use(PREFIXE, routeurIntegration);
  app.use('/api/docs', routeurDocs);
  await new Promise((resoudre) => { serveur = app.listen(0, resoudre); });
  base = `http://127.0.0.1:${serveur.address().port}`;
});

after(async () => {
  await new Promise((resoudre) => serveur.close(resoudre));
  await pool.end();
  fs.rmSync(DOSSIER_CLIENTS, { recursive: true, force: true });
});

/** Opérations documentées : [{ methode, chemin, operation }]. */
const operations = Object.entries(spec.paths).flatMap(([chemin, ops]) =>
  Object.entries(ops).map(([methode, operation]) => ({ methode, chemin, operation })));

const normaliser = (chemin) => chemin.replace(/\{[^}]+\}|:[A-Za-z_]+/g, '{}');

/** Routes réelles du routeur d'intégration : « GET /groupes/{} /effectif »… */
function routesReelles() {
  return routeurIntegration.stack
    .filter((couche) => couche.route)
    .flatMap((couche) => Object.keys(couche.route.methods)
      .map((m) => `${m.toUpperCase()} ${normaliser(couche.route.path)}`));
}

/** Chemin concret d'une opération (paramètres de chemin remplacés par un UUID fictif). */
const concret = (chemin) => chemin.replace(/\{[^}]+\}/g, '00000000-0000-4000-8000-000000000000');

/** Paramètres obligatoires d'une opération (présences : période et groupe). */
function requete(operation) {
  const obligatoires = (operation.parameters || [])
    .filter((p) => p.in === 'query' && p.required).map((p) => p.name);
  if (!obligatoires.length) return '';
  return `?du=2026-10-01&au=2026-10-31&groupe_id=${concret('{x}')}`;
}

async function appeler({ methode, chemin, operation }, { scope, avecJeton = true } = {}) {
  const entetes = {};
  if (avecJeton) entetes.Authorization = `Bearer ${jeton(scope)}`;
  let corps;
  if (methode === 'post') {
    entetes['Content-Type'] = 'application/json';
    entetes['Idempotency-Key'] = `test-openapi:${crypto.randomUUID()}`;
    corps = JSON.stringify({ type: 'type_volontairement_incoherent' });
  }
  const r = await fetch(`${base}${PREFIXE}${concret(chemin)}${requete(operation)}`, { method: methode.toUpperCase(), headers: entetes, body: corps });
  const texte = await r.text();
  return { statut: r.status, type: r.headers.get('content-type') || '', corps: texte };
}

// --- Document --------------------------------------------------------------------------------

test('le document est un OpenAPI 3.0.3 valide', async () => {
  const valide = await SwaggerParser.validate(JSON.parse(JSON.stringify(spec)));
  assert.equal(valide.openapi, '3.0.3');
});

test('le fichier OpenAPI généré est à jour', () => {
  const fichier = fs.readFileSync(generation.FICHIER, 'utf8').replace(/\r\n/g, '\n');
  assert.equal(fichier, generation.contenu(), 'lancer npm run docs:integration-b');
});

test('chaque chemin documenté est une route réelle, et chaque route est documentée', () => {
  const documentees = operations.map((o) => `${o.methode.toUpperCase()} ${normaliser(o.chemin)}`).sort();
  assert.deepEqual(documentees, [...new Set(routesReelles())].sort());
});

test('chaque opération a des réponses, une sécurité et un identifiant unique', () => {
  const ids = operations.map((o) => o.operation.operationId);
  assert.equal(new Set(ids).size, ids.length);
  for (const { operation } of operations) {
    assert.ok(operation.responses && Object.keys(operation.responses).length, operation.operationId);
    assert.deepEqual(operation.security, [{ jetonMachine: [] }], operation.operationId);
  }
});

test('aucun secret ni donnée réelle dans le document', () => {
  const texte = JSON.stringify(spec);
  assert.doesNotMatch(texte, /BEGIN [A-Z ]*KEY|PRIVATE KEY|postgres(ql)?:\/\/|neon\.tech/i);
  for (const nom of ['DB_PASSWORD', 'JWT_SECRET', 'SECRET_NOTIFICATIONS_APPLICATION_B', 'DATABASE_URL']) {
    const valeur = process.env[nom];
    if (valeur && valeur.length >= 6) assert.ok(!texte.includes(valeur), `${nom} présent dans le document`);
  }
  const matricules = texte.match(/"matricule_iipea":"[^"]+"/g) || [];
  assert.ok(matricules.every((m) => m.includes('DEMO-')), 'matricule non fictif dans les exemples');
});

// --- Comportement réel de chaque opération documentée ----------------------------------------

test('sans jeton : chaque opération documentée répond 401 problem+json (route protégée réelle)', async () => {
  for (const o of operations) {
    const r = await appeler(o, { avecJeton: false });
    assert.equal(r.statut, 401, `${o.methode} ${o.chemin}`);
    assert.match(r.type, /application\/problem\+json/);
    assert.equal(JSON.parse(r.corps).code, 'JETON_ABSENT');
    assert.ok(o.operation.responses[401], `${o.methode} ${o.chemin} : 401 non documenté`);
  }
});

test('le scope documenté est bien celui exigé par la route', async () => {
  for (const o of operations) {
    const scope = o.operation['x-scope-requis'];
    if (!scope) continue;
    const sans = await appeler(o, { scope: 'aucun:scope' });
    assert.equal(sans.statut, 403, `${o.methode} ${o.chemin} sans ${scope}`);
    assert.ok(o.operation.responses[403], `${o.methode} ${o.chemin} : 403 non documenté`);
  }
});

test('avec le scope documenté : un code prévu par la documentation, aucun événement enregistré', async () => {
  const { rows: [avant] } = await pool.query('SELECT count(*)::int AS n FROM integration_b_evenement');
  for (const o of operations) {
    const r = await appeler(o, { scope: o.operation['x-scope-requis'] || 'referentiel:read' });
    assert.ok(o.operation.responses[r.statut], `${o.methode} ${o.chemin} : ${r.statut} non documenté (${r.corps})`);
    if (o.methode === 'post') {
      assert.equal(r.statut, 400);
      assert.equal(JSON.parse(r.corps).code, 'TYPE_INVALIDE');
    } else if (!o.chemin.includes('{')) {
      assert.equal(r.statut, 200, `${o.chemin} : ${r.corps}`);
    } else {
      assert.equal(r.statut, 404, `${o.chemin} (identifiant fictif)`);
    }
  }
  const { rows: [apres] } = await pool.query('SELECT count(*)::int AS n FROM integration_b_evenement');
  assert.equal(apres.n, avant.n);
});

// --- Swagger UI et accès --------------------------------------------------------------------

test('Swagger UI se charge sous /api/docs/ et le document est servi en JSON', async () => {
  const sansBarre = await fetch(`${base}/api/docs`, { redirect: 'manual' });
  assert.equal(sansBarre.status, 301);
  assert.equal(sansBarre.headers.get('location'), '/api/docs/');

  const page = await fetch(`${base}/api/docs/`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /swagger-ui/);
  assert.match(html, /MyIIPEA — API d'intégration/);
  assert.equal(page.headers.get('cache-control'), 'no-store');

  for (const ressource of ['swagger-ui-init.js', 'swagger-ui-bundle.js', 'swagger-ui.css']) {
    const r = await fetch(`${base}/api/docs/${ressource}`);
    assert.equal(r.status, 200, ressource);
    if (ressource === 'swagger-ui-init.js') assert.match(await r.text(), /\/evenements\/notes-validees/);
  }

  const json = await fetch(`${base}/api/docs/openapi.json`);
  assert.equal(json.status, 200);
  assert.deepEqual(await json.json(), JSON.parse(JSON.stringify(spec)));
});

test('accès : Basic si configuré, fermé en production sans configuration, ouvert en local', async () => {
  const sauvegarde = { ...process.env };
  try {
    process.env.DOCS_INTEGRATION_B_UTILISATEUR = 'equipe-b';
    process.env.DOCS_INTEGRATION_B_MOT_DE_PASSE = 'mot:de:passe-de-test';
    const sans = await fetch(`${base}/api/docs/openapi.json`);
    assert.equal(sans.status, 401);
    assert.match(sans.headers.get('www-authenticate'), /^Basic realm=/);
    const basic = (u, p) => ({ Authorization: `Basic ${Buffer.from(`${u}:${p}`).toString('base64')}` });
    assert.equal((await fetch(`${base}/api/docs/openapi.json`, { headers: basic('equipe-b', 'faux') })).status, 401);
    assert.equal((await fetch(`${base}/api/docs/openapi.json`, { headers: basic('autre', 'mot:de:passe-de-test') })).status, 401);
    assert.equal((await fetch(`${base}/api/docs/`, { headers: basic('equipe-b', 'mot:de:passe-de-test') })).status, 200);

    delete process.env.DOCS_INTEGRATION_B_UTILISATEUR;
    delete process.env.DOCS_INTEGRATION_B_MOT_DE_PASSE;
    process.env.NODE_ENV = 'production';
    assert.equal((await fetch(`${base}/api/docs/`)).status, 404);
    assert.equal((await fetch(`${base}/api/docs/openapi.json`)).status, 404);

    delete process.env.NODE_ENV;
    assert.equal((await fetch(`${base}/api/docs/openapi.json`)).status, 200);
  } finally {
    for (const nom of ['DOCS_INTEGRATION_B_UTILISATEUR', 'DOCS_INTEGRATION_B_MOT_DE_PASSE', 'NODE_ENV']) {
      if (sauvegarde[nom] === undefined) delete process.env[nom]; else process.env[nom] = sauvegarde[nom];
    }
  }
});

test('la documentation ne change rien aux routes : jeton toujours exigé, 404 hors contrat', async () => {
  const sans = await fetch(`${base}${PREFIXE}/etudiants`);
  assert.equal(sans.status, 401);
  const inconnue = await fetch(`${base}${PREFIXE}/docs`);
  assert.equal(inconnue.status, 404);
});

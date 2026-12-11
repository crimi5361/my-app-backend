// ============================================================================
//  Tests sans base : outil de jetons locaux (scripts/jetonLocalIntegrationB.js)
//    - émetteurs, audience et scopes identiques à ceux du middleware, des routes de lecture et
//      des routes d'événements ;
//    - les jetons produits sont vérifiables par la clé publique générée, valables 5 minutes,
//      chacun avec un jti distinct (l'API refuse un jeton rejoué) ;
//    - jetons de l'e-learning (--emetteur elearning) ; fichier CLIENTS_INTEGRATION accepté par
//      le middleware (processus séparé, base volontairement injoignable) ;
//    - refus en production.
//  Les clés sont créées dans un dossier temporaire (JETON_LOCAL_DOSSIER), jamais dans le dépôt.
// ============================================================================

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const jwt = require('jsonwebtoken');

const RACINE = path.resolve(__dirname, '../..');
const SCRIPT = path.join(RACINE, 'scripts', 'jetonLocalIntegrationB.js');
const lire = (f) => fs.readFileSync(path.join(RACINE, f), 'utf8');
const constante = (source, nom) => source.match(new RegExp(`const ${nom} = '([^']+)'`))[1];

function lancer(args, dossier, env = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    env: { ...process.env, NODE_ENV: '', JETON_LOCAL_DOSSIER: dossier, ...env },
  });
}

const liste = (source, nom) => [...source.match(new RegExp(`const ${nom} = \\[([\\s\\S]*?)\\];`))[1]
  .matchAll(/'([^']+)'/g)].map((m) => m[1]).sort();

test('émetteurs, audience et scopes alignés sur le middleware et les routes', () => {
  const script = lire('scripts/jetonLocalIntegrationB.js');
  const middleware = lire('middleware/integrationB.middleware.js');
  assert.equal(constante(script, 'EMETTEUR'), constante(middleware, 'EMETTEUR'));
  assert.equal(constante(script, 'EMETTEUR_ELEARNING'), constante(middleware, 'EMETTEUR_ELEARNING'));
  assert.equal(constante(script, 'AUDIENCE'), constante(middleware, 'AUDIENCE'));
  assert.equal(constante(script, 'CONTACTS'), constante(middleware, 'SCOPE_CONTACTS'));
  assert.deepEqual(liste(script, 'ECRITURE'), liste(middleware, 'SCOPES_EVENEMENTS'));
  assert.deepEqual(liste(script, 'LECTURE'), liste(middleware, 'SCOPES_LECTURE'));
  // Chaque scope exigé par une route est connu du middleware.
  const routes = lire('routes/integrationB.routes.js');
  const exiges = [...new Set([...routes.matchAll(/'([a-z]+:(?:read|contact))'/g)].map((m) => m[1]))];
  const connus = [...liste(middleware, 'SCOPES_LECTURE'), constante(middleware, 'SCOPE_CONTACTS')];
  for (const s of exiges) assert.ok(connus.includes(s), `${s} inconnu du middleware`);
  const scopesEcriture = [...lire('services/integrationB/evenements.js').matchAll(/scope: '([a-z]+:write)'/g)]
    .map((m) => m[1]).sort();
  const scopesScript = [...script.match(/const ECRITURE = \[([\s\S]*?)\];/)[1].matchAll(/'([^']+)'/g)]
    .map((m) => m[1]).sort();
  assert.deepEqual(scopesScript, scopesEcriture);
  const scopesLecture = [...new Set([...lire('routes/integrationB.routes.js')
    .matchAll(/'([a-z]+:read)'/g)].map((m) => m[1]))].sort();
  const lectureScript = [...script.match(/const LECTURE = \[([\s\S]*?)\];/)[1].matchAll(/'([^']+)'/g)]
    .map((m) => m[1]).sort();
  assert.deepEqual(lectureScript, scopesLecture);
});

test('jetons vérifiables par la clé publique générée, uniques, 5 minutes', () => {
  const dossier = fs.mkdtempSync(path.join(os.tmpdir(), 'jeton-local-'));
  const r = lancer(['--nombre', '3', '--scopes', 'referentiel:read notes:write'], dossier);
  assert.equal(r.status, 0, r.stderr);
  const jetons = r.stdout.trim().split(/\r?\n/);
  assert.equal(jetons.length, 3);
  const cles = JSON.parse(fs.readFileSync(path.join(dossier, 'cles-publiques-b-local.json'), 'utf8'));
  const jtis = new Set();
  for (const j of jetons) {
    const { header } = jwt.decode(j, { complete: true });
    assert.equal(header.kid, 'b-local');
    assert.equal(header.alg, 'RS256');
    const charge = jwt.verify(j, cles[header.kid], {
      algorithms: ['RS256'], issuer: 'iipea-application-b', audience: 'iipea-application-a-integration',
    });
    assert.equal(charge.scope, 'referentiel:read notes:write');
    assert.equal(charge.exp - charge.iat, 300);
    jtis.add(charge.jti);
  }
  assert.equal(jtis.size, 3);
  // Second lancement : la même paire de clés est réutilisée (pas de régénération).
  const avant = fs.readFileSync(path.join(dossier, 'b-local-privee.pem'), 'utf8');
  assert.equal(lancer([], dossier).status, 0);
  assert.equal(fs.readFileSync(path.join(dossier, 'b-local-privee.pem'), 'utf8'), avant);
  fs.rmSync(dossier, { recursive: true, force: true });
});

test('e-learning : jetons vérifiables, scopes des contacts, fichier accepté par le middleware', () => {
  const dossier = fs.mkdtempSync(path.join(os.tmpdir(), 'jeton-local-'));
  assert.equal(lancer([], dossier).status, 0);  // clé de B
  const r = lancer(['--emetteur', 'elearning'], dossier);
  assert.equal(r.status, 0, r.stderr);
  const clients = JSON.parse(fs.readFileSync(path.join(dossier, 'clients-integration-local.json'), 'utf8'));
  assert.deepEqual(Object.keys(clients).sort(), ['iipea-application-b', 'iipea-elearning']);
  assert.ok(!clients['iipea-application-b'].scopes.includes('etudiants:contact'));
  const { header } = jwt.decode(r.stdout.trim(), { complete: true });
  assert.equal(header.kid, 'elearning-local');
  const charge = jwt.verify(r.stdout.trim(), clients['iipea-elearning'].cles[header.kid], {
    algorithms: ['RS256'], issuer: 'iipea-elearning', audience: 'iipea-application-a-integration',
  });
  assert.equal(charge.scope, 'referentiel:read etudiants:read etudiants:contact');
  // Le fichier produit est une configuration CLIENTS_INTEGRATION valide (base injoignable : port 1).
  const verif = spawnSync(process.execPath, ['-e', `
    const m = require(${JSON.stringify(path.join(RACINE, 'middleware', 'integrationB.middleware.js'))});
    const c = m.chargerClients({ CLIENTS_INTEGRATION: process.argv[1] });
    console.log(Object.keys(c).sort().join(','));
    process.exit(0);`, path.join(dossier, 'clients-integration-local.json')],
  { encoding: 'utf8', env: { ...process.env, DATABASE_URL: '', DB_HOST: '127.0.0.1', DB_PORT: '1' } });
  assert.equal(verif.status, 0, verif.stderr);
  assert.match(verif.stdout, /^iipea-application-b,iipea-elearning$/m);
  assert.equal(lancer(['--emetteur', 'inconnu'], dossier).status, 2);
  fs.rmSync(dossier, { recursive: true, force: true });
});

test('refus en production', () => {
  const dossier = fs.mkdtempSync(path.join(os.tmpdir(), 'jeton-local-'));
  const r = lancer([], dossier, { NODE_ENV: 'production' });
  assert.equal(r.status, 1);
  assert.equal(fs.readdirSync(dossier).length, 0);
  fs.rmSync(dossier, { recursive: true, force: true });
});

test('le dossier de clés par défaut est ignoré par Git', () => {
  const sortie = execFileSync('git', ['check-ignore', 'config/secrets/integration-b-local/b-local-privee.pem'],
    { cwd: RACINE, encoding: 'utf8' });
  assert.match(sortie, /b-local-privee\.pem/);
});

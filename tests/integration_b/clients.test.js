// ============================================================================
//  Tests : API d'intégration multi-clients (Application B + e-learning) et route
//  GET /etudiants/contacts (scope `etudiants:contact`).
//    - configuration CLIENTS_INTEGRATION (émetteur → scopes accordés + clés), validation ;
//    - scopes effectifs = demandés ∩ accordés ; routes d'événements réservées à B ;
//    - émetteur / clé croisés refusés, anti-rejeu par émetteur, révocation par retrait de clé ;
//    - exigences du contrat de l'e-learning (v1.0.0) sur les jetons : iss iipea-elearning, kid
//      elearning-2026, aud iipea-application-a-integration, RS256 seul, 5 minutes au plus, jti ;
//    - contacts : champs exacts, repli e-mail / téléphone, jamais de donnée des parents,
//      pagination, ETag, modifie_depuis, filtre groupe_id.
//  Base de TESTS locale (voir outils.js). Les contacts posés sur les étudiants DEMO sont fictifs
//  et remis à leur valeur initiale (par identifiant exact) à la fin.
// ============================================================================

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.DB_DATABASE = process.env.DB_DATABASE || 'myiipea_local';
process.env.DB_HOST = process.env.DB_HOST || 'localhost';
delete process.env.CLE_PUBLIQUE_APPLICATION_B;
delete process.env.CLES_PUBLIQUES_APPLICATION_B;

const paire = () => crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = (cle) => cle.export({ type: 'spki', format: 'pem' });
const B = paire();
const ELEARNING = paire();
const INCONNU = paire();

const DOSSIER = fs.mkdtempSync(path.join(os.tmpdir(), 'clients-integration-'));
const FICHIER = path.join(DOSSIER, 'clients.json');
const SCOPES_B = ['referentiel:read', 'etudiants:read', 'assiduite:read', 'affectations:write', 'edt:write',
  'notes:write', 'supports:write', 'enseignants:write', 'evaluations:write', 'servicefait:write'];
const SCOPES_ELEARNING = ['referentiel:read', 'etudiants:read', 'etudiants:contact'];

function ecrireConfiguration(contenu) {
  fs.writeFileSync(FICHIER, JSON.stringify(contenu));
}
const CONFIGURATION = {
  'iipea-application-b': { scopes: SCOPES_B, cles: { 'b-test': pem(B.publicKey) } },
  'iipea-elearning': { scopes: SCOPES_ELEARNING, cles: { 'elearning-2026': pem(ELEARNING.publicKey) } },
};
ecrireConfiguration(CONFIGURATION);
process.env.CLIENTS_INTEGRATION = FICHIER;

const express = require('express');
const jwt = require('jsonwebtoken');
const pool = require('../../config/db.config');
const routeur = require('../../routes/integrationB.routes');
const middleware = require('../../middleware/integrationB.middleware');
const { remettreDonneesFictives, verifierBaseDeTest } = require('./outils');

let serveur;
let base;
let contactsInitiaux = [];

const EMETTEURS = {
  b: { iss: 'iipea-application-b', kid: 'b-test', cle: B.privateKey },
  elearning: { iss: 'iipea-elearning', kid: 'elearning-2026', cle: ELEARNING.privateKey },
};

function jeton(client, scope, { iss, kid, cle, jti } = {}) {
  const c = EMETTEURS[client];
  return jwt.sign({ scope, jti: jti || crypto.randomUUID() }, cle || c.cle, {
    algorithm: 'RS256', expiresIn: '5m', issuer: iss || c.iss,
    audience: 'iipea-application-a-integration', keyid: kid || c.kid,
  });
}

async function appeler(chemin, jetonOuNull, { methode = 'GET', corps, entetes = {} } = {}) {
  const r = await fetch(`${base}${chemin}`, {
    method: methode,
    headers: {
      ...(jetonOuNull ? { Authorization: `Bearer ${jetonOuNull}` } : {}),
      ...(corps ? { 'Content-Type': 'application/json' } : {}),
      ...entetes,
    },
    body: corps ? JSON.stringify(corps) : undefined,
  });
  const texte = await r.text();
  return { statut: r.status, entetes: r.headers, corps: texte ? JSON.parse(texte) : null };
}

const contacts = (requete = '') => appeler(`/etudiants/contacts${requete}`, jeton('elearning', 'etudiants:contact'));

before(async () => {
  await verifierBaseDeTest(pool);
  await remettreDonneesFictives(pool);
  ({ rows: contactsInitiaux } = await pool.query(
    `SELECT id, email, email_personnel, telephone, contact_etudiant, contact_parent, adresse_parent_1
       FROM etudiant WHERE matricule_iipea LIKE 'DEMO-%' ORDER BY id`));
  // Contacts FICTIFS : 0001 complet, 0002 replis (e-mail personnel, contact_etudiant), 0003 vide.
  await pool.query(`UPDATE etudiant SET email = 'awa.kone@exemple.ci', email_personnel = 'perso1@exemple.ci',
      telephone = '+2250700000001', contact_etudiant = '+2250700009999',
      contact_parent = '+2250500000001', adresse_parent_1 = 'Adresse fictive parent'
    WHERE matricule_iipea = 'DEMO-2026-0001'`);
  await pool.query(`UPDATE etudiant SET email = '  ', email_personnel = 'koffi.perso@exemple.ci',
      telephone = NULL, contact_etudiant = '+2250700000002' WHERE matricule_iipea = 'DEMO-2026-0002'`);
  await pool.query(`UPDATE etudiant SET email = NULL, email_personnel = NULL, telephone = NULL,
      contact_etudiant = NULL WHERE matricule_iipea = 'DEMO-2026-0003'`);
  const app = express();
  app.use(express.json());
  app.use('/api/integration/v1', routeur);
  await new Promise((resolve) => { serveur = app.listen(0, resolve); });
  base = `http://127.0.0.1:${serveur.address().port}/api/integration/v1`;
});

after(async () => {
  for (const l of contactsInitiaux) {
    await pool.query(
      `UPDATE etudiant SET email = $2, email_personnel = $3, telephone = $4, contact_etudiant = $5,
         contact_parent = $6, adresse_parent_1 = $7 WHERE id = $1`,
      [l.id, l.email, l.email_personnel, l.telephone, l.contact_etudiant, l.contact_parent, l.adresse_parent_1]
    );
  }
  serveur.close();
  await pool.end();
  fs.rmSync(DOSSIER, { recursive: true, force: true });
});

// --- Configuration ---------------------------------------------------------------------------

test('configuration : chaque émetteur a ses scopes et ses clés', () => {
  const clients = middleware.chargerClients({ CLIENTS_INTEGRATION: FICHIER });
  assert.deepEqual(Object.keys(clients).sort(), ['iipea-application-b', 'iipea-elearning']);
  assert.deepEqual([...clients['iipea-elearning'].scopes].sort(), [...SCOPES_ELEARNING].sort());
  assert.deepEqual(Object.keys(clients['iipea-elearning'].cles), ['elearning-2026']);
});

test('configuration : compatibilité avec les anciennes variables de B (sans etudiants:contact)', () => {
  const clients = middleware.chargerClients({ CLE_PUBLIQUE_APPLICATION_B: pem(B.publicKey) });
  assert.deepEqual(Object.keys(clients), ['iipea-application-b']);
  assert.deepEqual([...clients['iipea-application-b'].scopes].sort(), [...middleware.SCOPES_APPLICATION_B].sort());
  assert.ok(!clients['iipea-application-b'].scopes.has('etudiants:contact'));
  // Les deux configurées : le fichier multi-clients l'emporte pour B.
  const deux = middleware.chargerClients({ CLIENTS_INTEGRATION: FICHIER, CLE_PUBLIQUE_APPLICATION_B: pem(INCONNU.publicKey) });
  assert.deepEqual(Object.keys(deux['iipea-application-b'].cles), ['b-test']);
});

test('configuration refusée : contacts accordés à B, scope inconnu, clé privée, JSON invalide', () => {
  const autre = path.join(DOSSIER, 'invalide.json');
  const essayer = (contenu) => {
    fs.writeFileSync(autre, typeof contenu === 'string' ? contenu : JSON.stringify(contenu));
    return () => middleware.chargerClients({ CLIENTS_INTEGRATION: autre });
  };
  const E = middleware.ErreurConfiguration;
  assert.throws(essayer({ 'iipea-application-b': { scopes: ['etudiants:contact'], cles: { k: pem(B.publicKey) } } }), E);
  assert.throws(essayer({ 'iipea-elearning': { scopes: ['tout:faire'], cles: { k: pem(B.publicKey) } } }), E);
  const privee = ELEARNING.privateKey.export({ type: 'pkcs8', format: 'pem' });
  assert.throws(essayer({ 'iipea-elearning': { scopes: ['referentiel:read'], cles: { k: privee } } }), /PRIVÉE/);
  assert.throws(essayer({ 'iipea-elearning': { scopes: ['referentiel:read'], cles: {} } }), E);
  assert.throws(essayer('{ pas du json'), E);
  assert.throws(() => middleware.chargerClients({ CLIENTS_INTEGRATION: path.join(DOSSIER, 'absent.json') }), E);
});

test('configuration invalide : toutes les routes répondent 503, rien n’est ouvert', async () => {
  const sauvegarde = process.env.CLIENTS_INTEGRATION;
  const autre = path.join(DOSSIER, 'cassee.json');
  fs.writeFileSync(autre, '{');
  process.env.CLIENTS_INTEGRATION = autre;
  middleware.oublierCles();
  const erreurs = console.error;
  console.error = () => {};
  try {
    const r = await appeler('/sante', jeton('b', ''));
    assert.equal(r.statut, 503);
    assert.equal(r.corps.code, 'INDISPONIBLE');
  } finally {
    console.error = erreurs;
    process.env.CLIENTS_INTEGRATION = sauvegarde;
    middleware.oublierCles();
  }
});

// --- Authentification multi-clients -----------------------------------------------------------

test('e-learning : santé et lectures accordées', async () => {
  assert.equal((await appeler('/sante', jeton('elearning', ''))).statut, 200);
  assert.equal((await appeler('/groupes', jeton('elearning', 'referentiel:read'))).statut, 200);
  assert.equal((await appeler('/etudiants', jeton('elearning', 'etudiants:read'))).statut, 200);
});

test('scope demandé mais non accordé : ignoré (403), pour B comme pour l’e-learning', async () => {
  const bContacts = await appeler('/etudiants/contacts', jeton('b', 'etudiants:read etudiants:contact'));
  assert.equal(bContacts.statut, 403);
  assert.equal(bContacts.corps.code, 'SCOPE_INSUFFISANT');
  const elearningPresences = await appeler('/presences?du=2026-10-01&au=2026-10-31&groupe_id=00000000-0000-4000-8000-000000000000',
    jeton('elearning', 'assiduite:read'));
  assert.equal(elearningPresences.statut, 403);
});

test('événements B → A et accusés : réservés à B (403 CLIENT_NON_AUTORISE), rien n’est enregistré', async () => {
  const { rows: [avant] } = await pool.query('SELECT count(*)::int AS n FROM integration_b_evenement');
  const post = await appeler('/evenements/notes-validees', jeton('elearning', 'notes:write'),
    { methode: 'POST', corps: { type: 'notes_validees' }, entetes: { 'Idempotency-Key': `test-clients:${crypto.randomUUID()}` } });
  assert.equal(post.statut, 403);
  assert.equal(post.corps.code, 'CLIENT_NON_AUTORISE');
  const accuse = await appeler(`/evenements/${crypto.randomUUID()}`, jeton('elearning', ''));
  assert.equal(accuse.statut, 403);
  const { rows: [apres] } = await pool.query('SELECT count(*)::int AS n FROM integration_b_evenement');
  assert.equal(apres.n, avant.n);
  // B garde son accès (identifiant inconnu : 404).
  assert.equal((await appeler(`/evenements/${crypto.randomUUID()}`, jeton('b', ''))).statut, 404);
});

test('émetteur inconnu, clé d’un autre client, signature d’un autre client : 401', async () => {
  const inconnu = await appeler('/sante', jeton('elearning', '', { iss: 'iipea-inconnu', cle: INCONNU.privateKey }));
  assert.equal(inconnu.statut, 401);
  assert.equal(inconnu.corps.title, 'Émetteur inconnu');
  // L'e-learning se présente comme B avec son propre kid : clé inconnue chez B.
  const usurpation = await appeler('/sante', jeton('elearning', '', { iss: 'iipea-application-b' }));
  assert.equal(usurpation.statut, 401);
  // Jeton « e-learning » signé par la clé de B : signature invalide.
  const croise = await appeler('/sante', jeton('elearning', '', { cle: B.privateKey }));
  assert.equal(croise.statut, 401);
  assert.equal(croise.corps.code, 'JETON_INVALIDE');
});

test('anti-rejeu par émetteur : un jeton ne sert qu’une fois', async () => {
  const jti = crypto.randomUUID();
  const jetonE = jeton('elearning', '', { jti });
  assert.equal((await appeler('/sante', jetonE)).statut, 200);
  const rejeu = await appeler('/sante', jetonE);
  assert.equal(rejeu.statut, 401);
  assert.equal(rejeu.corps.code, 'JETON_REJOUE');
  // Même jti chez un autre émetteur : espace distinct, accepté une fois.
  assert.equal((await appeler('/sante', jeton('b', '', { jti }))).statut, 200);
});

test('révocation : retirer la clé de l’e-learning coupe son accès, B n’est pas affecté', async () => {
  ecrireConfiguration({ 'iipea-application-b': CONFIGURATION['iipea-application-b'] });
  middleware.oublierCles();
  try {
    assert.equal((await appeler('/sante', jeton('elearning', ''))).statut, 401);
    assert.equal((await appeler('/sante', jeton('b', ''))).statut, 200);
  } finally {
    ecrireConfiguration(CONFIGURATION);
    middleware.oublierCles();
  }
});

// --- Jetons de l'e-learning : exigences du contrat ---------------------------------------------

/** Jeton e-learning « à la main » : charge et options libres (cas refusés). */
function jetonLibre(charge, options = {}) {
  return jwt.sign({ scope: 'referentiel:read', jti: crypto.randomUUID(), ...charge }, ELEARNING.privateKey, {
    algorithm: 'RS256', issuer: 'iipea-elearning', audience: 'iipea-application-a-integration',
    keyid: 'elearning-2026', ...options,
  });
}

test('contrat e-learning : jeton de 5 minutes exactement accepté ; plus long ou émis dans le futur refusé', async () => {
  assert.equal((await appeler('/groupes', jetonLibre({}, { expiresIn: 300 }))).statut, 200);
  const long = await appeler('/groupes', jetonLibre({}, { expiresIn: 301 }));
  assert.equal(long.statut, 401);
  assert.equal(long.corps.code, 'JETON_INVALIDE');
  const heure = await appeler('/groupes', jetonLibre({}, { expiresIn: '1h' }));
  assert.equal(heure.statut, 401);
  const maintenant = Math.floor(Date.now() / 1000);
  const futur = await appeler('/groupes', jetonLibre({ iat: maintenant + 600, exp: maintenant + 900 }));
  assert.equal(futur.statut, 401);
  // B est soumis à la même règle (ses jetons font 300 s : apps/integration/jeton.py).
  assert.equal((await appeler('/groupes', jwt.sign({ scope: 'referentiel:read', jti: crypto.randomUUID() }, B.privateKey, {
    algorithm: 'RS256', expiresIn: '10m', issuer: 'iipea-application-b', audience: 'iipea-application-a-integration', keyid: 'b-test',
  }))).statut, 401);
});

test('contrat e-learning : audience, algorithme, kid, jti, expiration', async () => {
  const cas = {
    'audience de l’API e-learning': jetonLibre({}, { expiresIn: 300, audience: 'iipea-elearning-integration' }),
    'sans audience': jwt.sign({ scope: 'referentiel:read', jti: crypto.randomUUID() }, ELEARNING.privateKey,
      { algorithm: 'RS256', issuer: 'iipea-elearning', keyid: 'elearning-2026', expiresIn: 300 }),
    'HS256 signé avec la clé publique': jwt.sign({ scope: 'referentiel:read', jti: crypto.randomUUID() },
      pem(ELEARNING.publicKey), { algorithm: 'HS256', issuer: 'iipea-elearning', audience: 'iipea-application-a-integration',
        keyid: 'elearning-2026', expiresIn: 300 }),
    'sans kid': jwt.sign({ scope: 'referentiel:read', jti: crypto.randomUUID() }, ELEARNING.privateKey,
      { algorithm: 'RS256', issuer: 'iipea-elearning', audience: 'iipea-application-a-integration', expiresIn: 300 }),
    'kid inconnu': jetonLibre({}, { expiresIn: 300, keyid: 'elearning-2025' }),
    'sans jti': jwt.sign({ scope: 'referentiel:read' }, ELEARNING.privateKey, { algorithm: 'RS256', issuer: 'iipea-elearning',
      audience: 'iipea-application-a-integration', keyid: 'elearning-2026', expiresIn: 300 }),
    'expiré': jetonLibre({ iat: Math.floor(Date.now() / 1000) - 400, exp: Math.floor(Date.now() / 1000) - 100 }),
  };
  for (const [libelle, j] of Object.entries(cas)) {
    const r = await appeler('/groupes', j);
    assert.equal(r.statut, 401, libelle);
    assert.match(r.entetes.get('content-type'), /application\/problem\+json/, libelle);
  }
  const absent = await appeler('/groupes', null);
  assert.deepEqual([absent.statut, absent.corps.code], [401, 'JETON_ABSENT']);
});

test('contrat e-learning : scopes séparés par des espaces, chacun limité à ce qui est accordé', async () => {
  const j = () => jeton('elearning', 'referentiel:read etudiants:read etudiants:contact');
  assert.equal((await appeler('/groupes', j())).statut, 200);
  assert.equal((await appeler('/maquettes', j())).statut, 200);
  assert.equal((await appeler('/suppressions', j())).statut, 200);
  assert.equal((await appeler('/appartenances', j())).statut, 200);
  assert.equal((await appeler('/etudiants/contacts', j())).statut, 200);
  // Un seul scope dans le jeton : les autres routes sont refusées (403), sans rien révéler.
  const seul = await appeler('/etudiants', jeton('elearning', 'referentiel:read'));
  assert.deepEqual([seul.statut, seul.corps.code], [403, 'SCOPE_INSUFFISANT']);
  const contactsSansScope = await appeler('/etudiants/contacts', jeton('elearning', 'etudiants:read'));
  assert.equal(contactsSansScope.statut, 403);
});

test('contrat e-learning : /etudiants (etudiants:read) n’expose ni e-mail ni téléphone', async () => {
  const r = await appeler('/etudiants?limite=500', jeton('elearning', 'etudiants:read'));
  assert.equal(r.statut, 200);
  assert.ok(r.corps.elements.length > 0);
  for (const e of r.corps.elements) {
    for (const champ of ['email', 'email_personnel', 'telephone', 'contact_etudiant']) assert.equal(champ in e, false, champ);
  }
});

test('/sante : jeton obligatoire (contrat A ↔ B), accepté pour l’e-learning sans scope particulier', async () => {
  const sans = await appeler('/sante', null);
  assert.deepEqual([sans.statut, sans.corps.code], [401, 'JETON_ABSENT']);
  const avec = await appeler('/sante', jeton('elearning', 'referentiel:read'));
  assert.equal(avec.statut, 200);
  assert.equal(avec.corps.statut, 'disponible');
});

// --- GET /etudiants/contacts ------------------------------------------------------------------

test('contacts : champs exacts, replis e-mail et téléphone, aucune donnée des parents', async () => {
  const r = await contacts('?matricule_iipea=DEMO-2026-0001');
  assert.equal(r.statut, 200, JSON.stringify(r.corps));
  assert.equal(r.corps.elements.length, 1);
  const [awa] = r.corps.elements;
  assert.deepEqual(Object.keys(awa).sort(), ['email', 'id', 'matricule_iipea', 'modifie_le', 'telephone']);
  assert.equal(awa.email, 'awa.kone@exemple.ci');
  assert.equal(awa.telephone, '+2250700000001');
  const brut = JSON.stringify(r.corps);
  for (const interdit of ['+2250500000001', 'Adresse fictive parent', 'password', 'contact_parent', 'perso1@exemple.ci']) {
    assert.ok(!brut.includes(interdit), `${interdit} exposé`);
  }
  const [koffi] = (await contacts('?matricule_iipea=DEMO-2026-0002')).corps.elements;
  assert.equal(koffi.email, 'koffi.perso@exemple.ci');  // email vide → email_personnel
  assert.equal(koffi.telephone, '+2250700000002');       // telephone absent → contact_etudiant
  const [aminata] = (await contacts('?matricule_iipea=DEMO-2026-0003')).corps.elements;
  assert.equal(aminata.email, null);
  assert.equal(aminata.telephone, null);
});

test('contacts : même population et mêmes identifiants que /etudiants (sans matricule : absent)', async () => {
  const tous = async (chemin, client, scope) => {
    const ids = [];
    let suivant = null;
    do {
      const r = await appeler(`${chemin}?limite=7${suivant ? `&curseur=${suivant}` : ''}`, jeton(client, scope));
      assert.equal(r.statut, 200);
      ids.push(...r.corps.elements.map((e) => e.id));
      suivant = r.corps.curseur_suivant;
    } while (suivant);
    return ids;
  };
  const idsContacts = await tous('/etudiants/contacts', 'elearning', 'etudiants:contact');
  const idsEtudiants = await tous('/etudiants', 'b', 'etudiants:read');
  assert.equal(new Set(idsContacts).size, idsContacts.length);  // pagination sans doublon
  assert.deepEqual([...idsContacts].sort(), [...idsEtudiants].sort());
  const { rows: [sans] } = await pool.query("SELECT uuid_public::text AS u FROM etudiant WHERE matricule = 'D6'");
  assert.ok(!idsContacts.includes(sans.u));
});

test('contacts : ETag / 304, modifie_depuis, filtre groupe_id, paramètres invalides', async () => {
  const premiere = await contacts('?matricule_iipea=DEMO-2026-0001');
  const etag = premiere.entetes.get('etag');
  assert.match(etag, /^"[0-9a-f]{64}"$/);
  const r304 = await fetch(`${base}/etudiants/contacts?matricule_iipea=DEMO-2026-0001`, {
    headers: { Authorization: `Bearer ${jeton('elearning', 'etudiants:contact')}`, 'If-None-Match': etag },
  });
  assert.equal(r304.status, 304);

  const { rows: [{ maintenant }] } = await pool.query('SELECT now() AS maintenant');
  await pool.query("UPDATE etudiant SET telephone = '+2250700000011' WHERE matricule_iipea = 'DEMO-2026-0001'");
  const recents = (await contacts(`?modifie_depuis=${new Date(maintenant).toISOString()}`)).corps.elements;
  assert.ok(recents.some((e) => e.matricule_iipea === 'DEMO-2026-0001' && e.telephone === '+2250700000011'));
  assert.ok(!recents.some((e) => e.matricule_iipea === 'DEMO-2026-0005'));
  const apres = await contacts('?matricule_iipea=DEMO-2026-0001');
  assert.notEqual(apres.entetes.get('etag'), etag);  // contact modifié : la page a changé

  const { rows: [g] } = await pool.query("SELECT uuid_public::text AS u FROM groupe WHERE nom = 'SIC L1-A'");
  const groupe = (await contacts(`?groupe_id=${g.u}`)).corps.elements.map((e) => e.matricule_iipea).sort();
  assert.deepEqual(groupe, ['DEMO-2026-0001', 'DEMO-2026-0002']);

  assert.equal((await contacts('?modifie_depuis=pas-une-date')).statut, 400);
  assert.equal((await contacts('?curseur=invalide')).corps.code, 'CURSEUR_INVALIDE');
});

#!/usr/bin/env node
// ============================================================================
//  Jetons machine de TEST pour l'API d'intégration (/api/integration/v1), poste local seulement.
//
//    node scripts/jetonLocalIntegrationB.js                      # 1 jeton, scopes de lecture
//    node scripts/jetonLocalIntegrationB.js --nombre 5           # 5 jetons (un jeton = un appel)
//    node scripts/jetonLocalIntegrationB.js --scopes "referentiel:read notes:write"
//    node scripts/jetonLocalIntegrationB.js --tous               # tous les scopes du contrat
//
//  Au premier lancement, crée une paire de clés RSA LOCALE dans config/secrets/integration-b-local/
//  (dossier ignoré par Git) : la clé privée ne quitte jamais le poste, et n'est la clé ni de B en
//  production ni de B en recette. Le fichier des clés publiques produit est à désigner par
//  CLES_PUBLIQUES_APPLICATION_B dans .env.local.
//
//  Les jetons imitent ceux de B : RS256, kid « b-local », émetteur iipea-application-b, audience
//  iipea-application-a-integration, 5 minutes, jti unique. L'API refuse un jeton déjà utilisé
//  (anti-rejeu) : dans Swagger, coller un nouveau jeton (bouton Authorize) avant chaque appel.
// ============================================================================

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const jwt = require('jsonwebtoken');
// Mêmes valeurs que middleware/integrationB.middleware.js (non requis ici : il ouvrirait le pool
// de connexions à la base ; tests/integration_b/jeton_local.test.js vérifie qu'elles restent identiques).
const EMETTEUR = 'iipea-application-b';
const AUDIENCE = 'iipea-application-a-integration';

if (process.env.NODE_ENV === 'production') {
  console.error('Refusé : outil de poste local, jamais en production.');
  process.exit(1);
}

const KID = 'b-local';
// JETON_LOCAL_DOSSIER : utilisé par le test automatique (dossier temporaire).
const DOSSIER = process.env.JETON_LOCAL_DOSSIER
  || path.resolve(__dirname, '..', 'config', 'secrets', 'integration-b-local');
const PRIVEE = path.join(DOSSIER, 'b-local-privee.pem');
const PUBLIQUES = path.join(DOSSIER, 'cles-publiques-b-local.json');
const LECTURE = ['referentiel:read', 'etudiants:read', 'assiduite:read'];
const ECRITURE = ['affectations:write', 'edt:write', 'notes:write', 'supports:write',
  'enseignants:write', 'evaluations:write', 'servicefait:write'];

function option(nom) {
  const i = process.argv.indexOf(`--${nom}`);
  return i > 0 ? process.argv[i + 1] : null;
}

function clePrivee() {
  if (!fs.existsSync(PRIVEE)) {
    fs.mkdirSync(DOSSIER, { recursive: true });
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    fs.writeFileSync(PRIVEE, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    fs.writeFileSync(PUBLIQUES, `${JSON.stringify({ [KID]: publicKey.export({ type: 'spki', format: 'pem' }) }, null, 2)}\n`);
    console.error(`Paire de clés locale créée dans ${DOSSIER}`);
    console.error(`À mettre dans .env.local : CLES_PUBLIQUES_APPLICATION_B=${PUBLIQUES}`);
    console.error('(puis redémarrer le serveur : les clés sont lues une fois)\n');
  }
  return fs.readFileSync(PRIVEE, 'utf8');
}

const scopes = process.argv.includes('--tous')
  ? [...LECTURE, ...ECRITURE]
  : (option('scopes') || LECTURE.join(' ')).split(' ').filter(Boolean);
const nombre = Math.min(Math.max(Number(option('nombre') || 1), 1), 50);
const cle = clePrivee();

console.error(`Scopes : ${scopes.join(' ')} — ${nombre} jeton(s), valables 5 minutes, un appel chacun.`);
for (let i = 0; i < nombre; i += 1) {
  console.log(jwt.sign({ scope: scopes.join(' '), jti: crypto.randomUUID() }, cle, {
    algorithm: 'RS256', expiresIn: '5m', issuer: EMETTEUR, audience: AUDIENCE, keyid: KID,
  }));
}

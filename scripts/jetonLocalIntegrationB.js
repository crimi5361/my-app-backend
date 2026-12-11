#!/usr/bin/env node
// ============================================================================
//  Jetons machine de TEST pour l'API d'intégration (/api/integration/v1), poste local seulement.
//
//    node scripts/jetonLocalIntegrationB.js                      # 1 jeton de B, scopes de lecture
//    node scripts/jetonLocalIntegrationB.js --nombre 5           # 5 jetons (un jeton = un appel)
//    node scripts/jetonLocalIntegrationB.js --scopes "referentiel:read notes:write"
//    node scripts/jetonLocalIntegrationB.js --tous               # tous les scopes accordés au client
//    node scripts/jetonLocalIntegrationB.js --emetteur elearning # jeton de l'e-learning (contacts…)
//
//  Au premier lancement pour un client, crée une paire de clés RSA LOCALE dans
//  config/secrets/integration-b-local/ (dossier ignoré par Git) : la clé privée ne quitte jamais
//  le poste, et n'est la clé d'aucun client réel. Fichiers produits :
//    - clients-integration-local.json : à désigner par CLIENTS_INTEGRATION dans .env.local
//      (B et l'e-learning, avec les scopes prévus pour chacun) ;
//    - cles-publiques-b-local.json : ancien format (CLES_PUBLIQUES_APPLICATION_B), B seul.
//
//  Les jetons imitent ceux des clients : RS256, kid « b-local » ou « elearning-local », émetteur
//  iipea-application-b ou iipea-elearning, audience iipea-application-a-integration, 5 minutes,
//  jti unique. L'API refuse un jeton déjà utilisé (anti-rejeu) : dans Swagger, coller un nouveau
//  jeton (bouton Authorize) avant chaque appel.
// ============================================================================

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const jwt = require('jsonwebtoken');
// Mêmes valeurs que middleware/integrationB.middleware.js (non requis ici : il ouvrirait le pool
// de connexions à la base ; tests/integration_b/jeton_local.test.js vérifie qu'elles restent identiques).
const EMETTEUR = 'iipea-application-b';
const EMETTEUR_ELEARNING = 'iipea-elearning';
const AUDIENCE = 'iipea-application-a-integration';

if (process.env.NODE_ENV === 'production') {
  console.error('Refusé : outil de poste local, jamais en production.');
  process.exit(1);
}

// JETON_LOCAL_DOSSIER : utilisé par le test automatique (dossier temporaire).
const DOSSIER = process.env.JETON_LOCAL_DOSSIER
  || path.resolve(__dirname, '..', 'config', 'secrets', 'integration-b-local');
const PUBLIQUES_B = path.join(DOSSIER, 'cles-publiques-b-local.json');
const CLIENTS = path.join(DOSSIER, 'clients-integration-local.json');
const LECTURE = ['referentiel:read', 'etudiants:read', 'assiduite:read'];
const ECRITURE = ['affectations:write', 'edt:write', 'notes:write', 'supports:write',
  'enseignants:write', 'evaluations:write', 'servicefait:write'];
const CONTACTS = 'etudiants:contact';

/** Clients locaux : émetteur, kid, fichier de clé privée, scopes accordés et scopes par défaut. */
const CLIENTS_LOCAUX = {
  b: {
    emetteur: EMETTEUR, kid: 'b-local', privee: 'b-local-privee.pem',
    accordes: [...LECTURE, ...ECRITURE], defaut: LECTURE,
  },
  elearning: {
    emetteur: EMETTEUR_ELEARNING, kid: 'elearning-local', privee: 'elearning-local-privee.pem',
    accordes: ['referentiel:read', 'etudiants:read', CONTACTS], defaut: ['referentiel:read', 'etudiants:read', CONTACTS],
  },
};

function option(nom) {
  const i = process.argv.indexOf(`--${nom}`);
  return i > 0 ? process.argv[i + 1] : null;
}

const clePubliqueDe = (fichierPrivee) =>
  crypto.createPublicKey(fs.readFileSync(fichierPrivee, 'utf8')).export({ type: 'spki', format: 'pem' });

/** Réécrit les fichiers de clés publiques à partir des clés privées locales présentes. */
function ecrireClesPubliques() {
  const clients = {};
  for (const c of Object.values(CLIENTS_LOCAUX)) {
    const fichier = path.join(DOSSIER, c.privee);
    if (fs.existsSync(fichier)) clients[c.emetteur] = { scopes: c.accordes, cles: { [c.kid]: clePubliqueDe(fichier) } };
  }
  fs.writeFileSync(CLIENTS, `${JSON.stringify(clients, null, 2)}\n`);
  if (clients[EMETTEUR]) {
    fs.writeFileSync(PUBLIQUES_B, `${JSON.stringify({ [CLIENTS_LOCAUX.b.kid]: clients[EMETTEUR].cles[CLIENTS_LOCAUX.b.kid] }, null, 2)}\n`);
  }
}

function clePrivee(client) {
  const fichier = path.join(DOSSIER, client.privee);
  if (!fs.existsSync(fichier)) {
    fs.mkdirSync(DOSSIER, { recursive: true });
    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    fs.writeFileSync(fichier, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    ecrireClesPubliques();
    console.error(`Paire de clés locale (${client.emetteur}) créée dans ${DOSSIER}`);
    console.error(`À mettre dans .env.local : CLIENTS_INTEGRATION=${CLIENTS}`);
    console.error('(puis redémarrer le serveur : les clés sont lues une fois)\n');
  } else if (!fs.existsSync(CLIENTS)) {
    ecrireClesPubliques();  // dossier créé par une version précédente de l'outil
  }
  return fs.readFileSync(fichier, 'utf8');
}

const nomClient = option('emetteur') || 'b';
const client = CLIENTS_LOCAUX[nomClient];
if (!client) {
  console.error(`Émetteur inconnu « ${nomClient} » : b ou elearning.`);
  process.exit(2);
}
const scopes = process.argv.includes('--tous')
  ? client.accordes
  : (option('scopes') || client.defaut.join(' ')).split(' ').filter(Boolean);
const nombre = Math.min(Math.max(Number(option('nombre') || 1), 1), 50);
const cle = clePrivee(client);

const nonAccordes = scopes.filter((s) => !client.accordes.includes(s));
if (nonAccordes.length) {
  console.error(`Attention : ${nonAccordes.join(' ')} non accordé(s) à ${client.emetteur} : l'API les ignorera.`);
}
console.error(`${client.emetteur} — scopes : ${scopes.join(' ')} — ${nombre} jeton(s), valables 5 minutes, un appel chacun.`);
for (let i = 0; i < nombre; i += 1) {
  console.log(jwt.sign({ scope: scopes.join(' '), jti: crypto.randomUUID() }, cle, {
    algorithm: 'RS256', expiresIn: '5m', issuer: client.emetteur, audience: AUDIENCE, keyid: client.kid,
  }));
}

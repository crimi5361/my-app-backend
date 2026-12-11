#!/usr/bin/env node
// ============================================================================
//  Exploitation de l'intégration avec l'Application B (à lancer à côté du serveur)
//
//    node scripts/integrationB.js detecter [--depuis 2026-12-01T00:00:00Z]
//    node scripts/integrationB.js envoyer          # notifications dues → B / e-learning (HMAC)
//    node scripts/integrationB.js reprendre        # événements de B restés « recu »
//    node scripts/integrationB.js tout [--boucle 60]
//    node scripts/integrationB.js etat             # décompte des files, sans rien modifier
//    node scripts/integrationB.js relancer --id <id_evenement>
//    node scripts/integrationB.js relancer --abandonnees [--destination iipea-elearning]
//                                                  # remet en file des notifications abandonnées
//
//  Même configuration que le serveur : .env.local (ou .env.production si NODE_ENV=production).
// ============================================================================

const path = require('node:path');

const envFile = `.env.${process.env.NODE_ENV === 'production' ? 'production' : 'local'}`;
require('dotenv').config({ path: path.resolve(__dirname, '..', envFile) });

const pool = require('../config/db.config');
const notifications = require('../services/integrationB/notifications');
const evenements = require('../services/integrationB/evenements');

function option(nom) {
  const i = process.argv.indexOf(`--${nom}`);
  return i > 0 ? process.argv[i + 1] : null;
}

async function etat() {
  const { rows: n } = await pool.query(
    `SELECT destination, type, statut, accuse_statut, count(*)::int AS nombre
       FROM integration_b_notification GROUP BY 1, 2, 3, 4 ORDER BY 1, 2, 3, 4`
  );
  const { rows: e } = await pool.query(
    'SELECT type, statut, count(*)::int AS nombre FROM integration_b_evenement GROUP BY 1, 2 ORDER BY 1, 2'
  );
  return { notifications: n, evenements: e };
}

async function passage(commande) {
  const bilan = {};
  if (commande === 'detecter' || commande === 'tout') bilan.detection = await notifications.detecter({ depuis: option('depuis') });
  if (commande === 'reprendre' || commande === 'tout') bilan.reprise = await evenements.reprendre();
  if (commande === 'envoyer' || commande === 'tout') bilan.envoi = await notifications.envoyerEnAttente();
  if (commande === 'etat') bilan.etat = await etat();
  if (commande === 'relancer') {
    bilan.relancees = await notifications.relancer({
      idEvenement: option('id'),
      toutes: process.argv.includes('--abandonnees'),
      destination: option('destination'),
    });
  }
  return bilan;
}

async function principal() {
  const commande = process.argv[2];
  if (!['detecter', 'envoyer', 'reprendre', 'tout', 'etat', 'relancer'].includes(commande)) {
    console.error('Usage : node scripts/integrationB.js detecter|envoyer|reprendre|tout|etat [--boucle <s>] [--depuis <date>]\n'
      + '        node scripts/integrationB.js relancer --id <id_evenement> | --abandonnees [--destination <destinataire>]');
    process.exitCode = 2;
    return;
  }
  const boucle = commande === 'relancer' ? 0 : Number(option('boucle') || 0);
  do {
    try {
      console.log(new Date().toISOString(), JSON.stringify(await passage(commande)));
    } catch (erreur) {
      console.error(new Date().toISOString(), '[integration-b] passage en échec :', erreur.message);
      if (!boucle) process.exitCode = 1;
    }
    if (boucle) await new Promise((r) => { setTimeout(r, boucle * 1000); });
  } while (boucle);
  await pool.end();
}

principal();

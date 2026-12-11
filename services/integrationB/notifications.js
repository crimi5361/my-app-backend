// ============================================================================
//  Notifications signées A → B (contrat v0.2, `webhooks` ; sécurité `signatureNotification`)
//
//  - File `integration_b_notification` (migration 002) : une notification n'est mise en file
//    qu'une fois (`cle_dedoublonnage`) ; son `id_evenement` est stable, B ignore un rejeu.
//  - Envoi : POST JSON vers URL_NOTIFICATIONS_APPLICATION_B, en-tête
//    `X-IIPEA-Signature: t=<horodatage Unix>,v1=<HMAC-SHA256 hexa de "<t>.<corps brut>">`
//    avec SECRET_NOTIFICATIONS_APPLICATION_B. Le secret n'est jamais journalisé.
//  - Reprise : tant que B ne répond pas 2xx, nouvel essai à 1 min, 5 min, 30 min, 2 h, puis
//    toutes les 6 h, pendant 3 jours ; un refus définitif de B (400, 404, 422) arrête la reprise.
//  - Détecteur : relit les tables de A depuis le dernier passage (`integration_b_curseur`) et met
//    en file `reference_modifiee` et `appartenance_modifiee` ; B relit alors la ressource.
//  Types non émis ici : `confirmation_delegue` (émetteur à fixer, Q-15) et `statut_paiement`
//  (seulement si la Finance enseignante est dans A, M2).
// ============================================================================

const crypto = require('node:crypto');
const pool = require('../../config/db.config');
const { RESSOURCES } = require('./ressources');

const DELAIS_MINUTES = [1, 5, 30, 120, 360];
const DUREE_MAX_MS = 3 * 24 * 3600 * 1000;
const REFUS_DEFINITIFS = new Set([400, 404, 422]);
/** Ressources signalées par `reference_modifiee` (l'appartenance a sa propre notification). */
const RESSOURCES_SURVEILLEES = ['campus', 'annee_academique', 'semestre', 'ecole', 'departement',
  'filiere', 'niveau', 'classe', 'groupe', 'maquette', 'etudiant'];
const LOT_DETECTION = 500;

function signer(corpsBrut, secret, horodatage = Math.floor(Date.now() / 1000)) {
  const v1 = crypto.createHmac('sha256', secret).update(`${horodatage}.${corpsBrut}`).digest('hex');
  return `t=${horodatage},v1=${v1}`;
}

/** Met une notification en file (dans la transaction de l'appelant) ; sans effet si déjà en file. */
async function enfiler(client, type, donnees, cleDedoublonnage) {
  const { rowCount } = await client.query(
    `INSERT INTO integration_b_notification (type, donnees, cle_dedoublonnage)
     VALUES ($1, $2, $3) ON CONFLICT (cle_dedoublonnage) DO NOTHING`,
    [type, donnees, cleDedoublonnage.slice(0, 300)]
  );
  return rowCount === 1;
}

function configuration() {
  const url = process.env.URL_NOTIFICATIONS_APPLICATION_B || '';
  const secret = process.env.SECRET_NOTIFICATIONS_APPLICATION_B || '';
  if (!url || !secret) return null;
  return { url, secret };
}

function delaiSuivant(tentatives) {
  return DELAIS_MINUTES[Math.min(tentatives - 1, DELAIS_MINUTES.length - 1)] * 60 * 1000;
}

/** Envoie une notification réservée ; renvoie le résultat sans lever d'exception. */
async function transmettre(ligne, { url, secret }, delaiMs) {
  const corps = JSON.stringify({
    id_evenement: ligne.id_evenement,
    type: ligne.type,
    emis_le: new Date(ligne.emise_le).toISOString(),
    donnees: ligne.donnees,
  });
  try {
    const reponse = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-IIPEA-Signature': signer(corps, secret) },
      body: corps,
      signal: AbortSignal.timeout(delaiMs),
    });
    const texte = await reponse.text().catch(() => '');
    return { code: reponse.status, ok: reponse.ok, message: texte.slice(0, 500) };
  } catch (erreur) {
    return { code: null, ok: false, message: `${erreur.name}: ${erreur.message}`.slice(0, 500) };
  }
}

/**
 * Envoie les notifications dues. Chaque ligne est d'abord réservée (prochain essai repoussé),
 * puis envoyée hors transaction : deux émetteurs concurrents n'envoient jamais la même ligne.
 */
async function envoyerEnAttente({ limite = 100, delaiMs = 10000, journal = console } = {}) {
  const config = configuration();
  if (!config) {
    return { envoyees: 0, reportees: 0, abandonnees: 0,
      erreur: 'URL_NOTIFICATIONS_APPLICATION_B ou SECRET_NOTIFICATIONS_APPLICATION_B absente.' };
  }
  const { rows } = await pool.query(
    `UPDATE integration_b_notification SET prochain_essai_le = now() + interval '10 minutes'
      WHERE id IN (SELECT id FROM integration_b_notification
                    WHERE statut = 'a_envoyer' AND prochain_essai_le <= now()
                    ORDER BY prochain_essai_le, id LIMIT $1 FOR UPDATE SKIP LOCKED)
      RETURNING *`, [limite]
  );
  const bilan = { envoyees: 0, reportees: 0, abandonnees: 0 };
  for (const ligne of rows.sort((a, b) => Number(a.id) - Number(b.id))) {
    const r = await transmettre(ligne, config, delaiMs);
    const tentatives = ligne.tentatives + 1;
    if (r.ok) {
      await pool.query(
        `UPDATE integration_b_notification SET statut = 'envoyee', envoyee_le = now(), tentatives = $2,
           dernier_code_http = $3, derniere_erreur = NULL WHERE id = $1`, [ligne.id, tentatives, r.code]
      );
      bilan.envoyees += 1;
      journal.log(`[integration-b] notification ${ligne.type} ${ligne.id_evenement} → B : ${r.code}`);
      continue;
    }
    const perimee = Date.now() - new Date(ligne.emise_le).getTime() > DUREE_MAX_MS;
    const abandon = perimee || REFUS_DEFINITIFS.has(r.code);
    await pool.query(
      `UPDATE integration_b_notification SET statut = $2, tentatives = $3, dernier_code_http = $4,
         derniere_erreur = $5, prochain_essai_le = now() + ($6::int * interval '1 millisecond') WHERE id = $1`,
      [ligne.id, abandon ? 'abandonnee' : 'a_envoyer', tentatives, r.code, r.message, delaiSuivant(tentatives)]
    );
    bilan[abandon ? 'abandonnees' : 'reportees'] += 1;
    journal.warn(`[integration-b] notification ${ligne.type} ${ligne.id_evenement} → B : `
      + `${r.code ?? 'injoignable'}${abandon ? ' (abandonnée)' : ' (nouvel essai prévu)'}`);
  }
  return bilan;
}

// --------------------------------------------------------------------------------------------
// Détecteur de modifications dans A
// --------------------------------------------------------------------------------------------

async function lireCurseur(client, nom) {
  const { rows } = await client.query(
    'SELECT horodatage::text AS horodatage, dernier_id FROM integration_b_curseur WHERE nom = $1 FOR UPDATE', [nom]
  );
  return rows[0] || null;
}

async function ecrireCurseur(client, nom, horodatage, dernierId) {
  await client.query(
    `INSERT INTO integration_b_curseur (nom, horodatage, dernier_id) VALUES ($1, $2, $3)
     ON CONFLICT (nom) DO UPDATE SET horodatage = $2, dernier_id = $3, modifie_le = now()`,
    [nom, horodatage, dernierId]
  );
}

/** Premier passage : départ « maintenant » (B vient de tout relire), ou depuis la date donnée. */
async function curseurInitial(client, nom, depuis) {
  const curseur = await lireCurseur(client, nom);
  if (curseur) return curseur;
  const horodatage = depuis || (await client.query('SELECT now()::text AS t')).rows[0].t;
  await ecrireCurseur(client, nom, horodatage, '');
  return { horodatage, dernier_id: '', initial: !depuis };
}

async function detecterReferences(client, ressource, depuis) {
  const nom = `reference:${ressource}`;
  const curseur = await curseurInitial(client, nom, depuis);
  if (curseur.initial) return 0;
  const { rows } = await client.query(
    `SELECT tri_id, tri_date::text AS t FROM (${RESSOURCES[ressource].sql}) r
      WHERE (tri_date, tri_id) > ($1::timestamptz, $2::text)
      ORDER BY tri_date, tri_id LIMIT ${LOT_DETECTION}`,
    [curseur.horodatage, curseur.dernier_id]
  );
  for (const r of rows) {
    await enfiler(client, 'reference_modifiee', { ressource, id: r.tri_id, operation: 'modifiee' },
      `reference_modifiee:${ressource}:${r.tri_id}:${r.t}`);
  }
  if (rows.length) {
    const dernier = rows[rows.length - 1];
    await ecrireCurseur(client, nom, dernier.t, dernier.tri_id);
  }
  return rows.length;
}

async function detecterSuppressions(client, depuis) {
  const nom = 'suppression';
  const curseur = await curseurInitial(client, nom, depuis);
  if (curseur.initial) {
    const { rows } = await client.query('SELECT COALESCE(MAX(id), 0)::text AS id FROM integration_b_suppression');
    await ecrireCurseur(client, nom, curseur.horodatage, rows[0].id);
    return 0;
  }
  const { rows } = await client.query(
    `SELECT id, ressource, uuid_public::text AS uuid FROM integration_b_suppression
      WHERE id > $1::bigint ORDER BY id LIMIT ${LOT_DETECTION}`, [curseur.dernier_id || '0']
  );
  for (const r of rows) {
    await enfiler(client, 'reference_modifiee', { ressource: r.ressource, id: r.uuid, operation: 'desactivee' },
      `reference_modifiee:suppression:${r.id}`);
  }
  if (rows.length) await ecrireCurseur(client, nom, curseur.horodatage, String(rows[rows.length - 1].id));
  return rows.length;
}

/** Changements de groupe (R-05) : ancien et nouveau groupe, date d'effet. */
async function detecterAppartenances(client, depuis) {
  const nom = 'appartenance';
  const curseur = await curseurInitial(client, nom, depuis);
  if (curseur.initial) return 0;
  const { rows } = await client.query(
    `SELECT ag.id, ag.modifie_le::text AS t, ag.etudiant_id, to_char(ag.date_debut, 'YYYY-MM-DD') AS debut,
            to_char(ag.date_fin + 1, 'YYYY-MM-DD') AS lendemain_fin, ag.date_debut, ag.date_fin,
            e.uuid_public::text AS etudiant_uuid, e.matricule_iipea, g.uuid_public::text AS groupe_uuid,
            (SELECT gp.uuid_public::text FROM appartenance_groupe p JOIN groupe gp ON gp.id = p.groupe_id
              WHERE p.etudiant_id = ag.etudiant_id AND p.date_debut < ag.date_debut
              ORDER BY p.date_debut DESC, p.id DESC LIMIT 1) AS precedent_uuid,
            EXISTS (SELECT 1 FROM appartenance_groupe o WHERE o.etudiant_id = ag.etudiant_id
                     AND o.date_fin IS NULL) AS a_un_groupe_ouvert
       FROM appartenance_groupe ag
       JOIN etudiant e ON e.id = ag.etudiant_id AND COALESCE(e.matricule_iipea, '') <> ''
       LEFT JOIN groupe g ON g.id = ag.groupe_id
      WHERE (ag.modifie_le, ag.id::text) > ($1::timestamptz, $2::text)
      ORDER BY ag.modifie_le, ag.id::text LIMIT ${LOT_DETECTION}`,
    [curseur.horodatage, curseur.dernier_id]
  );
  let n = 0;
  for (const r of rows) {
    let donnees = null;
    if (r.date_fin === null) {
      donnees = { ancien_groupe_id: r.precedent_uuid, nouveau_groupe_id: r.groupe_uuid, date_effet: r.debut };
    } else if (!r.a_un_groupe_ouvert) {
      donnees = { ancien_groupe_id: r.groupe_uuid, nouveau_groupe_id: null, date_effet: r.lendemain_fin };
    }
    if (donnees) {
      n += Number(await enfiler(client, 'appartenance_modifiee',
        { etudiant_id: r.etudiant_uuid, matricule_iipea: r.matricule_iipea, ...donnees },
        `appartenance_modifiee:${r.id}:${r.t}`));
    }
  }
  if (rows.length) {
    const dernier = rows[rows.length - 1];
    await ecrireCurseur(client, nom, dernier.t, String(dernier.id));
  }
  return n;
}

/** Un passage du détecteur, en une transaction (curseurs et file avancent ensemble). */
async function detecter({ depuis = null } = {}) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const bilan = {};
    for (const ressource of RESSOURCES_SURVEILLEES) {
      bilan[ressource] = await detecterReferences(client, ressource, depuis);
    }
    bilan.suppression = await detecterSuppressions(client, depuis);
    bilan.appartenance = await detecterAppartenances(client, depuis);
    await client.query('COMMIT');
    return bilan;
  } catch (erreur) {
    await client.query('ROLLBACK').catch(() => {});
    throw erreur;
  } finally {
    client.release();
  }
}

module.exports = { signer, enfiler, envoyerEnAttente, detecter, delaiSuivant, RESSOURCES_SURVEILLEES };

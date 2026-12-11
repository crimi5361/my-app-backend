// ============================================================================
//  Notifications signées A → destinataires (Application B, e-learning)
//
//  - File `integration_b_notification` (migrations 002 et 005) : une notification n'est mise en
//    file qu'une fois (`cle_dedoublonnage`) ; son `id_evenement` est stable, le destinataire
//    ignore un rejeu. Chaque ligne a un destinataire (`destination`, B par défaut).
//  - Application B (contrat A ↔ B v0.2, `webhooks`, sécurité `signatureNotification`) :
//    POST JSON { id_evenement, type, emis_le, donnees } vers URL_NOTIFICATIONS_APPLICATION_B,
//    `X-IIPEA-Signature: t=<horodatage Unix>,v1=<HMAC-SHA256 hexa de "<t>.<corps brut>">` avec
//    SECRET_NOTIFICATIONS_APPLICATION_B. Accusé de B : 200 { id_evenement, statut: recue | deja_recue }.
//  - E-learning (contrat-api-elearning.yaml v1.0.0, POST /evenements, sécurité `signatureHmac`) :
//    POST JSON { id, type, donnees } vers URL_NOTIFICATIONS_ELEARNING, en-têtes
//    `X-IIPEA-Client: iipea-application-a` et `X-IIPEA-Signature: t=<horodatage Unix>,v1=<hexa>`
//    (même signature que pour B, avec SECRET_NOTIFICATIONS_ELEARNING). L'ancien format
//    (`X-IIPEA-Horodatage` + `sha256=`), encore accepté par l'e-learning, n'est plus émis.
//    Accusé : 202 { statut: recu }, 200 { statut: deja_recu } (même id). Seul type émis :
//    `etudiant.groupe_modifie` (les autres n'ont ni nom ni format confirmés). Rien n'est mis en
//    file pour l'e-learning tant que son URL n'est pas configurée.
//  - Les secrets ne sont jamais journalisés. En production, seules les URL https sont admises.
//    Une redirection n'est jamais suivie (la signature ne part que vers l'URL configurée).
//  - Accusé de réception : réponse du destinataire conservée (`accuse_statut`, `accuse`,
//    `accuse_le`) ; une réponse 2xx sans accusé reconnaissable est notée `sans_accuse`.
//  - Reprise : tant que le destinataire ne répond pas 2xx, nouvel essai à 1 min, 5 min, 30 min,
//    2 h, puis toutes les 6 h, pendant 3 jours ; un refus définitif (400, 404, 413, 422) arrête la
//    reprise (`abandonnee`). `relancer()` remet en file une notification abandonnée.
//  - Détecteur : relit les tables de A depuis le dernier passage (`integration_b_curseur`) et met
//    en file `reference_modifiee` et `appartenance_modifiee` (B), `etudiant.groupe_modifie`
//    (e-learning) ; le destinataire relit alors la ressource sur l'API.
//  Types non émis ici : `confirmation_delegue` (émetteur à fixer, Q-15) et `statut_paiement`
//  (seulement si la Finance enseignante est dans A, M2).
// ============================================================================

const crypto = require('node:crypto');
const pool = require('../../config/db.config');
const { RESSOURCES } = require('./ressources');

const DESTINATION_B = 'iipea-application-b';
const DESTINATION_ELEARNING = 'iipea-elearning';
const CLIENT_A = 'iipea-application-a';
const DELAIS_MINUTES = [1, 5, 30, 120, 360];
const DUREE_MAX_MS = 3 * 24 * 3600 * 1000;
const REFUS_DEFINITIFS = new Set([400, 404, 413, 422]);
/** Ressources signalées par `reference_modifiee` (l'appartenance a sa propre notification). */
const RESSOURCES_SURVEILLEES = ['campus', 'annee_academique', 'semestre', 'ecole', 'departement',
  'filiere', 'niveau', 'classe', 'groupe', 'maquette', 'etudiant'];
const LOT_DETECTION = 500;

const hmac = (secret, horodatage, corpsBrut) =>
  crypto.createHmac('sha256', secret).update(`${horodatage}.${corpsBrut}`).digest('hex');

/** Signature `t=<horodatage>,v1=<hexa>` : contrat A ↔ B et contrat de l'e-learning (même format). */
function signer(corpsBrut, secret, horodatage = Math.floor(Date.now() / 1000)) {
  return `t=${horodatage},v1=${hmac(secret, horodatage, corpsBrut)}`;
}

/** Lit une réponse JSON bornée (accusé) ; null si absente, trop longue ou illisible. */
function lireJson(texte) {
  if (!texte || texte.length > 4000) return null;
  try {
    const valeur = JSON.parse(texte);
    return valeur && typeof valeur === 'object' && !Array.isArray(valeur) ? valeur : null;
  } catch (erreur) {
    return null;
  }
}

/**
 * Destinataires : variables de configuration, format de la requête et lecture de l'accusé.
 * `optionnel` : non configuré, le destinataire n'est ni alimenté ni signalé en erreur.
 */
const DESTINATIONS = {
  [DESTINATION_B]: {
    libelle: 'B',
    variableUrl: 'URL_NOTIFICATIONS_APPLICATION_B',
    variableSecret: 'SECRET_NOTIFICATIONS_APPLICATION_B',
    optionnel: false,
    requete(ligne, secret) {
      const corps = JSON.stringify({
        id_evenement: ligne.id_evenement,
        type: ligne.type,
        emis_le: new Date(ligne.emise_le).toISOString(),
        donnees: ligne.donnees,
      });
      return { corps, entetes: { 'X-IIPEA-Signature': signer(corps, secret) } };
    },
    accuse(ligne, code, json) {
      const reconnu = json && json.id_evenement === ligne.id_evenement
        && ['recue', 'deja_recue'].includes(json.statut);
      return reconnu ? json.statut : 'sans_accuse';
    },
  },
  [DESTINATION_ELEARNING]: {
    libelle: 'e-learning',
    variableUrl: 'URL_NOTIFICATIONS_ELEARNING',
    variableSecret: 'SECRET_NOTIFICATIONS_ELEARNING',
    optionnel: true,
    requete(ligne, secret) {
      const corps = JSON.stringify({ id: ligne.id_evenement, type: ligne.type, donnees: ligne.donnees });
      // Le corps signé est envoyé tel quel (aucune re-sérialisation après la signature).
      return { corps, entetes: { 'X-IIPEA-Client': CLIENT_A, 'X-IIPEA-Signature': signer(corps, secret) } };
    },
    accuse(ligne, code, json) {
      // Contrat : 202 { statut: recu }, 200 { statut: deja_recu }. Un 2xx d'une autre forme
      // (proxy, page d'erreur) n'est pas pris pour un accusé.
      const statut = json && json.statut;
      if (code === 202 && statut === 'recu') return 'recue';
      if (code === 200 && statut === 'deja_recu') return 'deja_recue';
      return 'sans_accuse';
    },
  },
};

/** Met une notification en file (dans la transaction de l'appelant) ; sans effet si déjà en file. */
async function enfiler(client, type, donnees, cleDedoublonnage, destination = DESTINATION_B) {
  const { rowCount } = await client.query(
    `INSERT INTO integration_b_notification (type, donnees, cle_dedoublonnage, destination)
     VALUES ($1, $2, $3, $4) ON CONFLICT (cle_dedoublonnage) DO NOTHING`,
    [type, donnees, cleDedoublonnage.slice(0, 300), destination]
  );
  return rowCount === 1;
}

/** Configuration d'un destinataire : { url, secret }, null si absente, { erreur } si invalide. */
function configuration(destination = DESTINATION_B) {
  const d = DESTINATIONS[destination];
  const url = process.env[d.variableUrl] || '';
  const secret = process.env[d.variableSecret] || '';
  if (!url && !secret && d.optionnel) return null;
  if (!url || !secret) return { erreur: `${d.variableUrl} ou ${d.variableSecret} absente.` };
  let adresse;
  try {
    adresse = new URL(url);
  } catch (erreur) {
    return { erreur: `${d.variableUrl} n'est pas une URL.` };
  }
  if (process.env.NODE_ENV === 'production' && adresse.protocol !== 'https:') {
    return { erreur: `${d.variableUrl} doit être en https en production.` };
  }
  return { url, secret };
}

/** Vrai si des notifications doivent être mises en file pour l'e-learning (URL déclarée). */
function elearningActif() {
  return Boolean(process.env[DESTINATIONS[DESTINATION_ELEARNING].variableUrl]);
}

function delaiSuivant(tentatives) {
  return DELAIS_MINUTES[Math.min(tentatives - 1, DELAIS_MINUTES.length - 1)] * 60 * 1000;
}

/** Envoie une notification réservée ; renvoie le résultat sans lever d'exception. */
async function transmettre(ligne, { url, secret }, delaiMs) {
  const destination = DESTINATIONS[ligne.destination];
  const { corps, entetes } = destination.requete(ligne, secret);
  try {
    const reponse = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...entetes },
      body: corps,
      redirect: 'manual',
      signal: AbortSignal.timeout(delaiMs),
    });
    const texte = await reponse.text().catch(() => '');
    const json = lireJson(texte);
    return {
      code: reponse.status,
      ok: reponse.ok,
      message: texte.slice(0, 500),
      accuse: reponse.ok ? { statut: destination.accuse(ligne, reponse.status, json), corps: json } : null,
    };
  } catch (erreur) {
    return { code: null, ok: false, message: `${erreur.name}: ${erreur.message}`.slice(0, 500), accuse: null };
  }
}

/**
 * Envoie les notifications dues aux destinataires configurés. Chaque ligne est d'abord réservée
 * (prochain essai repoussé), puis envoyée hors transaction : deux émetteurs concurrents
 * n'envoient jamais la même ligne. Les lignes d'un destinataire non configuré restent en file.
 */
async function envoyerEnAttente({ limite = 100, delaiMs = 10000, journal = console } = {}) {
  const configs = {};
  const erreurs = [];
  for (const destination of Object.keys(DESTINATIONS)) {
    const config = configuration(destination);
    if (config && config.erreur) erreurs.push(config.erreur);
    else if (config) configs[destination] = config;
  }
  const bilan = { envoyees: 0, reportees: 0, abandonnees: 0, par_destination: {} };
  if (erreurs.length) bilan.erreur = erreurs.join(' ');
  const actives = Object.keys(configs);
  if (!actives.length) return bilan;
  const { rows } = await pool.query(
    `UPDATE integration_b_notification SET prochain_essai_le = now() + interval '10 minutes'
      WHERE id IN (SELECT id FROM integration_b_notification
                    WHERE statut = 'a_envoyer' AND prochain_essai_le <= now() AND destination = ANY($2)
                    ORDER BY prochain_essai_le, id LIMIT $1 FOR UPDATE SKIP LOCKED)
      RETURNING *`, [limite, actives]
  );
  for (const ligne of rows.sort((a, b) => Number(a.id) - Number(b.id))) {
    const { libelle } = DESTINATIONS[ligne.destination];
    const compte = bilan.par_destination[ligne.destination]
      || (bilan.par_destination[ligne.destination] = { envoyees: 0, reportees: 0, abandonnees: 0 });
    const r = await transmettre(ligne, configs[ligne.destination], delaiMs);
    const tentatives = ligne.tentatives + 1;
    if (r.ok) {
      await pool.query(
        `UPDATE integration_b_notification SET statut = 'envoyee', envoyee_le = now(), tentatives = $2,
           dernier_code_http = $3, derniere_erreur = NULL, accuse_statut = $4, accuse = $5, accuse_le = now()
         WHERE id = $1`, [ligne.id, tentatives, r.code, r.accuse.statut, r.accuse.corps]
      );
      bilan.envoyees += 1;
      compte.envoyees += 1;
      journal.log(`[integration] notification ${ligne.type} ${ligne.id_evenement} → ${libelle} : `
        + `${r.code} (${r.accuse.statut})`);
      continue;
    }
    const depart = new Date(ligne.relancee_le || ligne.emise_le).getTime();
    const perimee = Date.now() - depart > DUREE_MAX_MS;
    const abandon = perimee || REFUS_DEFINITIFS.has(r.code);
    await pool.query(
      `UPDATE integration_b_notification SET statut = $2, tentatives = $3, dernier_code_http = $4,
         derniere_erreur = $5, prochain_essai_le = now() + ($6::int * interval '1 millisecond') WHERE id = $1`,
      [ligne.id, abandon ? 'abandonnee' : 'a_envoyer', tentatives, r.code, r.message, delaiSuivant(tentatives)]
    );
    bilan[abandon ? 'abandonnees' : 'reportees'] += 1;
    compte[abandon ? 'abandonnees' : 'reportees'] += 1;
    journal.warn(`[integration] notification ${ligne.type} ${ligne.id_evenement} → ${libelle} : `
      + `${r.code ?? 'injoignable'}${abandon ? ' (abandonnée)' : ' (nouvel essai prévu)'}`);
  }
  return bilan;
}

/**
 * Reprise manuelle : remet en file des notifications ABANDONNÉES (refus corrigé chez le
 * destinataire, panne de plus de 3 jours…). Cible explicite obligatoire : un `idEvenement`, ou
 * `toutes: true` (éventuellement limité à une `destination`). Retourne le nombre remis en file.
 */
async function relancer({ idEvenement = null, destination = null, toutes = false } = {}) {
  if (!idEvenement && !toutes) throw new Error('relancer : préciser idEvenement ou toutes.');
  if (destination && !DESTINATIONS[destination]) throw new Error(`relancer : destinataire inconnu « ${destination} ».`);
  const { rowCount } = await pool.query(
    `UPDATE integration_b_notification
        SET statut = 'a_envoyer', tentatives = 0, prochain_essai_le = now(), relancee_le = now()
      WHERE statut = 'abandonnee'
        AND ($1::uuid IS NULL OR id_evenement = $1::uuid)
        AND ($2::text IS NULL OR destination = $2::text)`,
    [idEvenement, destination]
  );
  return rowCount;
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

/**
 * Changements de groupe (R-05) : ancien et nouveau groupe, date d'effet (B) ; groupe actuel
 * (e-learning, si son URL est configurée). Un seul curseur : les deux avancent ensemble.
 */
async function detecterAppartenances(client, depuis) {
  const nom = 'appartenance';
  const curseur = await curseurInitial(client, nom, depuis);
  if (curseur.initial) return { b: 0, elearning: 0 };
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
  let e = 0;
  const avecElearning = elearningActif();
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
      if (avecElearning) {
        // Format de l'étape 4 : { etudiant_id, groupe_id } (groupe actuel, null s'il n'en a plus).
        e += Number(await enfiler(client, 'etudiant.groupe_modifie',
          { etudiant_id: r.etudiant_uuid, groupe_id: donnees.nouveau_groupe_id },
          `elearning:etudiant.groupe_modifie:${r.id}:${r.t}`, DESTINATION_ELEARNING));
      }
    }
  }
  if (rows.length) {
    const dernier = rows[rows.length - 1];
    await ecrireCurseur(client, nom, dernier.t, String(dernier.id));
  }
  return { b: n, elearning: e };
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
    const appartenances = await detecterAppartenances(client, depuis);
    bilan.appartenance = appartenances.b;
    bilan.elearning_groupe = appartenances.elearning;
    await client.query('COMMIT');
    return bilan;
  } catch (erreur) {
    await client.query('ROLLBACK').catch(() => {});
    throw erreur;
  } finally {
    client.release();
  }
}

module.exports = {
  signer, enfiler, envoyerEnAttente, relancer, detecter, delaiSuivant, configuration,
  RESSOURCES_SURVEILLEES, DESTINATIONS, DESTINATION_B, DESTINATION_ELEARNING, CLIENT_A,
};

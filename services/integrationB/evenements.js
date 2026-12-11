// ============================================================================
//  Réception des événements de l'Application B (contrat v0.2, §6 du guide)
//
//  Chaque POST porte un en-tête Idempotency-Key. Même clé + même contenu = rejeu : A renvoie
//  l'accusé initial, sans nouvel effet. Même clé + contenu différent = 409.
//
//  Déroulé, pour un type qui a un traitement (`traitements`) :
//   1. contrôle de forme du corps (400 si hors contrat : rien n'est enregistré) ;
//   2. enregistrement de l'événement (statut « recu »), validé seul ;
//   3. intégration dans les tables de A, dans une transaction distincte, sous verrou de la ligne
//      de l'événement : le statut final (« integre », « rejete », « rejete_partiellement ») et
//      les rejets ne sont écrits que si l'intégration est validée (tout ou rien) ;
//   4. en cas d'échec technique : l'événement reste « recu », l'erreur et le nombre d'essais sont
//      conservés, la réponse est 503 réessayable. B renvoie la même clé (ou `reprendre()` est
//      lancé) : l'intégration est retentée, sans doublon possible.
//  Un type sans traitement reste « recu » (202) ; B relit l'accusé par GET /evenements/{id}.
//  Un événement intégré après coup (reprise) donne une notification `accuse_traitement` à B.
// ============================================================================

const pool = require('../../config/db.config');
const { empreinte } = require('./lecture');
const { ErreurEvenement } = require('./controle');
const affectations = require('./affectations');
const notes = require('./notes');
const notifications = require('./notifications');

/** Route → type d'événement attendu dans le corps et scope exigé du jeton. */
const RECEPTIONS = {
  'affectations-publiees': { type: 'affectation_publiee', scope: 'affectations:write' },
  'edt-publie': { type: 'edt_publie', scope: 'edt:write' },
  'notes-validees': { type: 'notes_validees', scope: 'notes:write' },
  'supports-publies': { type: 'support_publie', scope: 'supports:write' },
  'fiches-enseignants': { type: 'fiche_enseignant', scope: 'enseignants:write' },
  'campagnes-evaluation': { type: 'campagne_evaluation', scope: 'evaluations:write' },
  'service-fait-valide': { type: 'service_fait_valide', scope: 'servicefait:write' },
};

/** Traitements par type : { valider(corps), traiter(client, corps, evenement) → { statut, rejets } }. */
const traitements = {
  affectation_publiee: affectations,
  notes_validees: notes,
};

const isoOuNull = (date) => (date ? new Date(date).toISOString() : null);

function accuse(ligne) {
  return {
    id_reception: ligne.id_reception,
    cle_idempotence: ligne.cle_idempotence,
    statut: ligne.statut,
    recu_le: isoOuNull(ligne.recu_le),
    traite_le: isoOuNull(ligne.traite_le),
    rejets: ligne.rejets || [],
  };
}

const reponse = (ligne) => ({ statutHttp: ligne.statut === 'recu' ? 202 : 200, accuse: accuse(ligne) });

/**
 * Intègre un événement encore « recu » (verrou de ligne : un seul traitement à la fois).
 * Renvoie la ligne à jour. `notifier` : met en file l'accusé pour B (intégration différée).
 */
async function integrer(idEvenement, { notifier = false } = {}) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [ligne] } = await client.query(
      'SELECT * FROM integration_b_evenement WHERE id = $1 FOR UPDATE', [idEvenement]
    );
    const traitement = traitements[ligne.type];
    if (ligne.statut !== 'recu' || !traitement) {
      await client.query('COMMIT');
      return ligne;
    }
    const { statut, rejets } = await traitement.traiter(client, ligne.corps, ligne);
    const { rows: [maj] } = await client.query(
      `UPDATE integration_b_evenement SET statut = $2, rejets = $3, traite_le = now(),
         nb_traitements = nb_traitements + 1, dernier_essai_le = now(), derniere_erreur = NULL
       WHERE id = $1 RETURNING *`,
      [ligne.id, statut, JSON.stringify(rejets || [])]
    );
    if (notifier) {
      await notifications.enfiler(client, 'accuse_traitement', accuse(maj), `accuse_traitement:${maj.id_reception}`);
    }
    await client.query('COMMIT');
    console.log(`[integration-b] ${maj.type} ${maj.cle_idempotence} : ${maj.statut}`
      + (maj.rejets.length ? ` (${maj.rejets.length} rejet(s))` : ''));
    return maj;
  } catch (erreur) {
    await client.query('ROLLBACK').catch(() => {});
    // Trace de l'échec, hors de la transaction annulée : l'événement reste « recu ».
    await pool.query(
      `UPDATE integration_b_evenement SET nb_traitements = nb_traitements + 1, dernier_essai_le = now(),
         derniere_erreur = $2 WHERE id = $1 AND statut = 'recu'`,
      [idEvenement, String(erreur && erreur.message ? erreur.message : erreur).slice(0, 2000)]
    ).catch(() => {});
    console.error(`[integration-b] échec d'intégration de l'événement ${idEvenement}`, erreur);
    throw new ErreurEvenement(503, 'INDISPONIBLE', "Intégration momentanément impossible : renvoyer l'événement.", true);
  } finally {
    client.release();
  }
}

/** Enregistre (ou rejoue) un événement, puis l'intègre ; retourne { statutHttp, accuse }. */
async function recevoir(cleRoute, cle, corps) {
  const reception = RECEPTIONS[cleRoute];
  if (!reception) throw new ErreurEvenement(404, 'INTROUVABLE', 'Route inconnue.');
  if (!cle || cle.length < 10 || cle.length > 200) {
    throw new ErreurEvenement(400, 'CLE_IDEMPOTENCE_ABSENTE', 'En-tête Idempotency-Key obligatoire.');
  }
  if (!corps || typeof corps !== 'object' || Array.isArray(corps)) {
    throw new ErreurEvenement(400, 'CORPS_INVALIDE', 'Corps JSON invalide.');
  }
  if (corps.type !== reception.type) {
    throw new ErreurEvenement(400, 'TYPE_INVALIDE', "Type d'événement incohérent avec la route.");
  }
  const traitement = traitements[reception.type];
  if (traitement) traitement.valider(corps);
  const signature = empreinte(corps);

  const insere = await pool.query(
    `INSERT INTO integration_b_evenement (cle_idempotence, type, empreinte, corps)
     VALUES ($1, $2, $3, $4) ON CONFLICT (cle_idempotence) DO NOTHING RETURNING *`,
    [cle, reception.type, signature, corps]
  );
  let ligne = insere.rows[0];
  if (!ligne) {
    ({ rows: [ligne] } = await pool.query(
      'SELECT * FROM integration_b_evenement WHERE cle_idempotence = $1', [cle]
    ));
    if (ligne.empreinte !== signature) {
      throw new ErreurEvenement(409, 'CLE_DEJA_UTILISEE', "Clé d'idempotence déjà utilisée.");
    }
    if (ligne.statut !== 'recu') return reponse(ligne);  // rejeu d'un événement déjà traité
  }
  if (traitement) ligne = await integrer(ligne.id);
  return reponse(ligne);
}

/** Reprise : intègre les événements restés « recu » qui ont un traitement ; accusé notifié à B. */
async function reprendre({ limite = 200 } = {}) {
  const { rows } = await pool.query(
    `SELECT id FROM integration_b_evenement WHERE statut = 'recu' AND type = ANY($1)
      ORDER BY recu_le, id LIMIT $2`, [Object.keys(traitements), limite]
  );
  const bilan = { integre: 0, rejete: 0, rejete_partiellement: 0, echec: 0 };
  for (const { id } of rows) {
    try {
      const ligne = await integrer(id, { notifier: true });
      bilan[ligne.statut] = (bilan[ligne.statut] || 0) + 1;
    } catch (erreur) {
      bilan.echec += 1;
    }
  }
  return bilan;
}

async function lireAccuse(idReception) {
  const { rows } = await pool.query(
    'SELECT * FROM integration_b_evenement WHERE id_reception::text = $1', [String(idReception)]
  );
  return rows.length ? accuse(rows[0]) : null;
}

module.exports = { RECEPTIONS, traitements, recevoir, reprendre, integrer, lireAccuse, ErreurEvenement };

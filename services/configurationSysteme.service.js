// Service de configuration globale du système — MyIIPEA
//
// Gère l'état persistant des paramètres globaux de l'établissement dans PostgreSQL
// (ex: verrouillage de l'upload des photos étudiantes) et assure une traçabilité
// complète des actions administratives dans le journal d'audit.
//
// Prérequis : migrations sql_1/044_configuration_systeme.sql (tables) puis
// sql_2/045_configuration_systeme_contrainte_verrou.sql (contrainte de forme).
//
// Les lectures LÈVENT en cas d'erreur de base : aucune ne se replie plus sur
// « déverrouillé ». Un repli silencieux masquait une migration absente (statut
// affiché « déverrouillé », uploads acceptés) — c'est à l'appelant de choisir
// sa réponse (403/503 pour l'upload, 500 pour l'écran d'administration).

const db = require('../config/db.config');

const CLE_VERROUILLAGE_PHOTOS = 'verrouillage_photos_etudiants';

// Seul un booléen JSON `true` verrouille : `{"verrouille":"false"}` saisi à la main
// ne doit pas être lu comme vrai (Boolean("false") === true).
const lireVerrouille = (valeur) => valeur?.verrouille === true;

/**
 * Indique si les photos sont verrouillées. Absence de ligne = déverrouillé
 * (état par défaut). Lève en cas d'erreur de base.
 *
 * @returns {Promise<boolean>}
 */
async function estVerrouillePhotos() {
  const res = await db.query(
    `SELECT valeur FROM public.configuration_systeme WHERE cle = $1`,
    [CLE_VERROUILLAGE_PHOTOS]
  );
  return res.rows.length > 0 && lireVerrouille(res.rows[0].valeur);
}

/**
 * Statut détaillé du verrouillage (état, date, admin responsable).
 * Lève en cas d'erreur de base.
 *
 * @returns {Promise<{verrouille: boolean, updated_at: string|null, modifie_par_id: number|null, modifie_par_nom: string|null}>}
 */
async function getStatutVerrouillagePhotos() {
  const res = await db.query(
    `SELECT cs.valeur, cs.updated_at, cs.modifie_par AS modifie_par_id,
            u.nom AS admin_nom, u.code AS admin_code
     FROM public.configuration_systeme cs
     LEFT JOIN public.utilisateur u ON u.id = cs.modifie_par
     WHERE cs.cle = $1`,
    [CLE_VERROUILLAGE_PHOTOS]
  );

  if (res.rows.length === 0) {
    return { verrouille: false, updated_at: null, modifie_par_id: null, modifie_par_nom: null };
  }

  const row = res.rows[0];
  const modifie_par_nom = row.admin_nom
    ? (row.admin_code ? `${row.admin_nom} (${row.admin_code})` : row.admin_nom)
    : (row.modifie_par_id ? `Admin #${row.modifie_par_id}` : null);

  return {
    verrouille: lireVerrouille(row.valeur),
    updated_at: row.updated_at,
    modifie_par_id: row.modifie_par_id,
    modifie_par_nom,
  };
}

/**
 * Met à jour le verrouillage des photos et journalise l'opération, dans une
 * seule transaction : soit l'état ET sa trace d'audit sont écrits, soit aucun.
 *
 * @param {boolean} verrouille - Nouvel état (true = verrouillé, false = déverrouillé)
 * @param {number} adminId - ID de l'administrateur connecté (table utilisateur)
 * @returns {Promise<{verrouille: boolean, updated_at: string, modifie_par_id: number}>}
 */
async function setStatutVerrouillagePhotos(verrouille, adminId) {
  const etatBool = verrouille === true;
  const valeurJson = JSON.stringify({ verrouille: etatBool });
  const action = etatBool ? 'verrouiller_photos' : 'deverrouiller_photos';

  const client = await db.connect();
  try {
    await client.query('BEGIN');

    const resConfig = await client.query(
      `INSERT INTO public.configuration_systeme (cle, valeur, description, modifie_par, updated_at)
       VALUES ($1, $2::jsonb, 'Verrouillage global de la modification des photos par les étudiants', $3, NOW())
       ON CONFLICT (cle) DO UPDATE SET
         valeur = EXCLUDED.valeur,
         modifie_par = EXCLUDED.modifie_par,
         updated_at = NOW()
       RETURNING updated_at`,
      [CLE_VERROUILLAGE_PHOTOS, valeurJson, adminId]
    );

    await client.query(
      `INSERT INTO public.journal_configuration_systeme (cle, action, valeur, utilisateur_id, created_at)
       VALUES ($1, $2, $3::jsonb, $4, NOW())`,
      [CLE_VERROUILLAGE_PHOTOS, action, valeurJson, adminId]
    );

    await client.query('COMMIT');

    console.log(
      `[CONFIG_SYSTEME] Photos étudiantes ${etatBool ? 'VERROUILLÉES' : 'DÉVERROUILLÉES'} par admin id=${adminId}`
    );

    return {
      verrouille: etatBool,
      updated_at: resConfig.rows[0]?.updated_at,
      modifie_par_id: adminId,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Erreur setStatutVerrouillagePhotos:', err.message);
    throw err;
  } finally {
    client.release();
  }
}

module.exports = {
  CLE_VERROUILLAGE_PHOTOS,
  estVerrouillePhotos,
  getStatutVerrouillagePhotos,
  setStatutVerrouillagePhotos,
};

// ============================================================================
//  Événement `affectation_publiee` (B → A, contrat v0.2)
//
//  B est l'unique source des affectations (décision du 10/12/2026). A enregistre l'affectation
//  en vigueur dans `integration_b_affectation` (migration 002) et chaque version reçue dans
//  `integration_b_affectation_version`. L'enseignant n'est connu que par sa référence de B :
//  ni `professeur` ni `enseignement` ne sont lus ou écrits.
//
//  - Nouvelle livraison du même événement : arrêtée en amont par la clé d'idempotence.
//  - Version supérieure : l'affectation est mise à jour (module, groupe, semestre, activité).
//  - `active: false` : l'affectation est retirée (conservée, inactive), jamais supprimée.
//  - Version inférieure ou égale à celle en vigueur : rejet VERSION_OBSOLETE (rien n'est écrit).
// ============================================================================

const { controle } = require('./controle');
const referentiel = require('./referentielA');

function valider(corps) {
  controle.enveloppe(corps, { validateur: true });
  const d = corps.donnees;
  controle.uuid(d.affectation_reference, 'donnees.affectation_reference');
  controle.acteur(d.enseignant, 'donnees.enseignant');
  controle.idA(d.module_id, 'donnees.module_id');
  controle.idA(d.groupe_id, 'donnees.groupe_id');
  controle.idA(d.annee_id, 'donnees.annee_id');
  controle.semestre(d.semestre, 'donnees.semestre');
  controle.booleen(d.active, 'donnees.active');
}

async function traiter(client, corps, evenement) {
  const d = corps.donnees;
  const reference = d.affectation_reference.toLowerCase();
  const { cible, rejet } = await referentiel.resoudreCible(client, d, reference);
  if (rejet) return { statut: 'rejete', rejets: [rejet] };

  const { rows: [existante] } = await client.query(
    'SELECT id, version FROM integration_b_affectation WHERE reference = $1 FOR UPDATE', [reference]
  );
  if (existante && corps.version <= existante.version) {
    return { statut: 'rejete', rejets: [{ ligne: reference, code: 'VERSION_OBSOLETE',
      message: `Version ${corps.version} reçue ; la version ${existante.version} est déjà en vigueur.` }] };
  }
  const valeurs = [
    reference, corps.version, d.enseignant.reference.toLowerCase(), d.enseignant.nom_affiche.trim(),
    d.module_id, cible.matiereId, d.groupe_id, cible.groupeId, d.annee_id, cible.anneeId,
    d.semestre, d.active, evenement.id,
  ];
  const { rows: [affectation] } = existante
    ? await client.query(
      `UPDATE integration_b_affectation SET version = $2, enseignant_reference = $3,
         enseignant_nom_affiche = $4, module_uuid = $5, matiere_id = $6, groupe_uuid = $7,
         groupe_id = $8, annee_uuid = $9, anneeacademique_id = $10, semestre = $11, active = $12,
         evenement_id = $13, modifie_le = now()
       WHERE reference = $1 RETURNING id`, valeurs)
    : await client.query(
      `INSERT INTO integration_b_affectation (reference, version, enseignant_reference,
         enseignant_nom_affiche, module_uuid, matiere_id, groupe_uuid, groupe_id, annee_uuid,
         anneeacademique_id, semestre, active, evenement_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING id`, valeurs);
  await client.query(
    `INSERT INTO integration_b_affectation_version
       (affectation_id, version, active, donnees, auteur, validateur, evenement_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [affectation.id, corps.version, d.active, d, corps.auteur, corps.validateur, evenement.id]
  );
  return { statut: 'integre', rejets: [] };
}

/** Affectation active d'un enseignant de B sur (matière, groupe, année) de A, ou null. */
async function enVigueur(client, { enseignantReference, matiereId, groupeId, anneeId }) {
  const { rows } = await client.query(
    `SELECT id, semestre FROM integration_b_affectation
      WHERE enseignant_reference = $1 AND matiere_id = $2 AND groupe_id = $3
        AND anneeacademique_id = $4 AND active
      ORDER BY version DESC LIMIT 1 FOR SHARE`,
    [enseignantReference, matiereId, groupeId, anneeId]
  );
  return rows[0] || null;
}

module.exports = { valider, traiter, enVigueur };

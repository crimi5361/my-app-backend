// ============================================================================
//  Résolution des identifiants publics reçus de B vers les identifiants internes de A
//
//  Uniquement les tables dont A est propriétaire (matiere, groupe, anneeacademique, etudiant).
//  Aucune lecture de `professeur` ni de `enseignement` : l'enseignant n'existe dans A que par
//  sa référence publique de B.
// ============================================================================

async function unSeul(client, sql, valeur) {
  const { rows } = await client.query(sql, [valeur]);
  return rows[0] || null;
}

/** Module (matière de A) et la maquette qui le porte. */
const moduleA = (client, uuid) => unSeul(client, `
  SELECT ma.id, m.niveau_id, m.anneeacademique_id
    FROM matiere ma
    JOIN ue u ON u.id = ma.ue_id
    JOIN maquette m ON m.id = u.maquette_id
   WHERE ma.uuid_public::text = $1`, uuid);

/** Groupe et le niveau de sa classe. */
const groupe = (client, uuid) => unSeul(client, `
  SELECT g.id, c.niveau_id
    FROM groupe g
    LEFT JOIN classe c ON c.id = g.classe_id
   WHERE g.uuid_public::text = $1`, uuid);

const annee = (client, uuid) => unSeul(client,
  'SELECT id, annee FROM anneeacademique WHERE uuid_public::text = $1', uuid);

const etudiant = (client, uuid) => unSeul(client,
  'SELECT id, uuid_public::text AS uuid, matricule_iipea FROM etudiant WHERE uuid_public::text = $1', uuid);

/** L'étudiant a-t-il appartenu au groupe (historique daté de la migration 001) ? */
async function appartientAuGroupe(client, etudiantId, groupeId) {
  const { rowCount } = await client.query(
    'SELECT 1 FROM appartenance_groupe WHERE etudiant_id = $1 AND groupe_id = $2 LIMIT 1',
    [etudiantId, groupeId]
  );
  return rowCount > 0;
}

/**
 * Résout module, groupe et année ; renvoie { cible } ou { rejet } (code du contrat).
 * Le module doit appartenir à la maquette du niveau du groupe pour cette année.
 */
async function resoudreCible(client, { module_id, groupe_id, annee_id }, ligne) {
  const [m, g, a] = await Promise.all([
    moduleA(client, module_id), groupe(client, groupe_id), annee(client, annee_id),
  ]);
  if (!m) return { rejet: { ligne, code: 'MODULE_INCONNU', message: 'Module inconnu de MyIIPEA.' } };
  if (!g) return { rejet: { ligne, code: 'GROUPE_INCONNU', message: 'Groupe inconnu de MyIIPEA.' } };
  if (!a) return { rejet: { ligne, code: 'AUTRE', message: 'Année académique inconnue de MyIIPEA.' } };
  if (m.niveau_id !== g.niveau_id || m.anneeacademique_id !== a.id) {
    return { rejet: { ligne, code: 'AUTRE',
      message: "Le module n'appartient pas à la maquette du groupe pour cette année académique." } };
  }
  return { cible: { matiereId: m.id, groupeId: g.id, anneeId: a.id } };
}

module.exports = { module: moduleA, groupe, annee, etudiant, appartientAuGroupe, resoudreCible };

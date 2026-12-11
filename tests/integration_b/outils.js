// ============================================================================
//  Outils communs des tests d'intégration avec l'Application B
//
//  `remettreDonneesFictives` rend les tests rejouables sans recréer la base : elle remet dans
//  leur état initial les seules lignes DEMO que les tests modifient (groupe de chaque étudiant,
//  historique d'appartenance, groupe « SIC L2 PRO-A »). Elle refuse toute base dont le nom ne
//  désigne pas une base de tests locale.
// ============================================================================

const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');

const BASES_DE_TEST = /^(myiipea_local|myiipea_integration_b_tests)$/;

async function verifierBaseDeTest(pool) {
  const { rows } = await pool.query('SELECT current_database() AS base');
  if (!BASES_DE_TEST.test(rows[0].base) || !['localhost', '127.0.0.1'].includes(process.env.DB_HOST)) {
    throw new Error(`Base « ${rows[0].base} » : ce n'est pas une base de tests locale, arrêt.`);
  }
}

async function remettreDonneesFictives(pool) {
  await verifierBaseDeTest(pool);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`INSERT INTO groupe (id, nom, capacite_max, classe_id, est_primaire)
      VALUES (3, 'SIC L2 PRO-A', 40, 2, true) ON CONFLICT (id) DO NOTHING`);
    await client.query(`UPDATE etudiant e SET groupe_id = v.g
      FROM (VALUES ('DEMO-2026-0001', 1), ('DEMO-2026-0002', 1), ('DEMO-2026-0003', 2),
                   ('DEMO-2026-0004', 2), ('DEMO-2026-0005', 3)) AS v(m, g)
      WHERE e.matricule_iipea = v.m AND e.groupe_id IS DISTINCT FROM v.g`);
    await client.query(`DELETE FROM appartenance_groupe
      WHERE etudiant_id IN (SELECT id FROM etudiant WHERE matricule_iipea LIKE 'DEMO-%')`);
    await client.query(`INSERT INTO appartenance_groupe (etudiant_id, groupe_id, date_debut)
      SELECT id, groupe_id, date_inscription FROM etudiant
       WHERE matricule_iipea LIKE 'DEMO-%' AND groupe_id IS NOT NULL`);
    await client.query('COMMIT');
  } catch (erreur) {
    await client.query('ROLLBACK').catch(() => {});
    throw erreur;
  } finally {
    client.release();
  }
}

/** Paire de clés de test et fabrique de jetons machine de B. */
function identiteB() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jeton = (scope) => jwt.sign({ scope, jti: crypto.randomUUID() }, privateKey, {
    algorithm: 'RS256', expiresIn: '5m', issuer: 'iipea-application-b',
    audience: 'iipea-application-a-integration', keyid: 'b-test',
  });
  return { clePublique: publicKey.export({ type: 'spki', format: 'pem' }), jeton };
}

module.exports = { remettreDonneesFictives, verifierBaseDeTest, identiteB };

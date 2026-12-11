// ============================================================================
//  Tests : intégration effective des événements de B dans A (migration 002)
//    - affectation_publiee → integration_b_affectation (versions, retrait, rejets)
//    - notes_validees → integration_b_lot_notes / integration_b_note (versions, rejets ligne
//      par ligne, verrou de A, notes figées)
//    - idempotence, échec technique puis reprise sans doublon, accusé notifié
//    - aucune dépendance à `professeur` ni à `enseignement`
//  Base de TESTS locale (schéma + 001 + 002 + données fictives) ; voir outils.js.
// ============================================================================

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

process.env.DB_DATABASE = process.env.DB_DATABASE || 'myiipea_local';
process.env.DB_HOST = process.env.DB_HOST || 'localhost';
const { remettreDonneesFictives, identiteB } = require('./outils');

const identite = identiteB();
process.env.CLE_PUBLIQUE_APPLICATION_B = identite.clePublique;
delete process.env.CLES_PUBLIQUES_APPLICATION_B;

const express = require('express');
const pool = require('../../config/db.config');
const routeur = require('../../routes/integrationB.routes');
const evenements = require('../../services/integrationB/evenements');
const notes = require('../../services/integrationB/notes');

let serveur;
let base;
const ref = {};          // identifiants publics des données fictives
let comptesHistoriques;  // professeur / enseignement avant les tests

const ROUTES = {
  affectation_publiee: ['affectations-publiees', 'affectations:write'],
  notes_validees: ['notes-validees', 'notes:write'],
};

async function publier(corps, cle) {
  const [route, scope] = ROUTES[corps.type];
  const reponse = await fetch(`${base}/evenements/${route}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${identite.jeton(scope)}`, 'Content-Type': 'application/json',
      'Idempotency-Key': cle || `${corps.type}:${corps.donnees.affectation_reference || corps.donnees.lot.reference}:${corps.version}` },
    body: JSON.stringify(corps),
  });
  return { statut: reponse.status, corps: await reponse.json() };
}

const acteur = (nom) => ({ reference: crypto.randomUUID(), nom_affiche: nom });
const enveloppe = (type, version, donnees) => ({
  identifiant: crypto.randomUUID(), type, version, horodatage: new Date().toISOString(),
  auteur: acteur('Coordonnateur TEST'), validateur: acteur('Validateur TEST'),
  empreinte: '0'.repeat(64), donnees,
});

function affectation({ reference = crypto.randomUUID(), version = 1, enseignant, groupe = 'l1a',
  module = 'm1', semestre = 'S1', active = true } = {}) {
  return enveloppe('affectation_publiee', version, {
    affectation_reference: reference,
    enseignant: { reference: enseignant, nom_affiche: 'Enseignant TEST' },
    module_id: ref[module], groupe_id: ref[groupe], annee_id: ref.annee, semestre, active,
  });
}

function lot({ reference = crypto.randomUUID(), version = 1, enseignant, groupe = 'l1a', module = 'm1',
  bareme = 20, lignes, composante = 'note1' }) {
  return enveloppe('notes_validees', version, {
    lot: { reference, version, version_remplacee: version > 1 ? version - 1 : null },
    evaluation: { module_id: ref[module], groupe_id: ref[groupe], annee_id: ref.annee, semestre: 'S1',
      session_id: null, composante, bareme },
    enseignant_reference: enseignant,
    valide_le: new Date().toISOString(),
    lignes,
  });
}

const ligne = (cle, valeur, motif = null) => ({
  matricule_iipea: ref.etudiants[cle].matricule, etudiant_id: ref.etudiants[cle].uuid,
  valeur: motif ? null : valeur, motif_absence: motif,
});

async function comptes() {
  const { rows } = await pool.query(
    'SELECT (SELECT count(*) FROM professeur)::int AS professeur, (SELECT count(*) FROM enseignement)::int AS enseignement'
  );
  return rows[0];
}

async function officielles(reference) {
  const { rows } = await pool.query(
    `SELECT matricule_iipea, valeur::float, valeur_sur_20::float, motif_absence, lot_version
       FROM integration_b_notes_officielles WHERE lot_reference = $1 ORDER BY matricule_iipea`, [reference]
  );
  return rows;
}

before(async () => {
  await remettreDonneesFictives(pool);
  const app = express();
  app.use(express.json());
  app.use('/api/integration/v1', routeur);
  await new Promise((resolve) => { serveur = app.listen(0, resolve); });
  base = `http://127.0.0.1:${serveur.address().port}/api/integration/v1`;
  const un = async (sql) => (await pool.query(sql)).rows[0].u;
  ref.m1 = await un("SELECT uuid_public::text AS u FROM matiere WHERE code_ecue = 'ECUE-SIC-1011'");
  ref.m2 = await un("SELECT uuid_public::text AS u FROM matiere WHERE code_ecue = 'ECUE-SIC-1012'");
  ref.l1a = await un("SELECT uuid_public::text AS u FROM groupe WHERE nom = 'SIC L1-A'");
  ref.l1b = await un("SELECT uuid_public::text AS u FROM groupe WHERE nom = 'SIC L1-B'");
  ref.l2pro = await un("SELECT uuid_public::text AS u FROM groupe WHERE nom = 'SIC L2 PRO-A'");
  ref.annee = await un("SELECT uuid_public::text AS u FROM anneeacademique WHERE annee = '2026-2027'");
  const { rows } = await pool.query(
    "SELECT matricule_iipea AS matricule, uuid_public::text AS uuid FROM etudiant WHERE matricule_iipea LIKE 'DEMO-%'"
  );
  ref.etudiants = Object.fromEntries(rows.map((e) => [e.matricule.slice(-1), e]));  // '1' … '5'
  comptesHistoriques = await comptes();
});

after(async () => {
  serveur.close();
  await pool.end();
});

// --- Affectations ----------------------------------------------------------------------------

test('affectation publiée : intégrée, rejouée sans doublon, mise à jour puis retirée', async () => {
  const enseignant = crypto.randomUUID();
  const a1 = affectation({ enseignant });
  const reference = a1.donnees.affectation_reference;
  const premier = await publier(a1);
  assert.equal(premier.statut, 200, JSON.stringify(premier.corps));
  assert.equal(premier.corps.statut, 'integre');
  const rejeu = await publier(a1);
  assert.equal(rejeu.corps.id_reception, premier.corps.id_reception);
  const { rows: [ligneA] } = await pool.query(
    'SELECT version, active, semestre, enseignant_reference::text AS e FROM integration_b_affectation WHERE reference = $1', [reference]
  );
  assert.deepEqual(ligneA, { version: 1, active: true, semestre: 'S1', e: enseignant });

  const a2 = affectation({ reference, version: 2, enseignant, semestre: 'S2' });
  assert.equal((await publier(a2)).corps.statut, 'integre');
  const a3 = affectation({ reference, version: 3, enseignant, semestre: 'S2', active: false });
  assert.equal((await publier(a3)).corps.statut, 'integre');
  const { rows } = await pool.query(
    `SELECT a.version, a.active, count(v.*)::int AS versions FROM integration_b_affectation a
       JOIN integration_b_affectation_version v ON v.affectation_id = a.id WHERE a.reference = $1 GROUP BY a.id`, [reference]
  );
  assert.deepEqual(rows, [{ version: 3, active: false, versions: 3 }]);

  // Version plus ancienne, sous une autre clé : rejetée, rien n'est réécrit.
  const obsolete = await publier(affectation({ reference, version: 2, enseignant }), `cle-obsolete-${crypto.randomUUID()}`);
  assert.equal(obsolete.corps.statut, 'rejete');
  assert.equal(obsolete.corps.rejets[0].code, 'VERSION_OBSOLETE');
});

test('affectation : module, groupe inconnus ou hors maquette du groupe → rejet motivé', async () => {
  const enseignant = crypto.randomUUID();
  ref.inconnu = crypto.randomUUID();
  const r1 = await publier(affectation({ enseignant, module: 'inconnu' }));
  assert.deepEqual([r1.corps.statut, r1.corps.rejets[0].code], ['rejete', 'MODULE_INCONNU']);
  const r2 = await publier(affectation({ enseignant, groupe: 'inconnu' }));
  assert.equal(r2.corps.rejets[0].code, 'GROUPE_INCONNU');
  const r3 = await publier(affectation({ enseignant, groupe: 'l2pro' }));  // L2 PRO : autre maquette
  assert.equal(r3.corps.rejets[0].code, 'AUTRE');
  const { rows } = await pool.query('SELECT count(*)::int AS n FROM integration_b_affectation WHERE enseignant_reference = $1', [enseignant]);
  assert.equal(rows[0].n, 0);
});

test('corps hors contrat : 400, jamais enregistré', async () => {
  const corps = affectation({ enseignant: 'pas-un-uuid' });
  const cle = `cle-invalide-${crypto.randomUUID()}`;
  const r = await publier(corps, cle);
  assert.equal(r.statut, 400);
  assert.equal(r.corps.code, 'CORPS_INVALIDE');
  const { rows } = await pool.query('SELECT count(*)::int AS n FROM integration_b_evenement WHERE cle_idempotence = $1', [cle]);
  assert.equal(rows[0].n, 0);
});

// --- Notes validées --------------------------------------------------------------------------

test('notes sans affectation publiée : lot rejeté (AFFECTATION_INCONNUE)', async () => {
  const r = await publier(lot({ enseignant: crypto.randomUUID(), lignes: [ligne('1', 12)] }));
  assert.equal(r.corps.statut, 'rejete');
  assert.equal(r.corps.rejets[0].code, 'AFFECTATION_INCONNUE');
});

test('notes validées : intégrées sans professeur ; rejets ligne par ligne', async () => {
  const enseignant = crypto.randomUUID();
  assert.equal((await publier(affectation({ enseignant }))).corps.statut, 'integre');
  const autre = { matricule_iipea: 'DEMO-INCONNU', etudiant_id: crypto.randomUUID(), valeur: 10, motif_absence: null };
  const l1 = lot({ enseignant, bareme: 40,
    lignes: [ligne('1', 30), ligne('2', null, 'ABJ'), ligne('3', 12), autre] });
  const r = await publier(l1);
  assert.equal(r.statut, 200);
  assert.equal(r.corps.statut, 'rejete_partiellement');
  assert.deepEqual(r.corps.rejets.map((x) => x.code).sort(), ['ETUDIANT_HORS_GROUPE', 'MATRICULE_INCONNU']);
  assert.deepEqual(await officielles(l1.donnees.lot.reference), [
    { matricule_iipea: ref.etudiants['1'].matricule, valeur: 30, valeur_sur_20: 15, motif_absence: null, lot_version: 1 },
    { matricule_iipea: ref.etudiants['2'].matricule, valeur: null, valeur_sur_20: null, motif_absence: 'ABJ', lot_version: 1 },
  ]);
  const hors = await publier(lot({ enseignant, lignes: [ligne('1', 25)] }));  // barème 20
  assert.deepEqual([hors.corps.statut, hors.corps.rejets[0].code], ['rejete', 'VALEUR_HORS_BAREME']);
});

test('correction : nouvelle version officielle, l’ancienne conservée ; verrou de A respecté', async () => {
  const enseignant = crypto.randomUUID();
  await publier(affectation({ enseignant, module: 'm2' }));
  const reference = crypto.randomUUID();
  const v1 = lot({ reference, enseignant, module: 'm2', lignes: [ligne('1', 10), ligne('2', 11)] });
  assert.equal((await publier(v1)).corps.statut, 'integre');
  const v2 = lot({ reference, version: 2, enseignant, module: 'm2', lignes: [ligne('1', 14), ligne('2', 11)] });
  assert.equal((await publier(v2)).corps.statut, 'integre');
  const { rows: versions } = await pool.query(
    'SELECT version, statut FROM integration_b_lot_notes WHERE reference = $1 ORDER BY version', [reference]
  );
  assert.deepEqual(versions, [{ version: 1, statut: 'remplace' }, { version: 2, statut: 'officiel' }]);
  assert.deepEqual((await officielles(reference)).map((n) => [n.valeur, n.lot_version]), [[14, 2], [11, 2]]);

  // A verrouille la note de l'étudiant 1 (utilisée dans un PV) : la version 3 est refusée pour lui.
  const client = await pool.connect();
  const idEtudiant1 = (await client.query('SELECT id FROM etudiant WHERE uuid_public::text = $1', [ref.etudiants['1'].uuid])).rows[0].id;
  assert.equal(await notes.verrouiller(client, { lotReference: reference, etudiantIds: [idEtudiant1], motif: 'PV du jury S1' }), 1);
  client.release();
  const v3 = lot({ reference, version: 3, enseignant, module: 'm2', lignes: [ligne('1', 18), ligne('2', 13)] });
  const r3 = await publier(v3);
  assert.equal(r3.corps.statut, 'rejete_partiellement');
  assert.deepEqual(r3.corps.rejets.map((x) => [x.ligne, x.code]), [[ref.etudiants['1'].matricule, 'NOTE_VERROUILLEE']]);
  assert.deepEqual((await officielles(reference)).map((n) => [n.valeur, n.lot_version]), [[14, 2], [13, 3]]);

  // Une version plus ancienne que l'officielle est refusée ; l'historique complet reste.
  const ancienne = await publier(lot({ reference, version: 2, enseignant, module: 'm2', lignes: [ligne('1', 1)] }),
    `cle-ancienne-${crypto.randomUUID()}`);
  assert.equal(ancienne.corps.rejets[0].code, 'VERSION_OBSOLETE');
  const { rows: [{ n }] } = await pool.query(
    'SELECT count(*)::int AS n FROM integration_b_note n JOIN integration_b_lot_notes l ON l.id = n.lot_id WHERE l.reference = $1', [reference]
  );
  assert.equal(n, 6);  // 2 lignes × 3 versions, rien n'est écrasé
});

test('notes reçues figées en base : ni réécriture, ni suppression, verrou jamais levé', async () => {
  const { rows: [note] } = await pool.query('SELECT id FROM integration_b_note WHERE verrouillee_le IS NOT NULL LIMIT 1');
  await assert.rejects(pool.query('UPDATE integration_b_note SET valeur = 0 WHERE id = $1', [note.id]), /figée/);
  await assert.rejects(pool.query('UPDATE integration_b_note SET verrouillee_le = NULL WHERE id = $1', [note.id]), /verrou/);
  await assert.rejects(pool.query('DELETE FROM integration_b_note WHERE id = $1', [note.id]), /supprime/);
  await assert.rejects(pool.query("UPDATE integration_b_lot_notes SET bareme = 10 WHERE statut = 'officiel'"), /figé/);
});

// --- Erreurs, reprise, accusés ---------------------------------------------------------------

test('échec technique : 503 réessayable, événement conservé « recu », puis reprise sans doublon', async () => {
  const enseignant = crypto.randomUUID();
  const corps = affectation({ enseignant });
  const traitement = evenements.traitements.affectation_publiee;
  const original = traitement.traiter;
  traitement.traiter = async () => { throw new Error('panne simulée'); };
  let r;
  try {
    r = await publier(corps);
  } finally {
    traitement.traiter = original;
  }
  assert.equal(r.statut, 503);
  assert.equal(r.corps.reessayable, true);
  const cle = `affectation_publiee:${corps.donnees.affectation_reference}:1`;
  const { rows: [ev] } = await pool.query(
    'SELECT statut, nb_traitements, derniere_erreur FROM integration_b_evenement WHERE cle_idempotence = $1', [cle]
  );
  assert.deepEqual(ev, { statut: 'recu', nb_traitements: 1, derniere_erreur: 'panne simulée' });

  const nouvelEssai = await publier(corps);  // B renvoie la même clé
  assert.equal(nouvelEssai.corps.statut, 'integre');
  assert.equal((await publier(corps)).corps.statut, 'integre');
  const { rows } = await pool.query(
    'SELECT count(*)::int AS n FROM integration_b_affectation WHERE reference = $1', [corps.donnees.affectation_reference]
  );
  assert.equal(rows[0].n, 1);
});

test('reprise différée : l’événement resté « recu » est intégré et son accusé notifié à B', async () => {
  const enseignant = crypto.randomUUID();
  const corps = affectation({ enseignant });
  const cle = `affectation_publiee:${corps.donnees.affectation_reference}:1`;
  const { rows: [ev] } = await pool.query(
    `INSERT INTO integration_b_evenement (cle_idempotence, type, empreinte, corps)
     VALUES ($1, 'affectation_publiee', $2, $3) RETURNING id_reception::text`, [cle, 'f'.repeat(64), corps]
  );
  const bilan = await evenements.reprendre();
  assert.ok(bilan.integre >= 1, JSON.stringify(bilan));
  const { rows: [n] } = await pool.query(
    "SELECT type, statut, donnees FROM integration_b_notification WHERE cle_dedoublonnage = $1",
    [`accuse_traitement:${ev.id_reception}`]
  );
  assert.equal(n.type, 'accuse_traitement');
  assert.equal(n.statut, 'a_envoyer');
  assert.deepEqual([n.donnees.cle_idempotence, n.donnees.statut], [cle, 'integre']);
});

// --- Indépendance vis-à-vis de la table professeur ---------------------------------------------

test('aucune dépendance à `professeur` ni à `enseignement`', async () => {
  assert.deepEqual(await comptes(), comptesHistoriques);  // aucune ligne créée ni modifiée
  const dossier = path.join(__dirname, '..', '..', 'services', 'integrationB');
  for (const fichier of fs.readdirSync(dossier)) {
    const code = fs.readFileSync(path.join(dossier, fichier), 'utf8').replace(/^\s*(\/\/|\*|\/\*).*$/gm, '');
    assert.doesNotMatch(code, /\b(FROM|JOIN|INTO|UPDATE)\s+(public\.)?(professeur|enseignement)\b/i, fichier);
  }
});

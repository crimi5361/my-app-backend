// ============================================================================
//  Tests d'intégration : notes officielles de B dans les PV et bulletins de A, clôture du PV
//  et verrouillage (migrations 002 + 003), sur la base de TESTS locale.
//
//  Chaque exécution crée SES PROPRES données isolées (un groupe « PV-TEST-… » et quatre
//  étudiants « PVT-… » de la maquette DEMO) : une clôture étant irréversible par conception,
//  elle ne doit jamais toucher les étudiants DEMO partagés par les autres tests.
//  Parcours : événements B → A réels (routes d'intégration), PV et bulletins par les routes
//  réelles de A (JSON et HTML imprimable), clôture, puis tentatives de modification.
//  Aucun accès à `professeur` ; aucun DROP / TRUNCATE ; aucune suppression.
// ============================================================================

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');

process.env.DB_DATABASE = process.env.DB_DATABASE || 'myiipea_local';
process.env.DB_HOST = process.env.DB_HOST || 'localhost';
process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');   // secret de test, jamais affiché
const { verifierBaseDeTest, identiteB } = require('./outils');

const identite = identiteB();
process.env.CLE_PUBLIQUE_APPLICATION_B = identite.clePublique;
delete process.env.CLES_PUBLIQUES_APPLICATION_B;

const express = require('express');
const jwt = require('jsonwebtoken');
const pool = require('../../config/db.config');
const routeurIntegration = require('../../routes/integrationB.routes');
const routeurPV = require('../../routes/PV.routes');

const SUFFIXE = `${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}`.toUpperCase();
const ENSEIGNANT = crypto.randomUUID();
const ref = { etudiants: {} };
let serveur;
let base;
let comptesProfesseur;

const jetonA = (role, id = 990001) => jwt.sign({ id, role, code: 'TEST' }, process.env.JWT_SECRET, { expiresIn: '10m' });

async function http(methode, chemin, { role = 'scolarite', corps } = {}) {
  const reponse = await fetch(`${base}${chemin}`, {
    method: methode,
    headers: { Authorization: `Bearer ${jetonA(role)}`, 'Content-Type': 'application/json' },
    body: corps ? JSON.stringify(corps) : undefined,
  });
  const texte = await reponse.text();
  let json = null;
  try { json = JSON.parse(texte); } catch { /* HTML */ }
  return { statut: reponse.status, json, texte };
}

const acteur = (nom) => ({ reference: crypto.randomUUID(), nom_affiche: nom });
const enveloppe = (type, version, donnees) => ({
  identifiant: crypto.randomUUID(), type, version, horodatage: new Date().toISOString(),
  auteur: acteur('Coordonnateur TEST'), validateur: acteur('Autorité académique TEST'),
  empreinte: '0'.repeat(64), donnees,
});

async function publier(corps) {
  const [route, scope] = corps.type === 'affectation_publiee'
    ? ['affectations-publiees', 'affectations:write'] : ['notes-validees', 'notes:write'];
  const reponse = await fetch(`${base}/api/integration/v1/evenements/${route}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${identite.jeton(scope)}`, 'Content-Type': 'application/json',
      'Idempotency-Key': `${corps.type}:${corps.identifiant}` },
    body: JSON.stringify(corps),
  });
  return { statut: reponse.status, corps: await reponse.json() };
}

function lot({ reference = crypto.randomUUID(), version = 1, module = 'm1', composante, bareme = 20, lignes }) {
  return enveloppe('notes_validees', version, {
    lot: { reference, version, version_remplacee: version > 1 ? version - 1 : null },
    evaluation: { module_id: ref[module], groupe_id: ref.groupe, annee_id: ref.annee, semestre: 'S1',
      session_id: null, composante, bareme },
    enseignant_reference: ENSEIGNANT,
    valide_le: new Date().toISOString(),
    lignes,
  });
}
const ligne = (n, valeur, motif = null) => ({
  matricule_iipea: ref.etudiants[n].matricule, etudiant_id: ref.etudiants[n].uuid,
  valeur: motif ? null : valeur, motif_absence: motif,
});

const etudiantPV = (pv, n) => pv.etudiants.find((e) => e.matricule_iipea === ref.etudiants[n].matricule);
const matierePV = (e, code) => e.ues.flatMap((u) => u.matieres).find((m) => m.code_ecue === code);

async function compterProfesseur() {
  return (await pool.query('SELECT count(*)::int AS n FROM professeur')).rows[0].n;
}

before(async () => {
  await verifierBaseDeTest(pool);
  comptesProfesseur = await compterProfesseur();
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.resolve(__dirname, '../../Views'));
  app.use(express.json());
  app.use('/api/integration/v1', routeurIntegration);
  app.use('/api/PV', routeurPV);
  await new Promise((resolve) => { serveur = app.listen(0, resolve); });
  base = `http://127.0.0.1:${serveur.address().port}`;

  // Données isolées de cette exécution (base de tests uniquement).
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [g] } = await client.query(
      `INSERT INTO groupe (id, nom, capacite_max, classe_id, est_primaire)
       SELECT COALESCE(max(id), 0) + 1, $1, 40, 1, false FROM groupe
       RETURNING id, uuid_public::text AS uuid`, [`PV-TEST-${SUFFIXE}`]
    );
    ref.groupeId = g.id;
    ref.groupe = g.uuid;
    for (const n of [1, 2, 3, 4]) {
      const { rows: [e] } = await client.query(
        `INSERT INTO etudiant (id, matricule_iipea, nom, prenoms, groupe_id, niveau_id, id_filiere,
           annee_academique_id, standing, site_id, date_inscription)
         SELECT COALESCE(max(id), 0) + 1, $1, 'TEST PV', $2, $3, 1, 1, 1, 'Inscrit', 1, CURRENT_DATE FROM etudiant
         RETURNING id, matricule_iipea AS matricule, uuid_public::text AS uuid`,
        [`PVT-${SUFFIXE}-${n}`, `Étudiant ${n}`, g.id]
      );
      await client.query(
        `INSERT INTO appartenance_groupe (etudiant_id, groupe_id, date_debut)
         SELECT $1, $2, CURRENT_DATE WHERE NOT EXISTS
           (SELECT 1 FROM appartenance_groupe WHERE etudiant_id = $1 AND groupe_id = $2)`, [e.id, g.id]
      );
      ref.etudiants[n] = e;
    }
    await client.query('COMMIT');
  } catch (erreur) {
    await client.query('ROLLBACK').catch(() => {});
    throw erreur;
  } finally {
    client.release();
  }
  const un = async (sql) => (await pool.query(sql)).rows[0].u;
  ref.m1 = await un("SELECT uuid_public::text AS u FROM matiere WHERE code_ecue = 'ECUE-SIC-1011'");
  ref.m2 = await un("SELECT uuid_public::text AS u FROM matiere WHERE code_ecue = 'ECUE-SIC-1012'");
  ref.annee = await un("SELECT uuid_public::text AS u FROM anneeacademique WHERE annee = '2026-2027'");

  // Affectations publiées par B (enseignant de B, sans `professeur` de A).
  for (const module of ['m1', 'm2']) {
    const r = await publier(enveloppe('affectation_publiee', 1, {
      affectation_reference: crypto.randomUUID(),
      enseignant: { reference: ENSEIGNANT, nom_affiche: 'Enseignant TEST' },
      module_id: ref[module], groupe_id: ref.groupe, annee_id: ref.annee, semestre: 'S1', active: true,
    }));
    assert.equal(r.corps.statut, 'integre', JSON.stringify(r.corps));
  }
});

after(async () => {
  serveur.close();
  await pool.end();
});

const etat = {};

test('notes de B validées → intégrées, puis une correction validée (version 2)', async () => {
  // Étudiant 1 : notes B seulement, module 1 complet (/20) et module 2 partiel sur 10.
  // Étudiant 2 : une ligne refusée (hors barème) → aucune note officielle.
  // Étudiant 3 : partiel du module 1 = 6 puis corrigé à 11 (v2) ; module 2 absent justifié.
  // Étudiant 4 : aucune note.
  const r1 = await publier(lot({ composante: 'note1', lignes: [ligne(1, 12)] }));
  const r2 = await publier(lot({ composante: 'note2', lignes: [ligne(1, 14)] }));
  etat.lotPartiel = crypto.randomUUID();
  const r3 = await publier(lot({ reference: etat.lotPartiel, composante: 'partiel',
    lignes: [ligne(1, 15), ligne(2, 25), ligne(3, 6)] }));
  const r4 = await publier(lot({ module: 'm2', composante: 'partiel', bareme: 10,
    lignes: [ligne(1, 8), ligne(3, null, 'ABJ')] }));
  for (const r of [r1, r2, r4]) assert.equal(r.corps.statut, 'integre', JSON.stringify(r.corps));
  assert.equal(r3.corps.statut, 'rejete_partiellement');
  assert.deepEqual(r3.corps.rejets.map((x) => x.code), ['VALEUR_HORS_BAREME']);

  const correction = await publier(lot({ reference: etat.lotPartiel, version: 2, composante: 'partiel',
    lignes: [ligne(1, 15), ligne(3, 11)] }));
  assert.equal(correction.corps.statut, 'integre', JSON.stringify(correction.corps));

  // Historique de B conservé : v1 et v2 présentes, seule la v2 en vigueur pour l'étudiant 3.
  const { rows } = await pool.query(
    `SELECT l.version, n.valeur::float, n.officielle FROM integration_b_note n
       JOIN integration_b_lot_notes l ON l.id = n.lot_id
      WHERE l.reference = $1 AND n.etudiant_id = $2 ORDER BY l.version`, [etat.lotPartiel, ref.etudiants[3].id]
  );
  assert.deepEqual(rows, [{ version: 1, valeur: 6, officielle: false }, { version: 2, valeur: 11, officielle: true }]);
});

test('PV semestriel (JSON) : résultats chiffrés exacts, provenance B, refus et absence respectés', async () => {
  const { statut, json: pv } = await http('GET', `/api/PV/api/groupe/${ref.groupeId}/semestre/1`);
  assert.equal(statut, 200, JSON.stringify(pv));
  assert.equal(pv.type_traitement, 'universitaire');
  assert.equal(pv.cloture, null);
  etat.pvAvant = pv;

  // Étudiant 1 : M1 = 0,2×12 + 0,2×14 + 0,6×15 = 14,20 ; M2 = partiel seul 8/10 = 16/20 → 16,00.
  // UE (coef. 2 et 1) = (14,2×2 + 16×1) / 3 = 14,80 ; 3 crédits sur 3 → ADMIS.
  const e1 = etudiantPV(pv, 1);
  const e1m1 = matierePV(e1, 'ECUE-SIC-1011');
  const e1m2 = matierePV(e1, 'ECUE-SIC-1012');
  assert.deepEqual([e1m1.note1, e1m1.note2, e1m1.partiel, e1m1.moyenne], [12, 14, 15, 14.2]);
  assert.equal(e1m1.source_note, 'B');
  assert.deepEqual(e1m1.provenance_notes, { note1: 'B', note2: 'B', partiel: 'B' });
  assert.equal(e1m1.note_a_id, null);
  assert.deepEqual([e1m2.partiel, e1m2.moyenne], [16, 16]);
  assert.equal(e1m2.notes_b[0].valeur, 8);
  assert.equal(e1m2.notes_b[0].bareme, 10);
  assert.equal(e1.moyenne_generale, 14.8);
  assert.equal(e1.credits_valides, 3);
  assert.equal(e1.credits_total, 3);
  assert.equal(e1.decision, 'ADMIS');

  // Étudiant 2 : sa seule ligne a été refusée par A (hors barème) → aucune note officielle.
  const e2 = etudiantPV(pv, 2);
  assert.ok(e2.ues.flatMap((u) => u.matieres).every((m) => !m.a_note && m.source_note === null));
  assert.equal(e2.moyenne_generale, 0);

  // Étudiant 3 : correction v2 appliquée (11, pas 6) ; M2 absent justifié → non noté (jamais 0).
  // M1 = partiel seul (normalisé) = 11 ; UE = 11 (M2 exclue) ; 11 ≥ 10 → 3 crédits → ADMIS.
  const e3 = etudiantPV(pv, 3);
  const e3m1 = matierePV(e3, 'ECUE-SIC-1011');
  const e3m2 = matierePV(e3, 'ECUE-SIC-1012');
  assert.deepEqual([e3m1.partiel, e3m1.moyenne, e3m1.notes_b[0].lot_version], [11, 11, 2]);
  assert.equal(e3m2.a_note, false);
  assert.deepEqual(e3m2.motifs_absence, { partiel: 'ABJ' });
  assert.equal(e3.moyenne_generale, 11);
  assert.equal(e3.decision, 'ADMIS');

  // Étudiant 4 : aucune note.
  const e4 = etudiantPV(pv, 4);
  assert.ok(e4.ues.flatMap((u) => u.matieres).every((m) => !m.a_note));
  assert.equal(e4.moyenne_generale, 0);
  assert.equal(e4.credits_valides, 0);

  assert.deepEqual(pv.provenance_notes, { notes_a: 0, notes_b: 3, notes_mixtes: 0, absences_b: 1 });
});

test('documents imprimables (HTML) : PV, bulletin individuel et bulletins multiples marquent la provenance', async () => {
  const pvHtml = await http('GET', `/api/PV/vue/groupe/${ref.groupeId}/semestre/1`);
  assert.equal(pvHtml.statut, 200, pvHtml.texte.slice(0, 300));
  assert.match(pvHtml.texte, /class="provenance-b"/);
  assert.match(pvHtml.texte, /note officielle validée dans l'ERP IIPEA/);
  assert.match(pvHtml.texte, /Exam : ABJ/);
  assert.match(pvHtml.texte, /14\.80/, 'moyenne de l’UE de l’étudiant 1');

  const bulletin = await http('GET', `/api/PV/vue/etudiant/${ref.etudiants[1].matricule}/bulletin`);
  assert.equal(bulletin.statut, 200, bulletin.texte.slice(0, 300));
  assert.match(bulletin.texte, /Théories de la communication<sup class="provenance-b"[^>]*>B<\/sup>/);
  assert.match(bulletin.texte, /14\.20/);
  assert.match(bulletin.texte, /14\.80\/20/, 'moyenne du semestre 1 sur le bulletin');

  const bulletin3 = await http('GET', `/api/PV/vue/etudiant/${ref.etudiants[3].matricule}/bulletin`);
  assert.equal(bulletin3.statut, 200);
  assert.match(bulletin3.texte, /Non noté\(s\) : Expression écrite \(Exam : ABJ\)/);

  const multiples = await http('GET', `/api/PV/vue/groupe/${ref.groupeId}/bulletins/semestre/1`);
  assert.equal(multiples.statut, 200, multiples.texte.slice(0, 300));
  assert.match(multiples.texte, /provenance-b/);

  // Un document sans aucune note de B ne contient aucune trace du marquage (rendu historique).
  const bulletin4 = await http('GET', `/api/PV/vue/etudiant/${ref.etudiants[4].matricule}/bulletin`);
  assert.equal(bulletin4.statut, 200);
  assert.doesNotMatch(bulletin4.texte, /class="provenance-b"|legende-provenance">/);
});

test('clôture : contrôles d’accès et de motif, puis verrouillage des notes utilisées', async () => {
  const chemin = `/api/PV/api/groupe/${ref.groupeId}/semestre/1/cloturer`;
  assert.equal((await http('POST', chemin, { role: 'caissier', corps: { motif: 'x' } })).statut, 403);
  const sansMotif = await http('POST', chemin, { corps: { motif: '   ' } });
  assert.equal(sansMotif.statut, 400);
  assert.equal(sansMotif.json.code, 'MOTIF');

  const r = await http('POST', chemin, { corps: { motif: `Délibération TEST ${SUFFIXE}` } });
  assert.equal(r.statut, 201, JSON.stringify(r.json));
  // Notes de B utilisées : étudiant 1 (3 + 1) et étudiant 3 (partiel v2 + ABJ) = 6 ; aucune de A.
  assert.deepEqual(r.json.notes_verrouillees, { a: 0, b: 6, b_nouvellement_verrouillees: 6 });
  assert.equal(r.json.perimetre, 4);   // (étudiant 1, M1/M2) et (étudiant 3, M1/M2)
  etat.cloture = r.json.cloture;

  const { rows } = await pool.query(
    `SELECT n.etudiant_id, count(*)::int AS verrouillees FROM integration_b_note n
       WHERE n.etudiant_id = ANY($1::int[]) AND n.officielle AND n.verrouillee_le IS NOT NULL
       GROUP BY n.etudiant_id ORDER BY n.etudiant_id`, [[1, 2, 3, 4].map((n) => ref.etudiants[n].id)]
  );
  assert.deepEqual(rows, [{ etudiant_id: ref.etudiants[1].id, verrouillees: 4 },
    { etudiant_id: ref.etudiants[3].id, verrouillees: 2 }]);

  // Instantané intègre : sha256 du texte stocké = empreinte ; chiffres identiques au PV consulté.
  const { rows: [c] } = await pool.query(
    `SELECT encode(sha256(convert_to(resultat::text, 'UTF8')), 'hex') = empreinte AS intacte,
            (resultat->'etudiants') AS etudiants, cloture_par_role, motif
       FROM pv_cloture WHERE id = $1`, [etat.cloture.id]
  );
  assert.equal(c.intacte, true);
  assert.equal(c.cloture_par_role, 'scolarite');
  const moyennes = (liste) => liste.map((e) => [e.matricule_iipea, e.moyenne_generale, e.decision]).sort();
  assert.deepEqual(moyennes(c.etudiants), moyennes(etat.pvAvant.etudiants));

  const deja = await http('POST', chemin, { corps: { motif: 'seconde tentative' } });
  assert.equal(deja.statut, 409);
  assert.equal(deja.json.code, 'PV_DEJA_CLOTURE');
});

test('après clôture : toute correction de B sur une note verrouillée est refusée, le PV ne bouge pas', async () => {
  // Correction v3 du même lot (étudiant 3) : refusée, la v2 reste en vigueur.
  const v3 = await publier(lot({ reference: etat.lotPartiel, version: 3, composante: 'partiel', lignes: [ligne(3, 19)] }));
  assert.equal(v3.corps.statut, 'rejete', JSON.stringify(v3.corps));
  assert.deepEqual(v3.corps.rejets.map((x) => x.code), ['NOTE_VERROUILLEE']);

  // Nouveau lot (autre référence) sur un périmètre clôturé (étudiant 1, M1) : refusé aussi.
  const autre = await publier(lot({ composante: 'note1', lignes: [ligne(1, 2), ligne(2, 13)] }));
  assert.equal(autre.corps.statut, 'rejete_partiellement', JSON.stringify(autre.corps));
  assert.deepEqual(autre.corps.rejets.map((x) => [x.ligne, x.code]), [[ref.etudiants[1].matricule, 'NOTE_VERROUILLEE']]);

  // Le PV clôturé reste celui de la délibération pour les étudiants verrouillés.
  const { json: pv } = await http('GET', `/api/PV/api/groupe/${ref.groupeId}/semestre/1`);
  assert.equal(pv.cloture.id, String(etat.cloture.id));
  assert.equal(etudiantPV(pv, 1).moyenne_generale, 14.8);
  assert.equal(matierePV(etudiantPV(pv, 3), 'ECUE-SIC-1011').partiel, 11);
  // Étudiant 2 n'avait aucune note à la clôture : sa note arrivée ensuite est acceptée (hors périmètre).
  assert.equal(matierePV(etudiantPV(pv, 2), 'ECUE-SIC-1011').note1, 13);
});

test('après clôture : la base refuse les modifications directes (SQL), même hors application', async () => {
  const idNote = (await pool.query(
    'SELECT id FROM integration_b_note WHERE etudiant_id = $1 AND officielle AND verrouillee_le IS NOT NULL LIMIT 1',
    [ref.etudiants[1].id]
  )).rows[0].id;
  await assert.rejects(pool.query('UPDATE integration_b_note SET verrouillee_le = NULL WHERE id = $1', [idNote]),
    /verrouillée par A/);
  await assert.rejects(pool.query('UPDATE integration_b_note SET officielle = false WHERE id = $1', [idNote]),
    /verrouillée par A/);
  await assert.rejects(pool.query(`UPDATE pv_cloture SET motif = 'modifié' WHERE id = $1`, [etat.cloture.id]), /PV_CLOTURE/);
  await assert.rejects(pool.query('DELETE FROM pv_cloture_perimetre WHERE pv_cloture_id = $1', [etat.cloture.id]), /PV_CLOTURE/);
  await assert.rejects(pool.query('DELETE FROM pv_cloture_note WHERE pv_cloture_id = $1', [etat.cloture.id]), /PV_CLOTURE/);
});

test('note historique de A verrouillée : modification et suppression refusées en base, champs annexes permis', async () => {
  // Ligne `note` de test sans enseignement (la base de tests n'a aucun professeur, donc aucun
  // enseignement ne peut être créé sans toucher à `professeur`) : elle n'apparaît dans aucun PV ;
  // seul le déclencheur de verrou est éprouvé ici, rattaché à la clôture de ce test.
  const { rows: [n] } = await pool.query(
    `INSERT INTO note (note1, note2, partiel, moyenne, etudiant_id, coefficient, statut, fichier_source)
     VALUES (10, 12, 14, 12.8, $1, 1, 'active', $2) RETURNING id`, [ref.etudiants[4].id, `TEST-PV-${SUFFIXE}`]
  );
  await pool.query(`INSERT INTO pv_cloture_note (source, note_id, pv_cloture_id) VALUES ('A', $1, $2)`,
    [n.id, etat.cloture.id]);
  await assert.rejects(pool.query('UPDATE note SET partiel = 20 WHERE id = $1', [n.id]), /NOTE_VERROUILLEE/);
  await assert.rejects(pool.query('UPDATE note SET moyenne = 15 WHERE id = $1', [n.id]), /NOTE_VERROUILLEE/);
  await assert.rejects(pool.query('DELETE FROM note WHERE id = $1', [n.id]), /NOTE_VERROUILLEE/);
  const permis = await pool.query(`UPDATE note SET fichier_source = $2 WHERE id = $1`, [n.id, `TEST-PV-${SUFFIXE}-bis`]);
  assert.equal(permis.rowCount, 1);
  const { rows: [apres] } = await pool.query('SELECT note1, note2, partiel, moyenne::float FROM note WHERE id = $1', [n.id]);
  assert.deepEqual(apres, { note1: 10, note2: 12, partiel: 14, moyenne: 12.8 });
});

test('aucune dépendance à la table professeur (inchangée)', async () => {
  assert.equal(await compterProfesseur(), comptesProfesseur);
});

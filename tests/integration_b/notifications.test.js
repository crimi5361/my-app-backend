// ============================================================================
//  Tests : notifications signées A → B (migration 002, services/integrationB/notifications.js)
//    - détecteur : reference_modifiee (modification, désactivation) et appartenance_modifiee
//    - dédoublonnage : un second passage ne remet rien en file
//    - envoi signé HMAC (vérifié indépendamment, comme B), accusé de B enregistré (migration 005),
//      reprise sur erreur, abandon sur refus
//  Un faux serveur B local reçoit les notifications. Base de TESTS locale (voir outils.js).
// ============================================================================

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');

process.env.DB_DATABASE = process.env.DB_DATABASE || 'myiipea_local';
process.env.DB_HOST = process.env.DB_HOST || 'localhost';
const SECRET = crypto.randomBytes(32).toString('hex');
process.env.SECRET_NOTIFICATIONS_APPLICATION_B = SECRET;

const { remettreDonneesFictives, verifierBaseDeTest } = require('./outils');
const pool = require('../../config/db.config');
const notifications = require('../../services/integrationB/notifications');

let fauxB;
const recues = [];
let reponseB = 200;

/** Vérification indépendante de la signature, comme B (`verifier_signature`). */
function signatureValide(entete, corpsBrut) {
  const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(entete || '');
  if (!m) return false;
  if (Math.abs(Date.now() / 1000 - Number(m[1])) > 300) return false;
  const attendu = crypto.createHmac('sha256', SECRET).update(`${m[1]}.${corpsBrut}`).digest('hex');
  return crypto.timingSafeEqual(Buffer.from(attendu), Buffer.from(m[2]));
}

async function enFile(type) {
  const { rows } = await pool.query(
    "SELECT type, donnees, statut, tentatives FROM integration_b_notification WHERE type = $1 AND statut = 'a_envoyer' ORDER BY id",
    [type]
  );
  return rows;
}

before(async () => {
  await verifierBaseDeTest(pool);
  await remettreDonneesFictives(pool);
  // Base de tests : on repart d'une file et de curseurs vides.
  await pool.query('DELETE FROM integration_b_notification');
  await pool.query('DELETE FROM integration_b_curseur');
  fauxB = http.createServer((req, res) => {
    let corps = '';
    req.on('data', (morceau) => { corps += morceau; });
    req.on('end', () => {
      const json = JSON.parse(corps);
      recues.push({ signatureValide: signatureValide(req.headers['x-iipea-signature'], corps), corps: json });
      // Comme B (apps/integration/views.py::notifications_a) : 200 { id_evenement, statut }.
      res.writeHead(reponseB, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id_evenement: json.id_evenement, statut: 'recue' }));
    });
  });
  await new Promise((resolve) => { fauxB.listen(0, resolve); });
  process.env.URL_NOTIFICATIONS_APPLICATION_B = `http://127.0.0.1:${fauxB.address().port}/integration/a/notifications/`;
});

after(async () => {
  fauxB.close();
  await pool.end();
});

test('premier passage : curseurs posés, rien n’est renvoyé à B (il vient de tout relire)', async () => {
  const bilan = await notifications.detecter();
  assert.ok(Object.values(bilan).every((n) => n === 0), JSON.stringify(bilan));
  const { rows } = await pool.query('SELECT count(*)::int AS n FROM integration_b_curseur');
  assert.equal(rows[0].n, notifications.RESSOURCES_SURVEILLEES.length + 2);
});

test('modification, désactivation et changement de groupe : notifications en file, sans doublon', async () => {
  await pool.query("UPDATE groupe SET capacite_max = capacite_max + 1 WHERE nom = 'SIC L1-A'");
  const { rows: [temporaire] } = await pool.query(
    "INSERT INTO groupe (id, nom, capacite_max, classe_id, est_primaire) SELECT max(id) + 1, 'TEMP notification', 10, 1, false FROM groupe RETURNING id, uuid_public::text AS uuid"
  );
  await pool.query('DELETE FROM groupe WHERE id = $1', [temporaire.id]);
  await pool.query("UPDATE etudiant SET groupe_id = 2 WHERE matricule_iipea = 'DEMO-2026-0002'");

  const bilan = await notifications.detecter();
  assert.ok(bilan.groupe >= 1 && bilan.suppression === 1 && bilan.appartenance === 1, JSON.stringify(bilan));
  const { rows: [l1a] } = await pool.query("SELECT uuid_public::text AS u FROM groupe WHERE nom = 'SIC L1-A'");
  const { rows: [l1b] } = await pool.query("SELECT uuid_public::text AS u FROM groupe WHERE nom = 'SIC L1-B'");
  const references = (await enFile('reference_modifiee')).map((n) => n.donnees);
  assert.ok(references.some((d) => d.ressource === 'groupe' && d.id === l1a.u && d.operation === 'modifiee'));
  assert.ok(references.some((d) => d.ressource === 'groupe' && d.id === temporaire.uuid && d.operation === 'desactivee'));
  assert.ok(references.some((d) => d.ressource === 'etudiant'));
  const [appartenance] = (await enFile('appartenance_modifiee')).map((n) => n.donnees);
  assert.equal(appartenance.matricule_iipea, 'DEMO-2026-0002');
  assert.equal(appartenance.ancien_groupe_id, l1a.u);
  assert.equal(appartenance.nouveau_groupe_id, l1b.u);
  assert.match(appartenance.date_effet, /^\d{4}-\d{2}-\d{2}$/);

  const avant = (await pool.query('SELECT count(*)::int AS n FROM integration_b_notification')).rows[0].n;
  await notifications.detecter();
  const apres = (await pool.query('SELECT count(*)::int AS n FROM integration_b_notification')).rows[0].n;
  assert.equal(apres, avant);  // rien de nouveau : aucun doublon
});

test('envoi : signature HMAC valide, enveloppe du contrat, statut « envoyee »', async () => {
  const bilan = await notifications.envoyerEnAttente();
  assert.ok(bilan.envoyees >= 4 && bilan.reportees === 0, JSON.stringify(bilan));
  assert.ok(recues.length >= 4);
  for (const r of recues) {
    assert.equal(r.signatureValide, true);
    assert.deepEqual(Object.keys(r.corps).sort(), ['donnees', 'emis_le', 'id_evenement', 'type']);
  }
  assert.equal(new Set(recues.map((r) => r.corps.id_evenement)).size, recues.length);
  assert.equal((await enFile('reference_modifiee')).length, 0);
  const { rows: accuses } = await pool.query(
    "SELECT DISTINCT destination, accuse_statut, accuse_le IS NOT NULL AS date FROM integration_b_notification WHERE statut = 'envoyee'");
  assert.deepEqual(accuses, [{ destination: 'iipea-application-b', accuse_statut: 'recue', date: true }]);
  assert.equal((await notifications.envoyerEnAttente()).envoyees, 0);  // rien de dû : pas de renvoi
});

test('B indisponible : nouvel essai différé ; refus définitif : abandon tracé', async () => {
  const client = await pool.connect();
  await notifications.enfiler(client, 'reference_modifiee', { ressource: 'groupe', id: crypto.randomUUID(), operation: 'modifiee' }, `test:${crypto.randomUUID()}`);
  client.release();
  reponseB = 503;
  assert.equal((await notifications.envoyerEnAttente()).reportees, 1);
  const { rows: [reportee] } = await pool.query(
    "SELECT id, tentatives, dernier_code_http, statut, prochain_essai_le > now() + interval '50 seconds' AS differe FROM integration_b_notification WHERE statut = 'a_envoyer'"
  );
  assert.deepEqual([reportee.tentatives, reportee.dernier_code_http, reportee.differe], [1, 503, true]);
  assert.equal((await notifications.envoyerEnAttente()).reportees, 0);  // pas encore dû

  await pool.query('UPDATE integration_b_notification SET prochain_essai_le = now() WHERE id = $1', [reportee.id]);
  reponseB = 400;
  assert.equal((await notifications.envoyerEnAttente()).abandonnees, 1);
  const { rows: [abandon] } = await pool.query('SELECT statut, tentatives FROM integration_b_notification WHERE id = $1', [reportee.id]);
  assert.deepEqual(abandon, { statut: 'abandonnee', tentatives: 2 });
  reponseB = 200;
});

test('sans configuration : rien n’est envoyé, la file est conservée', async () => {
  const url = process.env.URL_NOTIFICATIONS_APPLICATION_B;
  delete process.env.URL_NOTIFICATIONS_APPLICATION_B;
  try {
    const bilan = await notifications.envoyerEnAttente();
    assert.equal(bilan.envoyees, 0);
    assert.match(bilan.erreur, /URL_NOTIFICATIONS_APPLICATION_B/);
  } finally {
    process.env.URL_NOTIFICATIONS_APPLICATION_B = url;
  }
});

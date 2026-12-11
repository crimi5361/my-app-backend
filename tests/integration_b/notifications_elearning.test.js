// ============================================================================
//  Tests : notifications A → e-learning et accusés de réception (migration 005)
//    - rien n'est mis en file pour l'e-learning tant que son URL n'est pas configurée ;
//    - changement de groupe : `etudiant.groupe_modifie` { etudiant_id, groupe_id }, sans doublon,
//      en plus de `appartenance_modifiee` pour B ;
//    - format de l'étape 4 : X-IIPEA-Client, X-IIPEA-Horodatage, X-IIPEA-Signature sha256=…
//      (vérifiée indépendamment, comme le ferait l'e-learning), corps { id, type, donnees } ;
//    - accusés : 202 → recue, 200 (même id) → deja_recue ; 401 → nouvel essai ; 422 → abandon ;
//      relance manuelle d'une notification abandonnée ;
//    - B non configuré ne bloque pas l'e-learning (et ses lignes restent intactes) ;
//    - https obligatoire en production ; le secret n'apparaît jamais dans le journal.
//  Un faux serveur e-learning local reçoit les notifications. Base de TESTS locale (outils.js).
// ============================================================================

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');

process.env.DB_DATABASE = process.env.DB_DATABASE || 'myiipea_local';
process.env.DB_HOST = process.env.DB_HOST || 'localhost';
const SECRET = crypto.randomBytes(32).toString('hex');
delete process.env.URL_NOTIFICATIONS_APPLICATION_B;
delete process.env.SECRET_NOTIFICATIONS_APPLICATION_B;
delete process.env.URL_NOTIFICATIONS_ELEARNING;
delete process.env.SECRET_NOTIFICATIONS_ELEARNING;

const { remettreDonneesFictives, verifierBaseDeTest } = require('./outils');
const pool = require('../../config/db.config');
const notifications = require('../../services/integrationB/notifications');

let fauxElearning;
let urlElearning;
const recues = [];
const dejaRecus = new Set();
let reponseForcee = null;

/** Vérification indépendante, comme l'e-learning : horodatage ± 5 min, HMAC de "<t>.<corps brut>". */
function signatureValide(entetes, corpsBrut) {
  const t = entetes['x-iipea-horodatage'];
  const m = /^sha256=([0-9a-f]{64})$/.exec(entetes['x-iipea-signature'] || '');
  if (!m || !/^\d+$/.test(t || '') || Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
  const attendu = crypto.createHmac('sha256', SECRET).update(`${t}.${corpsBrut}`).digest('hex');
  return crypto.timingSafeEqual(Buffer.from(attendu), Buffer.from(m[1]));
}

const journal = { lignes: [], log(l) { this.lignes.push(l); }, warn(l) { this.lignes.push(l); } };
const envoyer = () => notifications.envoyerEnAttente({ journal });

async function lignes(destination) {
  const { rows } = await pool.query(
    `SELECT id, id_evenement::text AS id_evenement, type, donnees, statut, tentatives, dernier_code_http,
            accuse_statut, accuse_le, relancee_le, prochain_essai_le
       FROM integration_b_notification WHERE destination = $1 ORDER BY id`, [destination]);
  return rows;
}

async function changerGroupe(matricule, groupeId) {
  await pool.query('UPDATE etudiant SET groupe_id = $2 WHERE matricule_iipea = $1', [matricule, groupeId]);
}

before(async () => {
  await verifierBaseDeTest(pool);
  await remettreDonneesFictives(pool);
  await pool.query('DELETE FROM integration_b_notification');
  await pool.query('DELETE FROM integration_b_curseur');
  fauxElearning = http.createServer((req, res) => {
    let corps = '';
    req.on('data', (morceau) => { corps += morceau; });
    req.on('end', () => {
      const json = JSON.parse(corps);
      recues.push({ entetes: req.headers, signatureValide: signatureValide(req.headers, corps), corps: json, chemin: req.url });
      let statut = dejaRecus.has(json.id) ? 200 : 202;
      if (reponseForcee) statut = reponseForcee;
      if (statut === 202) dejaRecus.add(json.id);
      res.writeHead(statut, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(statut < 300 ? { id: json.id, statut: statut === 202 ? 'recu' : 'deja_recu' } : { erreur: statut }));
    });
  });
  await new Promise((resolve) => { fauxElearning.listen(0, resolve); });
  urlElearning = `http://127.0.0.1:${fauxElearning.address().port}/api/integration/v1/evenements`;
  await notifications.detecter();  // premier passage : curseurs posés
});

after(async () => {
  fauxElearning.close();
  await remettreDonneesFictives(pool);
  await pool.end();
});

test('e-learning non configuré : rien n’est mis en file pour lui, B est alimenté comme avant', async () => {
  await changerGroupe('DEMO-2026-0003', 1);
  const bilan = await notifications.detecter();
  assert.equal(bilan.appartenance, 1);
  assert.equal(bilan.elearning_groupe, 0);
  assert.equal((await lignes('iipea-elearning')).length, 0);
});

test('e-learning configuré : etudiant.groupe_modifie { etudiant_id, groupe_id }, sans doublon', async () => {
  process.env.URL_NOTIFICATIONS_ELEARNING = urlElearning;
  process.env.SECRET_NOTIFICATIONS_ELEARNING = SECRET;
  await changerGroupe('DEMO-2026-0004', 1);
  const bilan = await notifications.detecter();
  assert.equal(bilan.appartenance, 1);
  assert.equal(bilan.elearning_groupe, 1);
  const [n] = await lignes('iipea-elearning');
  const { rows: [attendu] } = await pool.query(`SELECT e.uuid_public::text AS etudiant, g.uuid_public::text AS groupe
    FROM etudiant e JOIN groupe g ON g.id = e.groupe_id WHERE e.matricule_iipea = 'DEMO-2026-0004'`);
  assert.equal(n.type, 'etudiant.groupe_modifie');
  assert.deepEqual(n.donnees, { etudiant_id: attendu.etudiant, groupe_id: attendu.groupe });
  const second = await notifications.detecter();
  assert.equal(second.elearning_groupe, 0);
  assert.equal((await lignes('iipea-elearning')).length, 1);
});

test('envoi : format et signature de l’étape 4, accusé 202 → recue ; B non configuré reste en file intact', async () => {
  const avantB = await lignes('iipea-application-b');
  const bilan = await envoyer();
  assert.match(bilan.erreur, /URL_NOTIFICATIONS_APPLICATION_B/);
  assert.deepEqual(bilan.par_destination, { 'iipea-elearning': { envoyees: 1, reportees: 0, abandonnees: 0 } });
  assert.equal(recues.length, 1);
  const [r] = recues;
  assert.equal(r.signatureValide, true);
  assert.equal(r.chemin, '/api/integration/v1/evenements');
  assert.equal(r.entetes['x-iipea-client'], 'iipea-application-a');
  assert.match(r.entetes['content-type'], /^application\/json/);
  assert.deepEqual(Object.keys(r.corps).sort(), ['donnees', 'id', 'type']);
  const [n] = await lignes('iipea-elearning');
  assert.equal(r.corps.id, n.id_evenement);
  assert.deepEqual([n.statut, n.dernier_code_http, n.accuse_statut, Boolean(n.accuse_le)], ['envoyee', 202, 'recue', true]);
  // Les lignes de B n'ont pas été réservées : prochain essai inchangé, toujours à envoyer.
  assert.deepEqual(await lignes('iipea-application-b'), avantB);
});

test('rejeu du même id : 200 → deja_recue (le destinataire ignore le doublon)', async () => {
  const [n] = await lignes('iipea-elearning');
  await pool.query("UPDATE integration_b_notification SET statut = 'a_envoyer', envoyee_le = NULL, prochain_essai_le = now() WHERE id = $1", [n.id]);
  assert.equal((await envoyer()).envoyees, 1);
  const [apres] = await lignes('iipea-elearning');
  assert.deepEqual([apres.statut, apres.dernier_code_http, apres.accuse_statut], ['envoyee', 200, 'deja_recue']);
  assert.equal(recues[recues.length - 1].corps.id, n.id_evenement);
});

test('401 (signature refusée) : nouvel essai différé ; 422 : abandon ; relance manuelle puis accusé', async () => {
  await changerGroupe('DEMO-2026-0004', 2);
  await notifications.detecter();
  const nouvelle = (await lignes('iipea-elearning')).find((l) => l.statut === 'a_envoyer');
  assert.ok(nouvelle);

  reponseForcee = 401;
  assert.equal((await envoyer()).reportees, 1);
  let l = (await lignes('iipea-elearning')).find((x) => x.id === nouvelle.id);
  assert.deepEqual([l.statut, l.tentatives, l.dernier_code_http, l.accuse_statut], ['a_envoyer', 1, 401, null]);
  assert.ok(new Date(l.prochain_essai_le) > new Date(Date.now() + 50 * 1000));

  await pool.query('UPDATE integration_b_notification SET prochain_essai_le = now() WHERE id = $1', [nouvelle.id]);
  reponseForcee = 422;
  assert.equal((await envoyer()).abandonnees, 1);
  l = (await lignes('iipea-elearning')).find((x) => x.id === nouvelle.id);
  assert.deepEqual([l.statut, l.tentatives], ['abandonnee', 2]);

  await assert.rejects(() => notifications.relancer(), /préciser/);
  assert.equal(await notifications.relancer({ idEvenement: nouvelle.id_evenement }), 1);
  l = (await lignes('iipea-elearning')).find((x) => x.id === nouvelle.id);
  assert.deepEqual([l.statut, l.tentatives, Boolean(l.relancee_le)], ['a_envoyer', 0, true]);

  reponseForcee = null;
  assert.equal((await envoyer()).envoyees, 1);
  l = (await lignes('iipea-elearning')).find((x) => x.id === nouvelle.id);
  assert.deepEqual([l.statut, l.accuse_statut], ['envoyee', 'recue']);
  assert.equal(await notifications.relancer({ toutes: true, destination: 'iipea-elearning' }), 0);  // plus rien d'abandonné
});

test('production : URL non https refusée, rien n’est envoyé', async () => {
  await changerGroupe('DEMO-2026-0004', 1);
  await notifications.detecter();
  const avant = recues.length;
  process.env.NODE_ENV = 'production';
  try {
    const bilan = await envoyer();
    assert.match(bilan.erreur, /URL_NOTIFICATIONS_ELEARNING doit être en https/);
    assert.equal(bilan.envoyees, 0);
    assert.equal(recues.length, avant);
  } finally {
    delete process.env.NODE_ENV;
  }
  assert.equal((await envoyer()).envoyees, 1);
});

test('le secret n’apparaît ni dans le journal ni dans la file', async () => {
  assert.ok(journal.lignes.length > 0);
  assert.ok(journal.lignes.every((l) => !l.includes(SECRET)));
  const { rows: [{ n }] } = await pool.query(
    'SELECT count(*)::int AS n FROM integration_b_notification WHERE strpos(row_to_json(integration_b_notification)::text, $1) > 0', [SECRET]);
  assert.equal(n, 0);
});

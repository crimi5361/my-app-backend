// ============================================================================
//  Tests : notifications A → e-learning, cas limites (contrat-api-elearning.yaml v1.0.0)
//    - signature calculée AU MOMENT de chaque envoi (un nouvel essai tardif reste dans la
//      tolérance de 5 minutes de l'e-learning) ;
//    - retrait d'un groupe (groupe_id null) puis réaffectation ;
//    - étudiant sans matricule IIPEA : aucune notification ;
//    - destinataire injoignable, redirection (jamais suivie), délai dépassé : nouvel essai ;
//    - accusé de réception conservé, journal sans secret ni donnée personnelle.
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

const { remettreDonneesFictives, verifierBaseDeTest } = require('./outils');
const pool = require('../../config/db.config');
const notifications = require('../../services/integrationB/notifications');

let serveur;
let racine;
const recues = [];
let piegeAppele = false;
let d6 = null;  // étudiant fictif sans matricule : état initial, restauré par identifiant exact

/**
 * Vérification indépendante, comme l'e-learning (contrat-api-elearning.yaml, POST /evenements) :
 * `X-IIPEA-Signature: t=<secondes Unix>,v1=<hexa>`, HMAC-SHA256 de "<t>.<corps brut>".
 */
function signatureValide(entetes, corpsBrut) {
  const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(entetes['x-iipea-signature'] || '');
  if (!m) return false;
  const attendu = crypto.createHmac('sha256', SECRET).update(`${m[1]}.${corpsBrut}`).digest('hex');
  return crypto.timingSafeEqual(Buffer.from(attendu), Buffer.from(m[2]));
}
const horodatage = (entetes) => Number(/^t=(\d+),/.exec(entetes['x-iipea-signature'] || '')?.[1]);

const journal = { lignes: [], log(l) { this.lignes.push(l); }, warn(l) { this.lignes.push(l); } };
const envoyer = (options = {}) => notifications.envoyerEnAttente({ journal, ...options });
const configurer = (chemin) => { process.env.URL_NOTIFICATIONS_ELEARNING = `${racine}${chemin}`; };

async function fileElearning() {
  const { rows } = await pool.query(
    `SELECT id, id_evenement::text AS id_evenement, donnees, statut, tentatives, dernier_code_http, derniere_erreur,
            accuse_statut, accuse FROM integration_b_notification WHERE destination = 'iipea-elearning' ORDER BY id`);
  return rows;
}

/** Rend dues les notifications e-learning en attente (sans attendre le délai de reprise). */
const rendreDues = () => pool.query(
  "UPDATE integration_b_notification SET prochain_essai_le = now() WHERE destination = 'iipea-elearning' AND statut = 'a_envoyer'");

before(async () => {
  await verifierBaseDeTest(pool);
  await remettreDonneesFictives(pool);
  ({ rows: [d6] } = await pool.query(
    `SELECT e.id, e.groupe_id, COALESCE(array_agg(ag.id) FILTER (WHERE ag.id IS NOT NULL), '{}') AS appartenances
       FROM etudiant e LEFT JOIN appartenance_groupe ag ON ag.etudiant_id = e.id
      WHERE e.matricule = 'D6' AND e.matricule_iipea IS NULL GROUP BY e.id`));
  await pool.query('DELETE FROM integration_b_notification');
  await pool.query('DELETE FROM integration_b_curseur');
  serveur = http.createServer((req, res) => {
    let corps = '';
    req.on('data', (m) => { corps += m; });
    req.on('end', () => {
      if (req.url === '/piege') { piegeAppele = true; res.writeHead(202); res.end(); return; }
      if (req.url === '/redirection') { res.writeHead(307, { Location: '/piege' }); res.end(); return; }
      if (req.url === '/lent') { setTimeout(() => { res.writeHead(202); res.end(); }, 1500); return; }
      recues.push({ entetes: req.headers, corps, json: JSON.parse(corps), valide: signatureValide(req.headers, corps) });
      res.writeHead(202, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ statut: 'recu' }));
    });
  });
  await new Promise((r) => { serveur.listen(0, r); });
  racine = `http://127.0.0.1:${serveur.address().port}`;
  process.env.SECRET_NOTIFICATIONS_ELEARNING = SECRET;
  configurer('/api/integration/v1/evenements');
  await notifications.detecter();  // premier passage : curseurs posés
});

after(async () => {
  serveur.close();
  // D6 : groupe initial, puis seules les appartenances créées pendant le test (identifiants exacts).
  await pool.query('UPDATE etudiant SET groupe_id = $2 WHERE id = $1', [d6.id, d6.groupe_id]);
  await pool.query('DELETE FROM appartenance_groupe WHERE etudiant_id = $1 AND NOT (id = ANY($2::bigint[]))',
    [d6.id, d6.appartenances]);
  await remettreDonneesFictives(pool);
  await pool.end();
});

test('retrait du groupe : groupe_id null ; réaffectation : nouveau groupe', async () => {
  const { rows: [e] } = await pool.query(
    "SELECT uuid_public::text AS u FROM etudiant WHERE matricule_iipea = 'DEMO-2026-0005'");
  await pool.query("UPDATE etudiant SET groupe_id = NULL WHERE matricule_iipea = 'DEMO-2026-0005'");
  assert.equal((await notifications.detecter()).elearning_groupe, 1);
  let file = await fileElearning();
  assert.deepEqual(file[file.length - 1].donnees, { etudiant_id: e.u, groupe_id: null });

  await pool.query("UPDATE etudiant SET groupe_id = 1 WHERE matricule_iipea = 'DEMO-2026-0005'");
  assert.equal((await notifications.detecter()).elearning_groupe, 1);
  const { rows: [g] } = await pool.query('SELECT uuid_public::text AS u FROM groupe WHERE id = 1');
  file = await fileElearning();
  assert.deepEqual(file[file.length - 1].donnees, { etudiant_id: e.u, groupe_id: g.u });
});

test('étudiant sans matricule IIPEA : aucune notification', async () => {
  const avant = (await fileElearning()).length;
  await pool.query('UPDATE etudiant SET groupe_id = 1 WHERE id = $1', [d6.id]);
  assert.equal((await notifications.detecter()).elearning_groupe, 0);
  assert.equal((await fileElearning()).length, avant);
});

test('signature calculée à l’envoi : horodatage courant, même pour une notification ancienne', async () => {
  // Notification émise il y a 2 heures (destinataire indisponible entre-temps).
  await pool.query("UPDATE integration_b_notification SET emise_le = now() - interval '2 hours' WHERE destination = 'iipea-elearning'");
  const bilan = await envoyer();
  assert.equal(bilan.envoyees, 2);
  for (const r of recues) {
    assert.equal(r.valide, true);
    assert.ok(Math.abs(Date.now() / 1000 - horodatage(r.entetes)) < 60, 'horodatage récent');
    assert.equal(r.entetes['x-iipea-horodatage'], undefined, 'ancien en-tête plus émis');
    assert.equal(r.entetes['x-iipea-client'], 'iipea-application-a');
    assert.deepEqual(Object.keys(r.json).sort(), ['donnees', 'id', 'type']);
    assert.equal(r.json.type, 'etudiant.groupe_modifie');
  }
  const file = await fileElearning();
  assert.ok(file.every((l) => l.statut === 'envoyee' && l.accuse_statut === 'recue'));
  assert.deepEqual(file[0].accuse, { statut: 'recu' });  // réponse conservée
});

test('injoignable, redirection non suivie, délai dépassé : nouvel essai, jamais d’abandon', async () => {
  await pool.query("UPDATE etudiant SET groupe_id = 2 WHERE matricule_iipea = 'DEMO-2026-0005'");
  await notifications.detecter();
  const [cible] = (await fileElearning()).filter((l) => l.statut === 'a_envoyer');
  assert.ok(cible);

  // 1. Port fermé.
  const ferme = http.createServer();
  await new Promise((r) => { ferme.listen(0, r); });
  const portFerme = ferme.address().port;
  await new Promise((r) => { ferme.close(r); });
  process.env.URL_NOTIFICATIONS_ELEARNING = `http://127.0.0.1:${portFerme}/api/integration/v1/evenements`;
  assert.equal((await envoyer()).reportees, 1);
  let l = (await fileElearning()).find((x) => x.id === cible.id);
  assert.deepEqual([l.statut, l.tentatives, l.dernier_code_http], ['a_envoyer', 1, null]);
  assert.match(l.derniere_erreur, /fetch failed|ECONNREFUSED|TypeError/);

  // 2. Redirection : la requête signée n'est pas rejouée vers une autre adresse.
  configurer('/redirection');
  await rendreDues();
  assert.equal((await envoyer()).reportees, 1);
  l = (await fileElearning()).find((x) => x.id === cible.id);
  assert.deepEqual([l.statut, l.tentatives, l.dernier_code_http], ['a_envoyer', 2, 307]);
  assert.equal(piegeAppele, false);

  // 3. Délai dépassé.
  configurer('/lent');
  await rendreDues();
  assert.equal((await envoyer({ delaiMs: 300 })).reportees, 1);
  l = (await fileElearning()).find((x) => x.id === cible.id);
  assert.deepEqual([l.statut, l.tentatives], ['a_envoyer', 3]);
  assert.match(l.derniere_erreur, /TimeoutError|abort/i);

  // Retour à la normale : même identifiant, accusé enregistré.
  configurer('/api/integration/v1/evenements');
  await rendreDues();
  assert.equal((await envoyer()).envoyees, 1);
  l = (await fileElearning()).find((x) => x.id === cible.id);
  assert.deepEqual([l.statut, l.accuse_statut, l.tentatives], ['envoyee', 'recue', 4]);
  assert.equal(recues[recues.length - 1].json.id, cible.id_evenement);
});

test('journal : identifiant, type, destinataire et code ; jamais le secret ni les données', async () => {
  assert.ok(journal.lignes.length >= 5);
  const { rows } = await pool.query(
    "SELECT donnees FROM integration_b_notification WHERE destination = 'iipea-elearning'");
  const valeurs = rows.flatMap((r) => Object.values(r.donnees)).filter(Boolean);
  for (const ligne of journal.lignes) {
    assert.match(ligne, /^\[integration\] notification etudiant\.groupe_modifie [0-9a-f-]{36} → e-learning : /);
    assert.ok(!ligne.includes(SECRET));
    for (const v of valeurs) assert.ok(!ligne.includes(v), 'donnée de la notification dans le journal');
  }
});

// Test navigateur du Registre des attestations (onglet de « Attestations en masse »).
//
// LECTURE SEULE. Prérequis :
//   - backend de test : DB_DATABASE=iipea_chantier_documents PORT=5013 node server.js
//   - front Vite sur 5173 (VITE_API_URL_SERVER=http://localhost:5000, réécrit ici vers 5013)
//   - Playwright : D:\IIpea\node_modules\playwright (PLAYWRIGHT_MODULE pour un autre chemin)
//   TEST_BASE_URL=http://localhost:5013 node test-registreAttestationsUI.js
// Captures : TEST_CAPTURES (défaut : dossier courant).
//
// La base de chantier est partagée : d'autres travaux peuvent y émettre des documents PENDANT
// le test. On vérifie donc (1) que l'écran affiche exactement la réponse du serveur et (2) que
// cette réponse est encadrée par le comptage SQL fait juste avant et juste après l'action.
// L'exactitude stricte des filtres contre SQL est l'objet de test-registreAttestations.js.
const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '.env.local'), quiet: true });
process.env.DB_DATABASE = process.env.TEST_DB_DATABASE || 'iipea_chantier_documents';

const assert = require('assert');
const jwt = require('jsonwebtoken');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'D:/IIpea/node_modules/playwright');

const BASE_URL = process.env.TEST_BASE_URL || 'http://localhost:5013';
const FRONT = process.env.TEST_FRONT_URL || 'http://localhost:5173';
const CAPTURES = process.env.TEST_CAPTURES || process.cwd();
const TYPES = ['ATTESTATION_REUSSITE', 'ATTESTATION_AUTHENTICITE'];

let passed = 0, failed = 0;
async function test(nom, fn) {
  try { await fn(); console.log(`✅ ${nom}`); passed++; }
  catch (err) { console.log(`❌ ${nom}\n   ${err.message.split('\n').slice(0, 6).join(' | ')}`); failed++; }
}

// Compte actif requis : /api/auth/me renvoie 403 pour un compte désactivé (retour à /login).
async function ouvrir(browser, { role = 'admin', id = 1, ecole = null } = {}) {
  const token = jwt.sign({ id, role, code: 'TEST', departement_id: 1, ecole_id: ecole, userType: 'utilisateur', permissions: [] },
    process.env.JWT_SECRET, { expiresIn: '20m' });
  const user = { id, nom: 'AGENT TEST', role, departement_id: 1, ecole_id: ecole, permissions: [] };
  const context = await browser.newContext({ viewport: { width: 1700, height: 1000 } });
  await context.route('http://localhost:5000/**', (r) => r.continue({ url: r.request().url().replace('http://localhost:5000', BASE_URL) }));
  await context.addInitScript(([t, u, i]) => {
    localStorage.setItem('token', t); localStorage.setItem('user_id', String(i));
    localStorage.setItem('departement_id', '1'); localStorage.setItem('user', u);
  }, [token, JSON.stringify(user), id]);
  const page = await context.newPage();
  // Requêtes notées dans l'ORDRE D'ÉMISSION (événement synchrone) ; la réponse est rattachée
  // ensuite. « La dernière » = la plus récente requête émise par l'écran, pas la dernière arrivée.
  const reponses = []; let options = null;
  page.on('request', (req) => {
    const m = req.url().match(/\/api\/attestations\/registre\?(.*)$/);
    // L'URL émise vise :5000 ; la réponse arrive de l'URL réécrite (BASE_URL).
    if (m) reponses.push({ url: req.url().replace('http://localhost:5000', BASE_URL), params: Object.fromEntries(new URLSearchParams(m[1])), body: undefined });
  });
  page.on('response', async (r) => {
    const m = r.url().match(/\/api\/attestations\/registre(\?.*|\/options)$/);
    if (!m) return;
    const body = await r.json().catch(() => null);
    if (m[1] === '/options') { options = body; return; }
    const e = reponses.find(x => x.url === r.url() && x.body === undefined);
    if (e) e.body = body;
  });
  await page.goto(`${FRONT}/Gestion_academique/Attestations`, { waitUntil: 'networkidle' });
  await page.getByRole('tab', { name: 'Registre des attestations' }).click();
  const pane = page.locator('.ant-tabs-tabpane-active');
  await pane.locator('.ant-table-tbody tr.ant-table-row').first().waitFor({ timeout: 15000 });
  await page.waitForLoadState('networkidle');
  await reponsesCompletes(page, reponses);
  return { context, page, pane, reponses, options: () => options };
}

async function reponsesCompletes(page, reponses) {
  for (let i = 0; i < 50 && reponses.some(r => r.body === undefined); i++) await page.waitForTimeout(100);
  assert.ok(reponses.every(r => r.body !== undefined), 'réponse du registre non reçue');
}

(async () => {
  const db = require('./config/db.config');
  const compte = async (cond = 'true', params = [], ecole = null) => (await db.query(
    `SELECT count(*)::int AS n FROM document_delivre d JOIN etudiant e ON e.id = d.etudiant_id
      WHERE d.site_id = 1 AND d.type_code = ANY($1::text[]) AND ($2::int IS NULL OR d.ecole_id = $2) AND (${cond})`,
    [TYPES, ecole, ...params])).rows[0].n;
  const browser = await chromium.launch();
  const avant = await compte();
  const { page, pane, reponses, options, context } = await ouvrir(browser);

  const attendre = async () => {
    await page.waitForLoadState('networkidle'); await reponsesCompletes(page, reponses); await page.waitForTimeout(300);
  };
  const totalAffiche = async () => Number((await pane.getByTestId('registre-total').innerText()).match(/^(\d+)/)[1]);
  const lignes = () => pane.locator('.ant-table-tbody tr.ant-table-row').count();
  const pageActive = async () => Number(await pane.locator('.ant-pagination-item-active').innerText());
  const pied = () => pane.locator('.ant-pagination-total-text').innerText();
  const derniere = () => reponses[reponses.length - 1];
  const choisir = async (placeholder, libelle) => {
    await pane.locator('.ant-select').filter({ has: page.locator(`.ant-select-selection-placeholder:text-is("${placeholder}")`) }).click();
    await page.locator('.ant-select-dropdown:visible .ant-select-item-option').filter({ hasText: libelle }).first().click();
    await attendre();
  };
  const effacer = async (texteSelection) => {
    const s = pane.locator('.ant-select').filter({ hasText: texteSelection });
    await s.hover(); await s.locator('.ant-select-clear').click(); await attendre();
  };
  // L'écran = la dernière réponse ; la réponse est encadrée par SQL avant/après l'action.
  const verifier = async (sqlAvant, cond = 'true', params = []) => {
    const r = derniere().body;
    assert.strictEqual(await totalAffiche(), r.total, 'total affiché ≠ total de la réponse');
    assert.strictEqual(await lignes(), r.documents.length, 'lignes affichées ≠ documents de la réponse');
    const sqlApres = await compte(cond, params);
    assert.ok(r.total >= Math.min(sqlAvant, sqlApres) && r.total <= Math.max(sqlAvant, sqlApres),
      `total ${r.total} hors de l'encadrement SQL [${sqlAvant}, ${sqlApres}]`);
    return r;
  };

  await test('Ouverture : total affiché = réponse = SQL, 20 lignes, pied « 1–20 sur N »', async () => {
    const r = await verifier(avant);
    assert.deepStrictEqual([derniere().params.page, derniere().params.taille], ['1', '20']);
    assert.strictEqual(await pied(), `1–${Math.min(20, r.total)} sur ${r.total} documents`);
  });

  await test('Liste Type : appliquée immédiatement, sans bouton', async () => {
    const a = await compte("d.type_code = 'ATTESTATION_REUSSITE'");
    await choisir('Type', 'Attestation de réussite');
    assert.strictEqual(derniere().params.type, 'reussite');
    const r = await verifier(a, "d.type_code = 'ATTESTATION_REUSSITE'");
    assert.ok(r.documents.every(d => d.type_code === 'ATTESTATION_REUSSITE'));
    await page.screenshot({ path: path.join(CAPTURES, 'uiB_1_type_immediat.png') });
  });

  await test('Croix d\'une liste : appliquée immédiatement (retour au registre entier)', async () => {
    const a = await compte();
    await effacer('Attestation de réussite');
    assert.strictEqual(derniere().params.type, undefined);
    await verifier(a);
  });

  await test('Changement de filtre depuis la page 4 : retour en page 1', async () => {
    await pane.locator('.ant-pagination-item-4').click(); await attendre();
    assert.strictEqual(await pageActive(), 4); assert.strictEqual(derniere().params.page, '4');
    const a = await compte("d.statut = 'annule'");
    await choisir('Statut', 'Annulé');
    assert.deepStrictEqual([derniere().params.statut, derniere().params.page], ['annule', '1']);
    assert.strictEqual(await pageActive(), 1);
    const r = await verifier(a, "d.statut = 'annule'");
    assert.ok(r.documents.every(d => d.statut === 'annule'));
    await page.screenshot({ path: path.join(CAPTURES, 'uiB_2_retour_page1.png') });
    await effacer('Annulé');
  });

  await test('Dernière page : servie par le serveur (page N, reste exact, pied exact)', async () => {
    const n = derniere().body.pages;
    await pane.locator(`.ant-pagination-item-${n}`).click(); await attendre();
    const r = derniere().body;
    assert.strictEqual(derniere().params.page, String(n));
    assert.strictEqual(await lignes(), r.total - (n - 1) * 20);
    assert.strictEqual(await pied(), `${(n - 1) * 20 + 1}–${r.total} sur ${r.total} documents`);
  });

  const { rows: [etu] } = await db.query(`SELECT trim(e.nom) AS nom, split_part(trim(e.prenoms), ' ', 1) AS prenom
    FROM document_delivre d JOIN etudiant e ON e.id = d.etudiant_id
    WHERE d.site_id = 1 AND (e.nom ~ '\\s$' OR e.prenoms ~ '\\s$') ORDER BY d.id LIMIT 1`);
  await test(`Champ Étudiant « ${etu.prenom} ${etu.nom} » (prénom puis nom, nom à espace final) : appliqué après la pause, sans Entrée`, async () => {
    const champSql = "lower(concat_ws(' ', e.nom, e.prenoms, e.matricule_iipea))";
    const cond = `${champSql} LIKE '%' || lower($3) || '%' AND ${champSql} LIKE '%' || lower($4) || '%'`;
    const a = await compte(cond, [etu.nom, etu.prenom]);
    const champ = pane.getByPlaceholder('Étudiant (nom, prénoms ou matricule)');
    await champ.fill(`${etu.prenom} ${etu.nom}`);
    await page.waitForTimeout(800); await attendre();
    assert.deepStrictEqual([derniere().params.etudiant, derniere().params.page], [`${etu.prenom} ${etu.nom}`, '1']);
    const r = await verifier(a, cond, [etu.nom, etu.prenom]);
    assert.ok(r.total > 0, 'aucun document trouvé');
    await page.screenshot({ path: path.join(CAPTURES, 'uiB_3_etudiant_prenom_nom.png') });
    const b = await compte();
    await champ.hover(); await champ.locator('xpath=..').locator('.ant-input-clear-icon').click();
    await page.waitForTimeout(800); await attendre();
    assert.strictEqual(derniere().params.etudiant, undefined);
    await verifier(b);
  });

  await test('Listes alimentées par /registre/options : Année et Session (avec nombres)', async () => {
    const o = options();
    assert.ok(o && Array.isArray(o.annees), 'options non chargées');
    await pane.locator('.ant-select').filter({ has: page.locator('.ant-select-selection-placeholder:text-is("Année")') }).click();
    const annees = await page.locator('.ant-select-dropdown:visible .ant-select-item-option').allInnerTexts();
    await page.keyboard.press('Escape');
    await page.locator('.ant-select-dropdown:visible').waitFor({ state: 'hidden' });
    assert.deepStrictEqual(annees, o.annees.map(a => `${a.annee} (${a.nombre})`));
    // Liste des sessions : uniquement des sessions qui portent des documents (virtualisée : premiers éléments).
    await pane.locator('.ant-select').filter({ has: page.locator('.ant-select-selection-placeholder:text-is("Session de jury")') }).click();
    const sessions = await page.locator('.ant-select-dropdown:visible .ant-select-item-option').allInnerTexts();
    await page.keyboard.press('Escape');
    const attendues = o.sessions.map(s => `${s.intitule} (${s.annee_libelle}) (${s.nombre})`);
    assert.ok(sessions.length > 0 && sessions.every(s => attendues.includes(s)), JSON.stringify(sessions));
  });

  await test('Filtres cumulés (Type + Statut) puis Réinitialiser', async () => {
    const cond = "d.type_code = 'ATTESTATION_AUTHENTICITE' AND d.statut = 'delivre'";
    await choisir('Type', "Attestation d'authenticité");
    const a = await compte(cond);
    await choisir('Statut', 'En vigueur');
    assert.deepStrictEqual([derniere().params.type, derniere().params.statut], ['authenticite', 'delivre']);
    const r = await verifier(a, cond);
    assert.ok(r.documents.every(d => d.type_code === 'ATTESTATION_AUTHENTICITE' && d.statut === 'delivre'));
    const b = await compte();
    await pane.getByRole('button', { name: 'Réinitialiser' }).click(); await attendre();
    assert.deepStrictEqual([derniere().params.type, derniere().params.statut], [undefined, undefined]);
    await verifier(b);
  });

  await test('Aucun résultat : état vide affiché, total 0', async () => {
    await pane.getByPlaceholder('Référence').fill('AUCUNE-REFERENCE-ZZZ');
    await pane.getByPlaceholder('Référence').press('Enter'); await attendre();
    assert.strictEqual(derniere().params.reference, 'AUCUNE-REFERENCE-ZZZ');
    assert.strictEqual(await totalAffiche(), 0);
    assert.ok(await pane.getByText('Aucun document').first().isVisible());
    await page.screenshot({ path: path.join(CAPTURES, 'uiB_4_aucun_resultat.png') });
    await pane.getByRole('button', { name: 'Réinitialiser' }).click(); await attendre();
  });

  await test('Tri serveur : clic sur l\'en-tête Référence → tri=reference, ordre=asc, page 1', async () => {
    await pane.locator('.ant-table-thead th').filter({ hasText: 'Référence' }).click(); await attendre();
    assert.deepStrictEqual([derniere().params.tri, derniere().params.ordre, derniere().params.page], ['reference', 'asc', '1']);
    const refs = derniere().body.documents.map(d => d.numero_document);
    assert.deepStrictEqual(refs, [...refs].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0)));
    assert.strictEqual(await pane.locator('.ant-table-tbody tr.ant-table-row').first().locator('td').first().innerText(), refs[0]);
  });
  await context.close();

  await test('Agent restreint à l\'école 4 : documents de l\'école 4 seulement, pas de filtre École', async () => {
    const a = await compte('true', [], 4);
    const o = await ouvrir(browser, { role: 'scolarite', id: 9, ecole: 4 });
    const r = o.reponses[o.reponses.length - 1].body;
    const b = await compte('true', [], 4);
    assert.ok(r.total >= Math.min(a, b) && r.total <= Math.max(a, b), `total ${r.total} hors [${a}, ${b}]`);
    assert.ok(r.documents.every(d => d.ecole_id === 4));
    assert.strictEqual(Number((await o.pane.getByTestId('registre-total').innerText()).match(/^(\d+)/)[1]), r.total);
    assert.strictEqual(await o.pane.locator('.ant-select-selection-placeholder:text-is("École")').count(), 0);
    assert.strictEqual(o.options().ecole_restreinte, true);
    await o.page.screenshot({ path: path.join(CAPTURES, 'uiB_5_agent_ecole4.png') });
    await o.context.close();
  });

  await browser.close();
  await db.end();
  console.log(`\n${passed} réussi(s), ${failed} échec(s)`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('Erreur fatale :', e); process.exit(1); });

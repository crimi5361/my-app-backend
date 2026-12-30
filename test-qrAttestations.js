// Tests du QR des documents délivrés et de la vérification publique (chantier documents, Agent 4).
//
// ─────────────────────────────────────────────────────────────────────────────
// ENVIRONNEMENT — base de chantier uniquement, données FICTIVES
// ─────────────────────────────────────────────────────────────────────────────
//   DB_DATABASE=iipea_chantier_documents PORT=5014 node server.js
//   TEST_BASE_URL=http://localhost:5014 TEST_ETUDIANT_ID=<id FICTIF> node test-qrAttestations.js
//   (TEST_QUOTA=1 pour éprouver aussi le 429 — à lancer en dernier : il épuise le quota de l'IP.)
//
// L'étudiant FICTIF doit déjà porter des attestations (émission, correction, annulation,
// réémission) : le scénario navigateur (génération par l'interface, PDF, décodage du QR, page
// publique) les produit. Ce fichier vérifie, au niveau API et service :
//   - le contrat de GET /api/verification-documents pour CHAQUE document du fictif (statut,
//     successeur, liste blanche des champs, en-têtes) ;
//   - l'anti-énumération (une seule réponse 404 pour tout échec) ;
//   - que le QR imprimé à la réimpression est exactement celui du jeton enregistré ;
//   - l'absence de QR sur l'aperçu et la copie de consultation ;
//   - l'option `types` du cycle de vie, la table des gabarits, les demandes filtrées en SQL ;
//   - `joindreQr` (copies, refus d'une page sans jeton).

const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '.env.local'), quiet: true });
process.env.DB_DATABASE = process.env.TEST_DB_DATABASE || 'iipea_chantier_documents';

const assert = require('assert');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');

const BASE_URL = process.env.TEST_BASE_URL || 'http://localhost:5014';
const ETUDIANT = Number(process.env.TEST_ETUDIANT_ID);
if (!Number.isInteger(ETUDIANT)) { console.error('TEST_ETUDIANT_ID (étudiant FICTIF) obligatoire.'); process.exit(2); }

const db = require('./config/db.config');
const qr = require('./services/qrDocument.service');
const verification = require('./services/verificationDocument.service');
const cycleVie = require('./services/cycleVieAttestations.service');

let passed = 0, failed = 0;
async function test(nom, fn) {
  try { await fn(); console.log(`✅ ${nom}`); passed++; }
  catch (err) { console.log(`❌ ${nom}\n   ${err.message}`); failed++; }
}
const jeton = () => jwt.sign({ id: 1, role: 'admin', code: 'TEST', departement_id: 1, ecole_id: null, userType: 'utilisateur', permissions: [] },
  process.env.JWT_SECRET, { expiresIn: '20m', algorithm: 'HS256' });
async function api(methode, chemin, { corps, anonyme = false } = {}) {
  const r = await fetch(`${BASE_URL}${chemin}`, {
    method: methode,
    headers: { 'Content-Type': 'application/json', ...(anonyme ? {} : { Authorization: `Bearer ${jeton()}` }) },
    body: corps ? JSON.stringify(corps) : undefined
  });
  const texte = await r.text();
  let body = null; try { body = JSON.parse(texte); } catch { /* HTML */ }
  return { status: r.status, body, texte, entetes: r.headers };
}
const verifier = (brut) => api('GET', `/api/verification-documents${brut}`, { anonyme: true });
const nbQr = (html) => (html.match(/alt="Vérification"/g) || []).length;
const PERIMETRE = { siteId: 1, ecoleScope: null };
const CLES = ['success', 'statut', 'message', 'document', 'remplace_par_numero', 'date_verification'];
const CLES_DOC = ['type_code', 'type_libelle', 'numero_document', 'emis_le', 'version', 'annee_academique',
  'filiere', 'niveau', 'diplome', 'date_delivrance', 'titulaire'];

(async () => {
  const { rows: [fictif] } = await db.query('SELECT nom, date_naissance, ip_ministere FROM etudiant WHERE id = $1', [ETUDIANT]);
  assert.ok(fictif && /^FICTIF/.test(fictif.nom), 'TEST_ETUDIANT_ID doit désigner un étudiant FICTIF');
  const { rows: docs } = await db.query(`
    SELECT d.id, d.numero_document, d.jeton_verification, d.statut, d.version, d.type_code, d.motif_annulation,
           (SELECT s.numero_document FROM document_delivre s WHERE s.remplace_document_id = d.id) AS successeur
    FROM document_delivre d WHERE d.etudiant_id = $1 ORDER BY d.id`, [ETUDIANT]);
  assert.ok(docs.length > 0, "l'étudiant fictif ne porte aucun document");
  const ATTENDU = { delivre: 'authentique', annule: 'annule', remplace: 'remplace' };

  await test(`contrat pour chacun des ${docs.length} documents du fictif (statut, successeur, champs, en-têtes)`, async () => {
    for (const d of docs) {
      const r = await verifier(`?t=${encodeURIComponent(d.jeton_verification)}`);
      assert.strictEqual(r.status, 200, d.numero_document);
      assert.strictEqual(r.body.success, true);
      assert.strictEqual(r.body.statut, ATTENDU[d.statut], d.numero_document);
      assert.strictEqual(r.body.document.numero_document, d.numero_document);
      assert.strictEqual(r.body.document.version, d.version);
      assert.strictEqual(r.body.remplace_par_numero, d.successeur || undefined, `successeur de ${d.numero_document}`);
      assert.ok(Object.keys(r.body).every(k => CLES.includes(k)), Object.keys(r.body).join());
      assert.deepStrictEqual(Object.keys(r.body.document), CLES_DOC);
      assert.deepStrictEqual(Object.keys(r.body.document.titulaire), ['nom', 'prenoms_initiales']);
      assert.strictEqual(r.entetes.get('cache-control'), 'no-store');
      assert.match(r.entetes.get('x-robots-tag') || '', /noindex/);
      // Aucune donnée personnelle superflue, aucun motif d'annulation.
      for (const interdit of [fictif.ip_ministere, d.motif_annulation, 'date_naissance', 'empreinte', 'etudiant_id'].filter(Boolean)) {
        assert.ok(!r.texte.includes(interdit), `${d.numero_document} expose « ${interdit} »`);
      }
    }
  });

  await test('anti-énumération : absent, vide, court, balisé, long, multiple, inconnu bien formé → même 404', async () => {
    const cas = ['', '?t=', '?t=abc', `?t=${encodeURIComponent('<b>x</b>')}`, `?t=${'a'.repeat(200)}`, '?t=a&t=b',
      `?t=${crypto.randomBytes(24).toString('base64url')}`, `?t=${docs[0].jeton_verification.slice(0, -1)}${docs[0].jeton_verification.endsWith('x') ? 'y' : 'x'}`];
    const reps = await Promise.all(cas.map(verifier));
    for (const r of reps) {
      assert.strictEqual(r.status, 404);
      assert.strictEqual(r.texte, reps[0].texte);
    }
    assert.deepStrictEqual(reps[0].body, verification.INTROUVABLE);
  });

  await test('format du jeton contrôlé avant toute requête (service)', async () => {
    for (const brut of [undefined, null, 42, ['a'], '', 'court', 'a'.repeat(65), 'avec espace aaaaaaaaaaaaaaaaaaaa', 'é'.repeat(30)]) {
      assert.strictEqual(await verification.verifierJeton(brut), null, String(brut));
    }
    assert.match(verification.nouveauJetonVerification(), verification.FORMAT_JETON);
  });

  const enVigueur = docs.find(d => d.statut === 'delivre' && d.type_code === 'ATTESTATION_REUSSITE');
  await test('réimpression : le QR imprimé est exactement celui du jeton enregistré', async () => {
    assert.ok(enVigueur, 'aucune attestation de réussite en vigueur pour le fictif');
    const r = await api('POST', `/api/attestations/registre/${encodeURIComponent(enVigueur.numero_document)}/reimpression`, { corps: {} });
    assert.strictEqual(r.status, 200, r.texte.slice(0, 200));
    const src = (r.texte.match(/<img src="([^"]+)" alt="Vérification">/) || [])[1];
    assert.strictEqual(src, await qr.qrDataUrlDocument(enVigueur.jeton_verification));
    assert.ok(r.texte.includes(qr.etiquetteVerificationDocument().split('/')[0]), 'étiquette de vérification absente');
  });

  await test('copie de consultation (toutes versions) : jamais de QR', async () => {
    for (const d of docs) {
      const r = await api('GET', `/api/attestations/registre/${encodeURIComponent(d.numero_document)}/consultation`);
      assert.strictEqual(r.status, 200);
      assert.strictEqual(nbQr(r.texte), 0, d.numero_document);
      assert.ok(!r.texte.includes(d.jeton_verification), 'jeton présent dans une copie de consultation');
    }
  });

  await test("option types : une référence d'attestation demandée comme autre type est introuvable (404)", async () => {
    const ref = docs[0].numero_document;
    await assert.rejects(() => cycleVie.fiche(ref, PERIMETRE, 'admin', { types: ['DIPLOME_FICTIF'] }), e => e.statusCode === 404);
    await assert.rejects(() => cycleVie.consultation(ref, PERIMETRE, async () => '', { types: ['DIPLOME_FICTIF'] }), e => e.statusCode === 404);
    const f = await cycleVie.fiche(ref, PERIMETRE, 'admin');
    assert.strictEqual(f.numero_document, ref);
    assert.deepStrictEqual([...cycleVie.TYPES_ATTESTATION].sort(), ['ATTESTATION_AUTHENTICITE', 'ATTESTATION_REUSSITE']);
    assert.deepStrictEqual(Object.keys(cycleVie.GABARITS).sort(), ['ATTESTATION_AUTHENTICITE', 'ATTESTATION_REUSSITE']);
  });

  await test('demandes : statut filtré en SQL avant le LIMIT ; résumé compté sans plafond', async () => {
    await assert.rejects(() => cycleVie.listeDemandes(PERIMETRE, { statut: 'NIMPORTE' }), e => e.statusCode === 400);
    const enAttente = await cycleVie.listeDemandes(PERIMETRE, { statut: 'EN_ATTENTE', limite: 500 });
    assert.ok(enAttente.every(x => x.statut === 'EN_ATTENTE'));
    const resume = await cycleVie.resumeDemandes(PERIMETRE, 'admin');
    if (enAttente.length < 500) assert.strictEqual(resume.en_attente, enAttente.length);
    const une = await cycleVie.listeDemandes(PERIMETRE, { statut: 'TRAITEE', limite: 1 });
    assert.ok(une.length <= 1 && une.every(x => x.statut === 'TRAITEE'));
    const autreType = await cycleVie.listeDemandes(PERIMETRE, { types: ['DIPLOME_FICTIF'] });
    assert.strictEqual(autreType.length, 0);
  });

  await test('joindreQr : copies (instantanés intacts) et refus d\'une page sans jeton', async () => {
    const page = { reference: enVigueur.numero_document, titulaire: { nom: 'X' } };
    const [copie] = await verification.joindreQr(db, [page]);
    assert.strictEqual(copie.qr_data_url, await qr.qrDataUrlDocument(enVigueur.jeton_verification));
    assert.ok(!('qr_data_url' in page), 'la page d\'origine a été modifiée');
    await assert.rejects(() => verification.joindreQr(db, [{ reference: 'IIPEA-AR-INEXISTANT-FICTIF' }]), /aucun jeton/);
    await assert.rejects(() => verification.joindreQr(db, [{}]), /sans référence/);
  });

  if (process.env.TEST_QUOTA === '1') {
    await test('limitation de débit : 429 au-delà du quota de la route', async () => {
      let premier429 = null;
      for (let i = 1; i <= 200 && premier429 === null; i++) {
        const r = await verifier('?t=abc');
        if (r.status === 429) premier429 = i;
      }
      assert.ok(premier429 !== null && premier429 <= 151, `aucun 429 (premier = ${premier429})`);
    });
  }

  console.log(`\nBILAN test-qrAttestations : ${passed} réussis, ${failed} échoués`);
  await db.end();
  process.exit(failed ? 1 : 0);
})().catch(async (e) => { console.error(e); process.exit(1); });

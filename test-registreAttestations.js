// Tests du Registre des attestations : filtres, pagination, tri, options, cloisonnement.
//
// LECTURE SEULE : aucune écriture en base. Les résultats attendus sont recalculés à chaque
// exécution, par SQL ou par un filtrage JavaScript indépendant du service : le test reste
// juste si d'autres travaux ajoutent des documents au registre.
//
// Prérequis : un serveur de test sur la base de chantier, puis :
//   DB_DATABASE=iipea_chantier_documents PORT=5013 node server.js
//   TEST_BASE_URL=http://localhost:5013 node test-registreAttestations.js
// Base : TEST_DB_DATABASE (défaut iipea_chantier_documents), identifiants de .env.local.
const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '.env.local'), quiet: true });
process.env.DB_DATABASE = process.env.TEST_DB_DATABASE || 'iipea_chantier_documents';

const assert = require('assert');
const jwt = require('jsonwebtoken');

const BASE_URL = process.env.TEST_BASE_URL || 'http://localhost:5013';
const PREFIXE = '/api/attestations';
const TYPES_ATTESTATION = ['ATTESTATION_REUSSITE', 'ATTESTATION_AUTHENTICITE'];
const ALIAS = { reussite: 'ATTESTATION_REUSSITE', authenticite: 'ATTESTATION_AUTHENTICITE' };

let passed = 0, failed = 0;
const echecs = [];
async function test(nom, fn) {
  try { await fn(); console.log(`✅ ${nom}`); passed++; }
  catch (err) { console.log(`❌ ${nom}\n   ${err.message}`); failed++; echecs.push({ nom, message: err.message }); }
}

const jeton = ({ role = 'scolarite', site = 1, ecole = null, id = 9 } = {}) => jwt.sign(
  { id, role, code: 'TEST', departement_id: site, ecole_id: ecole, userType: 'utilisateur', permissions: [] },
  process.env.JWT_SECRET, { expiresIn: '20m', algorithm: 'HS256' });
const api = async (chemin, j) => {
  const r = await fetch(`${BASE_URL}${PREFIXE}${chemin}`, { headers: j ? { Authorization: `Bearer ${j}` } : {} });
  let body = null; try { body = await r.json(); } catch { body = null; }
  return { status: r.status, body };
};
const qs = (o) => new URLSearchParams(o).toString();

// Tous les documents d'une recherche, page après page (taille 100).
async function tout(j, filtres = {}) {
  const ids = []; let page = 1; let total = null; let pages = null;
  for (;;) {
    const r = await api(`/registre?${qs({ ...filtres, page, taille: 100 })}`, j);
    assert.strictEqual(r.status, 200, `HTTP ${r.status} : ${JSON.stringify(r.body)}`);
    if (total === null) { total = r.body.total; pages = r.body.pages; }
    assert.strictEqual(r.body.total, total, 'total instable entre les pages');
    ids.push(...r.body.documents.map(d => Number(d.id)));
    if (page >= pages || !r.body.documents.length) break;
    page += 1;
  }
  return { total, ids };
}
const memes = (obtenu, attendu, lib) => {
  const a = [...obtenu].sort((x, y) => x - y); const b = [...attendu].sort((x, y) => x - y);
  assert.deepStrictEqual(a, b, `${lib} : ${a.length} obtenus, ${b.length} attendus`);
};
const sansAccent = (s) => String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

(async () => {
  assert.ok(!process.env.DATABASE_URL, 'DATABASE_URL défini : refus (base distante possible)');
  const db = require('./config/db.config');
  const registre = require('./services/registreAttestations.service');
  const { rows: [b] } = await db.query('SELECT current_database() AS nom');
  assert.strictEqual(b.nom, process.env.DB_DATABASE, `base inattendue : ${b.nom}`);
  console.log(`Base : ${b.nom} — serveur : ${BASE_URL}\n`);

  const ADMIN = jeton({ role: 'admin', id: 1 });
  const SCOL = jeton();
  const ECOLE4 = jeton({ ecole: 4 });
  const SITE2 = jeton({ role: 'admin', site: 2, id: 19 });

  // Oracle SQL : documents d'attestation du site 1 (et d'une école) satisfaisant `cond`.
  const oracle = async (cond = 'true', params = [], { site = 1, ecole = null } = {}) => {
    const p = [site, TYPES_ATTESTATION, ecole, ...params];
    const { rows } = await db.query(`SELECT d.id FROM document_delivre d
      WHERE d.site_id = $1 AND d.type_code = ANY($2::text[]) AND ($3::int IS NULL OR d.ecole_id = $3) AND (${cond})`, p);
    return rows.map(r => Number(r.id));
  };
  const { rows: tous } = await db.query(`SELECT d.id, d.numero_document, d.type_code, d.statut, d.annee_academique_id,
      d.session_jury_id, d.filiere_id, d.niveau_id, d.ecole_id, d.emis_le, e.nom, e.prenoms, e.matricule_iipea
    FROM document_delivre d JOIN etudiant e ON e.id = d.etudiant_id
    WHERE d.site_id = 1 AND d.type_code = ANY($1::text[])`, [TYPES_ATTESTATION]);
  assert.ok(tous.length > 25, `jeu de données insuffisant (${tous.length} documents)`);
  const distincts = (cle) => [...new Set(tous.map(d => d[cle]).filter(v => v !== null))];

  await test('Sans filtre : total = registre d\'attestations du site, page 1 de 20 par défaut, tri émission décroissante', async () => {
    const r = await api('/registre', ADMIN);
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.total, tous.length);
    assert.strictEqual(r.body.page, 1); assert.strictEqual(r.body.taille, 20);
    assert.strictEqual(r.body.pages, Math.ceil(tous.length / 20));
    assert.strictEqual(r.body.documents.length, Math.min(20, tous.length));
    const dates = r.body.documents.map(d => new Date(d.emis_le).getTime());
    assert.ok(dates.every((v, i) => i === 0 || dates[i - 1] >= v), 'ordre émission décroissante non respecté');
    assert.ok(r.body.documents.every(d => TYPES_ATTESTATION.includes(d.type_code)), 'type non attestation renvoyé');
  });

  for (const [alias, code] of Object.entries(ALIAS)) {
    await test(`Filtre seul — type=${alias}`, async () => memes((await tout(ADMIN, { type: alias })).ids,
      await oracle('d.type_code = $4', [code]), alias));
  }
  for (const statut of ['delivre', 'annule', 'remplace']) {
    await test(`Filtre seul — statut=${statut}`, async () => memes((await tout(ADMIN, { statut })).ids,
      await oracle('d.statut = $4', [statut]), statut));
  }
  for (const [param, colonne, cle] of [['anneeAcademiqueId', 'annee_academique_id', 'annee_academique_id'],
    ['sessionId', 'session_jury_id', 'session_jury_id'], ['filiereId', 'filiere_id', 'filiere_id'],
    ['niveauId', 'niveau_id', 'niveau_id'], ['ecoleId', 'ecole_id', 'ecole_id']]) {
    await test(`Filtre seul — ${param} (chaque valeur présente : ${distincts(cle).join(', ')})`, async () => {
      for (const v of distincts(cle)) {
        memes((await tout(ADMIN, { [param]: v })).ids, await oracle(`d.${colonne} = $4`, [v]), `${param}=${v}`);
      }
    });
  }

  await test('Filtre seul — reference : sous-chaîne, casse ignorée', async () => {
    memes((await tout(ADMIN, { reference: 'iipea-au' })).ids, await oracle("d.numero_document ILIKE '%IIPEA-AU%'"), 'iipea-au');
    const unique = tous[0].numero_document;
    memes((await tout(ADMIN, { reference: unique })).ids, await oracle('d.numero_document ILIKE $4', [`%${unique}%`]), unique);
  });
  await test('Filtre reference — « % » et « _ » cherchés littéralement (plus de joker)', async () => {
    for (const joker of ['%', '_']) {
      const attendu = tous.filter(d => d.numero_document.includes(joker)).map(d => Number(d.id));
      memes((await tout(ADMIN, { reference: joker })).ids, attendu, `reference=${joker}`);
    }
  });

  // Oracle JavaScript du filtre étudiant : chaque mot dans « nom prénoms matricule »
  // normalisé (espaces multiples, casse, accents).
  const oracleEtudiant = (saisie) => {
    const mots = sansAccent(saisie).split(/\s+/).filter(Boolean);
    return tous.filter((d) => {
      const champ = sansAccent([d.nom, d.prenoms, d.matricule_iipea].filter(v => v !== null).join(' ')).replace(/\s+/g, ' ');
      return mots.every(m => champ.includes(m));
    }).map(d => Number(d.id));
  };
  const espace = tous.find(d => /\s$|\s\s/.test(d.nom) || /\s$|\s\s/.test(d.prenoms || ''));
  await test(`Filtre etudiant — nom à espace parasite (« ${espace ? espace.nom.trim() : '?'} ») : « nom prénom » et « prénom nom »`, async () => {
    assert.ok(espace, 'aucun étudiant à espace parasite dans le jeu de données');
    const nom = espace.nom.trim(); const prenom = espace.prenoms.trim().split(/\s+/)[0];
    for (const saisie of [`${nom} ${prenom}`, `${prenom} ${nom}`, `${nom.toLowerCase()}   ${prenom.toLowerCase()}`]) {
      const attendu = oracleEtudiant(saisie);
      assert.ok(attendu.includes(Number(espace.id)), 'oracle incohérent');
      memes((await tout(ADMIN, { etudiant: saisie })).ids, attendu, `etudiant=${saisie}`);
    }
  });
  await test('Filtre etudiant — accents saisis ignorés, matricule en minuscules', async () => {
    const d = tous.find(x => /^[A-Z]+$/.test(x.nom.trim()) && x.nom.trim().length >= 4);
    const accentue = d.nom.trim().replace(/E/, 'É').replace(/A/, 'Â');
    memes((await tout(ADMIN, { etudiant: accentue })).ids, oracleEtudiant(d.nom.trim()), `etudiant=${accentue}`);
    memes((await tout(ADMIN, { etudiant: d.matricule_iipea.toLowerCase() })).ids,
      oracleEtudiant(d.matricule_iipea), 'matricule minuscule');
  });

  await test('Filtre seul — emisDu / emisAu (bornes incluses, jour de la base)', async () => {
    const { rows: [j] } = await db.query(`SELECT min(emis_le)::date::text AS premier FROM document_delivre
      WHERE site_id = 1 AND type_code = ANY($1::text[])`, [TYPES_ATTESTATION]);
    memes((await tout(ADMIN, { emisDu: j.premier, emisAu: j.premier })).ids,
      await oracle('d.emis_le >= $4::date AND d.emis_le < $4::date + 1', [j.premier]), `jour ${j.premier}`);
    memes((await tout(ADMIN, { emisDu: j.premier })).ids, await oracle('d.emis_le >= $4::date', [j.premier]), 'emisDu');
  });

  await test('Filtres cumulés (ET logique) — session × type, type × statut × école, année × filière × niveau', async () => {
    const s = tous.find(d => d.type_code === 'ATTESTATION_AUTHENTICITE');
    memes((await tout(ADMIN, { sessionId: s.session_jury_id, type: 'authenticite' })).ids,
      await oracle("d.session_jury_id = $4 AND d.type_code = 'ATTESTATION_AUTHENTICITE'", [s.session_jury_id]), 'session×type');
    memes((await tout(ADMIN, { type: 'reussite', statut: 'delivre', ecoleId: 2 })).ids,
      await oracle("d.type_code = 'ATTESTATION_REUSSITE' AND d.statut = 'delivre' AND d.ecole_id = 2"), 'type×statut×école');
    const x = tous[0];
    memes((await tout(ADMIN, { anneeAcademiqueId: x.annee_academique_id, filiereId: x.filiere_id, niveauId: x.niveau_id, etudiant: x.nom })).ids,
      (await oracle('d.annee_academique_id = $4 AND d.filiere_id = $5 AND d.niveau_id = $6',
        [x.annee_academique_id, x.filiere_id, x.niveau_id])).filter(id => oracleEtudiant(x.nom).includes(id)), 'année×filière×niveau×étudiant');
  });

  await test('Aucun résultat : total 0, pages 0, documents vides (HTTP 200)', async () => {
    const { rows: [a] } = await db.query(`SELECT coalesce(max(id), 0) + 1000 AS id FROM anneeacademique`);
    for (const f of [{ anneeAcademiqueId: a.id }, { etudiant: 'ZZQXWZZ' }, { reference: 'AUCUNE-REFERENCE' }]) {
      const r = await api(`/registre?${qs(f)}`, ADMIN);
      assert.strictEqual(r.status, 200);
      assert.deepStrictEqual([r.body.total, r.body.pages, r.body.documents.length], [0, 0, 0], JSON.stringify(f));
    }
  });

  await test('Pagination : taille 7 — union des pages = ensemble, sans doublon, total stable, pages exact', async () => {
    const vus = []; let page = 1; let pages = 1;
    while (page <= pages) {
      const r = await api(`/registre?${qs({ page, taille: 7 })}`, ADMIN);
      assert.strictEqual(r.body.total, tous.length); pages = r.body.pages;
      assert.strictEqual(pages, Math.ceil(tous.length / 7));
      assert.ok(r.body.documents.length <= 7);
      if (page < pages) assert.strictEqual(r.body.documents.length, 7);
      vus.push(...r.body.documents.map(d => Number(d.id))); page += 1;
    }
    assert.strictEqual(new Set(vus).size, vus.length, 'doublon entre pages');
    memes(vus, tous.map(d => Number(d.id)), 'union des pages');
    const au_dela = await api(`/registre?${qs({ page: pages + 1, taille: 7 })}`, ADMIN);
    assert.deepStrictEqual([au_dela.status, au_dela.body.total, au_dela.body.documents.length], [200, tous.length, 0]);
  });
  await test('Pagination filtrée : total et pages calculés avec les mêmes filtres', async () => {
    const attendu = await oracle("d.type_code = 'ATTESTATION_REUSSITE'");
    const r = await api(`/registre?${qs({ type: 'reussite', taille: 10, page: 2 })}`, ADMIN);
    assert.strictEqual(r.body.total, attendu.length);
    assert.strictEqual(r.body.pages, Math.ceil(attendu.length / 10));
    assert.ok(r.body.documents.every(d => d.type_code === 'ATTESTATION_REUSSITE'));
  });
  await test('Compatibilité : ancien paramètre limite (taille = limite, bornée à 500)', async () => {
    const r = await api('/registre?limite=200', ADMIN);
    assert.strictEqual(r.body.taille, 200); assert.strictEqual(r.body.limite, 200);
    assert.strictEqual(r.body.documents.length, Math.min(200, tous.length));
    assert.strictEqual((await api('/registre?limite=9999', ADMIN)).body.taille, 500);
  });

  await test('Tri : reference asc/desc, etudiant asc, emis_le asc (départage par id)', async () => {
    const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
    const { rows: refs } = await db.query(`SELECT numero_document FROM document_delivre WHERE site_id = 1
      AND type_code = ANY($1::text[]) ORDER BY numero_document ASC, id ASC LIMIT 100`, [TYPES_ATTESTATION]);
    const asc = await api('/registre?tri=reference&ordre=asc&taille=100', ADMIN);
    assert.deepStrictEqual(asc.body.documents.map(d => d.numero_document), refs.map(r => r.numero_document));
    const desc = await api('/registre?tri=reference&ordre=desc&taille=5', ADMIN);
    const { rows: refsDesc } = await db.query(`SELECT numero_document FROM document_delivre WHERE site_id = 1
      AND type_code = ANY($1::text[]) ORDER BY numero_document DESC, id DESC LIMIT 5`, [TYPES_ATTESTATION]);
    assert.deepStrictEqual(desc.body.documents.map(d => d.numero_document), refsDesc.map(r => r.numero_document));
    const etu = await api('/registre?tri=etudiant&ordre=asc&taille=100', ADMIN);
    const { rows: noms } = await db.query(`SELECT d.id FROM document_delivre d JOIN etudiant e ON e.id = d.etudiant_id
      WHERE d.site_id = 1 AND d.type_code = ANY($1::text[]) ORDER BY e.nom ASC, e.prenoms ASC, d.id ASC LIMIT 100`, [TYPES_ATTESTATION]);
    assert.deepStrictEqual(etu.body.documents.map(d => Number(d.id)), noms.map(r => Number(r.id)));
    const em = await api('/registre?tri=emis_le&ordre=asc&taille=100', ADMIN);
    const t = em.body.documents.map(d => new Date(d.emis_le).getTime());
    assert.ok(t.every((v, i) => i === 0 || cmp(t[i - 1], v) <= 0));
  });

  await test('Paramètres invalides → 400 « Recherche invalide. » avec le détail', async () => {
    for (const q of ['page=0', 'page=abc', 'taille=0', 'taille=101', 'tri=xyz', 'ordre=haut', 'statut=xyz',
      'type=ATTESTATION_REUSSITE', 'type=diplome', 'sessionId=abc', 'filiereId=-1', 'ecoleId=1.5',
      'emisDu=2026-13-01', 'emisAu=31/12/2026', 'type=reussite&type=authenticite']) {
      const r = await api(`/registre?${q}`, ADMIN);
      assert.strictEqual(r.status, 400, `${q} → ${r.status}`);
      assert.ok(Array.isArray(r.body.details) && r.body.details.length, `${q} : détail absent`);
    }
  });

  await test('Cloisonnement — agent restreint à l\'école 4 : uniquement l\'école 4', async () => {
    memes((await tout(ECOLE4)).ids, await oracle('true', [], { ecole: 4 }), 'école 4');
    memes((await tout(ECOLE4, { type: 'reussite' })).ids, await oracle("d.type_code = 'ATTESTATION_REUSSITE'", [], { ecole: 4 }), 'école 4 × réussite');
  });
  await test('Cloisonnement — ecoleId restreint sans jamais élargir (école 4 demandant l\'école 3 → 0)', async () => {
    assert.strictEqual((await api('/registre?ecoleId=3', ECOLE4)).body.total, 0);
    assert.strictEqual((await api('/registre?ecoleId=4', ECOLE4)).body.total, (await oracle('true', [], { ecole: 4 })).length);
  });
  await test('Cloisonnement — autre site : seulement ses documents ; site_id/ecole_id forgés ignorés', async () => {
    memes((await tout(SITE2)).ids, await oracle('true', [], { site: 2 }), 'site 2');
    assert.strictEqual((await api('/registre?site_id=2&ecole_id=4&departement_id=2', ADMIN)).body.total, tous.length);
  });
  await test('Cloisonnement — rôle étudiant 403, sans jeton 401/403, fiche hors périmètre 404', async () => {
    assert.strictEqual((await api('/registre', jeton({ role: 'etudiant' }))).status, 403);
    assert.strictEqual((await api('/registre/options', jeton({ role: 'etudiant' }))).status, 403);
    assert.ok([401, 403].includes((await api('/registre')).status));
    const horsEcole = tous.find(d => d.ecole_id !== 4);
    assert.strictEqual((await api(`/registre/${encodeURIComponent(horsEcole.numero_document)}`, ECOLE4)).status, 404);
    assert.strictEqual((await api(`/registre/${encodeURIComponent(tous[0].numero_document)}`, SCOL)).status, 200);
  });

  await test('Options — valeurs et nombres = registre du périmètre (admin), « options » non pris pour une référence', async () => {
    const r = await api('/registre/options', ADMIN);
    assert.strictEqual(r.status, 200); assert.strictEqual(r.body.ecole_restreinte, false);
    const compte = (cle) => Object.fromEntries(distincts(cle).map(v => [v, tous.filter(d => d[cle] === v).length]));
    for (const [liste, cle] of [['annees', 'annee_academique_id'], ['sessions', 'session_jury_id'], ['ecoles', 'ecole_id'],
      ['filieres', 'filiere_id'], ['niveaux', 'niveau_id']]) {
      assert.deepStrictEqual(Object.fromEntries(r.body[liste].map(o => [o.id, o.nombre])), compte(cle), liste);
    }
    assert.deepStrictEqual(Object.fromEntries(r.body.statuts.map(o => [o.valeur, o.nombre])), compte('statut'));
    assert.deepStrictEqual(r.body.types.map(t => t.code).sort(), [...TYPES_ATTESTATION].sort());
    assert.deepStrictEqual(Object.fromEntries(r.body.types.map(t => [t.valeur, t.nombre])),
      { reussite: tous.filter(d => d.type_code === ALIAS.reussite).length, authenticite: tous.filter(d => d.type_code === ALIAS.authenticite).length });
  });
  await test('Options — agent école 4 : école restreinte, seules les valeurs de ses documents', async () => {
    const r = await api('/registre/options', ECOLE4);
    assert.strictEqual(r.body.ecole_restreinte, true);
    assert.deepStrictEqual(r.body.ecoles.map(e => e.id), distincts('ecole_id').includes(4) ? [4] : []);
    const ses4 = [...new Set(tous.filter(d => d.ecole_id === 4).map(d => d.session_jury_id))].sort();
    assert.deepStrictEqual(r.body.sessions.map(s => s.id).sort(), ses4);
  });

  await test('Service — bornage par types : dictionnaire de l\'appelant (réutilisation diplômes)', async () => {
    const p = { siteId: 1, ecoleScope: null };
    const seul = await registre.rechercher(p, { taille: 100 }, { types: { reussite: ALIAS.reussite } });
    assert.strictEqual(seul.total, tous.filter(d => d.type_code === ALIAS.reussite).length);
    const vide = await registre.rechercher(p, {}, { types: { licence: 'DIPLOME_INEXISTANT_TEST' } });
    assert.strictEqual(vide.total, 0);
    await assert.rejects(registre.rechercher(p, { type: 'authenticite' }, { types: { reussite: ALIAS.reussite } }), e => e.statusCode === 400);
    const au = tous.find(d => d.type_code === ALIAS.authenticite);
    await assert.rejects(registre.detail(au.numero_document, p, { types: { reussite: ALIAS.reussite } }), e => e.statusCode === 404);
    assert.strictEqual((await registre.detail(au.numero_document, p)).numero_document, au.numero_document);
    const opt = await registre.optionsRegistre(p, { types: { licence: 'DIPLOME_INEXISTANT_TEST' } });
    assert.deepStrictEqual([opt.annees.length, opt.sessions.length, opt.statuts.length, opt.types.length], [0, 0, 0, 0]);
    await assert.rejects(registre.rechercher(p, {}, { types: {} }));
  });

  await test('Sessions de jury — nombre_documents borné à l\'école de l\'agent, global pour un agent global', async () => {
    const { rows } = await db.query(`SELECT s.id, count(d.id)::int AS global, count(d.id) FILTER (WHERE d.ecole_id = 4)::int AS ecole4
      FROM session_jury s LEFT JOIN document_delivre d ON d.session_jury_id = s.id WHERE s.site_id = 1 GROUP BY s.id`);
    const attendu = Object.fromEntries(rows.map(r => [r.id, r]));
    const g = await api('/sessions', ADMIN);
    assert.ok(g.body.sessions.every(s => s.nombre_documents === attendu[s.id].global), 'agent global');
    const e = await api('/sessions', ECOLE4);
    assert.ok(e.body.sessions.length > 0);
    assert.ok(e.body.sessions.every(s => s.nombre_documents === attendu[s.id].ecole4), 'agent école 4');
    const siteEntier = e.body.sessions.find(s => s.ecole_id === null && attendu[s.id].global !== attendu[s.id].ecole4);
    if (siteEntier) {
      const d = await api(`/sessions/${siteEntier.id}`, ECOLE4);
      assert.strictEqual(d.body.session.nombre_documents, attendu[siteEntier.id].ecole4, 'détail session');
    }
  });

  await db.end();
  console.log(`\n${passed} réussi(s), ${failed} échec(s)`);
  if (failed) { console.log(JSON.stringify(echecs, null, 2)); process.exit(1); }
})().catch((e) => { console.error('Erreur fatale :', e); process.exit(1); });

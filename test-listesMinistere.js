// Tests API des listes transmises au ministère (Agent 2).
// Usage : node test-listesMinistere.js [port] [dossierPreuves]
//   Le serveur de test doit tourner sur iipea_chantier_documents :
//     DB_DATABASE=iipea_chantier_documents PORT=5012 node server.js
// Lecture seule : toutes les requêtes SQL de référence tournent dans une transaction
// READ ONLY, et une empreinte md5 de `etudiant` est comparée avant et après les tests.
// Aucun nom d'étudiant n'est affiché, seulement des effectifs.
require('dotenv').config({ path: require('path').resolve(__dirname, '.env.local'), quiet: true });
delete process.env.DATABASE_URL;
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const { Client } = require('pg');
const ExcelJS = require('exceljs');
const { obtenirIdentifiantOfficiel } = require('./services/identifiantEtudiant.service');

const PORT = Number(process.argv[2] || 5012);
const PREUVES = process.argv[3] || null;
const BASE = `http://localhost:${PORT}/api/listes-ministere`;
const BASE_DONNEES = 'iipea_chantier_documents';

const jeton = (charge) => jwt.sign({ userType: 'utilisateur', permissions: [], code: 'TEST-A2', ...charge },
  process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' });
const J = {
  admin: jeton({ id: 1, role: 'admin', departement_id: 1, ecole_id: null }),
  scolEcole5: jeton({ id: 999901, role: 'scolarite', departement_id: 1, ecole_id: 5 }),
  scolSite2: jeton({ id: 999902, role: 'scolarite', departement_id: 2, ecole_id: null }),
  comptabilite: jeton({ id: 999903, role: 'comptabilite', departement_id: 1, ecole_id: null }),
  etudiant: jeton({ id: 999904, role: 'etudiant', departement_id: 1 }),
  adminSansSite: jeton({ id: 999905, role: 'admin', departement_id: null, ecole_id: null }),
};

let ok = 0; let ko = 0;
const journal = [];
function verifier(condition, libelle, detail = '') {
  const ligne = `${condition ? 'OK ' : 'KO '} ${libelle}${detail ? ` — ${detail}` : ''}`;
  journal.push(ligne); console.log(ligne);
  if (condition) ok++; else ko++;
}

async function appel(chemin, j, { brut = false } = {}) {
  const r = await fetch(`${BASE}${chemin}`, { headers: j ? { Authorization: `Bearer ${j}` } : {} });
  if (brut) return { status: r.status, headers: r.headers, buffer: Buffer.from(await r.arrayBuffer()) };
  let corps = null; try { corps = await r.json(); } catch { /* non JSON */ }
  return { status: r.status, corps };
}

const qs = (o) => '?' + new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined && v !== null)).toString();

async function main() {
  const c = new Client({ host: process.env.DB_HOST, port: process.env.DB_PORT, user: process.env.DB_USER,
    password: process.env.DB_PASSWORD, database: BASE_DONNEES, application_name: 'test-listesMinistere' });
  await c.connect();
  await c.query('BEGIN READ ONLY');
  const base = (await c.query('SELECT current_database() AS d')).rows[0].d;
  verifier(base === BASE_DONNEES, 'Base de référence', base);
  // Base réellement utilisée par le serveur de test : connexions du pool applicatif.
  const conn = await c.query(`SELECT DISTINCT datname FROM pg_stat_activity
    WHERE application_name <> 'test-listesMinistere' AND datname IS NOT NULL AND client_port IS NOT NULL
      AND backend_type = 'client backend' AND state IS NOT NULL`);
  journal.push(`Bases avec connexions clientes actives : ${conn.rows.map(r => r.datname).join(', ')}`);

  const empreinte = async () => (await c.query(`SELECT count(*)::int AS n,
    md5(string_agg(id::text || '|' || coalesce(ip_ministere,'∅') || '|' || coalesce(code_unique,'∅') || '|' || coalesce(statut_scolaire,'∅'), ',' ORDER BY id)) AS h
    FROM etudiant WHERE nom NOT ILIKE 'FICTIF%'`)).rows[0];
  const avant = await empreinte();
  journal.push(`Empreinte etudiant AVANT : n=${avant.n} md5=${avant.h}`);

  // La base est partagée avec les autres agents, qui y créent des étudiants FICTIF-* :
  // l'empreinte ne porte que sur les dossiers réels, et les effectifs « réels » attendus
  // sont mesurés hors FICTIF-*. L'API est toujours comparée au SQL sur la base entière.
  const fictifs = (await c.query(`SELECT count(*)::int AS n FROM etudiant WHERE nom ILIKE 'FICTIF%'`)).rows[0].n;
  journal.push(`Dossiers FICTIF-* d'autres agents présents dans la base : ${fictifs}`);
  // Référence SQL indépendante (réécrite ici, pas importée du service).
  const ref = async (an, site, ecoleJ, ecoleUI, fil, niv, statut) => (await c.query(`
    SELECT count(DISTINCT v.id)::int AS n, count(*)::int AS lignes,
           count(DISTINCT v.id) FILTER (WHERE v.nom NOT ILIKE 'FICTIF%')::int AS n_reel
    FROM vue_position_academique v JOIN niveau n ON n.id = v.niveau_id JOIN filiere f ON f.id = v.id_filiere
    LEFT JOIN departement d ON d.id = f.departement_id
    WHERE v.annee_academique_id = $1 AND v.standing = 'Inscrit' AND n.site_id = $2
      AND ($3::int IS NULL OR d.ecole_id = $3) AND ($4::int IS NULL OR d.ecole_id = $4)
      AND ($5::int IS NULL OR v.id_filiere = $5) AND ($6::text IS NULL OR upper(trim(n.libelle)) = upper($6))
      AND ($7::text IS NULL OR v.statut_scolaire = $7)`, [an, site, ecoleJ, ecoleUI, fil, niv, statut])).rows[0];

  // ── 1. Accès ───────────────────────────────────────────────────────────────
  verifier((await appel('/filtres', null)).status === 401, 'Sans jeton → 401');
  verifier((await appel('/filtres', J.comptabilite)).status === 403, 'Rôle comptabilite → 403');
  verifier((await appel('/filtres', J.etudiant)).status === 403, 'Rôle etudiant → 403');
  verifier((await appel('/filtres', J.adminSansSite)).status === 403, 'Compte sans site → 403');
  verifier((await appel('?annee_academique_id=1', J.comptabilite)).status === 403, 'Liste, rôle comptabilite → 403');
  verifier((await appel('/export?annee_academique_id=1', J.etudiant)).status === 403, 'Export, rôle etudiant → 403');

  // ── 2. Référentiel des filtres ─────────────────────────────────────────────
  const f = await appel('/filtres', J.admin);
  verifier(f.status === 200 && f.corps.success, 'Filtres admin → 200');
  verifier(f.corps.perimetre.site_id === 1 && f.corps.perimetre.ecole_id === null, 'Périmètre admin = site 1, toutes écoles');
  verifier(f.corps.annee_par_defaut === 3, 'Année par défaut = année en cours du site (id 3)', String(f.corps.annee_par_defaut));
  verifier(f.corps.annees.some(a => a.id === 1) && f.corps.annees.some(a => a.id === 3), 'Années 2025-2026 et 2026-2027 proposées');
  verifier(f.corps.entete.etablissement === "INSTITUT INTERNATIONAL POLYTECHNIQUE DES ELITES D'ABIDJAN", 'C1 dérivé de ETABLISSEMENT.nom', f.corps.entete.etablissement);
  verifier(f.corps.entete.code_ep_configure === Boolean(String(process.env.MINISTERE_CODE_EP || '').trim()), 'Configuration du CODE EP reflétée', String(f.corps.entete.code_ep_configure));
  const f1 = await appel('/filtres?annee_academique_id=1', J.admin);
  const affectes1 = f1.corps.statuts.find(s => s.valeur === 'Affecté')?.effectif;
  const refAff1 = await ref(1, 1, null, null, null, null, 'Affecté');
  verifier(affectes1 === refAff1.n && refAff1.n_reel === 5552, 'Filtres 2025-2026 : affectés = SQL (5552 dossiers réels)', `API=${affectes1} SQL=${refAff1.n} réels=${refAff1.n_reel}`);
  verifier(f1.corps.ecoles.length === 5 && f1.corps.filieres.length > 0 && f1.corps.niveaux.length > 0, 'Filtres 2025-2026 : 5 écoles, filières et niveaux', `${f1.corps.ecoles.length} écoles, ${f1.corps.filieres.length} filières, ${f1.corps.niveaux.length} niveaux`);
  const f5 = await appel('/filtres?annee_academique_id=1', J.scolEcole5);
  verifier(f5.corps.ecoles.length === 1 && f5.corps.ecoles[0].id === 5 && f5.corps.filieres.every(x => x.ecole_id === 5), 'Filtres agent école 5 : seule son école');
  verifier((await appel('/filtres?annee_academique_id=999', J.admin)).status === 404, 'Filtres, année inconnue → 404');

  // ── 3. Effectifs comparés au SQL de référence ──────────────────────────────
  const cas = [
    ['Admin, 2025-2026, affectés (défaut)', J.admin, { annee_academique_id: 1 }, [1, 1, null, null, null, null, 'Affecté'], 5552],
    ['Agent école 5, 2025-2026, affectés', J.scolEcole5, { annee_academique_id: 1 }, [1, 1, 5, null, null, null, 'Affecté'], 619],
    ['Agent école 5 + GBAT + niveau « bts 1 »', J.scolEcole5, { annee_academique_id: 1, filiere_id: 3, niveau: 'bts 1' }, [1, 1, 5, null, 3, 'BTS 1', 'Affecté'], 117],
    ['Admin, non affectés', J.admin, { annee_academique_id: 1, statut: 'Non affecté' }, [1, 1, null, null, null, null, 'Non affecté'], 1656],
    ['Admin, alias non_affecte', J.admin, { annee_academique_id: 1, statut: 'non_affecte' }, [1, 1, null, null, null, null, 'Non affecté'], 1656],
    ['Admin, tous statuts', J.admin, { annee_academique_id: 1, statut: 'tous' }, [1, 1, null, null, null, null, null], 7208],
    ['Admin, 2026-2027, affectés', J.admin, { annee_academique_id: 3 }, [3, 1, null, null, null, null, 'Affecté'], 8],
    ['Admin, filtre école 2', J.admin, { annee_academique_id: 1, ecole_id: 2 }, [1, 1, null, 2, null, null, 'Affecté'], null],
    ['Agent site 2 (ABOBO)', J.scolSite2, { annee_academique_id: 1 }, [1, 2, null, null, null, null, 'Affecté'], 0],
  ];
  for (const [libelle, j, params, refParams, attendu] of cas) {
    const r = await appel(qs({ ...params, limit: 200 }), j);
    const sql = await ref(...refParams);
    const cond = r.status === 200 && r.corps.pagination.total === sql.n && sql.n === sql.lignes
      && (attendu === null || sql.n_reel === attendu) && r.corps.effectifs.total === sql.n;
    verifier(cond, `Effectif — ${libelle}`, `API=${r.corps?.pagination?.total} SQL=${sql.n} (lignes vue=${sql.lignes}, réels=${sql.n_reel})${attendu !== null ? ` attendu réels=${attendu}` : ''}`);
  }

  // ── 4. Périmètre : paramètres hors périmètre refusés ───────────────────────
  verifier((await appel('?annee_academique_id=1&ecole_id=1', J.scolEcole5)).status === 403, 'Agent école 5 demandant l’école 1 → 403');
  verifier((await appel('?annee_academique_id=1&site_id=2', J.admin)).status === 403, 'Site 1 demandant site_id=2 → 403');
  verifier((await appel('?annee_academique_id=1&site_id=1', J.admin)).status === 200, 'site_id égal au site du jeton → 200');
  verifier((await appel('/export?annee_academique_id=1&ecole_id=1', J.scolEcole5)).status === 403, 'Export : école hors périmètre → 403');
  verifier((await appel('', J.admin)).status === 400, 'Année manquante → 400');
  verifier((await appel('?annee_academique_id=abc', J.admin)).status === 400, 'Année invalide → 400');
  verifier((await appel('?annee_academique_id=1&statut=xyz', J.admin)).status === 400, 'Statut invalide → 400');
  verifier((await appel('?annee_academique_id=1&tri=password', J.admin)).status === 400, 'Tri non autorisé → 400');
  verifier((await appel('?annee_academique_id=999', J.admin)).status === 404, 'Année inconnue → 404');

  // ── 5. Pagination complète, unicité, règle IP ──────────────────────────────
  const pages = [];
  let p = 1; let totalPages = 1;
  do {
    const r = await appel(qs({ annee_academique_id: 1, page: p, limit: 200 }), J.admin);
    pages.push(...r.corps.data); totalPages = r.corps.pagination.totalPages; p++;
  } while (p <= totalPages);
  const ids = new Set(pages.map(x => x.id));
  verifier(pages.length === refAff1.n && ids.size === refAff1.n, 'Pagination : somme des pages = total, aucun doublon', `${pages.length} lignes, ${ids.size} distincts, ${totalPages} pages`);
  verifier(pages.every((x, i) => x.numero === i + 1), 'Numérotation continue sur toutes les pages');
  verifier((await appel(qs({ annee_academique_id: 1, limit: 5000 }), J.admin)).corps.pagination.limit === 200, 'limit plafonné à 200');

  const brutes = (await c.query('SELECT id, ip_ministere, code_unique FROM etudiant WHERE id = ANY($1::int[])', [[...ids]])).rows;
  const parId = new Map(brutes.map(b => [b.id, b]));
  const ecartsIp = pages.filter(x => x.identifiant_officiel !== obtenirIdentifiantOfficiel(parId.get(x.id)));
  verifier(ecartsIp.length === 0, `IDENT. PERM (IP) = obtenirIdentifiantOfficiel(ip_ministere ?? code_unique) sur ${pages.length} lignes`, `${ecartsIp.length} écart(s)`);
  const replis = pages.filter(x => x.source_identifiant === 'code_unique').length;
  const replisSql = brutes.filter(b => !String(b.ip_ministere ?? '').trim() && String(b.code_unique ?? '').trim()).length;
  verifier(replis === replisSql, 'Replis sur code_unique', `API=${replis} SQL=${replisSql}`);
  const rem = pages.filter(x => x.anomalies.includes('identifiant_remplissage')).length;
  const remSql = brutes.map(b => obtenirIdentifiantOfficiel(b)).filter(v => v && (/^0+$/.test(v) || !/[0-9]/.test(v))).length;
  verifier(rem === remSql, 'Anomalies « identifiant de remplissage » (exportés tels quels)', `API=${rem} attendu=${remSql}`);
  verifier(pages.filter(x => x.anomalies.includes('identifiant_remplissage')).every(x => x.identifiant_officiel), 'Remplissage : valeur conservée, non vidée');
  const resume = (await appel(qs({ annee_academique_id: 1, limit: 1 }), J.admin)).corps.effectifs;
  journal.push(`Effectifs 2025-2026 site 1 affectés : ${JSON.stringify({ total: resume.total, listes: resume.listes.length, repli_code_unique: resume.repli_code_unique, lignes_avec_anomalie: resume.lignes_avec_anomalie, anomalies: resume.anomalies })}`);
  const couplesSql = (await c.query(`SELECT count(DISTINCT (v.id_filiere, upper(trim(n.libelle))))::int AS n
    FROM vue_position_academique v JOIN niveau n ON n.id = v.niveau_id
    WHERE v.annee_academique_id = 1 AND v.standing = 'Inscrit' AND n.site_id = 1 AND v.statut_scolaire = 'Affecté'`)).rows[0].n;
  verifier(resume.listes.length === couplesSql && resume.listes.reduce((s, l) => s + l.effectif, 0) === resume.total, 'Effectifs par liste : couples filière × niveau = SQL, somme = total', `${resume.listes.length} listes`);

  // ── 6. Tri et recherche ─────────────────────────────────────────────────────
  const coll = new Intl.Collator('fr', { sensitivity: 'base', numeric: true });
  const triAsc = (await appel(qs({ annee_academique_id: 1, tri: 'nom', limit: 200 }), J.scolEcole5)).corps.data;
  verifier(triAsc.every((x, i) => i === 0 || coll.compare(triAsc[i - 1].nom, x.nom) <= 0), 'Tri nom ascendant');
  const triDesc = (await appel(qs({ annee_academique_id: 1, tri: 'nom', ordre: 'desc', limit: 200 }), J.scolEcole5)).corps.data;
  verifier(triDesc.every((x, i) => i === 0 || coll.compare(triDesc[i - 1].nom, x.nom) >= 0), 'Tri nom descendant');
  const triDate = (await appel(qs({ annee_academique_id: 1, tri: 'date_naissance', limit: 200 }), J.scolEcole5)).corps.data;
  verifier(triDate.every((x, i) => i === 0 || !x.date_naissance || String(triDate[i - 1].date_naissance) <= x.date_naissance), 'Tri date de naissance ascendant');
  const unEtudiant = triAsc[0];
  const rechIp = (await appel(qs({ annee_academique_id: 1, search: unEtudiant.identifiant_officiel }), J.scolEcole5)).corps;
  verifier(rechIp.data.some(x => x.id === unEtudiant.id), 'Recherche par IDENT. PERM (IP)', `${rechIp.pagination.total} résultat(s)`);
  const rechNom = (await appel(qs({ annee_academique_id: 1, search: unEtudiant.nom.toLowerCase() }), J.scolEcole5)).corps;
  verifier(rechNom.pagination.total > 0 && rechNom.data.some(x => x.id === unEtudiant.id), 'Recherche par nom en minuscules', `${rechNom.pagination.total} résultat(s)`);
  const rechVide = (await appel(qs({ annee_academique_id: 1, search: 'ZZZZ-INTROUVABLE-A2' }), J.admin)).corps;
  verifier(rechVide.pagination.total === 0, 'Recherche sans résultat → 0');

  // ── 7. Export réel (agrégats seulement ; fichier supprimé ensuite) ─────────
  const exp = await appel('/export' + qs({ annee_academique_id: 1, filiere_id: 3, niveau: 'BTS 1' }), J.scolEcole5, { brut: true });
  verifier(exp.status === 200, 'Export réel GBAT BTS 1 → 200');
  verifier(exp.headers.get('content-type') === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Type xlsx');
  const dispo = exp.headers.get('content-disposition') || '';
  verifier(/attachment; filename="LISTES_MINISTERE_2025-2026_IIPEA-COCODY_GBAT_BTS-1_AFFECTES\.xlsx"/.test(dispo), 'Nom de fichier', dispo);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(exp.buffer);
  const ws = wb.worksheets[0];
  const n = ws.rowCount - 8;
  const nums = []; const identsFichier = [];
  for (let r = 9; r <= ws.rowCount; r++) { nums.push(ws.getCell(`A${r}`).value); identsFichier.push(ws.getCell(`B${r}`).value); }
  verifier(wb.worksheets.length === 1 && ws.name === 'GBAT BTS 1', 'Export réel : 1 feuille « GBAT BTS 1 », pas de feuille ANOMALIES par défaut', wb.worksheets.map(w => w.name).join(','));
  verifier(n === 117 && nums.every((v, i) => v === i + 1), 'Export réel : 117 lignes, N° 1..117', String(n));
  verifier(ws.getCell('C3').value === 'GENIE CIVIL OPTION BATIMENT' && ws.getCell('C4').value === 'BTS 1', 'Export réel : C3 filière, C4 niveau');
  const listeApi = (await appel(qs({ annee_academique_id: 1, filiere_id: 3, niveau: 'BTS 1', limit: 200, tri: 'nom' }), J.scolEcole5)).corps.data;
  // Même ordre (NOM puis PRÉNOMS) : l'export doit reprendre ligne à ligne la liste de l'écran.
  const identsApi = listeApi.map(x => x.identifiant_officiel || null);
  verifier(identsFichier.length === identsApi.length && identsFichier.every((v, i) => (v || null) === identsApi[i]),
    'Export réel = liste écran, ligne à ligne (même ordre, mêmes identifiants)', `${identsFichier.length} lignes`);
  const nomsOk = listeApi.every((x, i) => ws.getCell(`C${9 + i}`).value === x.nom && ws.getCell(`D${9 + i}`).value === x.prenoms);
  verifier(nomsOk, 'Export réel : NOM / PRÉNOMS identiques à l’écran');
  const datesOk = listeApi.every((x, i) => {
    const v = ws.getCell(`E${9 + i}`).value;
    return x.date_naissance ? (v instanceof Date && v.toISOString().slice(0, 10) === x.date_naissance) : v === null;
  });
  verifier(datesOk, 'Export réel : dates = vraies dates Excel, même jour que la base (aucun décalage UTC)');
  const expA = await appel('/export' + qs({ annee_academique_id: 1, filiere_id: 3, niveau: 'BTS 1', inclure_anomalies: 1 }), J.scolEcole5, { brut: true });
  const wbA = new ExcelJS.Workbook(); await wbA.xlsx.load(expA.buffer);
  verifier(wbA.worksheets.map(w => w.name).join(',') === 'GBAT BTS 1,ANOMALIES', 'inclure_anomalies=1 → feuille ANOMALIES en dernier', wbA.worksheets.map(w => w.name).join(','));
  const expSite = await appel('/export' + qs({ annee_academique_id: 1 }), J.admin, { brut: true });
  const wbS = new ExcelJS.Workbook(); await wbS.xlsx.load(expSite.buffer);
  const totalS = wbS.worksheets.reduce((s, w) => s + (w.rowCount - 8), 0);
  verifier(wbS.worksheets.length === couplesSql && totalS === refAff1.n, 'Export site complet : une feuille par couple, toutes les lignes', `${wbS.worksheets.length} feuilles, ${totalS} lignes, ${(expSite.buffer.length / 1024).toFixed(0)} Kio`);
  verifier(new Set(wbS.worksheets.map(w => w.name.toUpperCase())).size === wbS.worksheets.length && wbS.worksheets.every(w => w.name.length <= 31), 'Noms de feuilles uniques et ≤ 31 caractères');
  verifier((await appel('/export' + qs({ annee_academique_id: 1, search: 'ZZZZ-INTROUVABLE-A2' }), J.admin)).status === 404, 'Export vide → 404');
  // Les fichiers réels ne sont jamais écrits sur disque : relus en mémoire seulement.

  const apres = await empreinte();
  journal.push(`Empreinte etudiant APRÈS : n=${apres.n} md5=${apres.h}`);
  verifier(avant.n === apres.n && avant.h === apres.h, 'Aucune écriture : empreinte etudiant identique avant/après');
  await c.query('ROLLBACK'); await c.end();

  journal.push(`\nBILAN : ${ok} OK, ${ko} KO`);
  console.log(`\nBILAN : ${ok} OK, ${ko} KO`);
  if (PREUVES) fs.writeFileSync(path.join(PREUVES, 'preuve_tests_api.txt'), journal.join('\n') + '\n', 'utf8');
  process.exit(ko ? 1 : 0);
}

main().catch(e => { console.error('ERREUR', e.message); process.exit(2); });

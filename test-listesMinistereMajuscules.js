// Test de la règle « MAJUSCULES » de l'export Excel des listes ministère.
// Toute valeur textuelle des colonnes B..G (IDENT. PERM (IP) → EMARGEMENT) doit sortir en
// majuscules, quelle que soit sa casse en base. La conversion se fait au moment de la
// génération du classeur, sans modifier la base.
//
// Usage : node test-listesMinistereMajuscules.js <port> <dossierPreuves>
//   Volet A (pur, sans base) : lignes FICTIVES en minuscules, en casse mixte et accentuées,
//     passées par les fonctions réelles du service, sur plusieurs feuilles.
//   Volet B (bout en bout) : serveur de test sur la base JETABLE iipea_recette_c1 :
//       DB_DATABASE=iipea_recette_c1 PORT=<port> node server.js
//     Crée des étudiants FICTIF-M1 aux valeurs en minuscules (ids exacts notés dans
//     <dossierPreuves>/ids_crees.json, refuse de tourner s'ils existent déjà), exporte via
//     l'API, relit le classeur EN MÉMOIRE (aucun fichier contenant des copies de données
//     réelles n'est écrit) et vérifie que la base n'a pas bougé.
require('dotenv').config({ path: require('path').resolve(__dirname, '.env.local'), quiet: true });
delete process.env.DATABASE_URL;
const BASE_DONNEES = 'iipea_recette_c1';
process.env.DB_DATABASE = BASE_DONNEES;
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const ExcelJS = require('exceljs');
const { Client } = require('pg');
const listes = require('./services/listesMinistere.service');
const excel = require('./services/listesMinistereExcel.service');

const PORT = Number(process.argv[2] || 5013);
const PREUVES = process.argv[3];
if (!PREUVES) { console.error('Usage : node test-listesMinistereMajuscules.js <port> <dossierPreuves>'); process.exit(2); }
fs.mkdirSync(PREUVES, { recursive: true });

let ok = 0; let ko = 0; const journal = [];
const verifier = (c, libelle, detail = '') => {
  const l = `${c ? 'OK ' : 'KO '} ${libelle}${detail ? ` — ${detail}` : ''}`; journal.push(l); console.log(l); c ? ok++ : ko++;
};
const MAJ = (s) => s.toLocaleUpperCase('fr-FR');
const PREMIERE_LIGNE = 9;

// Parcourt les cellules de données B..G de toutes les feuilles de liste (hors ANOMALIES).
function cellulesDonnees(wb) {
  const res = [];
  for (const ws of wb.worksheets) {
    if (ws.name === 'ANOMALIES') continue;
    for (let r = PREMIERE_LIGNE; r <= ws.rowCount; r++) {
      for (let c = 2; c <= 7; c++) res.push({ feuille: ws.name, r, c, cell: ws.getRow(r).getCell(c) });
    }
  }
  return res;
}
const enTexte = (cell) => (typeof cell.value === 'string' ? cell.value : null);

// ── Volet A : fonctions pures ──────────────────────────────────────────────────
async function voletA() {
  console.log('\n── Volet A : génération pure (données fictives en mémoire)');
  const base = { position_historique: false, site_dossier: 1, site_id: 1, ecole_id: 5, ecole_nom: 'School of Technology', ecole_code: 'TECH',
    statut_scolaire: 'Affecté', annee_academique_id: 1, annee_libelle: '2025-2026', matricule_iipea: null, niveau_filiere_id: null };
  const filA = { filiere_id: 9101, filiere_nom: 'filière fictive m1 alpha', filiere_sigle: 'FICTIF-M1A', niveau_filiere_id: 9101 };
  const filB = { filiere_id: 9102, filiere_nom: 'Filière Fictive M1 Bêta', filiere_sigle: 'FICTIF-M1B', niveau_filiere_id: 9102 };
  let id = 0;
  const l = (fil, niveau, champs) => ({ ...base, ...fil, niveau_libelle: niveau, id: 910000 + (++id), ...champs });
  const brutes = [
    l(filA, 'licence 1', { nom: 'kone', prenoms: 'aminata chaymdan', date_naissance: '2005-04-12', lieu_naissance: 'yopougon-abidjan', ip_ministere: 'ab123cd', code_unique: null }),
    l(filA, 'licence 1', { nom: 'Fictif-m1 Ébène', prenoms: 'éloïse-çà Marie', date_naissance: '2006-11-30', lieu_naissance: 'Grand-Bassam', ip_ministere: '  ', code_unique: 'cu-fictif-m1-02x9' }),
    l(filA, 'licence 1', { nom: 'fictif-m1 sans-date', prenoms: 'aucune date', date_naissance: null, lieu_naissance: '', ip_ministere: 'Fm1Xy789', code_unique: null }),
    l(filB, 'Master 2 pro', { nom: "n'guessan fictif-m1", prenoms: 'Jean-baptiste', date_naissance: '1999-02-28', lieu_naissance: 'san-pédro', ip_ministere: 'fm1-ip-04', code_unique: null }),
    l(filB, 'Master 2 pro', { nom: 'FiCtIf-M1 zoé', prenoms: 'œuvre ægis ÿves', date_naissance: '2000-01-01', lieu_naissance: 'bouaké', ip_ministere: null, code_unique: 'cu-m1-05' }),
  ];
  const lignes = brutes.map(b => listes._analyserLigne(b, new Map()));
  const groupes = listes.regrouperParListe(lignes);
  const copieAvant = JSON.stringify(groupes);
  const entete = { etablissement: 'ETABLISSEMENT FICTIF', code_ep: null, code_ep_configure: false };
  const { workbook } = excel.construireClasseur(groupes, entete, { inclureAnomalies: true });
  verifier(JSON.stringify(groupes) === copieAvant, 'A1 Lignes reçues non modifiées par la génération (conversion sur copie)');

  // Relecture du classeur tel qu'il est écrit (aller-retour .xlsx).
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(await workbook.xlsx.writeBuffer());
  const feuillesListe = wb.worksheets.filter(w => w.name !== 'ANOMALIES');
  verifier(feuillesListe.length === 2, 'A2 Deux feuilles de liste générées', feuillesListe.map(w => w.name).join(' | '));

  const cells = cellulesDonnees(wb);
  const textes = cells.filter(x => enTexte(x.cell) !== null);
  const fautifs = textes.filter(x => x.cell.value !== MAJ(x.cell.value));
  verifier(textes.length > 0 && fautifs.length === 0, `A3 Toutes les valeurs textuelles B..G en majuscules, sur toutes les feuilles (${textes.length} cellules)`,
    fautifs.map(x => `${x.feuille}!${String.fromCharCode(64 + x.c)}${x.r}=${x.cell.value}`).join(', '));
  for (const ws of feuillesListe) {
    const t = cellulesDonnees({ worksheets: [ws] }).filter(x => enTexte(x.cell) !== null);
    verifier(t.length > 0 && t.every(x => x.cell.value === MAJ(x.cell.value)), `A4 Feuille « ${ws.name} » : ${t.length} valeurs textuelles, toutes en majuscules`);
  }

  // Exemples de la consigne.
  const val = (ws, r, c) => ws.getRow(r).getCell(c).value;
  const tout = (pred) => feuillesListe.some(ws => { for (let r = PREMIERE_LIGNE; r <= ws.rowCount; r++) if (pred(ws, r)) return true; return false; });
  const ligneAvec = (ip) => { for (const ws of feuillesListe) for (let r = PREMIERE_LIGNE; r <= ws.rowCount; r++) if (val(ws, r, 2) === ip) return { ws, r }; return null; };
  const k = ligneAvec('AB123CD');
  verifier(!!k, 'A5 ab123cd → AB123CD (IDENT. PERM (IP))');
  verifier(k && val(k.ws, k.r, 3) === 'KONE' && val(k.ws, k.r, 4) === 'AMINATA CHAYMDAN' && val(k.ws, k.r, 6) === 'YOPOUGON-ABIDJAN',
    'A6 kone → KONE, aminata chaymdan → AMINATA CHAYMDAN, yopougon-abidjan → YOPOUGON-ABIDJAN',
    k ? [3, 4, 6].map(c => val(k.ws, k.r, c)).join(' / ') : '');
  verifier(!!ligneAvec('CU-FICTIF-M1-02X9'), 'A7 Repli code_unique en minuscules → CU-FICTIF-M1-02X9');
  verifier(!!ligneAvec('FM1XY789') && !!ligneAvec('FM1-IP-04'), 'A8 IP en casse mixte → FM1XY789, FM1-IP-04');
  const e = ligneAvec('CU-FICTIF-M1-02X9');
  verifier(e && val(e.ws, e.r, 3) === 'FICTIF-M1 ÉBÈNE' && val(e.ws, e.r, 4) === 'ÉLOÏSE-ÇÀ MARIE' && val(e.ws, e.r, 6) === 'GRAND-BASSAM',
    'A9 Accents conservés : FICTIF-M1 ÉBÈNE, ÉLOÏSE-ÇÀ MARIE', e ? [3, 4, 6].map(c => val(e.ws, e.r, c)).join(' / ') : '');
  const z = ligneAvec('CU-M1-05');
  verifier(z && val(z.ws, z.r, 3) === 'FICTIF-M1 ZOÉ' && val(z.ws, z.r, 4) === 'ŒUVRE ÆGIS ŸVES' && val(z.ws, z.r, 6) === 'BOUAKÉ',
    'A10 Ligatures et tréma : ŒUVRE ÆGIS ŸVES, BOUAKÉ', z ? [3, 4, 6].map(c => val(z.ws, z.r, c)).join(' / ') : '');
  const n = ligneAvec('FM1-IP-04');
  verifier(n && val(n.ws, n.r, 3) === "N'GUESSAN FICTIF-M1" && val(n.ws, n.r, 6) === 'SAN-PÉDRO', "A11 Apostrophe et tiret conservés : N'GUESSAN FICTIF-M1, SAN-PÉDRO");

  // Dates, vides, nombres préservés.
  const dates = cells.filter(x => x.c === 5 && x.cell.value !== null);
  verifier(dates.length === 4 && dates.every(x => x.cell.value instanceof Date && x.cell.numFmt === 'dd/mm/yyyy'),
    'A12 NE (E) LE : vraies dates Excel au format dd/mm/yyyy (jamais converties en texte)', `${dates.length} dates`);
  verifier(k && val(k.ws, k.r, 5).toISOString().slice(0, 10) === '2005-04-12', 'A13 Valeur de date intacte (2005-04-12)');
  const sansDate = ligneAvec('FM1XY789');
  verifier(sansDate && val(sansDate.ws, sansDate.r, 5) === null && val(sansDate.ws, sansDate.r, 6) === null, 'A14 Cellules vides préservées (date et lieu absents → vides)');
  verifier(cells.filter(x => x.c === 7).every(x => x.cell.value === null), 'A15 EMARGEMENT vide préservé');
  const numeros = feuillesListe.flatMap(ws => { const v = []; for (let r = PREMIERE_LIGNE; r <= ws.rowCount; r++) v.push(val(ws, r, 1)); return v; });
  verifier(numeros.every(v => typeof v === 'number'), 'A16 N° restent des nombres', numeros.join(','));

  // ANOMALIES : mêmes valeurs, même casse que les listes.
  const an = wb.getWorksheet('ANOMALIES');
  const valeursAn = [];
  for (let r = 2; r <= an.rowCount; r++) for (const c of [4, 5, 6]) { const v = an.getRow(r).getCell(c).value; if (typeof v === 'string') valeursAn.push(v); }
  verifier(valeursAn.length > 0 && valeursAn.every(v => v === MAJ(v)), `A17 Feuille ANOMALIES : NOM, PRENOM (S), IP en majuscules (${valeursAn.length} valeurs)`);

  // Mise en forme strictement identique : même classeur produit depuis des données déjà en
  // majuscules (conversion sans effet) → styles ET valeurs identiques cellule par cellule.
  const groupesMaj = JSON.parse(copieAvant);
  for (const g of groupesMaj) for (const x of g.lignes) {
    for (const ch of ['identifiant_officiel', 'nom', 'prenoms', 'lieu_naissance']) if (typeof x[ch] === 'string') x[ch] = MAJ(x[ch]);
  }
  const ref = new ExcelJS.Workbook();
  await ref.xlsx.load(await excel.construireClasseur(groupesMaj, entete, { inclureAnomalies: true }).workbook.xlsx.writeBuffer());
  const ecarts = [];
  for (const ws of wb.worksheets) {
    const wr = ref.getWorksheet(ws.name);
    if (!wr) { ecarts.push(`feuille ${ws.name} absente`); continue; }
    if (ws.rowCount !== wr.rowCount || ws.columnCount !== wr.columnCount) ecarts.push(`${ws.name} dimensions`);
    for (let c = 1; c <= ws.columnCount; c++) if (ws.getColumn(c).width !== wr.getColumn(c).width) ecarts.push(`${ws.name} largeur col ${c}`);
    if (JSON.stringify(ws.model.merges) !== JSON.stringify(wr.model.merges)) ecarts.push(`${ws.name} fusions`);
    if (JSON.stringify(ws.pageSetup) !== JSON.stringify(wr.pageSetup)) ecarts.push(`${ws.name} mise en page`);
    for (let r = 1; r <= ws.rowCount; r++) {
      if (ws.getRow(r).height !== wr.getRow(r).height) ecarts.push(`${ws.name} hauteur ${r}`);
      for (let c = 1; c <= ws.columnCount; c++) {
        const a = ws.getRow(r).getCell(c); const b = wr.getRow(r).getCell(c);
        if (JSON.stringify(a.style) !== JSON.stringify(b.style)) ecarts.push(`${ws.name}!${r}:${c} style`);
        const va = a.value instanceof Date ? a.value.getTime() : a.value; const vb = b.value instanceof Date ? b.value.getTime() : b.value;
        if (va !== vb) ecarts.push(`${ws.name}!${r}:${c} valeur ${va} ≠ ${vb}`);
      }
    }
  }
  verifier(ecarts.length === 0, 'A18 Mise en forme inchangée : styles, largeurs, hauteurs, fusions, mise en page identiques cellule par cellule', ecarts.slice(0, 5).join(' | '));
}

// ── Volet B : bout en bout sur la base jetable ─────────────────────────────────
const FICTIFS = [
  { n: '01', niveau: 85, filiere: 16, nom: 'kone', prenoms: 'aminata chaymdan', lieu: 'yopougon-abidjan', ip: 'ab123cd-m1', cu: null, date: '2004-05-06' },
  { n: '02', niveau: 85, filiere: 16, nom: 'fictif-m1 Ébène', prenoms: 'éloïse-çà marie', lieu: 'Grand-bassam', ip: null, cu: 'cu-fictif-m1-02x9', date: '2003-09-17' },
  { n: '03', niveau: 9, filiere: 2, nom: "n'guessan fictif-m1", prenoms: 'Jean-baptiste', lieu: 'san-pédro', ip: 'Fm1Xy789', cu: null, date: null },
  { n: '04', niveau: 9, filiere: 2, nom: 'FiCtIf-M1 zoé', prenoms: 'œuvre ægis', lieu: 'bouaké', ip: 'fm1-ip-04', cu: null, date: '1998-12-31' },
];
const ipAttendu = (f) => MAJ(f.ip ?? f.cu);

async function voletB() {
  console.log(`\n── Volet B : export réel (API :${PORT}, base ${BASE_DONNEES})`);
  const db = new Client({ host: process.env.DB_HOST, port: process.env.DB_PORT, user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: BASE_DONNEES });
  await db.connect();
  const { rows: [b] } = await db.query('SELECT current_database() AS db');
  if (b.db !== BASE_DONNEES) throw new Error('Mauvaise base : ' + b.db);
  if ((await db.query("SELECT 1 FROM etudiant WHERE matricule LIKE 'FICTIF-M1-%'")).rowCount) throw new Error('Des FICTIF-M1 existent déjà : rien n\'est créé.');

  const ids = { base: BASE_DONNEES, cree_le: new Date().toISOString(), etudiant: [] };
  await db.query('BEGIN');
  for (const f of FICTIFS) {
    const { rows: [e] } = await db.query(`INSERT INTO etudiant
        (matricule, nom, prenoms, date_naissance, lieu_naissance, nationalite, sexe, code_unique, ip_ministere, matricule_iipea,
         annee_academique_id, site_id, departement_id, niveau_id, id_filiere, standing, statut_scolaire, date_inscription, source_inscription)
      VALUES ($1, $2, $3, $4, $5, 'Ivoirienne', 'Masculin', $6, $7, $1, 1, 1, 1, $8, $9, 'Inscrit', 'Affecté', '2025-10-01', 'agent') RETURNING id`,
    [`FICTIF-M1-${f.n}`, f.nom, f.prenoms, f.date, f.lieu, f.cu, f.ip, f.niveau, f.filiere]);
    ids.etudiant.push({ id: e.id, n: f.n });
  }
  await db.query('COMMIT');
  fs.writeFileSync(path.join(PREUVES, 'ids_crees.json'), JSON.stringify(ids, null, 2));
  const idsEtu = ids.etudiant.map(x => x.id);
  console.log('FICTIF-M1 créés :', idsEtu.join(', '));

  const SQL_FICTIFS = `SELECT id, nom, prenoms, lieu_naissance, ip_ministere, code_unique, to_char(date_naissance, 'YYYY-MM-DD') AS date_naissance
                         FROM etudiant WHERE id = ANY($1::int[]) ORDER BY id`;
  const SQL_EMPREINTE = "SELECT count(*)::int AS n, md5(string_agg(row_to_json(e)::text, ',' ORDER BY e.id)) AS h FROM etudiant e";
  const avantFictifs = (await db.query(SQL_FICTIFS, [idsEtu])).rows;
  const avantTable = (await db.query(SQL_EMPREINTE)).rows[0];

  const jeton = jwt.sign({ id: 1, role: 'admin', code: 'TEST-M1', departement_id: 1, ecole_id: null, userType: 'utilisateur', permissions: [] },
    process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' });
  const exporter = async (params) => {
    const r = await fetch(`http://localhost:${PORT}/api/listes-ministere/export?${new URLSearchParams(params)}`, { headers: { Authorization: `Bearer ${jeton}` } });
    const wb = new ExcelJS.Workbook();
    if (r.status === 200) await wb.xlsx.load(Buffer.from(await r.arrayBuffer())); // en mémoire uniquement
    return { statut: r.status, wb };
  };

  // Export ciblé de chaque combinaison, puis export du site entier (toutes les feuilles).
  const cible = [];
  for (const [filiere, niveau] of [[16, 'LICENCE 3'], [2, 'MASTER 2 PRO']]) {
    const { statut, wb } = await exporter({ annee_academique_id: 1, filiere_id: filiere, niveau, inclure_anomalies: 1 });
    verifier(statut === 200, `B1 Export filière ${filiere} / ${niveau} : HTTP 200`, `${wb.worksheets.length} feuille(s)`);
    cible.push(wb);
  }
  const trouver = (ip) => {
    for (const wb of cible) for (const ws of wb.worksheets) {
      if (ws.name === 'ANOMALIES') continue;
      for (let r = PREMIERE_LIGNE; r <= ws.rowCount; r++) if (ws.getRow(r).getCell(2).value === ip) return ws.getRow(r);
    }
    return null;
  };
  const constats = [];
  for (const f of FICTIFS) {
    const row = trouver(ipAttendu(f));
    const valeurs = row ? { ip: row.getCell(2).value, nom: row.getCell(3).value, prenoms: row.getCell(4).value, date: row.getCell(5).value, lieu: row.getCell(6).value, emargement: row.getCell(7).value } : null;
    constats.push({ n: f.n, base: { nom: f.nom, prenoms: f.prenoms, lieu: f.lieu, ip: f.ip ?? f.cu }, excel: valeurs });
    verifier(row && valeurs.nom === MAJ(f.nom) && valeurs.prenoms === MAJ(f.prenoms) && valeurs.lieu === MAJ(f.lieu) && valeurs.emargement === null,
      `B2 FICTIF-M1-${f.n} : ${f.ip ?? f.cu} / ${f.nom} / ${f.prenoms} / ${f.lieu} → majuscules`,
      valeurs ? `${valeurs.ip} / ${valeurs.nom} / ${valeurs.prenoms} / ${valeurs.lieu}` : 'ligne introuvable');
    verifier(row && (f.date ? valeurs.date instanceof Date && valeurs.date.toISOString().slice(0, 10) === f.date : valeurs.date === null),
      `B3 FICTIF-M1-${f.n} : date ${f.date ? 'conservée en vraie date' : 'absente → cellule vide'}`);
  }
  fs.writeFileSync(path.join(PREUVES, 'B_fictifs_base_vs_excel.json'), JSON.stringify(constats, null, 2));

  const site = await exporter({ annee_academique_id: 1, statut: 'tous' });
  const cellsSite = cellulesDonnees(site.wb);
  const textesSite = cellsSite.filter(x => enTexte(x.cell) !== null);
  const fautifsSite = textesSite.filter(x => x.cell.value !== MAJ(x.cell.value)).length;
  const feuillesSite = site.wb.worksheets.filter(w => w.name !== 'ANOMALIES').length;
  // Agrégats seulement : le classeur du site contient des copies de données réelles.
  verifier(site.statut === 200 && feuillesSite > 1 && fautifsSite === 0,
    `B4 Export du site entier : ${feuillesSite} feuilles, ${textesSite.length} valeurs textuelles B..G, ${fautifsSite} hors majuscules`);
  const datesTexte = cellsSite.filter(x => x.c === 5 && x.cell.value !== null && !(x.cell.value instanceof Date)).length;
  verifier(datesTexte === 0, 'B5 Export du site entier : aucune date convertie en texte', `${datesTexte} écart(s)`);

  const apresFictifs = (await db.query(SQL_FICTIFS, [idsEtu])).rows;
  const apresTable = (await db.query(SQL_EMPREINTE)).rows[0];
  verifier(JSON.stringify(apresFictifs) === JSON.stringify(avantFictifs), 'B6 Base : valeurs des FICTIF-M1 inchangées (toujours en minuscules / casse mixte)',
    apresFictifs.map(x => `${x.ip_ministere ?? x.code_unique}|${x.nom}`).join(', '));
  verifier(apresTable.n === avantTable.n && apresTable.h === avantTable.h, `B7 Base : table etudiant entière inchangée après les exports (${apresTable.n} lignes, empreinte md5 identique)`);
  fs.writeFileSync(path.join(PREUVES, 'B_empreintes_base.json'), JSON.stringify({ avant: avantTable, apres: apresTable, fictifs_avant: avantFictifs, fictifs_apres: apresFictifs }, null, 2));
  await db.end();
}

(async () => {
  await voletA();
  await voletB();
  console.log(`\nBILAN : ${ok} OK, ${ko} KO`);
  fs.writeFileSync(path.join(PREUVES, 'resultats.txt'), journal.join('\n') + `\nBILAN : ${ok} OK, ${ko} KO\n`, 'utf8');
  process.exit(ko ? 1 : 0);
})().catch(e => { console.error('ECHEC', e); process.exit(1); });

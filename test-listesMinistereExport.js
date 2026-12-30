// Test de l'export Excel des listes ministère sur données FICTIVES (Agent 2).
// Usage : node test-listesMinistereExport.js <modele.xlsx> <dossierSortie>
// Aucune base de données : les lignes fictives (préfixe FICTIF-A2) sont construites en
// mémoire et passent par les mêmes fonctions que l'export réel (analyse des anomalies,
// regroupement, classeur). Le classeur produit est relu (ExcelJS et XML brut) et
// comparé, cellule par cellule, au style du modèle ministériel. Les valeurs du modèle,
// qui contient des données réelles, ne sont jamais lues ni affichées : seuls ses styles
// et ses libellés d'en-tête le sont.
// Le service importe config/db.config.js, qui ouvre un pool au chargement. Aucune requête
// n'est faite ici ; la base est malgré tout forcée sur celle du chantier.
require('dotenv').config({ path: require('path').resolve(__dirname, '.env.local'), quiet: true });
delete process.env.DATABASE_URL;
process.env.DB_DATABASE = 'iipea_chantier_documents';
const fs = require('fs');
const path = require('path');
const ExcelJS = require('exceljs');
const JSZip = require('jszip');
const listes = require('./services/listesMinistere.service');
const excel = require('./services/listesMinistereExcel.service');

const [MODELE, SORTIE] = process.argv.slice(2);
if (!MODELE || !SORTIE) { console.error('Usage : node test-listesMinistereExport.js <modele.xlsx> <dossierSortie>'); process.exit(2); }

let ok = 0; let ko = 0; const journal = [];
const verifier = (c, libelle, detail = '') => {
  const l = `${c ? 'OK ' : 'KO '} ${libelle}${detail ? ` — ${detail}` : ''}`; journal.push(l); console.log(l); c ? ok++ : ko++;
};

// ── Données fictives ──────────────────────────────────────────────────────────
const base = { position_historique: false, site_dossier: 1, site_id: 1, ecole_id: 5, ecole_nom: 'School of Technology', ecole_code: 'TECH',
  statut_scolaire: 'Affecté', annee_academique_id: 1, annee_libelle: '2025-2026', matricule_iipea: null };
const filA = { filiere_id: 9001, filiere_nom: 'Génie fictif option bâtiment', filiere_sigle: 'FICTIF-GB', niveau_filiere_id: 9001 };
const filB = { filiere_id: 9002, filiere_nom: 'FILIERE FICTIVE AU NOM TRES LONG POUR TRONQUER LE NOM DE FEUILLE', filiere_sigle: 'FICTIF SIGLE TRES LONG A TRONQUER/[X]', niveau_filiere_id: 9002 };
const filC = { filiere_id: 9003, filiere_nom: 'Autre filière fictive', filiere_sigle: 'FICTIF SIGLE TRES LONG A TRONQUER/[X]', niveau_filiere_id: 9003 };
let id = 0;
const ligne = (fil, niveau, champs) => ({ ...base, ...fil, niveau_libelle: niveau, id: 900000 + (++id), ...champs });
const brutes = [
  ligne(filA, 'BTS 1', { nom: 'FICTIF-A2 ZEBRE', prenoms: 'Dernier alphabétique', date_naissance: '2006-03-25', lieu_naissance: 'abidjan', ip_ministere: 'FICT0101010001', code_unique: 'FICU0000000001' }),
  ligne(filA, 'BTS 1', { nom: 'fictif-a2 alpha', prenoms: '  éloïse   marie  ', date_naissance: '2007-12-01', lieu_naissance: '  Grand-Bassam  ', ip_ministere: '   ', code_unique: 'FICU0000000002' }),
  ligne(filA, 'BTS 1', { nom: 'FICTIF-A2 SANS-IDENTIFIANT', prenoms: 'Aucun', date_naissance: '2005-01-31', lieu_naissance: 'Bouaké', ip_ministere: null, code_unique: '  ' }),
  ligne(filA, 'BTS 1', { nom: 'FICTIF-A2 REMPLISSAGE', prenoms: 'Zéros', date_naissance: null, lieu_naissance: 'Yamoussoukro', ip_ministere: '00000', code_unique: 'FICU0000000004' }),
  ligne(filA, 'BTS 1', { nom: 'FICTIF-A2 PARTAGE-UN', prenoms: 'Doublon', date_naissance: '1930-06-15', lieu_naissance: '', ip_ministere: 'FICT9999999999', code_unique: 'FICU0000000005' }),
  ligne(filA, 'BTS 2', { nom: 'FICTIF-A2 PARTAGE-DEUX', prenoms: 'Doublon', date_naissance: '2004-02-29', lieu_naissance: 'Korhogo', ip_ministere: 'fict9999999999', code_unique: 'FICU0000000006' }),
  ligne(filA, 'BTS 2', { nom: 'FICTIF-A2 NEANT', prenoms: 'Texte', date_naissance: '2004-07-04', lieu_naissance: 'Man', ip_ministere: 'NEANT', code_unique: 'FICU0000000007' }),
  ligne(filB, 'LICENCE 1', { nom: 'FICTIF-A2 NOM EXTREMEMENT LONG POUR VERIFIER QUE RIEN N EST TRONQUE', prenoms: 'Jean-Baptiste Kouadio Emmanuel Désiré', date_naissance: '2003-10-10', lieu_naissance: 'San-Pédro', ip_ministere: 'FICT0202020002', code_unique: null, site_dossier: 2 }),
  ligne(filC, 'LICENCE 1', { nom: 'FICTIF-A2 MEME-SIGLE', prenoms: 'Feuille dédoublonnée', date_naissance: '2003-01-01', lieu_naissance: 'Daloa', ip_ministere: 'FICT0303030003', code_unique: null, niveau_filiere_id: 9999 }),
];
const partages = new Map([['FICT9999999999', 2]]);
const lignes = brutes.map(b => listes._analyserLigne(b, partages));

// ── Analyse ligne à ligne ─────────────────────────────────────────────────────
const parNom = (n) => lignes.find(l => l.nom === n);
verifier(parNom('FICTIF-A2 ZEBRE').identifiant_officiel === 'FICT0101010001' && parNom('FICTIF-A2 ZEBRE').source_identifiant === 'ip_ministere', 'IP : ip_ministere prioritaire');
verifier(parNom('FICTIF-A2 ALPHA').identifiant_officiel === 'FICU0000000002' && parNom('FICTIF-A2 ALPHA').source_identifiant === 'code_unique', 'IP : ip_ministere fait d’espaces → repli code_unique');
verifier(parNom('FICTIF-A2 SANS-IDENTIFIANT').identifiant_officiel === null && parNom('FICTIF-A2 SANS-IDENTIFIANT').anomalies.includes('identifiant_absent'), 'IP : les deux absents → vide + anomalie (pas d’invention)');
verifier(parNom('FICTIF-A2 REMPLISSAGE').identifiant_officiel === '00000' && parNom('FICTIF-A2 REMPLISSAGE').anomalies.includes('identifiant_remplissage'), 'IP : remplissage 00000 exporté tel quel + anomalie');
verifier(parNom('FICTIF-A2 NEANT').anomalies.includes('identifiant_remplissage'), 'IP : NEANT → anomalie remplissage');
verifier(parNom('FICTIF-A2 PARTAGE-UN').anomalies.includes('identifiant_partage') && parNom('FICTIF-A2 PARTAGE-DEUX').anomalies.includes('identifiant_partage'), 'IP partagée (casse ignorée) → anomalie sur les deux dossiers');
verifier(parNom('FICTIF-A2 ALPHA').prenoms === 'ÉLOÏSE MARIE' && parNom('FICTIF-A2 ALPHA').lieu_naissance === 'GRAND-BASSAM', 'Normalisation : trim, espaces réduits, majuscules, accents conservés');
verifier(parNom('FICTIF-A2 REMPLISSAGE').anomalies.includes('date_naissance_absente'), 'Date absente → anomalie');
verifier(parNom('FICTIF-A2 PARTAGE-UN').anomalies.includes('date_naissance_improbable') && parNom('FICTIF-A2 PARTAGE-UN').anomalies.includes('lieu_naissance_absent'), 'Date improbable et lieu absent → anomalies');
verifier(lignes.find(l => l.nom.startsWith('FICTIF-A2 NOM EXTREMEMENT')).anomalies.includes('site_dossier_incoherent'), 'Site du dossier ≠ site du niveau (année en cours) → anomalie');
verifier(parNom('FICTIF-A2 MEME-SIGLE').anomalies.includes('niveau_autre_filiere'), 'Niveau d’une autre filière → anomalie');

async function produire(nomFichier, { codeEp, inclureAnomalies }) {
  if (codeEp) process.env.MINISTERE_CODE_EP = codeEp; else delete process.env.MINISTERE_CODE_EP;
  const entete = listes.enteteFichier();
  const groupes = listes.regrouperParListe(lignes);
  const { workbook, feuilles, anomalies } = excel.construireClasseur(groupes, entete, { inclureAnomalies });
  const chemin = path.join(SORTIE, nomFichier);
  await workbook.xlsx.writeFile(chemin);
  return { chemin, feuilles, anomalies, entete };
}

const norm = (n) => String(n || '').replace(/^"+|"+$/g, '');
const styleDe = (cell) => ({
  font: cell.font ? `${norm(cell.font.name)}|${cell.font.size ?? 10}|${cell.font.bold ? 'gras' : ''}` : '(aucune)',
  fill: cell.fill && cell.fill.type === 'pattern' && cell.fill.pattern === 'solid' ? cell.fill.fgColor?.argb : 'aucun',
  border: ['left', 'right', 'top', 'bottom'].filter(c => cell.border?.[c]?.style === 'thin').join('+') || 'aucune',
  h: cell.alignment?.horizontal || 'general',
});

(async () => {
  fs.mkdirSync(SORTIE, { recursive: true });
  const sansCode = await produire('export_fictif_sans_code_ep.xlsx', { codeEp: null, inclureAnomalies: true });
  const avecCode = await produire('export_fictif_avec_code_ep.xlsx', { codeEp: 'FICTIF-EP-000', inclureAnomalies: false });

  const modele = new ExcelJS.Workbook(); await modele.xlsx.readFile(MODELE);
  const wm = modele.worksheets[0];
  const wb = new ExcelJS.Workbook(); await wb.xlsx.readFile(sansCode.chemin);
  const wb2 = new ExcelJS.Workbook(); await wb2.xlsx.readFile(avecCode.chemin);

  // ── Feuilles ──
  const noms = wb.worksheets.map(w => w.name);
  journal.push(`Feuilles (avec anomalies) : ${JSON.stringify(noms)}`);
  verifier(noms.length === 5 && noms[4] === 'ANOMALIES', 'Une feuille par filière × niveau (4) + ANOMALIES en dernier', noms.join(' | '));
  // Ordre : école, NOM de filière (AUTRE… < FILIERE… < GÉNIE…), puis niveau en ordre naturel.
  verifier(wb.worksheets.slice(0, 4).map(w => `${w.getCell('C3').value} / ${w.getCell('C4').value}`).join('|')
    === ['AUTRE FILIÈRE FICTIVE / LICENCE 1', 'FILIERE FICTIVE AU NOM TRES LONG POUR TRONQUER LE NOM DE FEUILLE / LICENCE 1',
      'GÉNIE FICTIF OPTION BÂTIMENT / BTS 1', 'GÉNIE FICTIF OPTION BÂTIMENT / BTS 2'].join('|'), 'Ordre des feuilles : filière (nom) puis niveau naturel');
  verifier(noms.every(n => n.length <= 31 && !/[[\]:*?/\\]/.test(n)) && new Set(noms.map(n => n.toUpperCase())).size === noms.length, 'Noms de feuilles : ≤ 31 caractères, sans caractère interdit, uniques (même sigle dédoublonné)');
  verifier(wb2.worksheets.map(w => w.name).includes('ANOMALIES') === false, 'Sans inclure_anomalies : pas de feuille ANOMALIES');

  // ── En-tête et valeurs ──
  const ws = wb.getWorksheet('FICTIF-GB BTS 1');
  const ws2 = wb2.getWorksheet('FICTIF-GB BTS 1');
  verifier(['A1', 'A2', 'A3', 'A4'].map(a => ws.getCell(a).value).join('|') === ['A1', 'A2', 'A3', 'A4'].map(a => wm.getCell(a).value).join('|'), 'Libellés A1:A4 identiques au modèle', ['A1', 'A2', 'A3', 'A4'].map(a => ws.getCell(a).value).join(' / '));
  verifier(String(ws.getCell('C1').value) === String(wm.getCell('C1').value).trim(), 'C1 = libellé établissement du modèle (dérivé de ETABLISSEMENT.nom)', String(ws.getCell('C1').value));
  verifier(ws.getCell('C2').value === null && sansCode.feuilles.length === 4, 'CODE EP non configuré → C2 vide');
  verifier(ws2.getCell('C2').value === 'FICTIF-EP-000', 'CODE EP configuré → C2 = MINISTERE_CODE_EP');
  verifier(ws.getCell('C3').value === 'GÉNIE FICTIF OPTION BÂTIMENT' && ws.getCell('C4').value === 'BTS 1', 'C3 = filière (majuscules, accents conservés), C4 = niveau');
  const entetes = []; for (let c = 1; c <= 7; c++) entetes.push(ws.getRow(8).getCell(c).value);
  const entetesModele = []; for (let c = 1; c <= 7; c++) entetesModele.push(wm.getRow(8).getCell(c).value);
  verifier(entetes.join('|') === entetesModele.join('|'), 'Ligne 8 : en-têtes identiques au modèle', entetes.join(' | '));
  verifier([5, 6, 7].every(r => [1, 2, 3, 4, 5, 6, 7].every(c => ws.getRow(r).getCell(c).value === null)), 'Lignes 5 à 7 vides');

  // ── Fusions, largeurs, hauteurs ──
  const fusions = Object.keys(ws._merges).sort().join(',');
  const fusionsModele = Object.keys(wm._merges).sort().join(',');
  verifier(fusions === fusionsModele, 'Fusions identiques au modèle', fusions);
  const largeurs = [1, 2, 3, 4, 5, 6, 7].map(c => ws.getColumn(c).width);
  const largeursModele = [1, 2, 3, 4, 5, 6, 7].map(c => wm.getColumn(c).width ?? wm.properties.defaultColWidth);
  const attenduesLargeurs = largeursModele.map((w, i) => (i === 4 ? excel.constantes.LARGEUR_DATE : w));
  verifier(largeursModele[4] === excel.constantes.LARGEUR_MODELE_DATE && largeurs.join('|') === attenduesLargeurs.join('|'),
    'Largeurs A..G = modèle, sauf E élargie (9.88 → 10.63, dates lisibles dans Excel)', largeurs.join(' / '));
  verifier([1, 4, 8, 9, 12].every(r => ws.getRow(r).height === 15.75), 'Hauteur des lignes 15.75');

  // ── Styles, cellule par cellule, contre le modèle (lignes 1 à 9) ──
  const ecarts = [];
  for (let r = 1; r <= 9; r++) {
    for (const col of ['A', 'B', 'C', 'D', 'E', 'F', 'G']) {
      const a = styleDe(ws.getCell(`${col}${r}`)); const m = styleDe(wm.getCell(`${col}${r}`));
      // Cellules sans police dans le modèle (police vide <font/>) : sans valeur, sans effet visible.
      const champs = m.font === '|10|' || m.font === '(aucune)' ? ['fill', 'border', 'h'] : ['font', 'fill', 'border', 'h'];
      for (const k of champs) if (a[k] !== m[k]) ecarts.push(`${col}${r}.${k} : export=${a[k]} modèle=${m[k]}`);
    }
  }
  journal.push(`Écarts de style lignes 1-9 : ${ecarts.length ? ecarts.join(' ; ') : 'aucun'}`);
  verifier(ecarts.length === 0, 'Styles lignes 1 à 9 (police, taille, gras, fond, bordures, alignement) identiques au modèle', `${ecarts.length} écart(s)`);
  verifier(norm(ws.getCell('C3').font.name) === 'Times New Roman' && !ws.getCell('C3').font.bold && ws.getCell('C1').font.name === 'Arial' && ws.getCell('C1').font.bold, 'Particularité du modèle reproduite : C3/C4 en Times New Roman, C1/C2 en Arial 11 gras');
  verifier(ws.getCell('A8').fill.fgColor.argb === 'FFFFFF00', 'Ligne 8 sur fond jaune FFFF00');

  // ── Données ──
  const donnees = (w) => { const out = []; for (let r = 9; r <= w.rowCount; r++) out.push([1, 2, 3, 4, 5, 6, 7].map(c => w.getRow(r).getCell(c).value)); return out; };
  const d1 = donnees(ws);
  verifier(d1.length === 5 && d1.every((l, i) => l[0] === i + 1), 'Feuille 1 : 5 lignes, N° 1..5 à partir de la ligne 9');
  verifier(d1.map(l => l[2]).join('|') === ['FICTIF-A2 ALPHA', 'FICTIF-A2 PARTAGE-UN', 'FICTIF-A2 REMPLISSAGE', 'FICTIF-A2 SANS-IDENTIFIANT', 'FICTIF-A2 ZEBRE'].join('|'), 'Tri NOM puis PRÉNOMS (casse ignorée)');
  verifier(d1[3][1] === null, 'IP absente → cellule B vide');
  verifier(d1[0][1] === 'FICU0000000002' && d1[2][1] === '00000', 'IP : repli code_unique et remplissage exportés');
  const e9 = ws.getCell('E9');
  verifier(e9.value instanceof Date && e9.value.toISOString() === '2007-12-01T00:00:00.000Z' && e9.numFmt === 'dd/mm/yyyy', 'Date : vraie date Excel en UTC, format dd/mm/yyyy', `${e9.value?.toISOString?.()} ${e9.numFmt}`);
  verifier(d1[2][4] === null, 'Date absente → cellule E vide');
  verifier(d1.every(l => l[6] === null), 'EMARGEMENT vide');
  const dernier = ws.getCell(`G${8 + d1.length}`);
  verifier(styleDe(dernier).border === 'left+right+top+bottom' && styleDe(ws.getCell(`A${8 + d1.length}`)).h === 'right', 'Dernière ligne bordée, N° aligné à droite');
  const long = wb.worksheets[1]; const longNom = long.getCell('C9').value;
  verifier(longNom === 'FICTIF-A2 NOM EXTREMEMENT LONG POUR VERIFIER QUE RIEN N EST TRONQUE' && long.getCell('D9').value === 'JEAN-BAPTISTE KOUADIO EMMANUEL DÉSIRÉ', 'Noms longs conservés en entier');

  // ── Feuille ANOMALIES ──
  const wa = wb.getWorksheet('ANOMALIES');
  const anomalies = donnees(wa).length; // à partir de la ligne 9 : on relit plutôt tout
  const lignesA = []; for (let r = 2; r <= wa.rowCount; r++) lignesA.push([1, 2, 3, 4, 5, 6, 7, 8].map(c => wa.getRow(r).getCell(c).value));
  journal.push(`Feuille ANOMALIES : ${lignesA.length} ligne(s) ; codes = ${JSON.stringify(lignesA.map(l => l[6]))}`);
  verifier(lignesA[0][0] === '(fichier)' && lignesA[0][6] === 'code_ep_non_configure', 'ANOMALIES : CODE EP non configuré en tête');
  const absent = lignesA.find(l => l[6] === 'identifiant_absent');
  verifier(absent && absent[0] === 'FICTIF-GB BTS 1' && absent[1] === 12 && absent[2] === 4, 'ANOMALIES : identifiant absent localisé (feuille, ligne Excel 12, N° 4)', absent ? absent.slice(0, 3).join(' / ') : 'introuvable');
  verifier(lignesA.length === 1 + lignes.reduce((n, l) => n + l.anomalies.length, 0) && sansCode.anomalies === lignesA.length, 'ANOMALIES : une ligne par anomalie', `${lignesA.length} ligne(s)`);
  void anomalies;

  // ── XML brut : mise en page, formats, en-tête de feuille ──
  const zip = await JSZip.loadAsync(fs.readFileSync(sansCode.chemin));
  const sheet1 = await zip.file('xl/worksheets/sheet1.xml').async('string');
  const styles = await zip.file('xl/styles.xml').async('string');
  const workbookXml = await zip.file('xl/workbook.xml').async('string');
  verifier(/<pageSetup[^>]*paperSize="9"[^>]*orientation="landscape"[^>]*/.test(sheet1) || (/paperSize="9"/.test(sheet1) && /orientation="landscape"/.test(sheet1)), 'Mise en page : A4 paysage');
  verifier(/<pageSetUpPr[^>]*fitToPage="1"/.test(sheet1) && /fitToWidth="1"/.test(sheet1) && /fitToHeight="0"/.test(sheet1), 'Mise en page : 1 page de large, hauteur automatique');
  verifier(/_xlnm\.Print_Titles[^<]*<\/definedName>|_xlnm\.Print_Titles/.test(workbookXml) && /\$8:\$8/.test(workbookXml), 'Impression : ligne 8 répétée (Print_Titles)');
  verifier(/defaultRowHeight="15.75"/.test(sheet1), 'sheetFormatPr defaultRowHeight = 15.75');
  verifier(/formatCode="dd\/mm\/yyyy"/.test(styles), 'styles.xml : format dd/mm/yyyy');
  verifier(/<mergeCell ref="A1:B1"\/>/.test(sheet1) && /<mergeCell ref="C4:G4"\/>/.test(sheet1), 'XML : fusions A1:B1 … C4:G4');
  journal.push(`Fichiers produits : ${sansCode.chemin} ; ${avecCode.chemin}`);

  journal.push(`\nBILAN : ${ok} OK, ${ko} KO`);
  console.log(`\nBILAN : ${ok} OK, ${ko} KO`);
  fs.writeFileSync(path.join(SORTIE, 'preuve_tests_export.txt'), journal.join('\n') + '\n', 'utf8');
  process.exit(ko ? 1 : 0);
})().catch(e => { console.error('ERREUR', e); process.exit(2); });

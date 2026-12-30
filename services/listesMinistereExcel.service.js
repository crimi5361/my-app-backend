// Export Excel des listes transmises au ministère : reproduction du modèle ministériel.
//
// Fonction PURE : elle reçoit des listes déjà constituées (services/listesMinistere.service.js)
// et rend un classeur. Ni base de données ni requête HTTP ici, pour pouvoir la tester sur
// des données fictives.
//
// Modèle relevé (feuille unique, export Google Sheets) :
//   - lignes 1-4 : libellé en A:B fusionnées (ETABLISSEMENT, CODE EP, FILIERE, NIVEAU),
//     valeur en C:G fusionnées ;
//   - lignes 5-7 vides ; ligne 8 : en-têtes sur fond jaune ; données à partir de la ligne 9 ;
//   - largeurs B..G = 15.63 / 62.88 / 33 / 9.88 / 17.25 / 43.5, A = largeur par défaut
//     12.63 (E élargie à 10.63, voir LARGEUR_DATE) ; hauteur de ligne 15.75 ; police par défaut du classeur Arial 10.
// Reproduction FIDÈLE, y compris une particularité du modèle : les valeurs FILIERE et
// NIVEAU (C3, C4) sont en Times New Roman non gras, alors que C1/C2 sont en Arial 11 gras.
//
// Choix de normalisation (arbitrage du chantier) :
//   - date de naissance : vraie date Excel au format dd/mm/yyyy, construite en UTC depuis
//     la chaîne 'YYYY-MM-DD'. Le modèle mélangeait des dates numériques mm/dd/yyyy et du
//     texte jj/mm/aaaa ;
//   - une feuille par couple (filière, niveau) : l'en-tête du modèle ne porte qu'une
//     filière et un niveau ;
//   - mise en page : A4 paysage, ajustée à 1 page de large, ligne 8 répétée à l'impression ;
//   - feuille ANOMALIES : seulement si elle est demandée (elle contient des informations
//     internes qui n'ont pas à partir au ministère).
const ExcelJS = require('exceljs');
const { ANOMALIES } = require('./listesMinistere.service');

const NOIR = { argb: 'FF000000' };
const FIN = { style: 'thin', color: NOIR };
const BORDURE = {
  tout: { left: FIN, right: FIN, top: FIN, bottom: FIN },
  gauche: { left: FIN, top: FIN, bottom: FIN },
  droite: { right: FIN, top: FIN, bottom: FIN },
  hautBas: { top: FIN, bottom: FIN },
};
const FOND_BLANC = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFFFFF' }, bgColor: { argb: 'FFFFFFFF' } };
const FOND_JAUNE = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFFF00' }, bgColor: { argb: 'FFFFFF00' } };
const police = (name, size, bold = false) => ({ name, size, bold, color: NOIR });
const POLICE = {
  libelle: police('Arial', 11, true),         // A1:A4, C1, C2
  valeurTimes: police('Times New Roman', 10), // C3, C4 (particularité du modèle)
  vide: police('Calibri', 12, true),          // lignes 5-7
  arial10: police('Arial', 10),               // N°, EMARGEMENT, G5:G7
  entete: police('Calibri', 12, true),        // ligne 8
  calibri11: police('Calibri', 11),           // IP, date, lieu
  calibri12: police('Calibri', 12),           // nom, prénoms
};
const BAS = { vertical: 'bottom', wrapText: false };
const FORMAT_DATE = 'dd/mm/yyyy';

// Largeurs A..G du modèle, à UNE exception près : la colonne E (date). Avec ses 9.88, le
// modèle affiche dans Excel « ######## » pour TOUTES ses dates numériques (constaté par
// automatisation COM : 19 sur 19). Il a été conçu sous Google Sheets, qui affiche
// autrement. Une date jj/mm/aaaa en Calibri 11 demande 9.5 caractères affichés, soit
// environ 10.5 en largeur stockée : 10.63 laisse une marge. Seul écart volontaire au modèle.
const LARGEUR_MODELE_DATE = 9.88;
const LARGEUR_DATE = 10.63;
const LARGEURS = [12.63, 15.63, 62.88, 33, LARGEUR_DATE, 17.25, 43.5]; // A..G
const HAUTEUR_LIGNE = 15.75;
const LIGNE_ENTETES = 8;
const PREMIERE_LIGNE_DONNEES = 9;
const ENTETES = ['N°', 'IDENT. PERM (IP)', 'NOM', 'PRENOM (S)', 'NE (E) LE', 'LIEU DE NAISSANCE', 'EMARGEMENT'];
const LIBELLES_ENTETE = ['ETABLISSEMENT', 'CODE EP', 'FILIERE', 'NIVEAU'];
const COLONNES = ['A', 'B', 'C', 'D', 'E', 'F', 'G'];
const NOM_FEUILLE_ANOMALIES = 'ANOMALIES';

function styler(cellule, { font, fill, border, alignment, numFmt }) {
  if (font) cellule.font = font;
  if (fill) cellule.fill = fill;
  if (border) cellule.border = border;
  cellule.alignment = { ...BAS, ...(alignment || {}) };
  if (numFmt) cellule.numFmt = numFmt;
}

// 'YYYY-MM-DD' → Date à minuit UTC. ExcelJS convertit en numéro de série depuis
// getTime() : on obtient un jour entier, sans décalage de fuseau.
function dateUtc(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''));
  if (!m) return null;
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
}

// Nom de feuille Excel : 31 caractères au plus, sans []:*?/\, sans apostrophe en bord,
// unique (insensible à la casse).
function nomFeuille(base, dejaPris) {
  let nom = String(base || 'LISTE').replace(/[[\]:*?/\\]/g, ' ').replace(/\s+/g, ' ').trim()
    .replace(/^'+|'+$/g, '') || 'LISTE';
  nom = nom.slice(0, 31).trim();
  let candidat = nom;
  let i = 2;
  while (dejaPris.has(candidat.toUpperCase()) || candidat.toUpperCase() === NOM_FEUILLE_ANOMALIES) {
    const suffixe = ` (${i++})`;
    candidat = nom.slice(0, 31 - suffixe.length).trim() + suffixe;
  }
  dejaPris.add(candidat.toUpperCase());
  return candidat;
}

function ecrireEntete(ws, { etablissement, codeEp, filiere, niveau }) {
  const valeurs = [etablissement, codeEp, filiere, niveau];
  for (let r = 1; r <= 4; r++) {
    ws.getRow(r).height = HAUTEUR_LIGNE;
    // `mergeCells` ferait PARTAGER à toutes les cellules fusionnées l'objet de style de la
    // cellule maîtresse : la dernière bordure posée (celle de B ou de G) s'appliquerait
    // alors à toute la plage. Sans style, chaque cellule garde le sien, comme dans le modèle.
    ws.mergeCellsWithoutStyle(`A${r}:B${r}`);
    ws.mergeCellsWithoutStyle(`C${r}:G${r}`);
    const a = ws.getCell(`A${r}`);
    a.value = LIBELLES_ENTETE[r - 1];
    styler(a, { font: POLICE.libelle, fill: FOND_BLANC, border: BORDURE.gauche });
    styler(ws.getCell(`B${r}`), { border: BORDURE.droite });
    const c = ws.getCell(`C${r}`);
    c.value = valeurs[r - 1] ? valeurs[r - 1] : null;
    styler(c, { font: r <= 2 ? POLICE.libelle : POLICE.valeurTimes, fill: FOND_BLANC, border: BORDURE.hautBas });
    for (const col of ['D', 'E', 'F']) styler(ws.getCell(`${col}${r}`), { border: BORDURE.hautBas });
    styler(ws.getCell(`G${r}`), { border: BORDURE.droite });
  }
  for (let r = 5; r <= 7; r++) {
    ws.getRow(r).height = HAUTEUR_LIGNE;
    for (const col of COLONNES) {
      const cell = ws.getCell(`${col}${r}`);
      if (col === 'G') styler(cell, { font: POLICE.arial10, fill: FOND_BLANC });
      else styler(cell, { font: POLICE.vide, fill: FOND_BLANC, alignment: col === 'E' ? { horizontal: 'left' } : undefined });
    }
  }
  const ligne8 = ws.getRow(LIGNE_ENTETES);
  ligne8.height = HAUTEUR_LIGNE;
  ENTETES.forEach((texte, i) => {
    const cell = ligne8.getCell(i + 1);
    cell.value = texte;
    styler(cell, {
      font: POLICE.entete, fill: FOND_JAUNE, border: BORDURE.tout,
      alignment: i === 0 ? { horizontal: 'left' } : undefined,
    });
  });
}

// Règle ministérielle : toute valeur TEXTUELLE des colonnes B..G (IDENT. PERM (IP) → EMARGEMENT)
// sort en MAJUSCULES, quelle que soit sa casse en base. Appliquée ici, à l'écriture du
// classeur, sur une copie : ni la base ni les lignes reçues ne sont modifiées. Seules les
// chaînes sont converties — dates (objets Date), nombres et cellules vides passent tels quels.
// Locale fr-FR : les accents sont conservés (é → É, ç → Ç, ï → Ï).
function enMajuscules(valeur) {
  return typeof valeur === 'string' ? valeur.toLocaleUpperCase('fr-FR') : valeur;
}
const PREMIERE_COLONNE_MAJUSCULES = 2; // B = IDENT. PERM (IP)

function ecrireLignes(ws, lignes) {
  lignes.forEach((l, i) => {
    const row = ws.getRow(PREMIERE_LIGNE_DONNEES + i);
    row.height = HAUTEUR_LIGNE;
    const cellules = [
      { v: i + 1, font: POLICE.arial10, alignment: { horizontal: 'right' } },
      { v: l.identifiant_officiel || null, font: POLICE.calibri11 },
      { v: l.nom || null, font: POLICE.calibri12 },
      { v: l.prenoms || null, font: POLICE.calibri12 },
      { v: dateUtc(l.date_naissance), font: POLICE.calibri11, alignment: { horizontal: 'left' }, numFmt: FORMAT_DATE },
      { v: l.lieu_naissance || null, font: POLICE.calibri11 },
      { v: null, font: POLICE.arial10 }, // EMARGEMENT : laissé vide (signature manuscrite)
    ];
    cellules.forEach((c, j) => {
      const cell = row.getCell(j + 1);
      cell.value = j + 1 >= PREMIERE_COLONNE_MAJUSCULES ? enMajuscules(c.v) : c.v;
      styler(cell, { font: c.font, fill: FOND_BLANC, border: BORDURE.tout, alignment: c.alignment, numFmt: c.numFmt });
    });
  });
}

function ajouterFeuilleListe(wb, nom, groupe, entete) {
  const ws = wb.addWorksheet(nom, {
    properties: { defaultRowHeight: HAUTEUR_LIGNE, defaultColWidth: LARGEURS[0] },
    pageSetup: {
      paperSize: 9, // A4
      orientation: 'landscape',
      fitToPage: true,
      fitToWidth: 1,
      fitToHeight: 0, // autant de pages que nécessaire en hauteur
      printTitlesRow: `${LIGNE_ENTETES}:${LIGNE_ENTETES}`,
      horizontalCentered: true,
      margins: { left: 0.4, right: 0.4, top: 0.5, bottom: 0.5, header: 0.3, footer: 0.3 },
    },
  });
  LARGEURS.forEach((w, i) => { ws.getColumn(i + 1).width = w; });
  ecrireEntete(ws, {
    etablissement: entete.etablissement,
    codeEp: entete.code_ep,
    filiere: groupe.filiere_nom,
    niveau: groupe.niveau_libelle,
  });
  ecrireLignes(ws, groupe.lignes);
  return ws;
}

// Feuille interne (facultative) : une ligne par anomalie, avec la feuille et la ligne
// Excel concernées. Les anomalies de niveau fichier (CODE EP) figurent en tête.
function ajouterFeuilleAnomalies(wb, references, entete) {
  const ws = wb.addWorksheet(NOM_FEUILLE_ANOMALIES, {
    properties: { defaultRowHeight: HAUTEUR_LIGNE },
    pageSetup: { paperSize: 9, orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0, printTitlesRow: '1:1' },
  });
  const colonnes = [
    ['Feuille', 24], ['Ligne Excel', 11], ['N°', 6], ['NOM', 28], ['PRENOM (S)', 30],
    ['IDENT. PERM (IP)', 18], ['Anomalie', 26], ['Détail', 70],
  ];
  colonnes.forEach(([, w], i) => { ws.getColumn(i + 1).width = w; });
  const tete = ws.getRow(1);
  colonnes.forEach(([t], i) => {
    const cell = tete.getCell(i + 1);
    cell.value = t;
    styler(cell, { font: POLICE.entete, fill: FOND_JAUNE, border: BORDURE.tout });
  });
  const lignes = [];
  if (!entete.code_ep_configure) {
    lignes.push(['(fichier)', 2, null, null, null, null, 'code_ep_non_configure', ANOMALIES.code_ep_non_configure]);
  }
  for (const ref of references) {
    for (const code of ref.ligne.anomalies) {
      // NOM, PRENOM (S), IDENT. PERM (IP) : mêmes valeurs, même casse que dans les feuilles de liste.
      lignes.push([ref.feuille, ref.ligneExcel, ref.numero, enMajuscules(ref.ligne.nom || null), enMajuscules(ref.ligne.prenoms || null),
        enMajuscules(ref.ligne.identifiant_officiel || null), code, ANOMALIES[code] || code]);
    }
  }
  if (lignes.length === 0) lignes.push([null, null, null, null, null, null, null, 'Aucune anomalie.']);
  lignes.forEach((valeurs, i) => {
    const row = ws.getRow(2 + i);
    valeurs.forEach((v, j) => {
      const cell = row.getCell(j + 1);
      cell.value = v;
      styler(cell, { font: POLICE.calibri11, border: BORDURE.tout });
    });
  });
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  return lignes.length;
}

/**
 * Construit le classeur.
 * @param {Array} groupes  sortie de regrouperParListe : [{ filiere_nom, filiere_sigle, niveau_libelle, lignes }]
 * @param {object} entete  { etablissement, code_ep, code_ep_configure }
 * @param {object} [options] { inclureAnomalies: boolean }
 * @returns {{ workbook: ExcelJS.Workbook, feuilles: Array<{nom, effectif}>, anomalies: number }}
 */
function construireClasseur(groupes, entete, { inclureAnomalies = false } = {}) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'MyIIPEA';
  wb.created = new Date();
  const pris = new Set();
  const feuilles = [];
  const references = [];
  for (const g of groupes) {
    const nom = nomFeuille(`${g.filiere_sigle || g.filiere_nom} ${g.niveau_libelle}`, pris);
    ajouterFeuilleListe(wb, nom, g, entete);
    feuilles.push({ nom, effectif: g.lignes.length, filiere: g.filiere_nom, niveau: g.niveau_libelle });
    g.lignes.forEach((ligne, i) => {
      if (ligne.anomalies.length) references.push({ feuille: nom, ligneExcel: PREMIERE_LIGNE_DONNEES + i, numero: i + 1, ligne });
    });
  }
  const anomalies = references.reduce((n, r) => n + r.ligne.anomalies.length, 0) + (entete.code_ep_configure ? 0 : 1);
  if (inclureAnomalies) ajouterFeuilleAnomalies(wb, references, entete);
  return { workbook: wb, feuilles, anomalies };
}

// Nom de fichier en ASCII (sans accents ni espaces), lisible et stable.
function nomFichier({ annee, site, filiere, niveau, statut }) {
  const slug = (v) => String(v || '').normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').toUpperCase();
  const morceaux = ['LISTES_MINISTERE', slug(annee), slug(site), slug(filiere), slug(niveau), slug(statut)].filter(Boolean);
  return `${morceaux.join('_')}.xlsx`;
}

module.exports = {
  construireClasseur,
  nomFichier,
  dateUtc,
  nomFeuille,
  constantes: { LARGEURS, LARGEUR_DATE, LARGEUR_MODELE_DATE, HAUTEUR_LIGNE, LIGNE_ENTETES, PREMIERE_LIGNE_DONNEES, ENTETES, LIBELLES_ENTETE, FORMAT_DATE, NOM_FEUILLE_ANOMALIES },
};

// Listes transmises au ministère : population des étudiants, filtres, anomalies.
//
// Ce service fournit la population au tableau de consultation ET à l'export Excel
// (services/listesMinistereExcel.service.js). Les deux passent par
// `construirePopulation`, si bien que le fichier contient exactement ce que l'écran
// affiche avec les mêmes filtres.
//
// ─────────────────────────────────────────────────────────────────────────────
// SOURCE : vue_position_academique
// ─────────────────────────────────────────────────────────────────────────────
// Pour une année close, seule la vue retrouve la position de l'étudiant : niveau,
// filière et STATUT D'AFFECTATION figés dans historique_inscription (ligne « cloture »).
// `etudiant.statut_scolaire` porte la valeur actuelle, qui peut avoir changé depuis
// (un changement de cycle à la réinscription repasse l'étudiant en « Non affecté »,
// voir reinscription.controller.js). `inscription_annuelle` est une table morte
// (docs/audit-integration-A-B/AUDIT_SCHEMA_POSTGRESQL_A.md §3.7).
//
// Site HISTORIQUE lu sur le niveau de la position (`niveau.site_id`), école lue sur la
// filière de la position, comme services/attestationData.service.js.
//
// Doublons : la vue donne une ligne par couple (étudiant, année), sauf si un même
// étudiant avait deux lignes « cloture » pour une année. `DISTINCT ON (v.id)` écarte
// ce cas, et `controlerUnicite` le vérifie une seconde fois.
//
// ─────────────────────────────────────────────────────────────────────────────
// IDENT. PERM (IP)
// ─────────────────────────────────────────────────────────────────────────────
// La règle partagée `obtenirIdentifiantOfficiel` (ip_ministere, sinon code_unique,
// sinon rien) est appelée telle quelle, au moment de constituer la liste. Elle n'est
// jamais réécrite en SQL. Aucun identifiant n'est généré, rien n'est écrit en base.
// Une absence ou une valeur de remplissage est SIGNALÉE (anomalie), jamais corrigée.
const db = require('../config/db.config');
const { obtenirIdentifiantOfficiel } = require('./identifiantEtudiant.service');
const { ETABLISSEMENT } = require('../config/carteEtudiante.config');

// Plafond de sécurité. Un site sur une année tourne aujourd'hui autour de 7 200 inscrits.
const LIGNES_MAX = 20000;
const LIMITE_PAGE_DEFAUT = 50;
const LIMITE_PAGE_MAX = 200;

// Statuts d'affectation. Les alias sans accent rendent les URL plus simples à écrire.
const STATUTS = Object.freeze({ AFFECTE: 'Affecté', NON_AFFECTE: 'Non affecté' });
const STATUT_DEFAUT = STATUTS.AFFECTE;
const ALIAS_STATUT = Object.freeze({
  'affecté': STATUTS.AFFECTE, affecte: STATUTS.AFFECTE,
  'non affecté': STATUTS.NON_AFFECTE, 'non affecte': STATUTS.NON_AFFECTE, non_affecte: STATUTS.NON_AFFECTE,
  tous: null,
});

// Bornes de la date de naissance « improbable » (avertissement, pas un blocage).
const ANNEE_NAISSANCE_MIN = 1940;
const AGE_MIN_A_LA_RENTREE = 14;

// Libellés des anomalies, partagés par l'API, l'écran et la feuille ANOMALIES.
const ANOMALIES = Object.freeze({
  identifiant_absent: "IDENT. PERM (IP) absent : ni ip_ministere ni code_unique",
  identifiant_remplissage: 'IDENT. PERM (IP) de remplissage (zéros ou valeur sans chiffre), exporté tel quel',
  identifiant_partage: "IDENT. PERM (IP) porté par plusieurs dossiers étudiants",
  nom_absent: 'Nom absent',
  prenoms_absents: 'Prénoms absents',
  date_naissance_absente: 'Date de naissance absente',
  date_naissance_improbable: 'Date de naissance improbable',
  lieu_naissance_absent: 'Lieu de naissance absent',
  site_dossier_incoherent: "Site du dossier différent du site du niveau de l'année en cours",
  niveau_autre_filiere: "Niveau rattaché à une autre filière que celle de l'étudiant",
  code_ep_non_configure: 'CODE EP non configuré (variable MINISTERE_CODE_EP) : cellule laissée vide',
});

const TRIS = Object.freeze(['nom', 'prenoms', 'identifiant', 'date_naissance', 'lieu_naissance', 'filiere', 'niveau', 'ecole']);

function erreur(statut, message) {
  const e = new Error(message);
  e.statusCode = statut;
  return e;
}

// ─── Normalisation du texte ────────────────────────────────────────────────────
// Espaces de bord retirés, espaces internes réduits à un seul, majuscules. Les accents
// sont CONSERVÉS et rien n'est tronqué.
function normaliserTexte(valeur) {
  if (valeur === null || valeur === undefined) return '';
  return String(valeur).replace(/\s+/g, ' ').trim().toLocaleUpperCase('fr-FR');
}

// Accents retirés : pour C1 (comme le modèle ministériel) et pour la recherche.
function sansAccents(valeur) {
  return String(valeur ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '');
}

// C1 vient de la constante officielle de l'établissement : aucun nouveau littéral.
function libelleEtablissement() {
  return sansAccents(normaliserTexte(ETABLISSEMENT.nom));
}

// CODE EP : introuvable en base comme dans le code. Il vient donc de la configuration
// d'environnement. S'il est absent, la cellule reste vide et l'export le signale.
function codeEp() {
  const v = String(process.env.MINISTERE_CODE_EP ?? '').trim();
  return v || null;
}

function enteteFichier() {
  const code = codeEp();
  return { etablissement: libelleEtablissement(), code_ep: code, code_ep_configure: code !== null };
}

// ─── Périmètre ─────────────────────────────────────────────────────────────────
function exigerPerimetre(perimetre) {
  const siteId = Number(perimetre?.siteId);
  if (!Number.isInteger(siteId) || siteId <= 0) throw new Error('Périmètre de site manquant.');
  const e = perimetre.ecoleScope;
  const ecoleScope = e === null || e === undefined ? null : Number(e);
  if (ecoleScope !== null && (!Number.isInteger(ecoleScope) || ecoleScope <= 0)) {
    throw new Error("Périmètre d'école invalide.");
  }
  return { siteId, ecoleScope };
}

// ─── Lecture et validation des filtres ─────────────────────────────────────────
function entierPositif(valeur, nom, { obligatoire = false } = {}) {
  if (valeur === undefined || valeur === null || String(valeur).trim() === '') {
    if (obligatoire) throw erreur(400, `Paramètre « ${nom} » obligatoire.`);
    return null;
  }
  const n = Number(valeur);
  if (!Number.isInteger(n) || n <= 0) throw erreur(400, `Paramètre « ${nom} » invalide.`);
  return n;
}

function lireStatut(valeur) {
  if (valeur === undefined || valeur === null || String(valeur).trim() === '') return STATUT_DEFAUT;
  const brut = String(valeur).trim();
  if (brut === STATUTS.AFFECTE || brut === STATUTS.NON_AFFECTE) return brut;
  const cle = brut.toLocaleLowerCase('fr-FR');
  if (Object.prototype.hasOwnProperty.call(ALIAS_STATUT, cle)) return ALIAS_STATUT[cle];
  throw erreur(400, "Paramètre « statut » invalide (Affecté, Non affecté ou tous).");
}

// Les paramètres de requête ne peuvent que RESTREINDRE le périmètre du jeton, jamais
// l'élargir. Un site ou une école hors périmètre est refusé explicitement (403) plutôt
// qu'ignoré, pour qu'un appel erroné ne passe pas pour une liste vide.
function lireFiltres(query, perimetre, { anneeObligatoire = true } = {}) {
  const { siteId, ecoleScope } = exigerPerimetre(perimetre);
  const q = query || {};

  const siteDemande = entierPositif(q.site_id, 'site_id');
  if (siteDemande !== null && siteDemande !== siteId) {
    throw erreur(403, 'Site hors de votre périmètre.');
  }
  const ecoleDemandee = entierPositif(q.ecole_id, 'ecole_id');
  if (ecoleDemandee !== null && ecoleScope !== null && ecoleDemandee !== ecoleScope) {
    throw erreur(403, 'École hors de votre périmètre.');
  }

  const niveau = q.niveau === undefined || q.niveau === null ? '' : String(q.niveau).replace(/\s+/g, ' ').trim();
  const recherche = q.search === undefined || q.search === null ? '' : String(q.search).trim().slice(0, 100);

  return {
    siteId,
    ecoleScope,
    anneeAcademiqueId: entierPositif(q.annee_academique_id, 'annee_academique_id', { obligatoire: anneeObligatoire }),
    ecoleId: ecoleDemandee,
    filiereId: entierPositif(q.filiere_id, 'filiere_id'),
    niveau: niveau || null,
    statut: lireStatut(q.statut),
    recherche: recherche || null,
  };
}

async function nomSite(siteId) {
  const r = await db.query('SELECT nom FROM site WHERE id = $1', [siteId]);
  return r.rows[0]?.nom ?? `SITE-${siteId}`;
}

async function verifierAnnee(anneeAcademiqueId) {
  const r = await db.query('SELECT id, annee FROM anneeacademique WHERE id = $1', [anneeAcademiqueId]);
  if (r.rows.length === 0) throw erreur(404, 'Année académique introuvable.');
  return r.rows[0];
}

// ─── Population ────────────────────────────────────────────────────────────────
const SQL_POPULATION = `
  SELECT DISTINCT ON (v.id)
         v.id, v.nom, v.prenoms,
         to_char(v.date_naissance, 'YYYY-MM-DD') AS date_naissance,
         v.lieu_naissance, v.ip_ministere, v.code_unique, v.matricule_iipea,
         v.statut_scolaire, v.position_historique,
         v.site_id            AS site_dossier,
         n.site_id,
         d.ecole_id, ec.nom   AS ecole_nom, ec.code AS ecole_code,
         v.id_filiere         AS filiere_id, f.nom AS filiere_nom, f.sigle AS filiere_sigle,
         v.niveau_id, n.libelle AS niveau_libelle, n.filiere_id AS niveau_filiere_id,
         v.annee_academique_id, a.annee AS annee_libelle
  FROM vue_position_academique v
  JOIN niveau n            ON n.id = v.niveau_id
  JOIN filiere f           ON f.id = v.id_filiere
  LEFT JOIN departement d  ON d.id = f.departement_id
  LEFT JOIN ecole ec       ON ec.id = d.ecole_id
  JOIN anneeacademique a   ON a.id = v.annee_academique_id
  WHERE v.annee_academique_id = $1
    AND v.standing = 'Inscrit'
    AND n.site_id = $2                                          -- site du jeton (historique)
    AND ($3::int  IS NULL OR d.ecole_id = $3)                   -- école du jeton
    AND ($4::int  IS NULL OR d.ecole_id = $4)                   -- filtre école
    AND ($5::int  IS NULL OR v.id_filiere = $5)                 -- filtre filière
    AND ($6::text IS NULL OR upper(trim(n.libelle)) = upper($6)) -- filtre niveau (libellé)
    AND ($7::text IS NULL OR v.statut_scolaire = $7)            -- statut d'affectation
  ORDER BY v.id, v.position_historique ASC
`;

// Second contrôle, en JS, de ce que le SQL a filtré : une ligne hors périmètre ici est
// une erreur de programmation (500), jamais une donnée à transmettre.
function controlerPerimetre(lignes, siteId, ecoleScope) {
  const hors = lignes.some(l => Number(l.site_id) !== siteId
    || (ecoleScope !== null && Number(l.ecole_id) !== ecoleScope));
  if (hors) throw erreur(500, 'Incohérence de périmètre détectée : liste interrompue.');
}

function controlerUnicite(lignes) {
  const ids = new Set(lignes.map(l => l.id));
  if (ids.size !== lignes.length) throw erreur(500, 'Doublon d’étudiant détecté : liste interrompue.');
}

const estRemplissage = (ident) => /^0+$/.test(ident) || !/[0-9]/.test(ident);

// Identifiants officiels portés par plus d'un dossier, sur TOUTE la base (et pas
// seulement dans la liste filtrée) : un doublon avec un étudiant d'une autre filière
// compte aussi. Seul le nombre de dossiers est renvoyé, jamais leur identité.
async function identifiantsPartages() {
  const r = await db.query('SELECT id, ip_ministere, code_unique FROM etudiant');
  const parIdent = new Map();
  for (const e of r.rows) {
    const ident = obtenirIdentifiantOfficiel(e);
    if (!ident || estRemplissage(ident)) continue;
    const cle = ident.toUpperCase();
    parIdent.set(cle, (parIdent.get(cle) || 0) + 1);
  }
  return parIdent;
}

function anneeDebut(libelleAnnee) {
  const m = /^(\d{4})/.exec(String(libelleAnnee || ''));
  return m ? Number(m[1]) : null;
}

function analyserLigne(l, partages) {
  const identifiant = obtenirIdentifiantOfficiel(l);
  const source = identifiant === null ? null
    : (String(l.ip_ministere ?? '').trim() ? 'ip_ministere' : 'code_unique');
  const anomalies = [];

  if (identifiant === null) anomalies.push('identifiant_absent');
  else if (estRemplissage(identifiant)) anomalies.push('identifiant_remplissage');
  else if ((partages.get(identifiant.toUpperCase()) || 0) > 1) anomalies.push('identifiant_partage');

  const nom = normaliserTexte(l.nom);
  const prenoms = normaliserTexte(l.prenoms);
  const lieu = normaliserTexte(l.lieu_naissance);
  if (!nom) anomalies.push('nom_absent');
  if (!prenoms) anomalies.push('prenoms_absents');

  const date = l.date_naissance || null; // 'YYYY-MM-DD' (to_char), jamais un objet Date
  if (!date) anomalies.push('date_naissance_absente');
  else {
    const an = Number(date.slice(0, 4));
    const debut = anneeDebut(l.annee_libelle);
    if (an < ANNEE_NAISSANCE_MIN || (debut !== null && debut - an < AGE_MIN_A_LA_RENTREE)) {
      anomalies.push('date_naissance_improbable');
    }
  }
  if (!lieu) anomalies.push('lieu_naissance_absent');

  // Seule l'année EN COURS est concernée : pour une année close, l'étudiant a pu
  // changer de site depuis (même règle que attestationData.service.js::siteIncoherent).
  if (l.position_historique === false && l.site_dossier !== null && l.site_dossier !== undefined
      && Number(l.site_dossier) !== Number(l.site_id)) {
    anomalies.push('site_dossier_incoherent');
  }
  if (l.niveau_filiere_id !== null && Number(l.niveau_filiere_id) !== Number(l.filiere_id)) {
    anomalies.push('niveau_autre_filiere');
  }

  return {
    id: l.id,
    identifiant_officiel: identifiant,
    source_identifiant: source,
    nom,
    prenoms,
    date_naissance: date,
    lieu_naissance: lieu,
    matricule_iipea: l.matricule_iipea || null,
    statut_scolaire: l.statut_scolaire,
    ecole_id: l.ecole_id,
    ecole_nom: l.ecole_nom,
    ecole_code: l.ecole_code,
    filiere_id: l.filiere_id,
    filiere_nom: normaliserTexte(l.filiere_nom),
    filiere_sigle: l.filiere_sigle ? String(l.filiere_sigle).trim() : null,
    niveau_libelle: normaliserTexte(l.niveau_libelle),
    annee_academique_id: l.annee_academique_id,
    annee_libelle: l.annee_libelle,
    anomalies,
  };
}

const collateur = new Intl.Collator('fr', { sensitivity: 'base', numeric: true });
const cmpTexte = (a, b) => collateur.compare(a || '', b || '');
const cmpNomPrenoms = (a, b) => cmpTexte(a.nom, b.nom) || cmpTexte(a.prenoms, b.prenoms) || a.id - b.id;
// Ordre des listes : école, filière, puis niveau en ordre naturel (BTS 1 < BTS 2 < LICENCE 1).
const cmpListe = (a, b) => cmpTexte(a.ecole_nom, b.ecole_nom) || cmpTexte(a.filiere_nom, b.filiere_nom)
  || cmpTexte(a.niveau_libelle, b.niveau_libelle) || (a.filiere_id - b.filiere_id);

function comparateur(tri, ordre) {
  const sens = ordre === 'desc' ? -1 : 1;
  const cles = {
    nom: (a, b) => cmpTexte(a.nom, b.nom),
    prenoms: (a, b) => cmpTexte(a.prenoms, b.prenoms),
    identifiant: (a, b) => cmpTexte(a.identifiant_officiel, b.identifiant_officiel),
    // ISO 'YYYY-MM-DD' : l'ordre alphabétique est l'ordre chronologique ; absentes en dernier.
    date_naissance: (a, b) => (a.date_naissance ? 0 : 1) - (b.date_naissance ? 0 : 1)
      || String(a.date_naissance || '').localeCompare(String(b.date_naissance || '')),
    lieu_naissance: (a, b) => cmpTexte(a.lieu_naissance, b.lieu_naissance),
    filiere: (a, b) => cmpTexte(a.filiere_nom, b.filiere_nom),
    niveau: (a, b) => cmpTexte(a.niveau_libelle, b.niveau_libelle),
    ecole: (a, b) => cmpTexte(a.ecole_nom, b.ecole_nom),
  };
  if (!tri) return (a, b) => sens * (cmpListe(a, b) || cmpNomPrenoms(a, b));
  const cle = cles[tri];
  return (a, b) => sens * cle(a, b) || cmpNomPrenoms(a, b);
}

// Recherche sans tenir compte de la casse ni des accents : nom, prénoms (dans les deux
// ordres), identifiant officiel, ip_ministere, code_unique et matricule IIPEA.
function correspond(ligne, brute, recherche) {
  const cible = sansAccents([
    ligne.nom, ligne.prenoms, `${ligne.nom} ${ligne.prenoms}`, `${ligne.prenoms} ${ligne.nom}`,
    ligne.identifiant_officiel, brute.ip_ministere, brute.code_unique, ligne.matricule_iipea,
  ].filter(Boolean).join('\u0001')).toLocaleUpperCase('fr-FR');
  return cible.includes(recherche);
}

/**
 * Population complète (sans pagination) pour des filtres déjà validés par `lireFiltres`.
 * Fonction commune au tableau et à l'export.
 */
async function construirePopulation(filtres) {
  const annee = await verifierAnnee(filtres.anneeAcademiqueId);
  const { rows } = await db.query(SQL_POPULATION, [
    filtres.anneeAcademiqueId, filtres.siteId, filtres.ecoleScope, filtres.ecoleId,
    filtres.filiereId, filtres.niveau ? filtres.niveau.toUpperCase() : null, filtres.statut,
  ]);
  controlerPerimetre(rows, filtres.siteId, filtres.ecoleScope);
  controlerUnicite(rows);

  const partages = await identifiantsPartages();
  const rechercheNormalisee = filtres.recherche
    ? sansAccents(filtres.recherche.replace(/\s+/g, ' ')).toLocaleUpperCase('fr-FR') : null;

  const lignes = [];
  for (const brute of rows) {
    const ligne = analyserLigne(brute, partages);
    if (rechercheNormalisee && !correspond(ligne, brute, rechercheNormalisee)) continue;
    lignes.push(ligne);
  }
  if (lignes.length > LIGNES_MAX) {
    throw erreur(413, `Trop d'étudiants (${lignes.length}) : affinez les filtres (maximum ${LIGNES_MAX}).`);
  }
  return { annee, lignes };
}

// Une liste par couple (filière, niveau), comme l'en-tête du modèle ministériel.
function regrouperParListe(lignes) {
  const groupes = new Map();
  for (const l of lignes) {
    const cle = `${l.filiere_id}|${l.niveau_libelle}`;
    if (!groupes.has(cle)) {
      groupes.set(cle, {
        filiere_id: l.filiere_id, filiere_nom: l.filiere_nom, filiere_sigle: l.filiere_sigle,
        niveau_libelle: l.niveau_libelle, ecole_id: l.ecole_id, ecole_nom: l.ecole_nom, lignes: [],
      });
    }
    groupes.get(cle).lignes.push(l);
  }
  const liste = [...groupes.values()].sort(cmpListe);
  for (const g of liste) g.lignes.sort(cmpNomPrenoms);
  return liste;
}

function compterAnomalies(lignes, entete) {
  const compte = {};
  for (const l of lignes) for (const a of l.anomalies) compte[a] = (compte[a] || 0) + 1;
  if (!entete.code_ep_configure) compte.code_ep_non_configure = 1;
  return compte;
}

function effectifs(lignes, entete) {
  return {
    total: lignes.length,
    listes: regrouperParListe(lignes).map(g => ({
      filiere_id: g.filiere_id, filiere_nom: g.filiere_nom, filiere_sigle: g.filiere_sigle,
      niveau_libelle: g.niveau_libelle, ecole_nom: g.ecole_nom, effectif: g.lignes.length,
    })),
    repli_code_unique: lignes.filter(l => l.source_identifiant === 'code_unique').length,
    lignes_avec_anomalie: lignes.filter(l => l.anomalies.length > 0).length,
    anomalies: compterAnomalies(lignes, entete),
  };
}

/** Tableau paginé : GET /api/listes-ministere */
async function listerPage(query, perimetre) {
  const filtres = lireFiltres(query, perimetre);
  const page = entierPositif(query.page, 'page') || 1;
  const limit = Math.min(entierPositif(query.limit, 'limit') || LIMITE_PAGE_DEFAUT, LIMITE_PAGE_MAX);
  const tri = query.tri ? String(query.tri) : null;
  if (tri && !TRIS.includes(tri)) throw erreur(400, `Paramètre « tri » invalide (${TRIS.join(', ')}).`);
  const ordre = query.ordre === 'desc' ? 'desc' : 'asc';

  const { lignes } = await construirePopulation(filtres);
  lignes.sort(comparateur(tri, ordre));
  const entete = enteteFichier();
  const debut = (page - 1) * limit;
  const data = lignes.slice(debut, debut + limit).map((l, i) => ({ numero: debut + i + 1, ...l }));

  return {
    data,
    pagination: { page, limit, total: lignes.length, totalPages: Math.ceil(lignes.length / limit) },
    filtres: {
      annee_academique_id: filtres.anneeAcademiqueId, ecole_id: filtres.ecoleId, filiere_id: filtres.filiereId,
      niveau: filtres.niveau, statut: filtres.statut ?? 'tous', search: filtres.recherche,
    },
    effectifs: effectifs(lignes, entete),
    entete,
  };
}

/** Référentiel des filtres : GET /api/listes-ministere/filtres */
async function referentielFiltres(query, perimetre) {
  const { siteId, ecoleScope } = exigerPerimetre(perimetre);
  const anneeDemandee = entierPositif(query?.annee_academique_id, 'annee_academique_id');

  const [combinaisons, anneesSite, libelles] = await Promise.all([
    db.query(`
      SELECT v.annee_academique_id, d.ecole_id, ec.code AS ecole_code, ec.nom AS ecole_nom,
             v.id_filiere AS filiere_id, f.nom AS filiere_nom, f.sigle AS filiere_sigle,
             upper(regexp_replace(trim(n.libelle), '\\s+', ' ', 'g')) AS niveau_libelle,
             v.statut_scolaire, count(DISTINCT v.id)::int AS effectif
      FROM vue_position_academique v
      JOIN niveau n           ON n.id = v.niveau_id
      JOIN filiere f          ON f.id = v.id_filiere
      LEFT JOIN departement d ON d.id = f.departement_id
      LEFT JOIN ecole ec      ON ec.id = d.ecole_id
      WHERE v.standing = 'Inscrit'
        AND n.site_id = $1
        AND ($2::int IS NULL OR d.ecole_id = $2)
      GROUP BY 1, 2, 3, 4, 5, 6, 7, 8, 9
    `, [siteId, ecoleScope]),
    db.query(`
      SELECT a.id, a.annee, s.etat
      FROM anneeacademique a
      LEFT JOIN anneeacademique_site s ON s.anneeacademique_id = a.id AND s.site_id = $1
      ORDER BY a.annee DESC
    `, [siteId]),
    db.query(`SELECT (SELECT nom FROM site WHERE id = $1) AS site_nom,
                     (SELECT nom FROM ecole WHERE id = $2) AS ecole_nom`, [siteId, ecoleScope]),
  ]);

  // Années proposées : celles qui portent des inscrits dans le périmètre, plus l'année
  // en cours du site même si elle est encore vide.
  const anneesAvecInscrits = new Set(combinaisons.rows.map(c => c.annee_academique_id));
  const annees = anneesSite.rows
    .filter(a => anneesAvecInscrits.has(a.id) || a.etat === 'en cour')
    .map(a => ({ id: a.id, annee: a.annee, etat: a.etat, en_cours: a.etat === 'en cour' }));
  const enCours = annees.find(a => a.en_cours);
  const anneeParDefaut = enCours ? enCours.id : (annees[0]?.id ?? null);
  const anneeRetenue = anneeDemandee ?? anneeParDefaut;
  if (anneeDemandee !== null && !annees.some(a => a.id === anneeDemandee)) {
    throw erreur(404, 'Année académique sans inscrit dans votre périmètre.');
  }

  const ecoles = new Map();
  const filieres = new Map();
  const niveaux = new Map();
  const statuts = new Map([[STATUTS.AFFECTE, 0], [STATUTS.NON_AFFECTE, 0]]);
  const ajouter = (map, cle, init, c) => {
    if (!map.has(cle)) map.set(cle, { ...init, effectif: 0, effectif_affectes: 0 });
    const o = map.get(cle);
    o.effectif += c.effectif;
    if (c.statut_scolaire === STATUTS.AFFECTE) o.effectif_affectes += c.effectif;
    return o;
  };
  for (const c of combinaisons.rows) {
    if (c.annee_academique_id !== anneeRetenue) continue;
    if (c.ecole_id !== null) ajouter(ecoles, c.ecole_id, { id: c.ecole_id, code: c.ecole_code, nom: c.ecole_nom }, c);
    ajouter(filieres, c.filiere_id, {
      id: c.filiere_id, nom: normaliserTexte(c.filiere_nom),
      sigle: c.filiere_sigle ? String(c.filiere_sigle).trim() : null, ecole_id: c.ecole_id,
    }, c);
    const niv = ajouter(niveaux, c.niveau_libelle, { libelle: c.niveau_libelle, filiere_ids: [] }, c);
    if (!niv.filiere_ids.includes(c.filiere_id)) niv.filiere_ids.push(c.filiere_id);
    statuts.set(c.statut_scolaire, (statuts.get(c.statut_scolaire) || 0) + c.effectif);
  }

  return {
    perimetre: {
      site_id: siteId, site_nom: libelles.rows[0]?.site_nom ?? null,
      ecole_id: ecoleScope, ecole_nom: libelles.rows[0]?.ecole_nom ?? null,
    },
    annees,
    annee_par_defaut: anneeParDefaut,
    annee_academique_id: anneeRetenue,
    ecoles: [...ecoles.values()].sort((a, b) => cmpTexte(a.nom, b.nom)),
    filieres: [...filieres.values()].sort((a, b) => cmpTexte(a.nom, b.nom)),
    niveaux: [...niveaux.values()].sort((a, b) => cmpTexte(a.libelle, b.libelle)),
    statuts: [...statuts.entries()].map(([valeur, effectif]) => ({ valeur, effectif })),
    statut_par_defaut: STATUT_DEFAUT,
    entete: enteteFichier(),
    anomalies_libelles: ANOMALIES,
  };
}

module.exports = {
  ANOMALIES,
  STATUTS,
  LIGNES_MAX,
  normaliserTexte,
  sansAccents,
  libelleEtablissement,
  enteteFichier,
  nomSite,
  lireFiltres,
  construirePopulation,
  regrouperParListe,
  compterAnomalies,
  listerPage,
  referentielFiltres,
  // Exposés pour les tests uniquement.
  _analyserLigne: analyserLigne,
  _estRemplissage: estRemplissage,
};

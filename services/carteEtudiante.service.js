// Cartes étudiantes IIPEA — assemblage des données et jeton de vérification.
//
// Ce module ne produit aucun rendu : il livre, pour un étudiant et une année, les
// valeurs exactes à imprimer. Le dessin de la carte appartient au frontend
// (`src/Components/CarteEtudiante/`), qui est le seul rendu — l'espace étudiant et
// la génération en masse partagent le même composant.

const crypto = require('crypto');
const db = require('../config/db.config');
const {
  ECOLES,
  ECOLE_PAR_DEFAUT,
  VALIDITE,
  VERIFICATION,
} = require('../config/carteEtudiante.config');
const { obtenirIdentifiantOfficiel } = require('./identifiantEtudiant.service');

// ─────────────────────────────────────────────────────────────────────────────
// 1. Jeton de vérification — pourquoi aucune table n'est créée
// ─────────────────────────────────────────────────────────────────────────────
// Le QR doit permettre de vérifier une carte sans exposer de données
// personnelles, et une carte est entièrement déterminée par le couple
// (étudiant, année académique). Le jeton est donc CALCULÉ à partir de ce couple,
// signé par un secret serveur :
//
//     <id base36>.<annee base36>.<signature tronquée>
//
// Trois conséquences, toutes recherchées :
//
//   • Aucune table, aucune colonne, aucune migration. La consigne « ne crée pas
//     de nouvelles tables sans nécessité démontrée » est respectée sans perdre de
//     fonctionnalité.
//   • Aucun doublon possible. Deux générations successives pour le même étudiant
//     et la même année produisent une carte strictement identique, jeton compris :
//     l'unicité est une propriété du calcul, pas une contrainte à faire respecter.
//   • Aucune énumération. L'identifiant est lisible dans l'URL, mais sans le
//     secret on ne peut pas forger de jeton valide pour un autre étudiant.
//
// CE QUE CE MÉCANISME NE FAIT PAS — à ne pas présenter autrement :
// il atteste que le couple (étudiant, année) existe et que le jeton a bien été
// émis par le serveur. Il ne permet PAS de révoquer une carte perdue, ni de
// distinguer deux exemplaires imprimés de la même carte. Cela suppose un registre
// des documents délivrés (Lot 4, docs/PLAN_EVOLUTION_DOCUMENTS_MYIIPEA.md § 3),
// qui n'existe pas aujourd'hui.

// Secret dédié si fourni, sinon celui de l'application. Un secret absent est une
// erreur de configuration : on refuse d'émettre plutôt que de signer avec une
// valeur vide, qui rendrait tous les jetons forgeables.
function secretJeton() {
  const secret = process.env.CARTE_SECRET || process.env.JWT_SECRET;
  if (!secret) {
    throw new Error(
      'Configuration manquante : CARTE_SECRET ou JWT_SECRET est requis pour signer les cartes.'
    );
  }
  return secret;
}

function signature(charge) {
  return crypto
    .createHmac('sha256', secretJeton())
    .update(charge)
    .digest('base64url')
    .slice(0, 16);
}

function construireJeton(etudiantId, anneeAcademiqueId) {
  const charge = `${Number(etudiantId).toString(36)}.${Number(anneeAcademiqueId).toString(36)}`;
  return `${charge}.${signature(charge)}`;
}

// Renvoie { etudiantId, anneeAcademiqueId } ou null. Jamais d'exception sur une
// entrée malformée : ce jeton vient d'une URL publique.
function lireJeton(jeton) {
  if (typeof jeton !== 'string' || jeton.length > 64) return null;

  const morceaux = jeton.split('.');
  if (morceaux.length !== 3) return null;

  const [idBase36, anneeBase36, signatureFournie] = morceaux;
  if (!/^[0-9a-z]{1,8}$/.test(idBase36) || !/^[0-9a-z]{1,8}$/.test(anneeBase36)) return null;

  const attendue = signature(`${idBase36}.${anneeBase36}`);

  // Comparaison à temps constant : une comparaison `===` laisse fuir, par son
  // temps d'exécution, le nombre de caractères corrects en tête de signature.
  const a = Buffer.from(signatureFournie);
  const b = Buffer.from(attendue);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  const etudiantId = parseInt(idBase36, 36);
  const anneeAcademiqueId = parseInt(anneeBase36, 36);
  if (!Number.isSafeInteger(etudiantId) || !Number.isSafeInteger(anneeAcademiqueId)) return null;

  return { etudiantId, anneeAcademiqueId };
}

function urlVerification(etudiantId, anneeAcademiqueId) {
  return `${VERIFICATION.url}?c=${construireJeton(etudiantId, anneeAcademiqueId)}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. Dérivations imprimées
// ─────────────────────────────────────────────────────────────────────────────

// Identité visuelle d'une école à partir de `ecole.code`. Un code inconnu ne fait
// jamais échouer la carte : il retombe sur l'identité neutre, et l'appelant est
// informé par `ecole_reconnue`.
function identiteEcole(codeEcole) {
  const cle = String(codeEcole || '').trim().toUpperCase();
  const trouvee = ECOLES[cle];
  return {
    ...(trouvee || ECOLE_PAR_DEFAUT),
    code_base: cle || null,
    reconnue: Boolean(trouvee),
  };
}

// Forme canonique d'un libellé de niveau, pour le comparer aux clés de
// `VALIDITE.duree_annees_par_niveau` quelle que soit la saisie en base :
// « licence 1 pro », « LICENCE1 PRO », « Licence 1 - Professionnelle »,
// « LICENCE  1 (PRO) » donnent tous « LICENCE 1 PRO ».
function normaliserNiveau(libelle) {
  return String(libelle || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/([A-Z])(\d)/g, '$1 $2')
    .replace(/(\d)([A-Z])/g, '$1 $2')
    .replace(/[^A-Z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .map((mot) => (/^PROF(ESSIONN?EL(LE)?S?)?$/.test(mot) ? 'PRO' : mot))
    .join(' ');
}

const DUREE_PAR_NIVEAU_NORMALISE = new Map(
  Object.entries(VALIDITE.duree_annees_par_niveau).map(([niveau, duree]) => [
    normaliserNiveau(niveau),
    duree,
  ])
);

// Nombre d'années couvertes par la carte, année de la carte comprise.
function dureeValidite(niveauLibelle) {
  return (
    DUREE_PAR_NIVEAU_NORMALISE.get(normaliserNiveau(niveauLibelle)) ??
    VALIDITE.duree_annees_par_defaut
  );
}

// « 2026-2027 » -> « 30/06/2027 » (1 an), « 30/06/2028 » (BTS 1, 2 ans) ou
// « 30/06/2029 » (LICENCE 1 / LICENCE 1 PRO, 3 ans). Le millésime de fin vient du
// libellé de l'année, prolongé selon le niveau ; le jour et le mois sont dans la
// configuration. C'est l'unique calcul : recto, verso, espace étudiant et
// vérification publique lisent tous `valable_jusquau`.
function dateValidite(anneeLibelle, niveauLibelle = null) {
  const correspondance = String(anneeLibelle || '').match(/(\d{4})\s*[-–/]\s*(\d{4})/);
  if (!correspondance) return null;
  const jour = String(VALIDITE.jour).padStart(2, '0');
  const mois = String(VALIDITE.mois).padStart(2, '0');
  const anneeFin = Number(correspondance[2]) + dureeValidite(niveauLibelle) - 1;
  return `${jour}/${mois}/${anneeFin}`;
}

function formaterDate(valeur) {
  if (!valeur) return null;
  const d = valeur instanceof Date ? valeur : new Date(valeur);
  if (Number.isNaN(d.getTime())) return null;
  // Composants UTC : `date_naissance` est un DATE Postgres, que le pilote rend à
  // minuit UTC. En heure locale d'Abidjan (UTC) cela ne change rien, mais un
  // serveur configuré sur un fuseau négatif reculerait la date d'un jour.
  const j = String(d.getUTCDate()).padStart(2, '0');
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  return `${j}/${m}/${d.getUTCFullYear()}`;
}

// Chemin de la photo, tel qu'il est stocké (`/uploads/photos/...`), servi en
// statique par `server.js`.
//
// Volontairement NON préfixé ici. Le serveur ne connaît pas de façon fiable sa
// propre adresse publique : `API_URL` vaut `http://localhost:5173/` jusque dans
// `.env.production`. C'est le frontend qui résout ce chemin, à partir de
// `VITE_API_URL_SERVER` — la seule valeur qui désigne réellement le backend dans
// chaque environnement (voir `urlPhotoAbsolue`, src/lib/cartesEtudiantes.ts).
function cheminPhoto(photoUrl) {
  const brut = String(photoUrl || '').trim();
  if (!brut) return null;
  if (/^https?:\/\//i.test(brut)) return brut;
  return brut.startsWith('/') ? brut : '/' + brut;
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. Construction d'une carte
// ─────────────────────────────────────────────────────────────────────────────
// Les champs absents sont renvoyés à `null` et recensés dans `champs_manquants` :
// la carte reste imprimable, et l'interface peut signaler ce qui manque sans
// qu'aucun gabarit n'ait à deviner.
function construireCarte(ligne) {
  const ecole = identiteEcole(ligne.ecole_code);

  // Même règle que les attestations : ip_ministere, puis code_unique, et jamais
  // matricule_iipea en remplacement. Règle partagée, jamais réécrite ici.
  const matriculeIp = obtenirIdentifiantOfficiel(ligne);

  const carte = {
    etudiant_id: ligne.id,
    annee_academique_id: ligne.annee_academique_id,

    nom: (ligne.nom || '').trim() || null,
    prenoms: (ligne.prenoms || '').trim() || null,

    // Décision du 12/11/2026 : « N° ÉTUDIANT » porte le matricule_iipea réel
    // (unique, jamais vide, préfixé par l'année), et non le format
    // « IIPEA-2026-TEC-0156 » des maquettes, qui n'a aucune source en base.
    numero_etudiant: (ligne.matricule_iipea || '').trim() || null,
    matricule_ip: matriculeIp,

    date_naissance: formaterDate(ligne.date_naissance),
    filiere: (ligne.filiere_nom || '').trim() || null,
    filiere_sigle: (ligne.filiere_sigle || '').trim() || null,
    niveau: (ligne.niveau_libelle || '').trim() || null,
    annee_academique: (ligne.annee_libelle || '').trim() || null,
    valable_jusquau: dateValidite(ligne.annee_libelle, ligne.niveau_libelle),

    photo_url: cheminPhoto(ligne.photo_url),

    // Site de rattachement DE L'ÉTUDIANT (sa position académique de l'année),
    // imprimé au verso. Jamais celui de l'agent qui imprime, et jamais de site par
    // défaut : absent, il reste null et la carte est signalée incomplète.
    site: (ligne.site_nom || '').trim() || null,

    ecole: {
      code: ecole.sigle,
      code_base: ecole.code_base,
      nom: ecole.nom,
      principal: ecole.principal,
      fonce: ecole.fonce,
      profond: ecole.profond,
      reconnue: ecole.reconnue,
    },

    verification_url: urlVerification(ligne.id, ligne.annee_academique_id),

    // Affectation, pour l'écran de sélection uniquement. Le groupe ne figure PAS
    // sur la carte imprimée : les maquettes validées ne le portent pas.
    groupe_id: ligne.groupe_id ?? null,
    groupe: (ligne.groupe_nom || '').trim() || null,
    classe: (ligne.classe_nom || '').trim() || null,
  };

  const obligatoires = {
    nom: carte.nom,
    numero_etudiant: carte.numero_etudiant,
    matricule_ip: carte.matricule_ip,
    date_naissance: carte.date_naissance,
    filiere: carte.filiere,
    niveau: carte.niveau,
    valable_jusquau: carte.valable_jusquau,
    photo_url: carte.photo_url,
    site: carte.site,
  };
  carte.champs_manquants = Object.keys(obligatoires).filter((c) => !obligatoires[c]);
  carte.complete = carte.champs_manquants.length === 0;

  return carte;
}

// ─────────────────────────────────────────────────────────────────────────────
// 4. Accès aux données
// ─────────────────────────────────────────────────────────────────────────────
// `vue_position_academique` et non `etudiant` : c'est la seule source qui
// retrouve un étudiant sur une année déjà close. Même choix que les attestations
// et les certificats.
const SELECTION = `
  SELECT e.id, e.nom, e.prenoms, e.date_naissance, e.photo_url,
         e.matricule_iipea, e.ip_ministere, e.code_unique,
         e.annee_academique_id, e.id_filiere, e.niveau_id, e.site_id,
         f.nom  AS filiere_nom,
         f.sigle AS filiere_sigle,
         n.libelle AS niveau_libelle,
         a.annee   AS annee_libelle,
         ec.id   AS ecole_id,
         ec.code AS ecole_code,
         g.id    AS groupe_id,
         g.nom   AS groupe_nom,
         cl.nom  AS classe_nom,
         si.nom  AS site_nom
  FROM vue_position_academique e
  LEFT JOIN filiere f       ON f.id = e.id_filiere
  LEFT JOIN departement d   ON d.id = f.departement_id
  LEFT JOIN ecole ec        ON ec.id = d.ecole_id
  LEFT JOIN niveau n        ON n.id = e.niveau_id
  LEFT JOIN anneeacademique a ON a.id = e.annee_academique_id
  LEFT JOIN groupe g        ON g.id = e.groupe_id
  LEFT JOIN classe cl       ON cl.id = g.classe_id
  LEFT JOIN site si         ON si.id = e.site_id
`;

// Population filtrée. `siteId` et `ecoleScope` appliquent le cloisonnement de
// l'agent connecté (site obligatoire ; école null = vue globale) ; ils sont
// cumulatifs avec le filtre d'école demandé (docs/architecture-permissions-ecole.md).
// `niveauIds` est une LISTE et non un identifiant unique : un même libellé de
// niveau (« BTS 1 ») existe sous plusieurs `niveau.id`, un par filière. Filtrer
// sur un seul identifiant ne remontait qu'une partie des étudiants dès lors
// qu'aucune filière n'était choisie.
async function listerPopulation({
  anneeAcademiqueId,
  ecoleId = null,
  filiereId = null,
  niveauIds = null,
  groupeId = null,
  siteId,
  ecoleScope = null,
  etudiantIds = null,
}) {
  // Garde-fou : sans site, la requête porterait sur tous les campus.
  if (!siteId) throw new Error('Périmètre de site manquant.');

  const conditions = ["e.standing = 'Inscrit'", 'e.annee_academique_id = $1'];
  const valeurs = [anneeAcademiqueId];

  const ajouter = (condition, valeur) => {
    valeurs.push(valeur);
    conditions.push(condition.replace('$n', '$' + valeurs.length));
  };

  ajouter('e.site_id = $n', siteId);

  if (ecoleId !== null) ajouter('ec.id = $n', ecoleId);
  if (filiereId !== null) ajouter('e.id_filiere = $n', filiereId);
  if (niveauIds !== null) ajouter('e.niveau_id = ANY($n::int[])', niveauIds);
  // L'affectation au groupe est portée par l'étudiant lui-même : on filtre donc
  // sur `e.groupe_id`, et non par la classe du groupe. C'est bien « les
  // étudiants effectivement affectés à ce groupe ».
  if (groupeId !== null) ajouter('e.groupe_id = $n', groupeId);
  if (ecoleScope !== null) ajouter('ec.id = $n', ecoleScope);
  if (etudiantIds !== null) ajouter('e.id = ANY($n::int[])', etudiantIds);

  const { rows } = await db.query(
    `${SELECTION} WHERE ${conditions.join(' AND ')} ORDER BY e.nom, e.prenoms, e.id`,
    valeurs
  );
  return rows;
}

// Une carte précise. `anneeAcademiqueId` à null prend l'inscription courante de
// l'étudiant — c'est le cas de l'espace étudiant, qui ne choisit pas d'année.
// `perimetre` ({ siteId, ecoleScope }) restreint la consultation par le personnel ;
// il est omis pour l'étudiant (sa propre carte) et la vérification publique.
async function obtenirCarte(etudiantId, anneeAcademiqueId = null, perimetre = null) {
  const conditions = ['e.id = $1'];
  const valeurs = [etudiantId];

  if (anneeAcademiqueId !== null) {
    valeurs.push(anneeAcademiqueId);
    conditions.push('e.annee_academique_id = $' + valeurs.length);
  } else {
    conditions.push('e.position_historique = false');
  }

  if (perimetre) {
    if (!perimetre.siteId) throw new Error('Périmètre de site manquant.');
    valeurs.push(perimetre.siteId);
    conditions.push('e.site_id = $' + valeurs.length);
    if (perimetre.ecoleScope !== null && perimetre.ecoleScope !== undefined) {
      valeurs.push(perimetre.ecoleScope);
      conditions.push('ec.id = $' + valeurs.length);
    }
  }

  const { rows } = await db.query(
    `${SELECTION} WHERE ${conditions.join(' AND ')} LIMIT 1`,
    valeurs
  );
  return rows[0] ? construireCarte(rows[0]) : null;
}

module.exports = {
  construireJeton,
  lireJeton,
  urlVerification,
  identiteEcole,
  dateValidite,
  dureeValidite,
  normaliserNiveau,
  formaterDate,
  construireCarte,
  listerPopulation,
  obtenirCarte,
};

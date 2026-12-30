// Sélection des étudiants et constitution des données d'attestation.
//
// ─────────────────────────────────────────────────────────────────────────────
// PRINCIPE : ce service NE CALCULE RIEN.
// ─────────────────────────────────────────────────────────────────────────────
// Toutes les moyennes, crédits et décisions proviennent de
// `PV.controller.calculerResultatsAnnuelsEtudiant`, la fonction déjà exportée et
// déjà utilisée par la fiche de réinscription. Il n'existe donc PAS de second
// moteur de calcul : si une règle académique change dans PV.controller.js, les
// attestations suivent sans modification ici.
//
// Ce service se limite à trois choses :
//   1. sélectionner une population (année × filière × niveau) ;
//   2. qualifier chaque étudiant — éligible, non éligible, ou indéterminable ;
//   3. diagnostiquer les données manquantes, SANS les combler.
//
// ─────────────────────────────────────────────────────────────────────────────
// DONNÉES MANQUANTES : jamais interprétées, toujours signalées
// ─────────────────────────────────────────────────────────────────────────────
// La base locale est incomplète par construction (notes non encore chargées,
// matières non renseignées). Un étudiant dont le résultat ne peut pas être établi
// est classé INDETERMINABLE avec un motif lisible, et n'est JAMAIS rendu éligible
// par défaut. Aucune décision n'est inventée, aucune donnée n'est modifiée.

const db = require('../config/db.config');
const { obtenirIdentifiantOfficiel } = require('./identifiantEtudiant.service');
const pv = require('../controllers/PV.controller');

// Les quatre parcours concernés par les attestations de réussite.
const PARCOURS_AUTORISES = ['LICENCE 3', 'LICENCE 3 PRO', 'MASTER 2', 'MASTER 2 PRO'];

// Décisions produites par le moteur. Reprises telles quelles, jamais réinterprétées.
const DECISION_ADMIS = 'ADMIS';
const DECISION_DEROGE = 'DÉROGÉ';
const DECISION_AJOURNE = 'AJOURNÉ';
const DECISION_SANS_NOTE = 'Aucune note';

const STATUT = Object.freeze({
  ELIGIBLE: 'ELIGIBLE',
  SOUS_RESERVE: 'ELIGIBLE_SOUS_RESERVE',
  NON_ELIGIBLE: 'NON_ELIGIBLE',
  INDETERMINABLE: 'INDETERMINABLE'
});

// ─────────────────────────────────────────────────────────────────────────────
// Données institutionnelles des modèles officiels
// ─────────────────────────────────────────────────────────────────────────────
// Transcrites des deux PDF de référence fournis par l'établissement
// (« REUSSITE ISSOUFv3 » et « memo »). Rien n'est inventé ici : chaque libellé
// figure tel quel sur l'un des deux modèles. Regroupés en un seul endroit pour
// qu'un changement d'adresse ou de numéro se fasse en une fois.
const INSTITUTION = Object.freeze({
  tutelle_1: "MINISTÈRE DE L'ENSEIGNEMENT SUPÉRIEUR",
  tutelle_2: 'ET DE LA RECHERCHE SCIENTIFIQUE',
  republique: "RÉPUBLIQUE DE CÔTE D'IVOIRE",
  devise: 'UNION-DISCIPLINE-TRAVAIL',
  nom: "Institut International Polytechnique des Élites d'Abidjan",
  nom_majuscules: "L'INSTITUT INTERNATIONAL POLYTECHNIQUE DES ÉLITES D'ABIDJAN",
  sigle: 'IIPEA',
  siege: 'Abidjan Cocody, Riviera 2, route Attoban',
  telephones: '(+225) 07 08 08 87 87 / 05 44 02 60 60',
  email: 'secretariat@iipea.com',
  site: 'www.iipea.com',
  adresse_complete: "Abidjan, Cocody Riviera 2 route d'Attoban / Riviera Triangle / "
    + 'Abobo, gare 2ème arrêt / Yamoussoukro',
  contacts_complets: '0708088787 / 0544026060 / 0704434343 / 0704424242 / '
    + '0701885816 / 0701587828',
  facebook: 'IIPEA',
  lieu_delivrance: 'Abidjan',
  mention_unique: "NB : il n'est délivré qu'une seule attestation. L'intéressé lui-même doit "
    + "établir des copies qu'il fera certifier conforme à l'originale auprès de l'autorité "
    + 'compétente.'
});

// ─────────────────────────────────────────────────────────────────────────────
// Intitulé du diplôme
// ─────────────────────────────────────────────────────────────────────────────
// Les quatre intitulés ont été ARRÊTÉS par l'établissement le 2026-11-06 et
// s'appliquent aux deux modèles d'attestation. Un niveau absent de cette table
// ne reçoit pas d'intitulé inventé — le document le signale et porte la mention
// « DOCUMENT NON VALIDÉ » (voir `parametrageManquant`).
const LIBELLE_DIPLOME = Object.freeze({
  'LICENCE 3': 'Licence Universitaire',
  'LICENCE 3 PRO': 'Licence Professionnelle',
  'MASTER 2': 'Master',
  'MASTER 2 PRO': 'Master Professionnel'
});

// ─────────────────────────────────────────────────────────────────────────────
// Signataires — UN PAR TYPE DE DOCUMENT, arbitrés par l'établissement
// ─────────────────────────────────────────────────────────────────────────────
// Décision du 2026-11-06. Les deux modèles PDF ne concordaient pas ; la réponse
// est que les signataires sont RÉELLEMENT différents selon le document :
//   • attestation de réussite      → KONE Ismaël
//   • attestation d'authenticité   → OURAGA Jonathan
// Le nom de l'un ne doit JAMAIS apparaître sur le modèle de l'autre — c'est la
// raison d'être de cette table indexée par type plutôt que d'une valeur unique.
// Un test le vérifie (test-attestationsFrontend.js, scénario 33).
//
// Valeurs par défaut posées ici, dans la configuration du module, plutôt que
// dans un `.env` : elles valent pour tous les environnements et n'ont donc pas
// à être recopiées dans chacun (contrairement à KIT_ANNEES_SUSPENDUES, qui est
// propre à un environnement). Une variable d'environnement reste prioritaire si
// un changement doit être fait sans toucher au code.
// Directeur Général en fonction. Nommé à part parce qu'il apparaît à DEUX titres
// distincts : il signe l'attestation de réussite, et il est le représentant de
// l'établissement cité dans le corps de l'attestation d'authenticité — document
// que signe quelqu'un d'autre. Une seule déclaration pour les deux emplois.
const DIRECTEUR_GENERAL = process.env.ATTESTATION_DIRECTEUR_GENERAL || 'KONE Ismaël';

const SIGNATAIRES = Object.freeze({
  reussite: process.env.ATTESTATION_SIGNATAIRE_REUSSITE || DIRECTEUR_GENERAL,
  authenticite: process.env.ATTESTATION_SIGNATAIRE_AUTHENTICITE || 'OURAGA Jonathan'
});

// Représentant de l'établissement NOMMÉ DANS LE CORPS du document — à ne pas
// confondre avec le signataire du bas de page. Décision du 2026-11-06 : sur
// l'attestation d'authenticité, le corps cite le Directeur Général (KONE Ismaël)
// tandis que la signature reste celle d'OURAGA Jonathan. Les deux noms coexistent
// donc sur la même page, à deux emplacements différents, et ne doivent jamais être
// permutés (test-attestationsFrontend.js, scénario 33).
// L'attestation de réussite ne nomme personne dans son corps — son modèle écrit
// « Le Directeur Général de l'IIPEA atteste que » sans patronyme — d'où `null`.
const REPRESENTANTS = Object.freeze({
  reussite: null,
  authenticite: DIRECTEUR_GENERAL
});

// Session du jury de certification — imprimée sur l'attestation d'authenticité.
// Phase 2 (migration 047) : elle n'est plus lue dans une variable d'environnement
// (ATTESTATION_SESSION_JURY, abandonnée) mais dans la table `session_jury`, choisie
// par l'agent et contrôlée par le backend (services/sessionJury.service.js). Les
// fonctions ci-dessous la reçoivent donc en paramètre. Les marqueurs d'attente
// restent reconnus : une session absente ou nommée « À RENSEIGNER » laisse
// l'attestation d'authenticité marquée « DOCUMENT NON VALIDÉ ».
const { estMarqueurAttente } = require('./sessionJury.service');

const signataire = (type) => SIGNATAIRES[type] || null;
// `undefined` (type inconnu) et `null` (aucun représentant au modèle) sont deux
// choses différentes, mais aucune des deux ne doit produire de nom : les deux
// retournent null et le gabarit n'écrit alors rien.
const representant = (type) => REPRESENTANTS[type] || null;

// ─────────────────────────────────────────────────────────────────────────────
// Identifiant de l'étudiant imprimé sur l'attestation
// ─────────────────────────────────────────────────────────────────────────────
// La règle vit désormais dans `services/identifiantEtudiant.service.js` : elle
// est commune aux attestations et aux cartes étudiantes, et une règle d'identité
// officielle ne doit exister qu'en un seul endroit. Le nom local est conservé
// pour les appelants existants — rien d'autre ne change.
const obtenirIdentifiantAttestation = obtenirIdentifiantOfficiel;

// Plafond de lot : garde-fou contre une génération accidentelle de masse.
const LOT_MAX = 300;
// Concurrence du calcul : chaque étudiant déclenche plusieurs requêtes SQL, et le
// pool `pg` est dimensionné à 20. 5 en parallèle laisse de la marge aux autres
// requêtes de l'application pendant une génération.
const CONCURRENCE = 5;

function erreur(statut, message, details) {
  const e = new Error(message);
  e.statusCode = statut;
  if (details) e.details = details;
  return e;
}

// ─────────────────────────────────────────────────────────────────────────────
// Périmètre de l'agent : site ET école, cumulés
// ─────────────────────────────────────────────────────────────────────────────
// Deux axes cumulés (docs/architecture-permissions-ecole.md), lus dans le JETON :
//   - site  : `departement_id` du jeton, OBLIGATOIRE — aucun agent n'a de vue
//             multi-sites ici ; un compte sans site est refusé en amont (403) ;
//   - école : `ecole_id` du jeton ; null = toutes les écoles DU SITE (le filtre de
//             site s'applique toujours, il ne s'agit jamais de toute la plateforme).
// Aucun `site_id`, `departement_id` ou `ecole_id` venant de la requête n'est lu.
//
// SITE HISTORIQUE — décision du 2026-12-09 : le site comparé est celui de l'étudiant
// PENDANT L'ANNÉE de l'attestation, pas son site actuel. Il est lu sur le NIVEAU de
// la position annuelle (`niveau.site_id`) :
//   - année en cours  : position = `etudiant.niveau_id` ;
//   - année close     : position = `historique_inscription.niveau_id` (ligne
//                       « cloture », figée au moment de la réinscription) ;
// ces deux sources étant déjà réunies par `vue_position_academique`.
// Pourquoi le niveau : chaque niveau est créé POUR un site et une année
// (`niveau.site_id`, `niveau.anneeacademique_id`), que l'application ne modifie
// jamais ensuite (niveau.controller.js::updateNiveau ne touche ni l'un ni l'autre),
// et la réinscription choisit le niveau cible sur le site de l'étudiant. Mesuré
// localement : site et année du niveau renseignés pour 100 % des positions, et
// toujours identiques à ceux de la classe du groupe de l'étudiant.
// `etudiant.site_id` n'est PAS historique (une seule valeur, celle d'aujourd'hui) :
// il n'est utilisé que pour détecter une incohérence sur l'année en cours (voir
// `siteIncoherent`), jamais pour choisir le site à la place du niveau.
// `inscription_annuelle.site_id` est écarté : table jamais alimentée par le code
// (docs/audit-integration-A-B/AUDIT_SCHEMA_POSTGRESQL_A.md §3.7).
//
// L'école suit la même logique : c'est celle de la filière de la position annuelle
// (`vue_position_academique.id_filiere`, historique pour une année close).
//
// Le périmètre s'applique à la population elle-même. Comme la génération et l'aperçu
// ne retiennent que des étudiants de cette population (voir `donneesDocuments`), un
// étudiant hors périmètre y est indiscernable d'un identifiant inexistant.
function exigerPerimetre(perimetre) {
  const siteId = Number(perimetre?.siteId);
  if (!Number.isInteger(siteId) || siteId <= 0) {
    // Garde-fou : sans site, la requête porterait sur tous les campus.
    throw new Error('Périmètre de site manquant.');
  }
  const ecole = perimetre.ecoleScope;
  const ecoleScope = ecole === null || ecole === undefined ? null : Number(ecole);
  if (ecoleScope !== null && (!Number.isInteger(ecoleScope) || ecoleScope <= 0)) {
    throw new Error("Périmètre d'école invalide.");
  }
  return { siteId, ecoleScope };
}

// Second contrôle, en JavaScript, de ce que le SQL a déjà filtré : si une requête
// venait un jour à perdre son filtre, aucun étudiant hors périmètre ne passerait
// pour autant. Une incohérence ici est une erreur de programmation, d'où le 500.
function controlerPerimetre(lignes, perimetre) {
  const hors = lignes.filter(l =>
    Number(l.site_id) !== perimetre.siteId
    || (perimetre.ecoleScope !== null && Number(l.ecole_id) !== perimetre.ecoleScope));
  if (hors.length > 0) {
    throw erreur(500, 'Incohérence de périmètre détectée : génération interrompue.');
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Population : même source que la page Statistiques des résultats
// ─────────────────────────────────────────────────────────────────────────────
// `vue_position_academique` et non `etudiant` : c'est la seule source qui retrouve
// un étudiant sur une année déjà close (position figée dans historique_inscription).
// Filtrer sur `etudiant.annee_academique_id` ne remonterait que la dernière année.
async function selectionnerPopulation({ anneeAcademiqueId, filiereId, niveauId, perimetre }) {
  const { siteId, ecoleScope } = exigerPerimetre(perimetre);
  const sql = `
    SELECT e.id, e.matricule_iipea, e.ip_ministere, e.code_unique,
           e.nom, e.prenoms, e.groupe_id, e.niveau_id,
           e.id_filiere, e.curcus_id,
           n.site_id,                          -- site HISTORIQUE de la position
           e.site_id AS site_dossier,          -- site actuel du dossier (contrôle seulement)
           e.position_historique,
           d.ecole_id,
           f.nom AS filiere_nom, f.sigle AS filiere_sigle,
           tf.libelle AS type_filiere,
           n.libelle AS niveau_libelle,
           g.nom AS groupe_nom,
           a.annee AS annee_libelle
    FROM vue_position_academique e
    LEFT JOIN filiere f      ON f.id = e.id_filiere
    LEFT JOIN departement d  ON d.id = f.departement_id
    LEFT JOIN typefiliere tf ON tf.id = f.type_filiere_id
    LEFT JOIN niveau n       ON n.id = e.niveau_id
    LEFT JOIN groupe g       ON g.id = e.groupe_id
    LEFT JOIN anneeacademique a ON a.id = e.annee_academique_id
    WHERE e.annee_academique_id = $1
      AND e.standing = 'Inscrit'
      AND e.id_filiere = $2
      AND e.niveau_id = $3
      AND n.site_id = $4
      AND ($5::int IS NULL OR d.ecole_id = $5)
    ORDER BY e.nom, e.prenoms
  `;
  const { rows } = await db.query(sql, [anneeAcademiqueId, filiereId, niveauId, siteId, ecoleScope]);
  controlerPerimetre(rows, { siteId, ecoleScope });
  return rows;
}

// Incohérence de rattachement sur l'année EN COURS : le dossier désigne un site,
// le niveau où l'étudiant est inscrit cette année en désigne un autre. Aucun flux de
// l'application ne produit ce cas (aucune écriture de `etudiant.site_id` hors
// admission) ; il ne peut venir que d'une correction manuelle en base. Plutôt que de
// trancher en silence, l'étudiant reste visible du site de son niveau mais aucun
// document ne sort pour lui tant que la Scolarité n'a pas régularisé le dossier.
// Pour une année CLOSE, un écart est normal (l'étudiant a pu changer de site depuis)
// et n'est donc pas signalé.
const siteIncoherent = (ligne) =>
  ligne.position_historique === false
  && ligne.site_dossier !== null && ligne.site_dossier !== undefined
  && Number(ligne.site_dossier) !== Number(ligne.site_id);

// Référentiel de sélection, borné au même périmètre que la population : une année,
// une filière ou un niveau n'apparaît que s'il porte des étudiants inscrits DANS le
// site et l'école de l'agent. Exister ailleurs ne suffit pas.
async function referentielPerimetre(perimetre) {
  const { siteId, ecoleScope } = exigerPerimetre(perimetre);

  const combinaisons = await db.query(`
    SELECT e.annee_academique_id,
           f.id   AS filiere_id,   f.nom AS filiere_nom, f.sigle AS filiere_sigle,
           n.id   AS niveau_id,    n.libelle AS niveau_libelle,
           tf.libelle AS type_filiere, d.ecole_id,
           count(*)::int AS effectif
    FROM vue_position_academique e
    JOIN filiere f       ON f.id = e.id_filiere
    LEFT JOIN departement d ON d.id = f.departement_id
    JOIN niveau n        ON n.id = e.niveau_id
    LEFT JOIN typefiliere tf ON tf.id = f.type_filiere_id
    WHERE e.standing = 'Inscrit'
      AND upper(trim(n.libelle)) = ANY($1::text[])
      AND n.site_id = $2                       -- site historique (voir plus haut)
      AND ($3::int IS NULL OR d.ecole_id = $3)
    GROUP BY e.annee_academique_id, f.id, f.nom, f.sigle, n.id, n.libelle, tf.libelle, d.ecole_id
    ORDER BY n.libelle, f.nom
  `, [PARCOURS_AUTORISES, siteId, ecoleScope]);

  const anneesUtiles = [...new Set(combinaisons.rows.map(c => c.annee_academique_id))];
  const annees = await db.query(
    `SELECT id, annee, etat FROM anneeacademique
      WHERE id = ANY($1::int[])
      ORDER BY annee DESC`,
    [anneesUtiles]
  );

  // Libellés du périmètre, pour que l'agent sache sur quoi porte sa sélection.
  const libelles = await db.query(
    `SELECT (SELECT nom FROM site WHERE id = $1) AS site_nom,
            (SELECT nom FROM ecole WHERE id = $2) AS ecole_nom`,
    [siteId, ecoleScope]
  );

  // Écoles qu'une session de jury peut cibler : la sienne pour un agent restreint, toutes
  // les écoles actives sinon (une session sans école couvre tout le site).
  const ecoles = await db.query(
    `SELECT id, code, nom FROM ecole WHERE statut = 'actif' AND ($1::int IS NULL OR id = $1) ORDER BY nom`,
    [ecoleScope]
  );

  return {
    perimetre: {
      site_id: siteId,
      site_nom: libelles.rows[0]?.site_nom || null,
      ecole_id: ecoleScope,
      ecole_nom: ecoleScope === null ? null : (libelles.rows[0]?.ecole_nom || null)
    },
    ecoles: ecoles.rows,
    annees: annees.rows,
    combinaisons: combinaisons.rows
  };
}

// Diagnostic des données manquantes, à partir du détail d'UE que le moteur renvoie.
// Ne porte aucun jugement sur la décision : il explique seulement ce qui manque.
function diagnostiquer(resultat) {
  const ues = Array.isArray(resultat.ues) ? resultat.ues : [];
  let matieresTotal = 0;
  let matieresSansNote = 0;
  let uesSansNote = 0;
  const soutenances = [];

  for (const ue of ues) {
    const matieres = Array.isArray(ue.matieres) ? ue.matieres : [];
    let noteesDansUE = 0;
    for (const m of matieres) {
      if (m.non_classe) continue;   // ECUE à choix non suivie : ni manquante ni en échec
      matieresTotal++;
      if (m.a_note) noteesDansUE++;
      else matieresSansNote++;

      // Repérage par libellé, faute de drapeau dédié sur `matiere`. C'est une
      // heuristique assumée : la décision D-2 du Chantier 1 (ajout d'un champ
      // `est_soutenance`) la remplacerait par un critère fiable.
      if (/MEMOIRE DE FIN|SOUTENANCE/i.test(m.nom || '')) {
        soutenances.push({ nom: m.nom, coefficient: m.coefficient, notee: !!m.a_note });
      }
    }
    if (matieres.length > 0 && noteesDansUE === 0) uesSansNote++;
  }

  const anomalies = [];
  if (!resultat.credits_total || Number(resultat.credits_total) === 0) {
    anomalies.push('CREDITS_TOTAL_ZERO');
  }
  if (matieresSansNote > 0) anomalies.push('NOTES_PARTIELLES');
  if (soutenances.some(s => !s.notee)) anomalies.push('SOUTENANCE_NON_NOTEE');
  if (resultat.type_traitement === 'universitaire'
      && Number(resultat.credits_total) > 0
      && Number(resultat.credits_total) !== 60) {
    anomalies.push('MAQUETTE_HORS_60');
  }

  return {
    ues_total: ues.length,
    ues_sans_note: uesSansNote,
    matieres_total: matieresTotal,
    matieres_sans_note: matieresSansNote,
    soutenances,
    anomalies
  };
}

// Qualification. Strictement dérivée de la décision du moteur — aucune règle ajoutée.
// DÉROGÉ est isolé en ELIGIBLE_SOUS_RESERVE parce que le système lui-même ne tranche
// pas : il compte les dérogés dans le taux de réussite mais les exclut de
// `eligible_classe_superieure` hors BTS. L'arbitrage appartient à l'administration
// (décision D-7 du Chantier 1), d'où le drapeau `inclureDeroges` côté appelant.
function qualifier(resultat, diagnostic) {
  const d = resultat.decision;

  if (d === DECISION_SANS_NOTE || diagnostic.anomalies.includes('CREDITS_TOTAL_ZERO')) {
    return {
      statut: STATUT.INDETERMINABLE,
      motif: "Aucune note exploitable pour cette année : le résultat ne peut pas être établi."
    };
  }
  if (d === DECISION_ADMIS) {
    return { statut: STATUT.ELIGIBLE, motif: null };
  }
  if (d === DECISION_DEROGE) {
    return {
      statut: STATUT.SOUS_RESERVE,
      motif: "Décision DÉROGÉ : l'admission au titre de ce parcours doit être confirmée par l'administration."
    };
  }
  if (d === DECISION_AJOURNE) {
    return { statut: STATUT.NON_ELIGIBLE, motif: 'Décision AJOURNÉ.' };
  }
  return { statut: STATUT.INDETERMINABLE, motif: `Décision non reconnue : « ${d} ».` };
}

// Exécute une fonction sur une liste avec une concurrence bornée.
async function parLots(elements, taille, fn) {
  const sorties = [];
  for (let i = 0; i < elements.length; i += taille) {
    const tranche = elements.slice(i, i + taille);
    sorties.push(...await Promise.all(tranche.map(fn)));
  }
  return sorties;
}

// ─────────────────────────────────────────────────────────────────────────────
// Liste des étudiants et de leur éligibilité
// ─────────────────────────────────────────────────────────────────────────────
async function listerEligibles({ anneeAcademiqueId, filiereId, niveauId, perimetre }) {
  const population = await selectionnerPopulation({ anneeAcademiqueId, filiereId, niveauId, perimetre });

  if (population.length === 0) {
    return {
      population: [],
      contexte: null,
      recapitulatif: { total: 0, eligibles: 0, sous_reserve: 0, non_eligibles: 0, indeterminables: 0 }
    };
  }

  const premier = population[0];
  if (!PARCOURS_AUTORISES.includes((premier.niveau_libelle || '').trim().toUpperCase())) {
    throw erreur(400,
      `Niveau « ${premier.niveau_libelle} » hors périmètre des attestations de réussite.`,
      { parcours_autorises: PARCOURS_AUTORISES });
  }

  const lignes = await parLots(population, CONCURRENCE, async (etudiant) => {
    try {
      const resultat = await pv.calculerResultatsAnnuelsEtudiant(etudiant.id, anneeAcademiqueId);
      const diagnostic = diagnostiquer(resultat);
      const { statut, motif } = qualifier(resultat, diagnostic);
      return {
        etudiant_id: etudiant.id,
        matricule: etudiant.matricule_iipea,
        // Identifiant qui sera imprimé sur le document, calculé une seule fois ici.
        // Exposé dans /eligibles à titre d'information : il n'entre PAS dans
        // l'éligibilité académique, et son absence ne change donc aucun statut.
        // Elle bloque en revanche la génération (voir `donneesDocuments`).
        identifiant: obtenirIdentifiantAttestation(etudiant),
        // Même principe : information sur la liste, blocage à la génération.
        site_incoherent: siteIncoherent(etudiant),
        nom: etudiant.nom,
        prenoms: etudiant.prenoms,
        groupe: etudiant.groupe_nom,
        decision: resultat.decision,
        moyenne_generale: resultat.moyenne_generale,
        credits_valides: resultat.credits_valides,
        credits_total: resultat.credits_total,
        type_traitement: resultat.type_traitement,
        statut_eligibilite: statut,
        motif,
        diagnostic
      };
    } catch (e) {
      // Un étudiant dont le calcul échoue (maquette introuvable, position absente)
      // est signalé, jamais écarté en silence et jamais crédité d'une décision.
      return {
        etudiant_id: etudiant.id,
        matricule: etudiant.matricule_iipea,
        identifiant: obtenirIdentifiantAttestation(etudiant),
        site_incoherent: siteIncoherent(etudiant),
        nom: etudiant.nom,
        prenoms: etudiant.prenoms,
        groupe: etudiant.groupe_nom,
        decision: null,
        statut_eligibilite: STATUT.INDETERMINABLE,
        motif: `Calcul impossible : ${e.message}`,
        diagnostic: null
      };
    }
  });

  const compte = (s) => lignes.filter(l => l.statut_eligibilite === s).length;

  return {
    contexte: {
      annee_academique: premier.annee_libelle,
      annee_academique_id: Number(anneeAcademiqueId),
      filiere: premier.filiere_nom,
      filiere_sigle: premier.filiere_sigle,
      type_filiere: premier.type_filiere,
      niveau: premier.niveau_libelle,
      filiere_id: Number(filiereId),
      niveau_id: Number(niveauId),
      // Site et école HISTORIQUES de la population (une combinaison filière × niveau
      // n'appartient qu'à un site et à une école) : c'est ce que le registre enregistre
      // et ce que la session de jury doit couvrir.
      site_id: premier.site_id === null ? null : Number(premier.site_id),
      ecole_id: premier.ecole_id === null ? null : Number(premier.ecole_id)
    },
    population: lignes,
    recapitulatif: {
      total: lignes.length,
      eligibles: compte(STATUT.ELIGIBLE),
      sous_reserve: compte(STATUT.SOUS_RESERVE),
      non_eligibles: compte(STATUT.NON_ELIGIBLE),
      indeterminables: compte(STATUT.INDETERMINABLE)
    }
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Données d'un document, pour un étudiant qualifié
// ─────────────────────────────────────────────────────────────────────────────
// Référence de document DÉTERMINISTE, et non un jeton aléatoire : le registre des
// documents délivrés n'existe pas encore (il attend la validation du Chantier 1).
// Une référence reproductible est honnête ; un jeton aléatoire non stocké serait
// invérifiable et donnerait une fausse impression de sécurité.
function referenceDocument(type, contexte, ligne) {
  const code = type === 'authenticite' ? 'AU' : 'AR';
  const annee = (contexte.annee_academique || '').replace(/[^0-9]/g, '').slice(0, 8);
  const matricule = (ligne.matricule || 'SANSMAT').toString().toUpperCase();
  return `IIPEA-${code}-${annee}-${matricule}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// État civil : chargé UNIQUEMENT au moment de produire les documents
// ─────────────────────────────────────────────────────────────────────────────
// Volontairement absent de /eligibles : la liste affichée à l'écran n'a aucun
// besoin de la date ni du lieu de naissance, et il n'y a pas de raison de les
// diffuser plus largement que nécessaire (principe retenu au Lot 1). Lu dans
// `etudiant` et non dans la vue : ce sont des attributs stables de la personne,
// la vue en porterait une ligne par année.
async function etatCivil(ids) {
  if (!ids.length) return new Map();
  const { rows } = await db.query(
    'SELECT id, date_naissance, lieu_naissance, sexe FROM etudiant WHERE id = ANY($1::int[])',
    [ids]
  );
  return new Map(rows.map(r => [r.id, r]));
}

const CIVILITES = Object.freeze({ masculin: 'Monsieur', feminin: 'Madame' });

// Les modèles écrivent « Monsieur … Né(e) le … » : la civilité est accordée, la
// forme « Né(e) » est conservée telle quelle. Un sexe non renseigné ou inattendu
// ne reçoit pas de civilité par défaut — mieux vaut l'omettre que de se tromper.
// La base stocke « Masculin » / « Féminin » : accents retirés avant comparaison,
// sinon « féminin » ne correspond jamais à la clé `feminin` et « Madame » n'est
// jamais imprimé.
function civilite(sexe) {
  const cle = String(sexe || '').trim().toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '');
  return CIVILITES[cle] || null;
}

const dateFr = (valeur) => {
  if (!valeur) return null;
  const d = valeur instanceof Date ? valeur : new Date(valeur);
  if (Number.isNaN(d.getTime())) return null;
  const n = (x) => String(x).padStart(2, '0');
  return `${n(d.getUTCDate())}/${n(d.getUTCMonth() + 1)}/${d.getUTCFullYear()}`;
};

// Intitulé complet du diplôme, à la forme du modèle officiel.
// La filière est laissée EN MAJUSCULES : aucun des 35 libellés de la base ne
// porte d'accent (vérifié), et les passer en minuscules afficherait
// « sciences economiques » sur un document officiel. En majuscules, l'absence
// d'accent reste une pratique typographique courante. Corriger les libellés en
// base est le vrai remède, il n'appartient pas à ce chantier.
function intituleDiplome(contexte) {
  const niveau = String(contexte.niveau || '').trim().toUpperCase();
  const cycle = LIBELLE_DIPLOME[niveau];
  if (!cycle) return null;
  return `Diplôme de ${cycle} en ${contexte.filiere}`;
}

// Titulaires qu'aucun identifiant officiel ne permet de désigner. Isolé en
// fonction — plutôt qu'écrit en ligne dans `donneesDocuments` — pour être
// vérifiable sans avoir à fabriquer en base un dossier volontairement incomplet.
// Rend directement la forme `refuses` attendue par la fenêtre de refus de la page.
function titulairesSansIdentifiant(lignes) {
  return lignes
    .filter(l => !l.identifiant)
    .map(l => ({
      etudiant_id: l.etudiant_id,
      matricule: l.matricule,
      nom: `${l.nom} ${l.prenoms}`,
      statut: 'IDENTIFIANT_MANQUANT',
      decision: l.decision ?? null,
      motif: "Ni IP Ministère ni code unique n'est renseigné dans le dossier : "
        + "l'identifiant à imprimer ne peut pas être établi, et le matricule IIPEA "
        + "ne peut pas en tenir lieu."
    }));
}

// Ce qui manque pour que le document puisse être délivré tel quel. Non vide =>
// le gabarit affiche un filigrane nommant précisément ce qui fait défaut, et la
// génération en masse est refusée (un document incomplet n'entre pas au registre).
// `intituleSession` : intitulé de la session de jury choisie (table session_jury).
function parametrageManquant(type, contexte, intituleSession = null) {
  const manques = [];
  if (!signataire(type)) manques.push(`nom du signataire pour le type « ${type} »`);
  // Le corps de l'attestation d'authenticité nomme le représentant de
  // l'établissement : sans ce nom, la phrase « représenté par … » est incomplète.
  if (type === 'authenticite' && !representant(type)) {
    manques.push("nom du représentant cité dans le corps de l'attestation d'authenticité");
  }
  // Un marqueur d'attente vaut une absence : « À RENSEIGNER » ne doit pas passer
  // pour une session réelle sur un document remis à un étudiant.
  if (type === 'authenticite' && estMarqueurAttente(intituleSession)) {
    manques.push('session du jury de certification');
  }
  if (!intituleDiplome(contexte)) {
    manques.push(`intitulé du diplôme pour le niveau « ${contexte.niveau} »`);
  }
  return manques;
}

async function donneesDocuments({ anneeAcademiqueId, filiereId, niveauId, etudiantIds, type, inclureDeroges = false, perimetre, intituleSession = null }) {
  // La population est celle du PÉRIMÈTRE de l'agent : la liste d'identifiants
  // transmise par l'appelant n'est jamais prise pour une autorisation, elle est
  // seulement confrontée à cette population.
  const { contexte, population } = await listerEligibles({ anneeAcademiqueId, filiereId, niveauId, perimetre });

  // Combinaison inexistante ou entièrement hors périmètre : même réponse.
  if (!contexte) throw erreur(404, 'Aucun étudiant inscrit pour cette combinaison année / filière / niveau.');

  const demandes = new Set(etudiantIds.map(Number));
  const retenus = population.filter(l => demandes.has(l.etudiant_id));

  // Un identifiant hors périmètre, inexistant ou d'une autre population reçoit la
  // même réponse, qui ne contient que les identifiants envoyés par l'appelant :
  // rien n'indique si l'étudiant existe ni où il est inscrit. Le lot entier est
  // refusé — un lot mêlant étudiants autorisés et non autorisés ne produit rien.
  const introuvables = [...demandes].filter(id => !population.some(l => l.etudiant_id === id));
  if (introuvables.length > 0) {
    const e = erreur(400, 'Des étudiants demandés ne font pas partie de cette population.',
      { etudiant_ids: introuvables });
    e.code = 'HORS_POPULATION';
    throw e;
  }

  // CONTRÔLE : aucun document incomplet. Un étudiant non qualifié bloque le lot
  // entier et la réponse dit exactement pourquoi, étudiant par étudiant.
  const statutsAcceptes = inclureDeroges
    ? [STATUT.ELIGIBLE, STATUT.SOUS_RESERVE]
    : [STATUT.ELIGIBLE];

  const refuses = retenus.filter(l => !statutsAcceptes.includes(l.statut_eligibilite));
  if (refuses.length > 0) {
    throw erreur(409, 'Génération refusée : des étudiants sélectionnés ne sont pas éligibles.', {
      refuses: refuses.map(l => ({
        etudiant_id: l.etudiant_id, matricule: l.matricule,
        nom: `${l.nom} ${l.prenoms}`, statut: l.statut_eligibilite,
        decision: l.decision, motif: l.motif
      }))
    });
  }

  // CONTRÔLE : aucun document sans identifiant officiel. Même exigence que
  // ci-dessus, pour une raison différente — il ne s'agit pas d'éligibilité
  // académique mais d'identité : un document portant « Inscrit sous le matricule
  // — » n'est pas délivrable, et se rabattre sur `matricule_iipea` est exactement
  // ce que la règle du 2026-11-06 interdit.
  //
  // Le lot entier est bloqué, comme pour un refus d'éligibilité : la consigne est
  // qu'aucun document définitif ne sorte pour un étudiant sans identifiant, et un
  // lot partiellement produit laisserait croire que tout a été imprimé. La réponse
  // nomme chaque étudiant concerné pour que la Scolarité complète les dossiers.
  const sansIdentifiant = titulairesSansIdentifiant(retenus);
  if (sansIdentifiant.length > 0) {
    throw erreur(409,
      "Génération refusée : l'identifiant officiel est absent pour des étudiants sélectionnés.",
      { refuses: sansIdentifiant });
  }

  // CONTRÔLE : aucun document sur un rattachement de site incohérent. Le site n'est
  // imprimé nulle part, mais il détermine QUEL site a le droit de délivrer : si le dossier et
  // le niveau de l'année se contredisent, ce droit n'est pas établi.
  const siteDouteux = retenus.filter(l => l.site_incoherent);
  if (siteDouteux.length > 0) {
    throw erreur(409,
      'Génération refusée : le rattachement de site de certains étudiants est incohérent.',
      {
        refuses: siteDouteux.map(l => ({
          etudiant_id: l.etudiant_id,
          matricule: l.matricule,
          nom: `${l.nom} ${l.prenoms}`,
          statut: 'SITE_INCOHERENT',
          decision: l.decision ?? null,
          motif: "Le site enregistré dans le dossier ne correspond pas au site du niveau "
            + "d'inscription de cette année : le dossier doit être régularisé avant toute "
            + 'délivrance.'
        }))
      });
  }

  const civil = await etatCivil(retenus.map(l => l.etudiant_id));
  const diplome = intituleDiplome(contexte);

  const documents = retenus.map(l => {
    const etat = civil.get(l.etudiant_id) || {};
    return {
    // Rattache le document à l'étudiant au registre (non imprimé).
    etudiant_id: l.etudiant_id,
    reference: referenceDocument(type, contexte, l),
    titulaire: {
      nom: l.nom,
      prenoms: l.prenoms,
      // IMPRIMÉ sur le document : IP Ministère, à défaut code unique. Garanti non
      // nul à ce stade par le contrôle ci-dessus.
      identifiant: l.identifiant,
      // CONSERVÉ mais NON IMPRIMÉ : numéro interne, qui sert de clé à la référence
      // du document et permet de rapprocher un document d'un dossier IIPEA.
      matricule: l.matricule,
      // Repris de l'état civil tel qu'il est enregistré, jamais complété ni
      // corrigé. Une valeur absente reste nulle : le gabarit l'affiche en clair
      // plutôt que d'inventer une date ou un lieu.
      civilite: civilite(etat.sexe),
      date_naissance: dateFr(etat.date_naissance),
      lieu_naissance: etat.lieu_naissance || null
    },
    cursus: {
      annee_academique: contexte.annee_academique,
      filiere: contexte.filiere,
      filiere_sigle: contexte.filiere_sigle,
      niveau: contexte.niveau,
      type_filiere: contexte.type_filiere,
      diplome
    },
    resultat: {
      decision: l.decision,
      moyenne_generale: l.moyenne_generale,
      credits_valides: l.credits_valides,
      credits_total: l.credits_total,
      sous_reserve: l.statut_eligibilite === STATUT.SOUS_RESERVE
    },
    // Le diagnostic voyage avec le document : il n'est pas imprimé, mais il permet
    // de retrouver sur quelles données le document a été établi.
    diagnostic: l.diagnostic
    };
  });

  return {
    contexte,
    documents,
    institution: INSTITUTION,
    // Le signataire est choisi par TYPE de document : jamais celui de l'autre.
    signataire: signataire(type),
    // Représentant nommé dans le corps du texte — distinct du signataire sur
    // l'attestation d'authenticité, absent du modèle de l'attestation de réussite.
    representant: representant(type),
    session_jury: estMarqueurAttente(intituleSession) ? null : intituleSession,
    manques: parametrageManquant(type, contexte, intituleSession)
  };
}

module.exports = {
  PARCOURS_AUTORISES,
  STATUT,
  LOT_MAX,
  INSTITUTION,
  LIBELLE_DIPLOME,
  SIGNATAIRES,
  REPRESENTANTS,
  DIRECTEUR_GENERAL,
  signataire,
  representant,
  obtenirIdentifiantAttestation,
  titulairesSansIdentifiant,
  intituleDiplome,
  parametrageManquant,
  referentielPerimetre,
  listerEligibles,
  donneesDocuments,
  diagnostiquer,
  qualifier,
  referenceDocument,
  etatCivil,
  civilite,
  dateFr
};

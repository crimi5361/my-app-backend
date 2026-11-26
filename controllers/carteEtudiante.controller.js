// Cartes étudiantes IIPEA — contrôleur.
//
// Les règles métier (identifiants, validité, jeton, identité d'école) vivent dans
// `services/carteEtudiante.service.js` ; les valeurs imprimées, dans
// `config/carteEtudiante.config.js`. Ce fichier ne fait que l'accès HTTP, les
// filtres et le contrôle de portée.

const db = require('../config/db.config');
const service = require('../services/carteEtudiante.service');
const configurationSystemeService = require('../services/configurationSysteme.service');
const {
  ECOLES,
  ETABLISSEMENT,
  MENTIONS_VERSO,
  FORMAT,
  OR,
  VERIFICATION,
  LOT_MAX,
} = require('../config/carteEtudiante.config');
const { getEcoleScopeFromUser } = require('../services/ecoleScope.service');
// Cloisonnement par site (campus) : cumulatif avec celui par école, sur tous les
// échelons — sans lui, un agent d'ABOBO listait et imprimait les étudiants de COCODY.
const { getSiteFromUser } = require('./filieres.controller');

const entierOuNull = (v) => {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};

// Liste d'entiers, acceptée aussi bien en tableau (corps JSON) qu'en valeurs
// séparées par des virgules (chaîne de requête). Renvoie null si rien d'exploitable.
const listeEntiersOuNull = (v) => {
  if (v === undefined || v === null || v === '') return null;
  const brut = Array.isArray(v) ? v : String(v).split(',');
  const ids = [...new Set(brut.map(entierOuNull).filter((n) => n !== null))];
  return ids.length > 0 ? ids : null;
};

// Niveau : `niveau_ids` (plusieurs identifiants pour un même libellé) est la
// forme attendue ; `niveau_id` reste accepté pour ne casser aucun appel existant.
const niveauxDemandes = (source) =>
  listeEntiersOuNull(source.niveau_ids) ?? listeEntiersOuNull(source.niveau_id);

// Recherche appliquée après construction des cartes : elle porte sur les valeurs
// réellement imprimées (nom, prénoms, numéro étudiant, matricule IP), et non sur
// des colonnes brutes que l'agent ne voit pas.
//
// Partagée entre la liste et le lot : sans cela, « imprimer tous les étudiants
// filtrés » ignorait la recherche en cours et réclamait toute la population,
// alors que l'agent n'avait sous les yeux que les étudiants recherchés.
const appliquerRecherche = (cartes, terme) => {
  const recherche = String(terme || '').trim().toLowerCase();
  if (!recherche) return cartes;
  return cartes.filter((c) =>
    [c.nom, c.prenoms, c.numero_etudiant, c.matricule_ip]
      .filter(Boolean)
      .some((valeur) => valeur.toLowerCase().includes(recherche))
  );
};

const erreurServeur = (res, contexte, error) => {
  console.error(`[cartes] ${contexte} :`, error.message);
  return res.status(500).json({ success: false, message: 'Erreur serveur.' });
};

// ─────────────────────────────────────────────────────────────────────────────
// Configuration — le frontend ne redéclare aucune couleur ni coordonnée
// ─────────────────────────────────────────────────────────────────────────────
exports.getConfiguration = async (req, res) => {
  try {
    // Informatif : une panne de lecture ne doit pas priver les cartes de leur configuration.
    const photosVerrouillees = await configurationSystemeService.estVerrouillePhotos().catch((err) => {
      console.error('[cartes] lecture du verrouillage des photos :', err.message);
      return null;
    });

    // `ECOLES` est indexé par `ecole.code` ; le frontend reçoit la même table,
    // à laquelle il accède par ce même code.
    res.json({
      success: true,
      data: {
        ecoles: ECOLES,
        or: OR,
        etablissement: ETABLISSEMENT,
        mentions_verso: MENTIONS_VERSO,
        format: FORMAT,
        verification: { url: VERIFICATION.url, etiquette: VERIFICATION.etiquette },
        lot_max: LOT_MAX,
        photos_verrouillees: photosVerrouillees,
      },
    });
  } catch (error) {
    return erreurServeur(res, 'configuration', error);
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// Filtres en cascade
// ─────────────────────────────────────────────────────────────────────────────
// Chaque niveau est contraint par les précédents, et tous sont calculés à partir
// des étudiants RÉELLEMENT présents : une filière sans inscrit sur l'année
// choisie n'est pas proposée, puisqu'elle ne produirait aucune carte.

exports.getAnnees = async (req, res) => {
  try {
    const { rows } = await db.query(
      `SELECT a.id, a.annee
         FROM anneeacademique a
        WHERE EXISTS (SELECT 1 FROM vue_position_academique e
                       WHERE e.annee_academique_id = a.id AND e.standing = 'Inscrit'
                         AND e.site_id = $1)
        ORDER BY a.annee DESC`,
      [getSiteFromUser(req)]
    );
    res.json({ success: true, data: rows });
  } catch (error) {
    return erreurServeur(res, 'annees', error);
  }
};

exports.getEcoles = async (req, res) => {
  try {
    const anneeId = entierOuNull(req.query.annee_id);
    const scope = getEcoleScopeFromUser(req);

    const { rows } = await db.query(
      `SELECT ec.id, ec.code, ec.nom, count(e.id)::int AS effectif
         FROM ecole ec
         JOIN departement d ON d.ecole_id = ec.id
         JOIN filiere f     ON f.departement_id = d.id
         JOIN vue_position_academique e ON e.id_filiere = f.id AND e.standing = 'Inscrit'
        WHERE ($1::int IS NULL OR e.annee_academique_id = $1)
          AND ($2::int IS NULL OR ec.id = $2)
          AND e.site_id = $3
        GROUP BY ec.id, ec.code, ec.nom
        ORDER BY ec.nom`,
      [anneeId, scope, getSiteFromUser(req)]
    );

    // Le sigle imprimé accompagne chaque école : l'interface affiche « TEC » là
    // où la base dit « TECH », sans jamais recalculer la correspondance.
    res.json({
      success: true,
      data: rows.map((r) => ({ ...r, sigle: service.identiteEcole(r.code).sigle })),
    });
  } catch (error) {
    return erreurServeur(res, 'ecoles', error);
  }
};

exports.getFilieres = async (req, res) => {
  try {
    const anneeId = entierOuNull(req.query.annee_id);
    const ecoleId = entierOuNull(req.query.ecole_id);
    const scope = getEcoleScopeFromUser(req);

    const { rows } = await db.query(
      `SELECT f.id, f.nom, f.sigle, count(e.id)::int AS effectif
         FROM filiere f
         JOIN departement d ON d.id = f.departement_id
         JOIN vue_position_academique e ON e.id_filiere = f.id AND e.standing = 'Inscrit'
        WHERE ($1::int IS NULL OR e.annee_academique_id = $1)
          AND ($2::int IS NULL OR d.ecole_id = $2)
          AND ($3::int IS NULL OR d.ecole_id = $3)
          AND e.site_id = $4
        GROUP BY f.id, f.nom, f.sigle
        ORDER BY f.nom`,
      [anneeId, ecoleId, scope, getSiteFromUser(req)]
    );
    res.json({ success: true, data: rows });
  } catch (error) {
    return erreurServeur(res, 'filieres', error);
  }
};

exports.getNiveaux = async (req, res) => {
  try {
    const anneeId = entierOuNull(req.query.annee_id);
    const ecoleId = entierOuNull(req.query.ecole_id);
    const filiereId = entierOuNull(req.query.filiere_id);
    const scope = getEcoleScopeFromUser(req);

    // `niveau.libelle` n'est pas unique (« BTS 1 » existe pour plusieurs
    // filières) : on regroupe par libellé et on renvoie les identifiants
    // concernés, sans quoi l'interface afficherait quinze entrées identiques.
    const { rows } = await db.query(
      `SELECT n.libelle,
              array_agg(DISTINCT n.id ORDER BY n.id) AS ids,
              count(e.id)::int AS effectif
         FROM niveau n
         JOIN vue_position_academique e ON e.niveau_id = n.id AND e.standing = 'Inscrit'
         LEFT JOIN filiere f     ON f.id = e.id_filiere
         LEFT JOIN departement d ON d.id = f.departement_id
        WHERE ($1::int IS NULL OR e.annee_academique_id = $1)
          AND ($2::int IS NULL OR d.ecole_id = $2)
          AND ($3::int IS NULL OR e.id_filiere = $3)
          AND ($4::int IS NULL OR d.ecole_id = $4)
          AND e.site_id = $5
        GROUP BY n.libelle
        ORDER BY n.libelle`,
      [anneeId, ecoleId, filiereId, scope, getSiteFromUser(req)]
    );
    res.json({ success: true, data: rows });
  } catch (error) {
    return erreurServeur(res, 'niveaux', error);
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// Liste des étudiants correspondant aux filtres
// ─────────────────────────────────────────────────────────────────────────────
exports.getGroupes = async (req, res) => {
  try {
    const anneeId = entierOuNull(req.query.annee_id);
    const ecoleId = entierOuNull(req.query.ecole_id);
    const filiereId = entierOuNull(req.query.filiere_id);
    const niveauIds = niveauxDemandes(req.query);
    const scope = getEcoleScopeFromUser(req);

    // Les groupes proposés sont déduits des étudiants RÉELLEMENT présents sous
    // les filtres courants, et non du rattachement théorique de la classe. Un
    // groupe listé produit donc toujours au moins une carte, et un étudiant dont
    // la filière diverge de celle de sa classe n'est jamais perdu.
    const { rows } = await db.query(
      `SELECT g.id, g.nom, cl.nom AS classe_nom, count(e.id)::int AS effectif
         FROM groupe g
         JOIN vue_position_academique e ON e.groupe_id = g.id AND e.standing = 'Inscrit'
         LEFT JOIN classe cl      ON cl.id = g.classe_id
         LEFT JOIN filiere f      ON f.id = e.id_filiere
         LEFT JOIN departement d  ON d.id = f.departement_id
        WHERE ($1::int IS NULL OR e.annee_academique_id = $1)
          AND ($2::int IS NULL OR d.ecole_id = $2)
          AND ($3::int IS NULL OR e.id_filiere = $3)
          AND ($4::int[] IS NULL OR e.niveau_id = ANY($4::int[]))
          AND ($5::int IS NULL OR d.ecole_id = $5)
          AND e.site_id = $6
        GROUP BY g.id, g.nom, cl.nom
        ORDER BY g.nom`,
      [anneeId, ecoleId, filiereId, niveauIds, scope, getSiteFromUser(req)]
    );

    // Les noms de groupe reprennent intégralement celui de la classe
    // (« ... SEG LICENCE 2 Groupe 2 »). On en extrait la part utile pour que la
    // liste reste lisible, sans jamais perdre le nom complet.
    res.json({
      success: true,
      data: rows.map((r) => {
        const complet = (r.nom || '').trim();
        const classe = (r.classe_nom || '').trim();
        const court = classe && complet.startsWith(classe)
          ? complet.slice(classe.length).trim()
          : complet;
        return { ...r, libelle: court || complet, nom_complet: complet };
      }),
    });
  } catch (error) {
    return erreurServeur(res, 'groupes', error);
  }
};

exports.getEtudiants = async (req, res) => {
  try {
    const anneeId = entierOuNull(req.query.annee_id);
    if (!anneeId) {
      return res.status(400).json({ success: false, message: "L'année académique est obligatoire." });
    }

    const cartes = (
      await service.listerPopulation({
        anneeAcademiqueId: anneeId,
        ecoleId: entierOuNull(req.query.ecole_id),
        filiereId: entierOuNull(req.query.filiere_id),
        niveauIds: niveauxDemandes(req.query),
        groupeId: entierOuNull(req.query.groupe_id),
        siteId: getSiteFromUser(req),
        ecoleScope: getEcoleScopeFromUser(req),
      })
    ).map(service.construireCarte);

    const filtrees = appliquerRecherche(cartes, req.query.recherche);

    res.json({
      success: true,
      data: filtrees,
      total: filtrees.length,
      // Le total sans recherche sert à l'interface pour annoncer le lot complet.
      total_filtres: cartes.length,
      lot_max: LOT_MAX,
    });
  } catch (error) {
    return erreurServeur(res, 'etudiants', error);
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// Lot de cartes à imprimer
// ─────────────────────────────────────────────────────────────────────────────
// POST et non GET : une sélection de plusieurs centaines d'identifiants ne tient
// pas dans une URL.
exports.postLot = async (req, res) => {
  try {
    const anneeId = entierOuNull(req.body?.annee_id);
    if (!anneeId) {
      return res.status(400).json({ success: false, message: "L'année académique est obligatoire." });
    }

    const brut = req.body?.etudiant_ids;
    let etudiantIds = null;
    if (Array.isArray(brut)) {
      etudiantIds = [...new Set(brut.map(entierOuNull).filter((n) => n !== null))];
      if (etudiantIds.length === 0) {
        return res.status(400).json({ success: false, message: 'Aucun étudiant valide dans la sélection.' });
      }
      if (etudiantIds.length > LOT_MAX) {
        return res.status(400).json({
          success: false,
          message: `Lot trop important : ${etudiantIds.length} étudiants pour un maximum de ${LOT_MAX}. Restreignez les filtres.`,
        });
      }
    }

    const lignes = await service.listerPopulation({
      anneeAcademiqueId: anneeId,
      ecoleId: entierOuNull(req.body?.ecole_id),
      filiereId: entierOuNull(req.body?.filiere_id),
      niveauIds: niveauxDemandes(req.body || {}),
      groupeId: entierOuNull(req.body?.groupe_id),
      siteId: getSiteFromUser(req),
      ecoleScope: getEcoleScopeFromUser(req),
      etudiantIds,
    });

    // La recherche s'applique AVANT le plafond : sinon le refus porterait sur
    // une population que l'agent n'a pas sous les yeux.
    const cartes = appliquerRecherche(lignes.map(service.construireCarte), req.body?.recherche);

    if (cartes.length === 0) {
      return res.status(400).json({ success: false, message: 'Aucune carte à générer pour ces critères.' });
    }

    // Le plafond s'applique aussi au lot « tous les étudiants filtrés », où
    // aucune liste d'identifiants n'a été transmise.
    if (cartes.length > LOT_MAX) {
      return res.status(400).json({
        success: false,
        message: `Lot trop important : ${cartes.length} cartes pour un maximum de ${LOT_MAX}. Restreignez les filtres ou sélectionnez des étudiants.`,
        total: cartes.length,
        lot_max: LOT_MAX,
      });
    }

    res.json({
      success: true,
      data: cartes,
      total: cartes.length,
      // Contrainte d'impression : une face = une page.
      pages: cartes.length * 2,
      incomplets: cartes.filter((c) => !c.complete).length,
      sans_photo: cartes.filter((c) => !c.photo_url).length,
    });
  } catch (error) {
    return erreurServeur(res, 'lot', error);
  }
};

// Carte d'un étudiant désigné. La route n'admet qu'un étudiant sur son propre
// identifiant, ou le rôle admin. Le personnel reste borné à son périmètre (site +
// école) : un étudiant hors périmètre répond 404, comme un identifiant inconnu.
exports.getCarteEtudiant = async (req, res) => {
  try {
    const etudiantId = entierOuNull(req.params.id);
    if (!etudiantId) {
      return res.status(400).json({ success: false, message: 'Identifiant invalide.' });
    }
    const estEtudiant = req.user?.userType === 'etudiant' || req.user?.role === 'etudiant';
    const perimetre = estEtudiant
      ? null
      : { siteId: getSiteFromUser(req), ecoleScope: getEcoleScopeFromUser(req) };
    const carte = await service.obtenirCarte(etudiantId, entierOuNull(req.query.annee_id), perimetre);
    if (!carte) {
      return res.status(404).json({ success: false, message: 'Aucune carte pour cet étudiant.' });
    }
    res.json({ success: true, data: carte });
  } catch (error) {
    return erreurServeur(res, 'carte etudiant', error);
  }
};

// Carte de l'étudiant connecté. Aucun paramètre d'identité : l'identifiant vient
// du jeton. Il n'y a donc rien à manipuler pour atteindre la carte d'un autre.
exports.getMaCarte = async (req, res) => {
  try {
    const estEtudiant = req.user?.userType === 'etudiant' || req.user?.role === 'etudiant';
    if (!estEtudiant) {
      return res.status(403).json({
        success: false,
        message: 'Cette route est réservée aux comptes étudiants.',
      });
    }
    const carte = await service.obtenirCarte(Number(req.user.id), null);
    if (!carte) {
      return res.status(404).json({
        success: false,
        message: "Aucune carte n'est disponible pour votre inscription en cours.",
      });
    }
    res.json({ success: true, data: carte });
  } catch (error) {
    return erreurServeur(res, 'ma carte', error);
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// Vérification publique — aucune authentification
// ─────────────────────────────────────────────────────────────────────────────
// PORTÉE : confirme que le jeton a été émis par ce serveur et que le couple
// (étudiant, année) correspond à une inscription. N'atteste PAS qu'un exemplaire
// physique est valide, et ne sait pas si une carte a été perdue ou révoquée :
// cela suppose le registre des documents délivrés (Lot 4), qui n'existe pas.
//
// Divulgation calibrée sur le modèle déjà en place pour les certificats
// (services/verificationPublique.service.js) : ni contacts, ni filiation, ni
// naissance, ni matricule complet, ni photo.
exports.verifierCarte = async (req, res) => {
  const ECHEC = {
    success: false,
    correspondance: false,
    portee: 'carte_etudiante',
    message: "Aucune carte étudiante IIPEA ne correspond à ce code.",
  };

  try {
    const lecture = service.lireJeton(req.query.c);
    // Jeton illisible, signature fausse, inscription absente : un seul et même
    // échec. Distinguer les causes permettrait d'énumérer les étudiants.
    if (!lecture) return res.status(404).json(ECHEC);

    const carte = await service.obtenirCarte(lecture.etudiantId, lecture.anneeAcademiqueId);
    if (!carte) return res.status(404).json(ECHEC);

    const initiales = String(carte.prenoms || '')
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map((mot) => mot.charAt(0).toUpperCase() + '.')
      .join(' ');

    // Expiration calculée à la lecture : une carte dont l'année est close est
    // signalée comme expirée, ce qui est la seule information de statut que le
    // système sait produire aujourd'hui de façon fiable.
    const [j, m, a] = String(carte.valable_jusquau || '').split('/').map(Number);
    const echeance = a ? new Date(Date.UTC(a, m - 1, j, 23, 59, 59)) : null;
    const expiree = echeance ? Date.now() > echeance.getTime() : null;

    res.json({
      success: true,
      correspondance: true,
      portee: 'carte_etudiante',
      message:
        "Cette carte a été émise par l'IIPEA et correspond à une inscription. "
        + "Cette réponse n'atteste pas de l'état de l'exemplaire physique présenté "
        + '(perte, vol ou retrait ne sont pas suivis à ce jour).',
      data: {
        titulaire: { nom: carte.nom, prenoms_initiales: initiales || null },
        inscription: {
          ecole: carte.ecole.nom,
          ecole_code: carte.ecole.code,
          // Le nom complet, et non le sigle : le verificateur tient la carte, qui
          // imprime ce meme nom complet. Un sigle qu'il ne peut comparer a rien
          // ne l'aide pas, et n'expose pas moins — c'est la meme information.
          filiere: carte.filiere || carte.filiere_sigle,
          niveau: carte.niveau,
          annee_academique: carte.annee_academique,
        },
        validite: { valable_jusquau: carte.valable_jusquau, expiree },
      },
      date_verification: new Date().toISOString(),
    });
  } catch (error) {
    console.error('[cartes] verification :', error.message);
    return res.status(500).json({ success: false, message: 'Erreur lors de la vérification.' });
  }
};

// ─── Verrouillage / Déverrouillage global des photos étudiantes ──────────────

/**
 * Récupère le statut actuel du verrouillage global des photos.
 */
exports.getStatutVerrouillagePhotos = async (req, res) => {
  try {
    const data = await configurationSystemeService.getStatutVerrouillagePhotos();
    res.json({ success: true, data });
  } catch (error) {
    return erreurServeur(res, 'getStatutVerrouillagePhotos', error);
  }
};

/**
 * Verrouille ou déverrouille les photos étudiantes.
 * Réservé exclusivement au rôle ADMIN.
 */
exports.postVerrouillagePhotos = async (req, res) => {
  try {
    const { verrouille } = req.body;
    if (typeof verrouille !== 'boolean') {
      return res.status(400).json({
        success: false,
        message: 'Le champ verrouille (booléen) est requis.',
      });
    }

    const adminId = req.user?.id;
    await configurationSystemeService.setStatutVerrouillagePhotos(
      verrouille,
      adminId
    );
    const statutComplet = await configurationSystemeService.getStatutVerrouillagePhotos();

    res.json({
      success: true,
      message: verrouille
        ? 'Les photos étudiantes ont été verrouillées avec succès.'
        : 'Les photos étudiantes ont été déverrouillées avec succès.',
      data: statutComplet,
    });
  } catch (error) {
    return erreurServeur(res, 'postVerrouillagePhotos', error);
  }
};

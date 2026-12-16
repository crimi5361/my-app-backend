// Configuration unique du module « cartes étudiantes » — IIPEA.
//
// ─────────────────────────────────────────────────────────────────────────────
// CE FICHIER EST LA SEULE SOURCE DE VÉRITÉ
// ─────────────────────────────────────────────────────────────────────────────
// Couleurs des cinq écoles, coordonnées imprimées au verso, règle de validité,
// dimensions physiques : tout est ici. Le frontend ne redéclare rien — il reçoit
// ces valeurs par `GET /api/cartes-etudiantes/configuration`. Une évolution de
// charte graphique ou un changement de numéro de téléphone se fait donc en un
// seul endroit, sans toucher au code de rendu des cartes.

// ─────────────────────────────────────────────────────────────────────────────
// 1. Identités visuelles par école
// ─────────────────────────────────────────────────────────────────────────────
// Indexé par `ecole.code` tel qu'il est RÉELLEMENT stocké en base. `sigle` est
// l'étiquette imprimée sur la carte. Les deux divergent pour deux écoles :
//
//     ecole.code = 'TECH'  ->  carte : « TEC »
//     ecole.code = 'LAW'   ->  carte : « DRT »
//
// Divergence assumée : les maquettes officielles validées portent TEC et DRT,
// alors que la base porte TECH et LAW. La base n'est PAS modifiée — les
// jointures, exports et écrans existants continuent d'utiliser `ecole.code`.
// Seule l'étiquette imprimée est traduite, ici et nulle part ailleurs.
const ECOLES = Object.freeze({
  TECH: Object.freeze({
    sigle: 'TEC',
    nom: 'School of Technology',
    principal: '#0A5F4A',
    fonce: '#08533F',
    profond: '#053C2D',
  }),
  LAW: Object.freeze({
    sigle: 'DRT',
    nom: 'School of Law',
    principal: '#6E1A27',
    fonce: '#5F1621',
    profond: '#4A101A',
  }),
  ECO: Object.freeze({
    sigle: 'ECO',
    nom: 'School of Economics',
    principal: '#1A3D27',
    fonce: '#163521',
    profond: '#0F2617',
  }),
  MGT: Object.freeze({
    sigle: 'MGT',
    nom: 'School of Management',
    principal: '#18215A',
    fonce: '#142052',
    profond: '#0E163D',
  }),
  COM: Object.freeze({
    sigle: 'COM',
    nom: 'School of Communication',
    principal: '#3E1F66',
    fonce: '#3A1D5D',
    profond: '#2B1547',
  }),
});

// Identité de repli : un étudiant dont la filière n'est rattachée à aucune école
// connue reçoit tout de même une carte lisible, dans un gris neutre qui ne peut
// être confondu avec aucune des cinq écoles. Le cas est signalé à l'appelant par
// `ecole_reconnue: false` — il n'est jamais masqué.
const ECOLE_PAR_DEFAUT = Object.freeze({
  sigle: '—',
  nom: 'IIPEA',
  principal: '#4A4A4A',
  fonce: '#333333',
  profond: '#262626',
});

// Or commun aux cinq identités : filets, séparateurs, libellés de mise en avant.
const OR = Object.freeze({ principal: '#D4AF37', clair: '#E3C45A' });

// ─────────────────────────────────────────────────────────────────────────────
// 2. Établissement et coordonnées imprimées au verso
// ─────────────────────────────────────────────────────────────────────────────
// Coordonnées officielles, communiquées le 12/11/2026. Elles ne sont répétées
// nulle part ailleurs dans le projet : les corriger ici suffit, et aucune carte
// ne peut en afficher d'autres.
const ETABLISSEMENT = Object.freeze({
  sigle: 'IIPEA',
  nom: "Institut International Polytechnique des Élites d'Abidjan",
  contacts: Object.freeze({
    scolarite_telephone: '+225 05 44 02 60 60',
    scolarite_email: 'secretariat@iipea.com',
    site: 'www.iipea.com',
    urgence_telephone: '+225 07 08 08 87 87',
  }),
});

// Mentions légales du verso. Texte officiel validé par la direction.
// Formule de conservation soigneuse pendant la durée du parcours académique.
const MENTIONS_VERSO = Object.freeze({
  titre: 'CARTE STRICTEMENT PERSONNELLE',
  corps: Object.freeze([
    "Cette carte est la propriété exclusive de l'IIPEA. Elle est personnelle et ne "
      + 'peut être prêtée, cédée ou utilisée par une autre personne.',
    'Elle doit être conservée soigneusement par son titulaire pendant toute la durée '
      + "de son parcours académique au sein de l'établissement.",
    'En cas de perte, merci de vous rapprocher du service de la scolarité.',
  ]),
  // Mots mis en valeur dans le corps ci-dessus (rendu en gras/or par le composant).
  // Centralisés ici pour que le rendu n'embarque aucun texte en dur.
  emphases: Object.freeze([
    "propriété exclusive de l'IIPEA",
    'ne peut être prêtée, cédée ou utilisée par une autre personne',
    'conservée soigneusement',
    'service de la scolarité',
  ]),
  authenticite: 'Authenticité',
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. Format physique
// ─────────────────────────────────────────────────────────────────────────────
// Format ID-1 (ISO/IEC 7810), celui des cartes bancaires. Ces valeurs pilotent
// la règle `@page` de l'impression : une face occupe exactement une page, ce qui
// garantit la contrainte « 2 pages par étudiant, jamais deux faces sur une page ».
const FORMAT = Object.freeze({
  largeur_mm: 85.6,
  hauteur_mm: 53.98,
  orientation: 'paysage',
  // Rayon des angles, en millimètres (ISO/IEC 7810 : 3,18 mm).
  rayon_mm: 3.18,
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. Règle de validité
// ─────────────────────────────────────────────────────────────────────────────
// Par défaut, la carte expire à la fin de l'année académique qu'elle porte : pour
// « 2026-2027 », le 30/06/2027. La seconde borne de `anneeacademique.annee` donne
// le millésime ; le jour et le mois sont fixés ici.
//
// Exceptions décidées par la direction (16/12/2026) : les cartes d'entrée de
// cycle couvrent tout le cycle. La durée compte l'année de la carte : 3 ans pour
// une carte « 2026-2027 » mène au 30/06/2029, 2 ans au 30/06/2028.
// Clés = `niveau.libelle` tel que stocké en base, comparé après normalisation
// (casse, accents, espaces, « PROFESSIONNEL(LE) » -> « PRO » — voir
// `normaliserNiveau`, services/carteEtudiante.service.js). Correspondance EXACTE
// après normalisation : « LICENCE 2 PRO », « MASTER 1 PRO » ou « BTS 2 » ne
// sont jamais concernés. Tout niveau absent de cette liste garde 1 an.
const VALIDITE = Object.freeze({
  jour: 30,
  mois: 6,
  duree_annees_par_defaut: 1,
  duree_annees_par_niveau: Object.freeze({
    'LICENCE 1': 3,
    'LICENCE 1 PRO': 3,
    'BTS 1': 2,
  }),
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. Vérification publique
// ─────────────────────────────────────────────────────────────────────────────
// Adresse encodée dans le QR code et imprimée sous celui-ci. Le sous-domaine
// `verif.iipea.ci` des maquettes n'existe pas : il n'est desservi par aucune
// interface du projet. On imprime donc l'adresse qui répond réellement.
//
// ⚠️ `API_URL` n'est VOLONTAIREMENT pas utilisée ici : elle vaut
// `http://localhost:5173/` aussi bien dans `.env.local` que dans
// `.env.production` (vérifié le 12/11/2026). S'y fier ferait imprimer des QR
// pointant vers « localhost » sur des cartes distribuées aux étudiants.
// Le repli est le domaine déjà codé en dur ailleurs dans le projet
// (`PHOTO_BASE_URL`, controllers/cartes.controller.js).
const VERIFICATION = Object.freeze({
  chemin: '/verification-carte',
  get base() {
    return (process.env.CARTE_VERIF_BASE || 'https://myiipea.ci').replace(/\/+$/, '');
  },
  get url() {
    return this.base + this.chemin;
  },
  // Étiquette imprimée sous le QR. Dérivée de l'URL réelle : elle ne peut pas
  // annoncer une adresse différente de celle que le QR encode.
  get etiquette() {
    return (this.base + this.chemin).replace(/^https?:\/\//, '');
  },
});

// Plafond d'un lot de génération. Garde-fou contre une sélection accidentelle de
// plusieurs milliers d'étudiants : au-delà, l'interface impose de restreindre les
// filtres. Aligné sur le plafond déjà retenu pour les attestations en masse.
const LOT_MAX = 300;

module.exports = {
  ECOLES,
  ECOLE_PAR_DEFAUT,
  OR,
  ETABLISSEMENT,
  MENTIONS_VERSO,
  FORMAT,
  VALIDITE,
  VERIFICATION,
  LOT_MAX,
};

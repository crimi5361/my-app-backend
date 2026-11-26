// Projection publique des documents académiques — IIPEA Verify, Lot 1.
//
// UNIQUE point du code autorisé à décider ce qu'une réponse PUBLIQUE de
// vérification expose. Toute donnée absente de `reponsePubliqueMinimale` ne doit
// pas y être ajoutée sans arbitrage : ces endpoints sont accessibles sans
// authentification.
//
// PORTÉE DE LA VÉRIFICATION — à ne pas confondre :
// ce module sert à confronter des éléments fournis au DOSSIER ÉTUDIANT. Il ne
// permet pas d'attester qu'IIPEA a délivré le document présenté : il n'existe
// aujourd'hui aucun registre des documents délivrés. L'attestation d'authenticité
// ne sera possible qu'avec le registre + le jeton aléatoire par document
// (Lot 4 — voir docs/PLAN_EVOLUTION_DOCUMENTS_MYIIPEA.md § 3).

const PORTEE = 'dossier_etudiant';

const MENTION_CORRESPONDANCE =
    "Les éléments fournis correspondent à un dossier étudiant IIPEA. Cette réponse "
  + "ne constitue pas une attestation d'authenticité du document présenté.";

function initialesPrenoms(prenoms) {
    if (!prenoms) return null;
    return String(prenoms).trim().split(/\s+/).filter(Boolean)
        .map(mot => mot.charAt(0).toUpperCase() + '.')
        .join(' ');
}

function matriculePartiel(matricule) {
    if (!matricule) return null;
    const s = String(matricule);
    return s.length <= 4 ? '*'.repeat(s.length) : '*'.repeat(s.length - 4) + s.slice(-4);
}

// Réduit une fiche étudiant complète à la stricte information permettant à un tiers
// qui tient le document papier de confirmer qu'il correspond à un enregistrement.
// Exclut : contacts, filiation, naissance, nationalité, sexe, photo, code_unique,
// matricule complet, matricule_iipea, prix_formation, scolarité antérieure,
// historique_annees, et tous les identifiants internes.
function reponsePubliqueMinimale(studentData, typeDocumentPresente) {
    const p = studentData.informations_personnelles;
    const a = studentData.informations_academiques;
    return {
        type_document_presente: typeDocumentPresente,
        titulaire: {
            nom: p.nom,
            prenoms_initiales: initialesPrenoms(p.prenoms),
            matricule_partiel: matriculePartiel(p.matricule)
        },
        inscription: {
            filiere: a.filiere?.sigle || a.filiere?.nom || null,
            niveau: a.niveau?.libelle || null,
            annee_academique: a.annee_academique?.annee || null
        }
    };
}

// Échec unique et indiscernable : « id inconnu », « code_unique faux » et
// « matricule faux » renvoient strictement le même corps. La distinction
// 404 / 401 d'origine constituait un oracle d'énumération des identifiants étudiants.
const ECHEC_VERIFICATION = Object.freeze({
    success: false,
    correspondance: false,
    portee: PORTEE,
    message: 'Aucun dossier étudiant ne correspond aux éléments fournis.'
});

module.exports = {
    PORTEE,
    MENTION_CORRESPONDANCE,
    ECHEC_VERIFICATION,
    reponsePubliqueMinimale,
    initialesPrenoms,
    matriculePartiel
};

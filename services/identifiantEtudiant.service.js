// Identifiant officiel de l'étudiant imprimé sur les documents de l'établissement.
//
// ─────────────────────────────────────────────────────────────────────────────
// RÈGLE UNIQUE, PARTAGÉE
// ─────────────────────────────────────────────────────────────────────────────
// Règle arrêtée par l'établissement le 2026-11-06. Elle vaut pour TOUS les
// documents officiels — attestations de réussite et d'authenticité, cartes
// étudiantes — d'où ce module dédié plutôt qu'une expression recopiée dans
// chaque gabarit, ou une fonction logée dans le service d'un seul chantier :
//
//   1. `ip_ministere` (identifiant permanent délivré par le ministère) d'abord ;
//   2. `code_unique` à défaut ;
//   3. les deux renseignés et identiques  → `ip_ministere` ;
//   4. les deux renseignés et différents  → `ip_ministere` quand même ;
//   5. les deux absents → AUCUN repli. `matricule_iipea` est un numéro interne à
//      l'établissement : il ne vaut pas identifiant de l'étudiant sur un document
//      officiel, et c'est précisément l'erreur que cette règle corrige. L'absence
//      est signalée à l'appelant, qui décide de ne pas produire le document.
//
// Une chaîne d'espaces vaut une absence : une cellule « remplie » de blancs ne
// doit pas s'imprimer comme un identifiant.
//
// LIMITE CONNUE, non traitée ici : 57 étudiants portent dans `ip_ministere` une
// valeur de remplissage (`00000`, `0000`, `NEANT`, `Non affecté`, `MEIF`), qui
// n'est ni vide ni un identifiant. Elle est donc renvoyée telle quelle et
// s'imprime sur le document. Le nettoyage relève des données, pas de cette règle ;
// l'étendre ici changerait aussi le comportement des attestations.
function obtenirIdentifiantOfficiel(etudiant) {
  const ipMinistere = String(etudiant?.ip_ministere ?? '').trim();
  const codeUnique = String(etudiant?.code_unique ?? '').trim();

  if (ipMinistere) return ipMinistere;
  if (codeUnique) return codeUnique;

  return null;
}

module.exports = { obtenirIdentifiantOfficiel };

// ============================================================================
//  Contrôles de forme des événements de B (contrat v0.2, `EnveloppeEvenement`)
//
//  Un corps hors contrat est refusé en 400 AVANT tout enregistrement : il n'entre jamais dans
//  la file des événements. Les refus métier (module inconnu, note verrouillée…) ne sont pas
//  des erreurs de forme : ils donnent un accusé « rejete » ou « rejete_partiellement ».
// ============================================================================

class ErreurEvenement extends Error {
  constructor(statut, code, message, reessayable = false) {
    super(message);
    this.statut = statut;
    this.code = code;
    this.reessayable = reessayable;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function horsContrat(chemin, attendu) {
  return new ErreurEvenement(400, 'CORPS_INVALIDE', `Champ « ${chemin} » : ${attendu}.`);
}

const controle = {
  objet(valeur, chemin) {
    if (!valeur || typeof valeur !== 'object' || Array.isArray(valeur)) throw horsContrat(chemin, 'objet attendu');
    return valeur;
  },
  uuid(valeur, chemin) {
    if (typeof valeur !== 'string' || !UUID.test(valeur)) throw horsContrat(chemin, 'UUID attendu');
    return valeur.toLowerCase();
  },
  idA(valeur, chemin) {
    if (typeof valeur !== 'string' || valeur.length < 1 || valeur.length > 64) {
      throw horsContrat(chemin, 'identifiant de A attendu');
    }
    return valeur;
  },
  texte(valeur, chemin, { max = 255 } = {}) {
    if (typeof valeur !== 'string' || !valeur.trim() || valeur.length > max) throw horsContrat(chemin, 'texte attendu');
    return valeur.trim();
  },
  entier(valeur, chemin, { min = 1 } = {}) {
    if (!Number.isInteger(valeur) || valeur < min) throw horsContrat(chemin, `entier ≥ ${min} attendu`);
    return valeur;
  },
  booleen(valeur, chemin) {
    if (typeof valeur !== 'boolean') throw horsContrat(chemin, 'booléen attendu');
    return valeur;
  },
  dateHeure(valeur, chemin) {
    if (typeof valeur !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(valeur) || Number.isNaN(Date.parse(valeur))) {
      throw horsContrat(chemin, 'date-heure ISO 8601 attendue');
    }
    return valeur;
  },
  semestre(valeur, chemin) {
    if (valeur !== 'S1' && valeur !== 'S2') throw horsContrat(chemin, '« S1 » ou « S2 » attendu');
    return valeur;
  },
  acteur(valeur, chemin) {
    controle.objet(valeur, chemin);
    return {
      reference: controle.uuid(valeur.reference, `${chemin}.reference`),
      nom_affiche: controle.texte(valeur.nom_affiche, `${chemin}.nom_affiche`),
    };
  },
  /** Enveloppe commune ; `validateur` exigé pour les événements validés (affectation, notes). */
  enveloppe(corps, { validateur = false } = {}) {
    controle.uuid(corps.identifiant, 'identifiant');
    controle.entier(corps.version, 'version');
    controle.dateHeure(corps.horodatage, 'horodatage');
    controle.acteur(corps.auteur, 'auteur');
    if (validateur || corps.validateur != null) controle.acteur(corps.validateur, 'validateur');
    controle.objet(corps.donnees, 'donnees');
  },
};

module.exports = { ErreurEvenement, controle };

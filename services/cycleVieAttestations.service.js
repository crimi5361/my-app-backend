// Cycle de vie des attestations délivrées (phase 3, migration 048) : historique et versions,
// correction (nouvelle version), annulation, réimpressions, demandes de rectification.
//
// ─────────────────────────────────────────────────────────────────────────────
// RÈGLES
// ─────────────────────────────────────────────────────────────────────────────
// 1. Un document délivré n'est JAMAIS modifié ni supprimé. Son instantané, son empreinte, sa
//    référence et son historique restent ; seul son statut évolue, une fois et dans un sens :
//    delivre → remplace (correction) | annule (annulation). Garanti aussi en base (048).
// 2. Une correction crée une NOUVELLE version (référence <base>-V<n>), liée à la précédente,
//    avec son propre instantané et sa propre empreinte, dans la MÊME session de jury.
//    Son contenu n'est pas saisi : il est RÉGÉNÉRÉ par le moteur habituel à partir du dossier
//    de l'étudiant (corrigé au préalable dans la scolarité) — mêmes contrôles de périmètre,
//    d'éligibilité, d'identifiant et de site. Seul choix propre au document : la date de
//    délivrance (celle d'origine, ou celle du jour). Une correction sans différence est refusée.
// 3. Session clôturée : jamais rouverte ni modifiée. Une correction ou une réimpression d'un de
//    ses documents est une procédure EXCEPTIONNELLE : administrateur, motif, confirmation
//    explicite, événement distinct (CORRECTION « exceptionnelle », REIMPRESSION_EXCEPTIONNELLE).
// 4. Droits (vérifiés ici, côté serveur) :
//      scolarité + admin : consultation, historique, copie de consultation, réimpression
//                          identique (session ouverte), demande de rectification ;
//      admin seulement   : correction, annulation, opérations exceptionnelles, classement
//                          d'une demande.
//    Toujours dans le périmètre : site et école HISTORIQUES du document (ceux du registre),
//    comparés au jeton ; hors périmètre = introuvable (404).
// 6. Consolidation (2026-12-09, migration 049) : une attestation ANNULÉE n'est réémise qu'après
//    l'autorisation explicite et motivée d'un administrateur (REEMISSION_AUTORISEE), jamais par
//    une simple génération en masse ; la version réémise, comme une version corrigée, imprime
//    « Annule et remplace l'attestation n° … » ; les copies d'anciennes versions portent
//    « DOCUMENT NON VALIDÉ — REMPLACÉ » ou « — ANNULÉ ».
// 5. Toute écriture est transactionnelle et verrouille le document (FOR UPDATE) : deux
//    opérations concurrentes sur un même document sont sérialisées, la seconde constate le
//    nouvel état et échoue proprement ; l'index unique des successeurs (048) est le filet.
// 7. QR de vérification (chantier documents, 2026-12-22) : tout document DÉLIVRÉ imprimé par ce
//    module (réimpression, nouvelle version corrigée) porte le QR de son propre jeton
//    (services/qrDocument.service.js → page publique /verification-document). Copies de
//    consultation et aperçus : jamais de QR (ni délivrance, ni registre).
// 8. Types de document : chaque opération ne voit que les types demandés (option `types`,
//    par défaut les deux attestations). Une référence d'un autre type (diplôme) est donc
//    introuvable (404) depuis /api/attestations ; le module des diplômes réutilise annulation,
//    autorisation de réémission, demandes et fiche en passant ses propres codes. Le rendu
//    (consultation, réimpression, correction) reste réservé aux attestations (`gabaritDe`).
// ─────────────────────────────────────────────────────────────────────────────

const db = require('../config/db.config');
const attestations = require('./attestationData.service');
const registre = require('./registreAttestations.service');
const { qrDataUrlDocument, etiquetteVerificationDocument } = require('./qrDocument.service');
const { nouveauJetonVerification } = require('./verificationDocument.service');

const MOTIF_MIN = 10;
// Types vus par défaut : les deux attestations (ATTESTATION_REUSSITE, ATTESTATION_AUTHENTICITE).
const TYPES_ATTESTATION = Object.freeze(Object.values(registre.TYPE_CODES));
const NATURES_DEMANDE = ['RECTIFICATION', 'ANNULATION'];

function erreur(statut, message, details) {
  const e = new Error(message);
  e.statusCode = statut;
  if (details) e.details = details;
  return e;
}

const estAdmin = (role) => role === 'admin';
const exigerAdmin = (role, operation) => {
  if (!estAdmin(role)) throw erreur(403, `${operation} : opération réservée à l'administration.`);
};
const exigerMotif = (motif) => {
  const m = String(motif || '').trim().replace(/\s+/g, ' ');
  if (m.length < MOTIF_MIN) throw erreur(400, `Motif obligatoire (${MOTIF_MIN} caractères au moins).`);
  return m.slice(0, 2000);
};
const exigerConfirmation = (corps) => {
  if (corps.confirmation !== true && String(corps.confirmation) !== 'true') {
    throw erreur(400, 'Opération non confirmée : elle exige confirmation=true.');
  }
};
const dateDuJour = () => new Date().toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric' });

// Liste de codes de types valide (non vide, chaînes) ; sinon les attestations.
const typesDe = (types) => (Array.isArray(types) && types.length && types.every(t => typeof t === 'string')
  ? [...types] : [...TYPES_ATTESTATION]);

// Document du périmètre ET des types demandés, avec sa session. `verrou` : verrouille la ligne
// du document. Hors périmètre ou d'un autre type : 404, sans distinction.
// Session en jointure externe : un type sans session de jury reste lisible.
async function lireDocument(executant, reference, perimetre, { verrou = false, types } = {}) {
  const params = [String(reference || '').trim(), perimetre.siteId, typesDe(types)];
  let where = 'd.numero_document = $1 AND d.site_id = $2 AND d.type_code = ANY($3::text[])';
  if (perimetre.ecoleScope !== null) { params.push(perimetre.ecoleScope); where += ` AND d.ecole_id = $${params.length}`; }
  const { rows: [d] } = await executant.query(`
    SELECT d.*, s.intitule AS session_intitule, s.statut AS session_statut, s.date_session::text AS session_date
    FROM document_delivre d LEFT JOIN session_jury s ON s.id = d.session_jury_id
    WHERE ${where}${verrou ? ' FOR UPDATE OF d' : ''}`, params);
  if (!d) throw erreur(404, 'Aucun document ne correspond à cette référence dans votre périmètre.');
  return d;
}

const journaliser = (client, documentId, type, utilisateurId, { motif = null, details = null, lotId = null } = {}) =>
  client.query(`INSERT INTO document_delivre_evenement (document_id, type_evenement, lot_id, utilisateur_id, motif, details)
                VALUES ($1, $2, $3, $4, $5, $6)`,
  [documentId, type, lotId, utilisateurId, motif, details ? JSON.stringify(details) : null]);

async function dansTransaction(fn) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const r = await fn(client);
    await client.query('COMMIT');
    return r;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw traduire(e);
  } finally {
    client.release();
  }
}

function traduire(e) {
  if (e.statusCode) return e;
  const m = String(e.message || '');
  if (e.code === '23505' || /VERSION_INVALIDE/.test(m)) {
    return erreur(409, 'Conflit : une autre opération a modifié ce document au même moment. Rechargez la fiche.');
  }
  if (/DOCUMENT_IMMUABLE|DOCUMENT_TRANSITION|DOCUMENT_NON_VALIDE|SESSION_JURY_NON_OUVERTE|EVENEMENT_INCOHERENT/.test(m)) {
    return erreur(409, "Opération refusée : l'état du document ne la permet pas.");
  }
  if (/MOTIF_OBLIGATOIRE|ANNULATION_INCOMPLETE/.test(m)) return erreur(400, 'Motif obligatoire.');
  if (e.code === '23503') return erreur(403, 'Votre compte utilisateur est introuvable.');
  return e;
}

// ─── Demandes de rectification : en attente tant qu'aucune opération ne les traite ───
function demandesEnAttente(evenements) {
  const traitees = new Set(evenements
    .filter(e => ['CORRECTION', 'ANNULATION', 'DEMANDE_CLASSEE', 'REMPLACEMENT'].includes(e.type_evenement))
    .map(e => e.details?.demande_id).filter(Boolean).map(Number));
  return evenements.filter(e => e.type_evenement === 'DEMANDE_RECTIFICATION' && !traitees.has(Number(e.id)));
}

async function evenementsDeLignee(executant, ids) {
  const { rows } = await executant.query(`
    SELECT ev.id, ev.document_id, d.numero_document, d.version, ev.type_evenement, ev.lot_id, ev.motif, ev.details,
           ev.cree_le, ev.utilisateur_id, u.nom AS utilisateur_nom
    FROM document_delivre_evenement ev
    JOIN document_delivre d ON d.id = ev.document_id
    LEFT JOIN utilisateur u ON u.id = ev.utilisateur_id
    WHERE ev.document_id = ANY($1::bigint[]) ORDER BY ev.cree_le, ev.id`, [ids]);
  return rows;
}

// ─── Fiche : document, versions de la lignée, historique complet, actions permises ───
async function fiche(reference, perimetre, role, { types } = {}) {
  // Contrôle du type AVANT la fiche détaillée du registre (qui, elle, ne filtre pas le type).
  await lireDocument(db, reference, perimetre, { types });
  // `registre.detail` attend un dictionnaire alias → code : sans lui, il retombe sur
  // les seules attestations et une fiche de diplôme répondrait 404.
  const doc = await registre.detail(reference, perimetre, {
    types: Object.fromEntries(typesDe(types).map(code => [code, code]))
  });
  const params = [doc.etudiant_id, doc.type_code, doc.annee_academique_id, perimetre.siteId];
  let where = 'd.etudiant_id = $1 AND d.type_code = $2 AND d.annee_academique_id = $3 AND d.site_id = $4';
  if (perimetre.ecoleScope !== null) { params.push(perimetre.ecoleScope); where += ` AND d.ecole_id = $${params.length}`; }
  const { rows: versions } = await db.query(`
    SELECT d.id, d.numero_document, d.version, d.statut, d.remplace_document_id, d.emis_le, u.nom AS emis_par_nom,
           d.motif_annulation, d.annule_le, ua.nom AS annule_par_nom, d.session_jury_id, s.intitule AS session_intitule,
           d.empreinte
    FROM document_delivre d
    LEFT JOIN session_jury s ON s.id = d.session_jury_id
    LEFT JOIN utilisateur u ON u.id = d.emis_par
    LEFT JOIN utilisateur ua ON ua.id = d.annule_par
    WHERE ${where} ORDER BY d.version`, params);
  const historique = await evenementsDeLignee(db, versions.map(v => v.id));
  const enAttente = demandesEnAttente(historique);

  const valide = doc.statut === 'delivre';
  const ouverte = doc.session_statut === 'OUVERTE';
  const admin = estAdmin(role);
  // Rendu (consultation, réimpression, correction) : attestations seulement.
  const imprimable = Boolean(GABARITS[doc.type_code]);
  // Réémission d'un document annulé (049) : autorisation administrative, puis génération.
  const successeur = versions.find(v => Number(v.remplace_document_id) === Number(doc.id)) || null;
  const autorisation = historique.find(e => Number(e.document_id) === Number(doc.id) && e.type_evenement === 'REEMISSION_AUTORISEE') || null;
  const reemission = doc.statut !== 'annule' ? null : {
    statut: successeur ? 'REEMISE' : autorisation ? 'AUTORISEE' : 'NON_AUTORISEE',
    autorisation: autorisation && { id: autorisation.id, motif: autorisation.motif, par: autorisation.utilisateur_nom, le: autorisation.cree_le },
    nouvelle_version: successeur ? successeur.numero_document : null
  };
  return {
    ...doc,
    versions,
    historique,
    reemission,
    demandes_en_attente: enAttente,
    actions: {
      autoriser_reemission: admin && doc.statut === 'annule' && !successeur && !autorisation,
      consulter: imprimable,
      reimprimer: imprimable && valide && ouverte,
      reimprimer_exceptionnellement: imprimable && valide && !ouverte && admin,
      corriger: imprimable && valide && admin,
      correction_exceptionnelle: imprimable && valide && !ouverte && admin,
      annuler: valide && admin,
      demander_rectification: valide,
      classer_demande: admin && enAttente.length > 0
    }
  };
}

// ─── Rendu d'un instantané (réimpression ou copie de consultation) ────────────────────
// `qrDataUrl` : QR du jeton du document — fourni pour une réimpression (document délivré),
// jamais pour une copie de consultation.
function localesInstantane(inst, manques = [], mentionFiligrane = null, qrDataUrl = null) {
  return {
    // Copie d'une version qui n'est plus en vigueur : « DOCUMENT NON VALIDÉ — REMPLACÉ | ANNULÉ ».
    mention_filigrane: mentionFiligrane,
    titre: inst.type === 'authenticite' ? "Attestation d'authenticité" : 'Attestation de réussite',
    contexte: inst.contexte,
    attestations: [{ ...inst.document, rendu: inst.rendu, ...(qrDataUrl ? { qr_data_url: qrDataUrl } : {}) }],
    genere_le: new Date().toISOString(),
    date_delivrance: inst.rendu.date_delivrance,
    institution: inst.rendu.institution,
    signataire: inst.rendu.signataire,
    representant: inst.rendu.representant,
    session_jury: inst.rendu.session_jury,
    manques,
    afficher_qr: Boolean(qrDataUrl),
    etiquette_verification: etiquetteVerificationDocument()
  };
}
// Gabarit par type : table explicite, aucun repli silencieux (un diplôme ne s'imprime jamais
// sur un modèle d'attestation).
const GABARITS = Object.freeze({
  ATTESTATION_REUSSITE: 'attestation_reussite',
  ATTESTATION_AUTHENTICITE: 'attestation_authenticite'
});
const gabaritDe = (typeCode) => {
  const gabarit = GABARITS[typeCode];
  if (!gabarit) throw erreur(409, 'Type de document non géré par ce module.');
  return gabarit;
};

// Copie de consultation : n'importe quelle version, toujours filigranée, jamais journalisée
// comme une délivrance. Un document consulté des années plus tard s'affiche tel qu'émis.
async function consultation(reference, perimetre, rendre, { types } = {}) {
  const d = await lireDocument(db, reference, perimetre, { types });
  const gabarit = gabaritDe(d.type_code);
  const manques = ['copie de consultation — sans valeur officielle'];
  if (d.statut === 'annule') manques.push(`document ANNULÉ le ${new Date(d.annule_le).toLocaleDateString('fr-FR')} : ${d.motif_annulation}`);
  if (d.statut === 'remplace') {
    const { rows: [succ] } = await db.query('SELECT numero_document FROM document_delivre WHERE remplace_document_id = $1', [d.id]);
    manques.push(`document REMPLACÉ par ${succ?.numero_document || 'une version ultérieure'}`);
  }
  const mention = d.statut === 'annule' ? 'ANNULÉ' : d.statut === 'remplace' ? 'REMPLACÉ' : null;
  return rendre(gabarit, localesInstantane(d.contenu_instantane, manques, mention));
}

// Réimpression : à l'identique, depuis l'instantané (jamais régénérée). Session ouverte :
// REIMPRESSION ordinaire. Session clôturée : REIMPRESSION_EXCEPTIONNELLE, admin, motif.
// Même document, donc même jeton : le QR réimprimé est celui de l'original.
async function reimprimer(reference, perimetre, utilisateurId, role, corps, rendre, { types } = {}) {
  return dansTransaction(async (client) => {
    const d = await lireDocument(client, reference, perimetre, { verrou: true, types });
    const gabarit = gabaritDe(d.type_code);
    if (d.statut !== 'delivre') {
      throw erreur(409, `Ce document est ${d.statut === 'annule' ? 'annulé' : 'remplacé'} : il ne se réimprime pas. Consultez-en une copie, ou réimprimez la version en vigueur.`);
    }
    let type = 'REIMPRESSION'; let motif = null;
    if (d.session_statut !== 'OUVERTE') {
      exigerAdmin(role, 'Réimpression d\'un document d\'une session clôturée');
      if (corps.exceptionnelle !== true && String(corps.exceptionnelle) !== 'true') {
        throw erreur(409, 'Session clôturée : la réimpression relève de la procédure exceptionnelle (exceptionnelle=true, motif).');
      }
      motif = exigerMotif(corps.motif);
      type = 'REIMPRESSION_EXCEPTIONNELLE';
    }
    const qr = await qrDataUrlDocument(d.jeton_verification);
    const html = await rendre(gabarit, localesInstantane(d.contenu_instantane, [], null, qr));
    await journaliser(client, d.id, type, utilisateurId, {
      motif, details: type === 'REIMPRESSION_EXCEPTIONNELLE' ? { session_statut: d.session_statut } : null
    });
    return { html, numero: d.numero_document, type };
  });
}

// Demande liée à la lignée, encore en attente — sinon erreur.
async function demandeAttendue(executant, d, demandeId) {
  if (demandeId === undefined || demandeId === null || demandeId === '') return null;
  const id = Number(demandeId);
  const { rows: ids } = await executant.query(`SELECT id FROM document_delivre
    WHERE etudiant_id = $1 AND type_code = $2 AND annee_academique_id = $3`, [d.etudiant_id, d.type_code, d.annee_academique_id]);
  const ev = demandesEnAttente(await evenementsDeLignee(executant, ids.map(x => x.id)));
  if (!ev.some(e => Number(e.id) === id)) throw erreur(409, 'Demande introuvable ou déjà traitée.');
  return id;
}

async function annuler(reference, perimetre, utilisateurId, role, corps, { types } = {}) {
  exigerAdmin(role, 'Annulation');
  exigerConfirmation(corps);
  const motif = exigerMotif(corps.motif);
  await dansTransaction(async (client) => {
    const d = await lireDocument(client, reference, perimetre, { verrou: true, types });
    if (d.statut !== 'delivre') throw erreur(409, `Document déjà ${d.statut === 'annule' ? 'annulé' : 'remplacé'}.`);
    const demandeId = await demandeAttendue(client, d, corps.demande_id);
    await client.query(`UPDATE document_delivre SET statut = 'annule', motif_annulation = $2, annule_le = now(), annule_par = $3
                        WHERE id = $1`, [d.id, motif, utilisateurId]);
    await journaliser(client, d.id, 'ANNULATION', utilisateurId, {
      motif, details: { session_statut: d.session_statut, ...(demandeId ? { demande_id: demandeId } : {}) }
    });
  });
  return fiche(reference, perimetre, role, { types });
}

async function demander(reference, perimetre, utilisateurId, role, corps, { types } = {}) {
  const motif = exigerMotif(corps.motif);
  const nature = String(corps.nature || '').toUpperCase();
  if (!NATURES_DEMANDE.includes(nature)) throw erreur(400, `Nature de la demande : ${NATURES_DEMANDE.join(' ou ')}.`);
  const precisions = corps.precisions ? String(corps.precisions).trim().slice(0, 2000) : null;
  await dansTransaction(async (client) => {
    const d = await lireDocument(client, reference, perimetre, { verrou: true, types });
    if (d.statut !== 'delivre') throw erreur(409, 'Seul un document en vigueur peut faire l\'objet d\'une demande.');
    await journaliser(client, d.id, 'DEMANDE_RECTIFICATION', utilisateurId, { motif, details: { nature, precisions } });
  });
  return fiche(reference, perimetre, role, { types });
}

async function classerDemande(reference, demandeId, perimetre, utilisateurId, role, corps, { types } = {}) {
  exigerAdmin(role, 'Classement d\'une demande');
  const motif = exigerMotif(corps.motif);
  await dansTransaction(async (client) => {
    const d = await lireDocument(client, reference, perimetre, { verrou: true, types });
    const id = await demandeAttendue(client, d, demandeId);
    if (!id) throw erreur(400, 'Demande à classer non précisée.');
    await journaliser(client, d.id, 'DEMANDE_CLASSEE', utilisateurId, { motif, details: { demande_id: id } });
  });
  return fiche(reference, perimetre, role, { types });
}

// ─── Correction : nouvelle version régénérée depuis le dossier ────────────────────────
const CHAMPS = [
  ['titulaire.nom', 'Nom'], ['titulaire.prenoms', 'Prénoms'], ['titulaire.identifiant', 'Identifiant imprimé'],
  ['titulaire.civilite', 'Civilité'], ['titulaire.date_naissance', 'Date de naissance'],
  ['titulaire.lieu_naissance', 'Lieu de naissance'],
  ['cursus.annee_academique', 'Année académique'], ['cursus.filiere', 'Filière'], ['cursus.niveau', 'Niveau'],
  ['cursus.diplome', 'Diplôme'],
  ['resultat.decision', 'Décision'], ['resultat.moyenne_generale', 'Moyenne générale'],
  ['resultat.credits_valides', 'Crédits validés'], ['resultat.credits_total', 'Crédits'],
  ['rendu.date_delivrance', 'Date de délivrance'], ['rendu.signataire', 'Signataire'],
  ['rendu.representant', 'Représentant'], ['rendu.session_jury', 'Session de jury']
];
const lire = (objet, chemin) => chemin.split('.').reduce((o, k) => (o == null ? undefined : o[k]), objet);
const valeurComparable = (v) => (v === undefined || v === null || v === '' ? null : String(v));

async function preparerCorrection(reference, perimetre, corps, { types } = {}) {
  const d = await lireDocument(db, reference, perimetre, { types });
  gabaritDe(d.type_code);   // correction : attestations seulement (409 sinon)
  if (d.statut !== 'delivre') throw erreur(409, 'Seul le document en vigueur peut être corrigé.');
  const option = corps.dateDelivrance === 'du_jour' ? 'du_jour' : 'originale';
  const type = registre.TYPE_PAR_CODE[d.type_code];
  const inst = d.contenu_instantane;

  let donnees;
  try {
    donnees = await attestations.donneesDocuments({
      anneeAcademiqueId: d.annee_academique_id, filiereId: d.filiere_id, niveauId: d.niveau_id,
      etudiantIds: [d.etudiant_id], type, perimetre,
      inclureDeroges: inst.document?.resultat?.sous_reserve === true,
      intituleSession: d.session_intitule
    });
  } catch (e) {
    if (e.code === 'HORS_POPULATION' || e.statusCode === 404) {
      throw erreur(409, "Correction impossible par cette voie : la position académique de l'étudiant pour cette "
        + 'année ne correspond plus au document (filière ou niveau changés). Une annulation est à envisager.');
    }
    throw e;   // 409 non éligible, identifiant manquant, site incohérent : message d'origine
  }
  if (donnees.manques.length) throw erreur(409, 'Paramétrage incomplet pour un document définitif.', { manques: donnees.manques });
  if (Number(donnees.contexte.site_id) !== Number(d.site_id) || (donnees.contexte.ecole_id ?? null) !== (d.ecole_id ?? null)) {
    throw erreur(409, "Le site ou l'école de la position académique ne correspond plus au document.");
  }

  const version = Number(d.version) + 1;
  const numero = registre.numeroVersionne(registre.baseReference(d.numero_document), version);
  // Décision du 2026-12-09 : la nouvelle version imprime qu'elle annule et remplace la précédente.
  const document = { ...donnees.documents[0], reference: numero, annule_et_remplace: d.numero_document };
  const rendu = {
    date_delivrance: option === 'du_jour' ? dateDuJour() : inst.rendu.date_delivrance,
    signataire: donnees.signataire,
    representant: donnees.representant,
    session_jury: d.session_intitule,
    institution: donnees.institution
  };
  const nouveau = { document, rendu };
  const differences = CHAMPS
    .map(([chemin, libelle]) => {
      const [racine, ...reste] = chemin.split('.');
      const source = racine === 'rendu' ? 'rendu' : 'document';
      const avant = lire(inst[source], racine === 'rendu' ? reste.join('.') : chemin);
      const apres = lire(nouveau[source], racine === 'rendu' ? reste.join('.') : chemin);
      return { champ: chemin, libelle, avant: valeurComparable(avant), apres: valeurComparable(apres) };
    })
    .filter(x => x.avant !== x.apres);

  const instantane = registre.construireInstantane({
    type, numero, document, rendu, contexte: donnees.contexte,
    session: { id: d.session_jury_id, intitule: d.session_intitule, date_session: d.session_date }
  });
  return {
    d, option, numero, version, differences, instantane,
    exceptionnelle: d.session_statut !== 'OUVERTE',
    locales: {
      titre: type === 'authenticite' ? "Attestation d'authenticité" : 'Attestation de réussite',
      contexte: donnees.contexte,
      attestations: [{ ...document, rendu }],
      genere_le: new Date().toISOString(),
      date_delivrance: rendu.date_delivrance,
      institution: rendu.institution, signataire: rendu.signataire,
      representant: rendu.representant, session_jury: rendu.session_jury,
      // Aperçu : jamais de QR. La version enregistrée reçoit le sien dans creerCorrection.
      manques: [], afficher_qr: false, etiquette_verification: etiquetteVerificationDocument()
    }
  };
}

// Proposition affichée avant confirmation : version actuelle, version proposée, différences.
async function propositionCorrection(reference, perimetre, corps, { types } = {}) {
  const p = await preparerCorrection(reference, perimetre, corps, { types });
  return {
    document_actuel: p.d.numero_document,
    version_proposee: p.numero,
    session: { id: p.d.session_jury_id, intitule: p.d.session_intitule, statut: p.d.session_statut },
    procedure_exceptionnelle: p.exceptionnelle,
    date_delivrance: p.option,
    differences: p.differences
  };
}

async function apercuCorrection(reference, perimetre, corps, rendre, { types } = {}) {
  const p = await preparerCorrection(reference, perimetre, corps, { types });
  return rendre(gabaritDe(p.d.type_code), {
    ...p.locales,
    manques: ['aperçu de correction : version non enregistrée, sans valeur officielle']
  });
}

async function creerCorrection(reference, perimetre, utilisateurId, role, corps, rendre, { types } = {}) {
  exigerAdmin(role, 'Correction');
  exigerConfirmation(corps);
  const motif = exigerMotif(corps.motif);
  const p = await preparerCorrection(reference, perimetre, corps, { types });
  if (p.differences.length === 0) {
    throw erreur(409, "Aucune différence avec la version en vigueur : corrigez d'abord le dossier de l'étudiant "
      + 'dans la scolarité, ou choisissez la date du jour comme date de délivrance.');
  }
  if (p.exceptionnelle && corps.exceptionnelle !== true && String(corps.exceptionnelle) !== 'true') {
    throw erreur(409, 'Session clôturée : la correction relève de la procédure exceptionnelle (exceptionnelle=true). '
      + 'La session ne sera ni rouverte ni modifiée ; la nouvelle version y sera rattachée.');
  }

  return dansTransaction(async (client) => {
    const d = await lireDocument(client, reference, perimetre, { verrou: true, types });
    if (d.statut !== 'delivre' || Number(d.version) !== Number(p.d.version)) {
      throw erreur(409, 'Le document a changé pendant la préparation de la correction : rechargez la fiche.');
    }
    const demandeId = await demandeAttendue(client, d, corps.demande_id);
    // Nouvelle version = nouveau document = NOUVEAU jeton, tiré AVANT le rendu pour que le QR
    // imprimé soit celui qui est enregistré ci-dessous. L'ancien jeton répondra « remplacé ».
    const jeton = nouveauJetonVerification();
    const html = await rendre(gabaritDe(d.type_code), {
      ...p.locales,
      attestations: [{ ...p.locales.attestations[0], qr_data_url: await qrDataUrlDocument(jeton) }],
      afficher_qr: true
    });

    await client.query("UPDATE document_delivre SET statut = 'remplace' WHERE id = $1", [d.id]);
    const instantane = JSON.parse(JSON.stringify(p.instantane));
    const { rows: [v] } = await client.query(`
      INSERT INTO document_delivre
        (numero_document, jeton_verification, type_code, etudiant_id, annee_academique_id, site_id, ecole_id,
         filiere_id, niveau_id, session_jury_id, lot_id, version, remplace_document_id,
         contenu_instantane, empreinte, signataire, emis_par)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NULL, $11, $12, $13, $14, $15, $16)
      RETURNING id`,
    [p.numero, jeton, d.type_code, d.etudiant_id,
     d.annee_academique_id, d.site_id, d.ecole_id, d.filiere_id, d.niveau_id, d.session_jury_id,
     p.version, d.id, JSON.stringify(instantane), registre.empreinte(instantane),
     instantane.rendu.signataire, utilisateurId]);

    const commun = { exceptionnelle: p.exceptionnelle, session_statut: d.session_statut,
      ...(demandeId ? { demande_id: demandeId } : {}) };
    await journaliser(client, d.id, 'REMPLACEMENT', utilisateurId, {
      motif, details: { ...commun, remplace_par: p.numero }
    });
    await journaliser(client, v.id, 'CORRECTION', utilisateurId, {
      motif, details: { ...commun, remplace: d.numero_document, date_delivrance: p.option,
        champs_modifies: p.differences.map(x => x.champ) }
    });
    return { html, numero: p.numero, remplace: d.numero_document, exceptionnelle: p.exceptionnelle };
  });
}

// ─── Réémission après annulation : autorisation administrative (049) ──────────────────
// L'autorisation est posée sur le document annulé, avec un motif. Elle n'émet rien : la
// réémission se fait ensuite par la génération habituelle, dans une session ouverte, qui la
// consomme (événement EMISSION de la nouvelle version, détail autorisation_id). Usage unique :
// un document n'a qu'un successeur (index unique 048) et la base refuse une seconde autorisation.
async function autoriserReemission(reference, perimetre, utilisateurId, role, corps, { types } = {}) {
  exigerAdmin(role, 'Autorisation de réémission');
  exigerConfirmation(corps);
  const motif = exigerMotif(corps.motif);
  await dansTransaction(async (client) => {
    const d = await lireDocument(client, reference, perimetre, { verrou: true, types });
    if (d.statut !== 'annule') throw erreur(409, 'Seul un document annulé peut faire l\'objet d\'une réémission.');
    const { rows: [deja] } = await client.query(`SELECT
        (SELECT numero_document FROM document_delivre WHERE remplace_document_id = $1) AS successeur,
        (SELECT count(*)::int FROM document_delivre_evenement WHERE document_id = $1 AND type_evenement = 'REEMISSION_AUTORISEE') AS autorisations`, [d.id]);
    if (deja.successeur) throw erreur(409, `Ce document a déjà été réémis (${deja.successeur}).`);
    if (deja.autorisations > 0) throw erreur(409, 'Une autorisation de réémission est déjà en attente pour ce document.');
    await journaliser(client, d.id, 'REEMISSION_AUTORISEE', utilisateurId, {
      motif, details: { session_origine: d.session_intitule }
    });
  });
  return fiche(reference, perimetre, role, { types });
}

// ─── Demandes de rectification : liste avec statut, et résumé pour la notification ──
// Statut : EN_ATTENTE ; TRAITEE (une correction, une annulation ou un remplacement la cite) ;
// CLASSEE (classement motivé par un administrateur). Bornée au périmètre de l'agent et aux
// types demandés (par défaut les attestations). Type et statut sont filtrés EN SQL, avant le
// LIMIT : une demande en attente ancienne n'est jamais évincée par des demandes traitées.
const STATUTS_DEMANDE = ['EN_ATTENTE', 'TRAITEE', 'CLASSEE'];
const STATUT_DEMANDE_SQL = `CASE WHEN t.id IS NULL THEN 'EN_ATTENTE'
  WHEN t.type_evenement = 'DEMANDE_CLASSEE' THEN 'CLASSEE' ELSE 'TRAITEE' END`;

function sourceDemandes(perimetre, types) {
  const params = [perimetre.siteId, typesDe(types)];
  let where = 'd.site_id = $1 AND d.type_code = ANY($2::text[])';
  if (perimetre.ecoleScope !== null) { params.push(perimetre.ecoleScope); where += ` AND d.ecole_id = $${params.length}`; }
  return {
    params,
    from: `
    FROM document_delivre_evenement dem
    JOIN document_delivre d ON d.id = dem.document_id
    LEFT JOIN LATERAL (
      SELECT ev.* FROM document_delivre_evenement ev
      WHERE ev.type_evenement IN ('CORRECTION', 'ANNULATION', 'REMPLACEMENT', 'DEMANDE_CLASSEE')
        AND ev.details ? 'demande_id' AND (ev.details->>'demande_id')::bigint = dem.id
      ORDER BY ev.id LIMIT 1) t ON true`,
    where: `dem.type_evenement = 'DEMANDE_RECTIFICATION' AND ${where}`
  };
}

async function listeDemandes(perimetre, { statut = null, limite = 200, types } = {}) {
  if (statut && !STATUTS_DEMANDE.includes(statut)) throw erreur(400, 'Statut de demande invalide.');
  const s = sourceDemandes(perimetre, types);
  const params = [...s.params];
  let where = s.where;
  if (statut) { params.push(statut); where += ` AND ${STATUT_DEMANDE_SQL} = $${params.length}`; }
  const { rows } = await db.query(`
    SELECT dem.id, dem.motif, dem.details, dem.cree_le, u.nom AS demandeur_nom,
           d.numero_document, d.statut AS statut_document, d.type_code,
           e.nom AS etudiant_nom, e.prenoms AS etudiant_prenoms, e.matricule_iipea,
           t.type_evenement AS traitement, t.motif AS traitement_motif, t.cree_le AS traite_le,
           ut.nom AS traite_par_nom, dt.numero_document AS traitement_document,
           ${STATUT_DEMANDE_SQL} AS statut
    ${s.from}
    JOIN etudiant e ON e.id = d.etudiant_id
    LEFT JOIN utilisateur u ON u.id = dem.utilisateur_id
    LEFT JOIN utilisateur ut ON ut.id = t.utilisateur_id
    LEFT JOIN document_delivre dt ON dt.id = t.document_id
    WHERE ${where}
    ORDER BY dem.cree_le DESC, dem.id DESC
    LIMIT ${Math.min(Math.max(Number(limite) || 200, 1), 500)}`, params);
  return rows.map(r => ({
    ...r,
    nature: r.details?.nature || 'RECTIFICATION',
    precisions: r.details?.precisions || null
  }));
}

// Compté en SQL, sans plafond : le nombre affiché est exact quel que soit le volume.
async function resumeDemandes(perimetre, role, { types } = {}) {
  const s = sourceDemandes(perimetre, types);
  const { rows: [r] } = await db.query(`
    SELECT count(*) FILTER (WHERE t.id IS NULL)::int AS en_attente,
           min(dem.cree_le) FILTER (WHERE t.id IS NULL) AS plus_ancienne
    ${s.from}
    WHERE ${s.where}`, s.params);
  return {
    en_attente: r.en_attente,
    // La notification s'adresse aux administrateurs, seuls à pouvoir traiter une demande.
    a_traiter_par_vous: estAdmin(role) ? r.en_attente : 0,
    administrateur: estAdmin(role),
    plus_ancienne: r.plus_ancienne
  };
}

module.exports = {
  MOTIF_MIN,
  TYPES_ATTESTATION,
  GABARITS,
  fiche,
  autoriserReemission,
  listeDemandes,
  resumeDemandes,
  consultation,
  reimprimer,
  annuler,
  demander,
  classerDemande,
  propositionCorrection,
  apercuCorrection,
  creerCorrection
};

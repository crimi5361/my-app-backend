// Génération des diplômes : aperçu (jamais enregistré) et génération définitive au registre.
//
// ─────────────────────────────────────────────────────────────────────────────
// SOCLE RÉUTILISÉ — aucun second moteur de délivrance
// ─────────────────────────────────────────────────────────────────────────────
//   - sessions de jury : services/sessionJury.service.js (sessionPourGeneration) ;
//   - registre : services/registreAttestations.service.js (etatLignees, construireInstantane,
//     enregistrerLot, numeroVersionne, baseReference) — fonctions génériques par type_code ;
//   - intégrité : déclencheurs de 047-049 (session OUVERTE, versions, réémission autorisée,
//     immutabilité) et index uq_document_delivre_diplome_actif (050).
// Propre au diplôme : les conditions (diplomeData), le paramétrage (diplomeRegles), le
// gabarit (Views/diplome.ejs) et le QR (services/qrDocument.service.js).
//
// DÉROULÉ de la génération définitive (administrateur seul — provisoire, décision D12) :
//   1. contrôles de la demande ; type du diplôme ; paramétrage complet, sinon 409 `manques` ;
//   2. session de jury : périmètre, année, OUVERTE, date de délibération renseignée ;
//   3. population, conditions, identité (diplomeData.donneesDiplomes) ;
//   4. TRANSACTION : session reverrouillée ; lignées (étudiant × type × année) relues ;
//      diplôme du même type et de la même filière déjà en vigueur une AUTRE année → refus ;
//      en vigueur dans une autre session → refus ; annulé sans autorisation → refus ;
//      écriture (lot, documents, événements) ; relecture des jetons ; rendu HTML avec QR ; COMMIT.
//   Toute erreur avant le COMMIT annule tout.

const db = require('../config/db.config');
const sessions = require('./sessionJury.service');
const registre = require('./registreAttestations.service');
const diplomes = require('./diplomeData.service');
const regles = require('./diplomeRegles.service');
const { qrDataUrlDocument, etiquetteVerificationDocument } = require('./qrDocument.service');

const LOT_MAX = 300;
const GABARIT = 'diplome';
const MENTION_SPECIMEN = 'SPÉCIMEN — PARAMÉTRAGE DE TEST';

function erreur(statut, message, details) {
  const e = new Error(message);
  e.statusCode = statut;
  if (details) e.details = details;
  return e;
}

const entier = (v) => (/^\d{1,9}$/.test(String(v ?? '')) ? Number(v) : null);
const dateDuJour = () => new Date().toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric' });
const dateSessionFr = (iso) => (iso ? iso.split('-').reverse().join('/') : null);

function validerDemande(corps, { generation }) {
  const erreurs = [];
  const ids = Array.isArray(corps.etudiant_ids)
    ? corps.etudiant_ids
    : String(corps.etudiant_ids || '').split(',').map(s => s.trim()).filter(Boolean);
  if (ids.length === 0) erreurs.push('aucun étudiant sélectionné');
  if (ids.some(id => !/^\d{1,9}$/.test(String(id)))) erreurs.push('identifiant étudiant invalide');
  if (ids.length > LOT_MAX) erreurs.push(`lot de ${ids.length} diplômes : le plafond est de ${LOT_MAX}`);
  const population = {};
  for (const nom of ['anneeAcademiqueId', 'filiereId', 'niveauId']) {
    const v = entier(corps[nom]);
    if (v === null) erreurs.push(`le paramètre ${nom} est obligatoire et doit être un entier`);
    population[nom] = v;
  }
  if (generation) {
    if (corps.confirmation !== true && String(corps.confirmation) !== 'true') {
      erreurs.push('confirmation absente : la génération exige confirmation=true');
    }
    const attendu = Number(corps.effectif_attendu);
    if (!Number.isInteger(attendu) || attendu !== ids.length) {
      erreurs.push(`effectif_attendu (${corps.effectif_attendu}) ne correspond pas aux ${ids.length} étudiants transmis`);
    }
    if (entier(corps.session_jury_id) === null) erreurs.push('session_jury_id obligatoire : aucun diplôme sans session de jury');
  }
  if (erreurs.length) throw erreur(400, 'Demande invalide', erreurs);
  return { ids: ids.map(Number), ...population, sessionId: entier(corps.session_jury_id) };
}

// Signataires imprimés : la colonne `signataire` du registre (varchar 150) reçoit leur liste.
const signataireRegistre = (signataires) =>
  (Array.isArray(signataires) ? signataires.map(s => `${s.nom} (${s.qualite})`).join(' / ') : '').slice(0, 150) || null;

function renduDuJour(donnees, session) {
  return {
    date_delivrance: dateDuJour(),
    lieu_delivrance: donnees.institution.lieu_delivrance,
    signataires: Array.isArray(donnees.regles.signataires) ? donnees.regles.signataires : null,
    signataire: signataireRegistre(donnees.regles.signataires),
    mention_legale: donnees.regles.mention_legale ?? null,
    session_jury: session ? session.intitule : null,
    date_deliberation: session ? dateSessionFr(session.date_session) : null,
    institution: donnees.institution,
    parametrage_source: regles.source()
  };
}

function locales({ titre, contexte, pages, manques, specimen, apercu = false, mentionFiligrane = null }) {
  return {
    titre, contexte, diplomes: pages, manques, specimen, apercu,
    mention_filigrane: mentionFiligrane,
    mention_specimen: MENTION_SPECIMEN,
    etiquette_verification: etiquetteVerificationDocument(),
    genere_le: new Date().toISOString()
  };
}

// ─── Aperçu : jamais enregistré, toujours filigrané, sans QR (aucun jeton n'existe) ───
async function apercu(perimetre, corps, rendre) {
  const d = validerDemande(corps, { generation: false });
  let session = null;
  const sid = entier(corps.sessionJuryId ?? corps.session_jury_id);
  if (sid !== null) session = await sessions.sessionPourGeneration(db, sid, perimetre, { anneeAcademiqueId: d.anneeAcademiqueId, apercu: true });
  const donnees = await diplomes.donneesDiplomes({ ...d, etudiantIds: d.ids, perimetre, pourApercu: true });
  const rendu = renduDuJour(donnees, session);
  const manques = [...donnees.manques];
  if (!session) manques.push('session de jury non choisie');
  else if (!session.date_session) manques.push('date de délibération (date de la session de jury) non renseignée');
  manques.push('aperçu : document non enregistré au registre, sans valeur officielle');
  return rendre(GABARIT, locales({
    titre: donnees.type_libelle, contexte: donnees.contexte, apercu: true, specimen: regles.source() === 'TEST',
    pages: donnees.documents.map(doc => ({ ...doc, rendu, qr_data_url: null })), manques
  }));
}

// ─── Génération définitive ──────────────────────────────────────────────────
async function generer(perimetre, utilisateurId, role, corps, rendre) {
  if (role !== 'admin') throw erreur(403, 'Génération définitive des diplômes : réservée à l\'administration.');
  const d = validerDemande(corps, { generation: true });

  const typeCode = await diplomes.typeDeLaCombinaison(d.niveauId);
  const manquesParam = regles.manquesParametrage(typeCode);
  if (manquesParam.length) {
    throw erreur(409, 'Génération refusée : les règles du diplôme ne sont pas toutes décidées par l\'établissement.', { manques: manquesParam });
  }

  const prealable = await sessions.sessionPourGeneration(db, d.sessionId, perimetre, { anneeAcademiqueId: d.anneeAcademiqueId });
  if (!prealable.date_session) {
    throw erreur(409, 'Génération refusée : la session de jury n\'a pas de date de délibération.', {
      manques: ['date de délibération (date de la session de jury)']
    });
  }

  const donnees = await diplomes.donneesDiplomes({ ...d, etudiantIds: d.ids, perimetre });
  if (donnees.manques.length) throw erreur(409, 'Génération refusée : paramétrage incomplet.', { manques: donnees.manques });
  const sansReference = donnees.documents.filter(x => !x.reference);
  if (sansReference.length) {
    throw erreur(409, 'Génération refusée : matricule IIPEA absent (référence impossible).', {
      refuses: sansReference.map(x => ({ etudiant_id: x.etudiant_id, nom: `${x.titulaire.nom} ${x.titulaire.prenoms}`, statut: 'MATRICULE_MANQUANT' }))
    });
  }

  const client = await db.connect();
  let html; let bilan;
  try {
    await client.query('BEGIN');
    const session = await sessions.sessionPourGeneration(client, d.sessionId, perimetre, {
      anneeAcademiqueId: d.anneeAcademiqueId, ecoleId: donnees.contexte.ecole_id
    });
    if (session.intitule !== prealable.intitule || session.date_session !== prealable.date_session) {
      throw erreur(409, 'La session de jury a été modifiée pendant la génération : relancez-la.');
    }

    const etudiantIds = donnees.documents.map(x => x.etudiant_id);
    const refus = (liste, statut, motif) => liste.map(({ doc, x }) => ({
      etudiant_id: doc.etudiant_id, matricule: doc.titulaire.matricule, nom: `${doc.titulaire.nom} ${doc.titulaire.prenoms}`,
      statut, decision: doc.resultat.decision, motif: motif(x)
    }));

    // Même type, même filière, en vigueur une AUTRE année : un seul diplôme par grade et filière.
    const { rows: autresAnnees } = await client.query(`
      SELECT etudiant_id, numero_document FROM document_delivre
       WHERE etudiant_id = ANY($1::int[]) AND type_code = $2 AND filiere_id = $3
         AND statut = 'delivre' AND annee_academique_id <> $4`,
    [etudiantIds, typeCode, donnees.contexte.filiere_id, d.anneeAcademiqueId]);
    if (autresAnnees.length) {
      const parId = new Map(autresAnnees.map(r => [Number(r.etudiant_id), r]));
      throw erreur(409, 'Génération refusée : un diplôme de ce grade et de cette filière est déjà en vigueur.', {
        refuses: refus(donnees.documents.filter(x => parId.has(x.etudiant_id)).map(doc => ({ doc, x: parId.get(doc.etudiant_id) })),
          'DEJA_DELIVRE', x => `Déjà délivré sous la référence ${x.numero_document}.`)
      });
    }

    const lignees = await registre.etatLignees(client, { etudiantIds, typeCode, anneeAcademiqueId: d.anneeAcademiqueId });
    const enVigueur = (id) => { const x = lignees.get(id); return x && x.statut === 'delivre' ? x : null; };
    const avec = donnees.documents.map(doc => ({ doc, x: lignees.get(doc.etudiant_id) }));

    const ailleurs = avec.filter(({ doc }) => { const x = enVigueur(doc.etudiant_id); return x && Number(x.session_jury_id) !== session.id; });
    if (ailleurs.length) {
      throw erreur(409, 'Génération refusée : des diplômes ont déjà été délivrés dans une autre session de jury.', {
        refuses: refus(ailleurs, 'DEJA_DELIVRE', x => `Déjà délivré sous la référence ${x.numero_document}, session « ${x.session_intitule} ».`)
      });
    }
    const nonAutorises = avec.filter(({ x }) => x && x.statut === 'annule' && !x.autorisation_reemission_id);
    if (nonAutorises.length) {
      throw erreur(409, 'Génération refusée : des diplômes de cette sélection ont été annulés ; leur réémission exige l\'autorisation préalable d\'un administrateur.', {
        refuses: refus(nonAutorises, 'REEMISSION_NON_AUTORISEE', x => `Diplôme ${x.numero_document} annulé : réémission non autorisée.`)
      });
    }

    const rendu = renduDuJour(donnees, session);
    const nouveaux = []; const reimpressions = []; const pages = [];
    for (const { doc, x } of avec) {
      const vigueur = enVigueur(doc.etudiant_id);
      if (vigueur) {
        reimpressions.push(vigueur);
        pages.push({ numero: vigueur.numero_document, page: { ...vigueur.contenu_instantane.document, rendu: vigueur.contenu_instantane.rendu } });
        continue;
      }
      const annule = x || null;
      const version = annule ? Number(annule.version) + 1 : 1;
      const numero = registre.numeroVersionne(annule ? registre.baseReference(annule.numero_document) : doc.reference, version);
      const document = annule ? { ...doc, reference: numero, annule_et_remplace: annule.numero_document } : { ...doc, reference: numero };
      const instantane = registre.construireInstantane({ type: 'diplome', numero, document, rendu, contexte: donnees.contexte, session });
      instantane.type_code = typeCode;
      instantane.parametrage_source = regles.source();
      nouveaux.push({
        etudiantId: doc.etudiant_id, numero, version,
        remplaceId: annule ? annule.id : null, numeroAnnule: annule ? annule.numero_document : null,
        autorisationId: annule ? Number(annule.autorisation_reemission_id) : null,
        instantane
      });
      pages.push({ numero, page: { ...document, rendu } });
    }

    bilan = await registre.enregistrerLot(client, {
      typeCode, session, contexte: donnees.contexte, utilisateurId, nouveaux, reimpressions
    });

    // Jetons relus dans la transaction : le QR ne s'imprime que pour un document enregistré.
    const { rows: jetons } = await client.query(
      'SELECT numero_document, jeton_verification FROM document_delivre WHERE numero_document = ANY($1::text[])',
      [pages.map(p => p.numero)]);
    const jetonDe = new Map(jetons.map(j => [j.numero_document, j.jeton_verification]));
    const pagesQr = await Promise.all(pages.map(async p => ({ ...p.page, qr_data_url: await qrDataUrlDocument(jetonDe.get(p.numero)) })));

    html = await rendre(GABARIT, locales({
      titre: donnees.type_libelle, contexte: donnees.contexte, pages: pagesQr, manques: [],
      specimen: pagesQr.some(p => p.rendu?.parametrage_source === 'TEST')
    }));
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    if (e.statusCode) throw e;
    if (e.code === '23505') throw erreur(409, 'Conflit : un diplôme de cette sélection vient d\'être enregistré par une autre génération. Rechargez la liste puis relancez.');
    if (e.code === '23503') throw erreur(403, 'Votre compte utilisateur est introuvable : génération impossible.');
    throw sessions.traduireErreurBase(e);
  } finally {
    client.release();
  }
  return { html, ...bilan, typeCode, sessionId: d.sessionId };
}

module.exports = { LOT_MAX, GABARIT, MENTION_SPECIMEN, apercu, generer, locales, signataireRegistre };

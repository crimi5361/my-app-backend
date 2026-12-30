// Tests du module Diplômes (Agent 1, chantier documents) — API + SQL, données FICTIVES uniquement.
//
// Prérequis :
//   - base iipea_chantier_documents avec 047-050 appliquées et les fixtures FICTIF-A1 créées
//     (script de l'Agent 1, ids dans le fichier DIPLOMES_IDS) ;
//   - serveur de test : DB_DATABASE=iipea_chantier_documents PORT=5011 node server.js
//       phase « prod » : SANS DIPLOME_PARAMETRAGE_TEST (toutes les règles à null) ;
//       phase « test » : AVEC DIPLOME_PARAMETRAGE_TEST=<fichier JSON fictif>.
//
// Usage : DIPLOMES_PHASE=prod|test DIPLOMES_IDS=<ids_crees.json> DIPLOMES_PREUVES=<dossier> node test-diplomes.js
// Écrit les preuves (réponses JSON, HTML, extraits SQL) dans DIPLOMES_PREUVES.
// La phase « test » ÉCRIT au registre (diplômes indélébiles par conception) pour les seuls FICTIF-A1.

require('dotenv').config({ path: require('path').resolve(__dirname, '.env.local'), quiet: true });
delete process.env.DATABASE_URL;
process.env.DB_DATABASE = 'iipea_chantier_documents';
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const { Client } = require('pg');

const PHASE = process.env.DIPLOMES_PHASE || 'prod';
const BASE_URL = process.env.DIPLOMES_URL || 'http://localhost:5011';
const IDS_FICHIER = process.env.DIPLOMES_IDS;
const PREUVES = process.env.DIPLOMES_PREUVES || path.join(__dirname, 'preuves-diplomes');
if (!IDS_FICHIER) { console.error('DIPLOMES_IDS manquant'); process.exit(2); }
fs.mkdirSync(PREUVES, { recursive: true });
const ids = JSON.parse(fs.readFileSync(IDS_FICHIER, 'utf8'));
const E = Object.fromEntries(ids.etudiant.map(e => [e.n, e.id]));
const COMBO = { A: { anneeAcademiqueId: 1, filiereId: 16, niveauId: 85 }, B: { anneeAcademiqueId: 1, filiereId: 2, niveauId: 9 } };

const jeton = ({ role = 'admin', site = 1, ecole = null, id = 1 } = {}) => jwt.sign(
  { id, role, code: `TEST-${role}`, departement_id: site, ecole_id: ecole, userType: 'utilisateur', permissions: [] },
  process.env.JWT_SECRET, { expiresIn: '2h' });
const AG = {
  admin: jeton({ role: 'admin', id: 1 }),
  scol: jeton({ role: 'scolarite', id: 8 }),
  adminSite2: jeton({ role: 'admin', site: 2, id: 1 }),
  scolEcole3: jeton({ role: 'scolarite', ecole: 3, id: 8 })
};

async function api(methode, chemin, { jeton: j = AG.admin, corps, formulaire } = {}) {
  const entetes = j ? { Authorization: `Bearer ${j}` } : {};
  let body;
  if (formulaire) { entetes['Content-Type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams(formulaire).toString(); }
  else if (corps) { entetes['Content-Type'] = 'application/json'; body = JSON.stringify(corps); }
  const r = await fetch(BASE_URL + chemin, { method: methode, headers: entetes, body });
  const type = r.headers.get('content-type') || '';
  const contenu = type.includes('json') ? await r.json() : await r.text();
  return { statut: r.status, entetes: Object.fromEntries(r.headers.entries()), contenu };
}

const resultats = [];
let echecs = 0;
function verifier(nom, condition, preuve) {
  resultats.push({ nom, ok: !!condition });
  if (!condition) echecs++;
  console.log(`${condition ? '✅' : '❌'} ${nom}`);
  if (preuve !== undefined) fs.writeFileSync(path.join(PREUVES, `${PHASE}_${nom.replace(/[^a-z0-9]+/gi, '_').slice(0, 70)}.${typeof preuve === 'string' ? 'html' : 'json'}`),
    typeof preuve === 'string' ? preuve : JSON.stringify(preuve, null, 2));
}
const parEtudiant = (pop, n) => pop.find(l => l.etudiant_id === E[n]);
const qs = (o) => new URLSearchParams(o).toString();
const enregistrerIds = () => fs.writeFileSync(IDS_FICHIER, JSON.stringify(ids, null, 2));

async function phaseProd(db) {
  // Comptage AVANT : la phase « test » a pu émettre des diplômes fictifs (indélébiles) ;
  // P11 vérifie que la phase « production » n'en ajoute aucun, pas que le registre est vide.
  const { rows: [avant] } = await db.query(
    "SELECT count(*)::int AS n FROM document_delivre WHERE left(type_code, 8) = 'DIPLOME_'");
  const ref = await api('GET', '/api/diplomes/referentiel');
  const combos = ref.contenu.combinaisons || [];
  verifier('P1 referentiel : combinaisons A et B typees, parametrage PRODUCTION avec 10 manques',
    ref.statut === 200 && combos.some(c => c.niveau_id === 85 && c.type_code === 'DIPLOME_LICENCE')
      && combos.some(c => c.niveau_id === 9 && c.type_code === 'DIPLOME_MASTER_PRO')
      && ref.contenu.parametrage.source === 'PRODUCTION'
      && ref.contenu.parametrage.types.every(t => t.manques.length === 10), ref.contenu);

  const el = await api('GET', `/api/diplomes/eligibles?${qs(COMBO.A)}`);
  const pop = el.contenu.population || [];
  const s = (n) => parEtudiant(pop, n)?.statut_diplome;
  verifier('P2 eligibles A en production : 01 EN_ATTENTE_DECISION, 02 NON_ELIGIBLE, 05 A_COMPLETER, aucun ELIGIBLE',
    el.statut === 200 && s('01') === 'EN_ATTENTE_DECISION' && s('02') === 'NON_ELIGIBLE' && s('05') === 'A_COMPLETER'
      && pop.every(l => l.statut_diplome !== 'ELIGIBLE'),
    { recapitulatif: el.contenu.recapitulatif, fictifs: ['01', '02', '03', '04', '05', '06'].map(n => ({ n, ...parEtudiant(pop, n) })) });

  const gen = await api('POST', '/api/diplomes/generation', { corps: { ...COMBO.A, etudiant_ids: [E['01']], confirmation: true, effectif_attendu: 1, session_jury_id: 1 } });
  verifier('P3 generation definitive en production : 409 manques (regles non decidees)',
    gen.statut === 409 && Array.isArray(gen.contenu.details?.manques) && gen.contenu.details.manques.length === 10, gen.contenu);

  const genScol = await api('POST', '/api/diplomes/generation', { jeton: AG.scol, corps: { ...COMBO.A, etudiant_ids: [E['01']], confirmation: true, effectif_attendu: 1, session_jury_id: 1 } });
  verifier('P4 generation par la scolarite : 403', genScol.statut === 403, genScol.contenu);

  const ap = await api('GET', `/api/diplomes/apercu?${qs({ ...COMBO.A, etudiant_ids: E['01'] })}`);
  verifier('P5 apercu 01 : HTML filigrane DOCUMENT NON VALIDE + marqueurs A DECIDER, sans QR',
    ap.statut === 200 && ap.contenu.includes('DOCUMENT NON VALIDÉ') && ap.contenu.includes('[À DÉCIDER')
      && !ap.contenu.includes('data:image/png'), ap.contenu);

  const ap2 = await api('GET', `/api/diplomes/apercu?${qs({ ...COMBO.A, etudiant_ids: E['02'] })}`);
  verifier('P5b apercu d un ajourne : 409', ap2.statut === 409, ap2.contenu);

  const sit = await api('GET', `/api/diplomes/etudiants/${E['01']}/situation?anneeAcademiqueId=1`);
  verifier('P6 situation academique 01 : resultat calcule, memoire, scolarite',
    sit.statut === 200 && sit.contenu.situation.resultat?.decision === 'ADMIS' && sit.contenu.situation.memoires.length === 1, sit.contenu);
  const sit2 = await api('GET', `/api/diplomes/etudiants/${E['01']}/situation?anneeAcademiqueId=1`, { jeton: AG.adminSite2 });
  verifier('P6b situation 01 depuis le site 2 : 404', sit2.statut === 404, sit2.contenu);

  const el2 = await api('GET', `/api/diplomes/eligibles?${qs(COMBO.A)}`, { jeton: AG.adminSite2 });
  const el3 = await api('GET', `/api/diplomes/eligibles?${qs(COMBO.A)}`, { jeton: AG.scolEcole3 });
  verifier('P7 perimetre : site 2 et ecole 3 ne voient aucun FICTIF-A1 de la combinaison A',
    el2.statut === 200 && el2.contenu.population.length === 0 && el3.statut === 200 && el3.contenu.population.length === 0,
    { site2: el2.contenu.recapitulatif, ecole3: el3.contenu.recapitulatif });

  const bts = await api('GET', '/api/diplomes/eligibles?anneeAcademiqueId=1&filiereId=2&niveauId=4');
  verifier('P8 niveau non diplomant (BTS 2) : 400', bts.statut === 400, bts.contenu);

  const lot = await api('POST', '/api/diplomes/generation', { corps: { ...COMBO.A, etudiant_ids: Array.from({ length: 301 }, (_, i) => i + 1), confirmation: true, effectif_attendu: 301, session_jury_id: 1 } });
  verifier('P9 lot de 301 : 400 (plafond)', lot.statut === 400, lot.contenu);

  const reg = await api('GET', '/api/diplomes/registre');
  verifier('P10 registre des diplomes : uniquement des types DIPLOME_*',
    reg.statut === 200 && reg.contenu.documents.every(d => d.type_code.startsWith('DIPLOME_')), reg.contenu);

  const { rows } = await db.query("SELECT count(*)::int AS n FROM document_delivre WHERE left(type_code, 8) = 'DIPLOME_'");
  verifier('P11 aucune ecriture au registre en phase production', rows[0].n === avant.n,
    { avant: avant.n, apres: rows[0].n });
}

async function creerSession(intitule, dateSession) {
  const c = await api('POST', '/api/attestations/sessions', { corps: { intitule, anneeAcademiqueId: 1, dateSession } });
  if (c.statut !== 201) throw new Error(`session non créée : ${JSON.stringify(c.contenu)}`);
  ids.session_jury.push(c.contenu.session.id); enregistrerIds();
  const o = await api('POST', `/api/attestations/sessions/${c.contenu.session.id}/ouvrir`);
  if (o.statut !== 200) throw new Error('session non ouverte');
  return c.contenu.session.id;
}

async function noterDocuments(db) {
  const { rows } = await db.query(`SELECT d.id, d.lot_id FROM document_delivre d JOIN etudiant e ON e.id = d.etudiant_id
                                    WHERE e.nom LIKE 'FICTIF-A1-%' ORDER BY d.id`);
  ids.document_delivre = [...new Set([...ids.document_delivre, ...rows.map(r => Number(r.id))])];
  ids.lot_generation = [...new Set([...ids.lot_generation, ...rows.map(r => Number(r.lot_id)).filter(Boolean)])];
  const { rows: rem } = await db.query('SELECT id FROM diplome_remise WHERE document_id = ANY($1::bigint[])', [ids.document_delivre]);
  ids.diplome_remise = rem.map(r => Number(r.id));
  enregistrerIds();
}

async function phaseTest(db) {
  const horodatage = new Date().toISOString().replace(/\D/g, '').slice(0, 14);
  const S1 = await creerSession(`FICTIF-A1 Jury diplômes ${horodatage}`, '2026-07-15');
  const S2 = await creerSession(`FICTIF-A1 Jury sans date ${horodatage}`, null);
  const S3 = await creerSession(`FICTIF-A1 Autre jury ${horodatage}`, '2026-07-20');
  console.log(`Sessions FICTIF-A1 : ${S1}, ${S2}, ${S3}`);

  const ref = await api('GET', '/api/diplomes/referentiel');
  verifier('T0 parametrage de test charge : source TEST, aucun manque',
    ref.contenu.parametrage?.source === 'TEST' && ref.contenu.parametrage.types.every(t => t.manques.length === 0), ref.contenu.parametrage);

  const elA = await api('GET', `/api/diplomes/eligibles?${qs(COMBO.A)}`);
  const elB = await api('GET', `/api/diplomes/eligibles?${qs(COMBO.B)}`);
  const sA = (n) => parEtudiant(elA.contenu.population, n)?.statut_diplome;
  const sB = (n) => parEtudiant(elB.contenu.population, n)?.statut_diplome;
  const attendu = { '01': 'ELIGIBLE', '02': 'NON_ELIGIBLE', '03': 'NON_ELIGIBLE', '04': 'NON_ELIGIBLE', '05': 'A_COMPLETER', '06': 'NON_ELIGIBLE' };
  verifier('T1 eligibilite sous parametrage de test : 01 et 07 ELIGIBLE, 02/03/04/06/08 NON_ELIGIBLE, 05 A_COMPLETER',
    Object.entries(attendu).every(([n, s]) => sA(n) === s) && sB('07') === 'ELIGIBLE' && sB('08') === 'NON_ELIGIBLE',
    { A: Object.keys(attendu).map(n => ({ n, ...parEtudiant(elA.contenu.population, n) })),
      B: ['07', '08'].map(n => ({ n, ...parEtudiant(elB.contenu.population, n) })) });
  const cond = (n, code) => parEtudiant(elA.contenu.population, n)?.conditions.find(c => c.code === code)?.statut;
  verifier('T1b conditions : 03 SOUTENANCE KO, 04 SCOLARITE KO, 06 MEMOIRE KO, 05 IDENTIFIANT KO',
    cond('03', 'SOUTENANCE_NOTEE') === 'KO' && cond('04', 'SCOLARITE_SOLDEE') === 'KO'
      && cond('06', 'MEMOIRE_VALIDE') === 'KO' && cond('05', 'IDENTIFIANT') === 'KO');

  const corps = (combo, liste, session) => ({ ...COMBO[combo], etudiant_ids: liste.map(n => E[n]), confirmation: true, effectif_attendu: liste.length, session_jury_id: session });

  const g1 = await api('POST', '/api/diplomes/generation', { corps: corps('A', ['01', '02'], S1) });
  verifier('T2 lot avec un ajourne : 409, lot entier refuse', g1.statut === 409 && g1.contenu.details?.refuses?.some(r => r.etudiant_id === E['02']), g1.contenu);
  const g2 = await api('POST', '/api/diplomes/generation', { corps: corps('A', ['01'], S2) });
  verifier('T3 session sans date de deliberation : 409', g2.statut === 409 && /délibération/.test(g2.contenu.message), g2.contenu);
  const g3 = await api('POST', '/api/diplomes/generation', { corps: { ...corps('A', ['01'], S1), confirmation: false } });
  verifier('T4 sans confirmation : 400', g3.statut === 400, g3.contenu);

  // Génération par formulaire (comme la page) : jeton dans le corps.
  const g4 = await api('POST', '/api/diplomes/generation', { jeton: null, formulaire: { ...corps('A', ['01'], S1), etudiant_ids: String(E['01']), token: AG.admin } });
  await noterDocuments(db);
  const { rows: [d01] } = await db.query(`SELECT id, numero_document, type_code, jeton_verification, empreinte, session_jury_id, statut, signataire,
      contenu_instantane->>'parametrage_source' AS source, contenu_instantane FROM document_delivre WHERE etudiant_id = $1 AND left(type_code,8) = 'DIPLOME_'`, [E['01']]);
  const registre = require('./services/registreAttestations.service');
  verifier('T5 generation 01 (formulaire) : 200, 1 emis, DIPLOME_LICENCE, reference, jeton, empreinte, source TEST, SPECIMEN + QR',
    g4.statut === 200 && g4.entetes['x-diplomes-emis'] === '1' && d01 && d01.type_code === 'DIPLOME_LICENCE'
      && d01.numero_document === 'IIPEA-DLU-20252026-FICTIF-A1-01' && d01.jeton_verification.length >= 32
      && d01.empreinte === registre.empreinte(d01.contenu_instantane) && d01.source === 'TEST'
      && g4.contenu.includes('SPÉCIMEN') && g4.contenu.includes('data:image/png;base64') && g4.contenu.includes('myiipea.ci/verification-document')
      && g4.contenu.includes('FICTIF-A1 Signataire Un') && g4.contenu.includes('15/07/2026'),
    g4.contenu);
  fs.writeFileSync(path.join(PREUVES, 'test_T5_sql_document_01.json'), JSON.stringify({ ...d01, jeton_verification: `${d01?.jeton_verification?.slice(0, 6)}…`, contenu_instantane: undefined }, null, 2));

  const g5 = await api('POST', '/api/diplomes/generation', { corps: corps('A', ['01'], S1) });
  verifier('T6 relance meme session : reimpression (0 emis, 1 reimprime)', g5.statut === 200 && g5.entetes['x-diplomes-emis'] === '0' && g5.entetes['x-diplomes-reimprimes'] === '1');
  const g6 = await api('POST', '/api/diplomes/generation', { corps: corps('A', ['01'], S3) });
  verifier('T7 autre session : 409 DEJA_DELIVRE', g6.statut === 409 && g6.contenu.details?.refuses?.[0]?.statut === 'DEJA_DELIVRE', g6.contenu);

  const g7 = await api('POST', '/api/diplomes/generation', { corps: corps('B', ['07'], S1) });
  await noterDocuments(db);
  verifier('T8 generation 07 (M2 PRO) : DIPLOME_MASTER_PRO, mention Assez bien (13/20)',
    g7.statut === 200 && g7.contenu.includes('Assez bien') && g7.contenu.includes('IIPEA-DMP-20252026-FICTIF-A1-07'), g7.contenu);
  const g8 = await api('POST', '/api/diplomes/generation', { jeton: AG.scol, corps: corps('B', ['07'], S1) });
  verifier('T9 generation par la scolarite : 403', g8.statut === 403);

  const reg = await api('GET', '/api/diplomes/registre?etudiant=FICTIF-A1');
  verifier('T10 registre : 2 diplomes FICTIF en vigueur, 2 a remettre',
    reg.statut === 200 && reg.contenu.total === 2 && reg.contenu.synthese.a_remettre === 2, reg.contenu);
  const fiche = await api('GET', `/api/diplomes/registre/${encodeURIComponent(d01.numero_document)}`);
  verifier('T11 fiche 01 : integrite verifiee, correction desactivee avec explication',
    fiche.statut === 200 && fiche.contenu.document.integrite_verifiee === true && fiche.contenu.document.actions.corriger === false
      && /incrément 2/.test(fiche.contenu.document.actions.corriger_raison), fiche.contenu);

  const regAtt = await api('GET', '/api/attestations/registre?reference=FICTIF-A1');
  const fuite = (regAtt.contenu.documents || []).some(d => d.type_code.startsWith('DIPLOME_'));
  verifier(`T12 registre des attestations sans diplome (correctif Agent 3) — ${fuite ? 'FUITE CONSTATEE' : 'OK'}`, !fuite, regAtt.contenu);
  const consAtt = await api('GET', `/api/attestations/registre/${encodeURIComponent(d01.numero_document)}/consultation`);
  const gabaritAttestation = consAtt.statut === 200 && /Attestation|attestation/.test(consAtt.contenu) && !consAtt.contenu.includes('<h1>DIPLÔME</h1>');
  verifier(`T13 consultation d un diplome via le module attestations refusee (correctif Agent 4) — ${gabaritAttestation ? 'RENDU EN GABARIT ATTESTATION' : `statut ${consAtt.statut}`}`,
    consAtt.statut === 404 || consAtt.statut === 409, typeof consAtt.contenu === 'string' ? consAtt.contenu : consAtt.contenu);

  const r1 = await api('POST', `/api/diplomes/registre/${encodeURIComponent(d01.numero_document)}/remise`, { jeton: AG.scol, corps: { remis_le: '2026-12-20', beneficiaire: 'MANDATAIRE', confirmation: true } });
  verifier('T14a remise mandataire sans nom : 400', r1.statut === 400, r1.contenu);
  const r2 = await api('POST', `/api/diplomes/registre/${encodeURIComponent(d01.numero_document)}/remise`, { jeton: AG.scol, corps: { remis_le: '2026-12-20', beneficiaire: 'TITULAIRE', piece_presentee: 'CNI FICTIVE', confirmation: true } });
  await noterDocuments(db);
  verifier('T14b remise au titulaire par la scolarite : 201, remise enregistree', r2.statut === 201 && r2.contenu.document.remise?.beneficiaire === 'TITULAIRE', r2.contenu);
  const r3 = await api('POST', `/api/diplomes/registre/${encodeURIComponent(d01.numero_document)}/remise`, { corps: { remis_le: '2026-12-21', beneficiaire: 'TITULAIRE', confirmation: true } });
  verifier('T14c seconde remise : 409', r3.statut === 409, r3.contenu);

  const ri = await api('POST', `/api/diplomes/registre/${encodeURIComponent(d01.numero_document)}/reimpression`, { corps: {} });
  const riS = await api('POST', `/api/diplomes/registre/${encodeURIComponent(d01.numero_document)}/reimpression`, { jeton: AG.scol, corps: {} });
  verifier('T15 reimpression : admin 200 (REIMPRESSION), scolarite 403',
    ri.statut === 200 && ri.entetes['x-diplomes-operation'] === 'REIMPRESSION' && ri.contenu.includes('data:image/png') && riS.statut === 403);
  const co = await api('GET', `/api/diplomes/registre/${encodeURIComponent(d01.numero_document)}/consultation`, { jeton: AG.scol });
  verifier('T16 copie de consultation filigranee', co.statut === 200 && co.contenu.includes('copie de consultation') && co.contenu.includes('DOCUMENT NON VALIDÉ'), co.contenu);

  const { rows: [d07] } = await db.query(`SELECT numero_document, jeton_verification FROM document_delivre WHERE etudiant_id = $1 AND version = 1 AND left(type_code,8) = 'DIPLOME_'`, [E['07']]);
  const verif1 = await fetch(`${BASE_URL}/api/verification-documents?t=${encodeURIComponent(d07.jeton_verification)}`).then(async r => ({ statut: r.status, corps: await r.text() }));
  let v1 = null; try { v1 = JSON.parse(verif1.corps); } catch { /* route non implémentée */ }
  const verificationDisponible = !!(v1 && v1.statut);
  if (verificationDisponible) verifier('T17 verification publique Agent 4 : authentique, type DIPLOME_MASTER_PRO', v1.statut === 'authentique' && v1.document?.type_code === 'DIPLOME_MASTER_PRO', v1);
  else { console.log(`⏸  T17 vérification publique : EN ATTENTE D'INTÉGRATION (Agent 4) — HTTP ${verif1.statut}`); fs.writeFileSync(path.join(PREUVES, 'test_T17_verification_en_attente.txt'), `HTTP ${verif1.statut}\n${verif1.corps.slice(0, 500)}`); }

  const a1 = await api('POST', `/api/diplomes/registre/${encodeURIComponent(d07.numero_document)}/annulation`, { jeton: AG.scol, corps: { motif: 'Motif de test suffisant', confirmation: true } });
  const a2 = await api('POST', `/api/diplomes/registre/${encodeURIComponent(d07.numero_document)}/annulation`, { corps: { motif: 'court', confirmation: true } });
  const a3 = await api('POST', `/api/diplomes/registre/${encodeURIComponent(d07.numero_document)}/annulation`, { corps: { motif: 'FICTIF-A1 : annulation de test du cycle de vie', confirmation: true } });
  verifier('T18 annulation : scolarite 403, motif court 400, admin 200 (annule)', a1.statut === 403 && a2.statut === 400 && a3.statut === 200 && a3.contenu.document.statut === 'annule', a3.contenu);
  if (verificationDisponible) {
    const v2 = await fetch(`${BASE_URL}/api/verification-documents?t=${encodeURIComponent(d07.jeton_verification)}`).then(r => r.json());
    verifier('T18b verification publique apres annulation : annule', v2.statut === 'annule', v2);
  } else console.log('⏸  T18b vérification après annulation : EN ATTENTE D\'INTÉGRATION (Agent 4)');

  const rm = await api('POST', `/api/diplomes/registre/${encodeURIComponent(d07.numero_document)}/remise`, { corps: { remis_le: '2026-12-20', beneficiaire: 'TITULAIRE', confirmation: true } });
  verifier('T19 remise d un diplome annule : 409', rm.statut === 409, rm.contenu);
  const g9 = await api('POST', '/api/diplomes/generation', { corps: corps('B', ['07'], S1) });
  verifier('T20 regeneration d un annule sans autorisation : 409 REEMISSION_NON_AUTORISEE', g9.statut === 409 && g9.contenu.details?.refuses?.[0]?.statut === 'REEMISSION_NON_AUTORISEE', g9.contenu);
  const au = await api('POST', `/api/diplomes/registre/${encodeURIComponent(d07.numero_document)}/reemission-autorisation`, { corps: { motif: 'FICTIF-A1 : réémission autorisée pour test', confirmation: true } });
  const g10 = await api('POST', '/api/diplomes/generation', { corps: corps('B', ['07'], S1) });
  await noterDocuments(db);
  verifier('T21 apres autorisation : V2 emise, « Annule et remplace »',
    au.statut === 200 && g10.statut === 200 && g10.contenu.includes('IIPEA-DMP-20252026-FICTIF-A1-07-V2') && g10.contenu.includes('Annule et remplace le diplôme n° IIPEA-DMP-20252026-FICTIF-A1-07'), g10.contenu);

  const hors = await api('GET', `/api/diplomes/registre/${encodeURIComponent(d01.numero_document)}`, { jeton: AG.adminSite2 });
  const horsG = await api('POST', '/api/diplomes/generation', { jeton: AG.adminSite2, corps: corps('A', ['01'], S1) });
  verifier('T22 hors perimetre (site 2) : fiche 404, generation refusee', hors.statut === 404 && [400, 404].includes(horsG.statut), { fiche: hors.contenu, generation: horsG.contenu });

  // Garde-fous en base : chaque tentative échoue (rien n'est écrit).
  const refus = async (sql, params, motif) => { try { await db.query(sql, params); return false; } catch (e) { return motif.test(e.message); } };
  const { rows: [att] } = await db.query("SELECT id FROM document_delivre WHERE type_code = 'ATTESTATION_REUSSITE' LIMIT 1");
  const g = {
    suppression: await refus('DELETE FROM document_delivre WHERE id = $1', [d01.id], /DOCUMENT_IMMUABLE/),
    modification: await refus("UPDATE document_delivre SET contenu_instantane = '{}' WHERE id = $1", [d01.id], /DOCUMENT_IMMUABLE/),
    remise_modifiee: await refus("UPDATE diplome_remise SET observations = 'x' WHERE document_id = $1", [d01.id], /JOURNAL_AJOUT_SEUL/),
    remise_supprimee: await refus('DELETE FROM diplome_remise WHERE document_id = $1', [d01.id], /JOURNAL_AJOUT_SEUL/),
    remise_sur_attestation: await refus("INSERT INTO diplome_remise (document_id, remis_le, beneficiaire, enregistre_par) VALUES ($1, '2026-12-20', 'TITULAIRE', 1)", [att.id], /REMISE_INVALIDE/)
  };
  verifier('T23 garde-fous SQL : suppression, modification, remise modifiee/supprimee, remise sur attestation refusees', Object.values(g).every(Boolean), g);

  await noterDocuments(db);
  const { rows: bilan } = await db.query(`SELECT d.id, d.numero_document, d.type_code, d.version, d.statut, d.session_jury_id, d.lot_id,
      (SELECT string_agg(ev.type_evenement, ',' ORDER BY ev.id) FROM document_delivre_evenement ev WHERE ev.document_id = d.id) AS evenements,
      (SELECT remis_le::text FROM diplome_remise r WHERE r.document_id = d.id) AS remis_le
    FROM document_delivre d WHERE d.id = ANY($1::bigint[]) ORDER BY d.id`, [ids.document_delivre]);
  fs.writeFileSync(path.join(PREUVES, 'test_bilan_sql_registre.json'), JSON.stringify(bilan, null, 2));
}

(async () => {
  const db = new Client({ host: process.env.DB_HOST, port: process.env.DB_PORT, user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: 'iipea_chantier_documents' });
  await db.connect();
  const { rows: [b] } = await db.query('SELECT current_database() AS db');
  if (b.db !== 'iipea_chantier_documents') throw new Error('mauvaise base');
  try {
    if (PHASE === 'prod') await phaseProd(db); else await phaseTest(db);
  } finally {
    await db.end();
  }
  fs.writeFileSync(path.join(PREUVES, `${PHASE}_resultats.json`), JSON.stringify(resultats, null, 2));
  console.log(`\n${resultats.length - echecs}/${resultats.length} vérifications réussies (phase ${PHASE}).`);
  process.exit(echecs ? 1 : 0);
})().catch(e => { console.error('ERREUR :', e.message); process.exit(1); });

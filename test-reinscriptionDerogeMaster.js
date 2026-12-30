// Test : réinscription Licence → Master d'un étudiant DÉROGÉ (décision du 2026-12-30).
// Seuls ADMIS et DÉROGÉ passent en classe supérieure (Master compris) ; AJOURNÉ / non évalué non.
//
// Usage : node test-reinscriptionDerogeMaster.js
// Base JETABLE iipea_recette_c1. Lectures : pool en LECTURE SEULE (default_transaction_read_only).
// Soumission : connexion dédiée dont TOUTE requête autre que SELECT est interceptée et refusée
// AVANT d'atteindre PostgreSQL (le moteur ouvre sa transaction — BEGIN — seulement après tous
// ses garde-fous : atteindre BEGIN prouve que la règle Master a été franchie). Rien n'est écrit. Étudiant fictif FICTIF-C1-01 (LICENCE 3, filière 16, site 1) →
// MASTER 1 de l'année cible (niveau 260). La décision académique et la situation financière
// sont simulées (stubs) pour isoler la règle d'accès au Master ; tout le reste est le code réel.
require('dotenv').config({ path: require('path').resolve(__dirname, '.env.local'), quiet: true });
delete process.env.DATABASE_URL;
process.env.DB_DATABASE = 'iipea_recette_c1';
process.env.PGOPTIONS = '-c default_transaction_read_only=on';
const db = require('./config/db.config');
const PV = require('./controllers/PV.controller');
const Paiement = require('./controllers/PaiementEespaceetudiant.controller');
const reinscription = require('./controllers/reinscription.controller');
const portail = require('./controllers/publicReinscription.controller');
const { Client } = require('pg');

const ETUDIANT = 8898; const MATRICULE = 'FICTIF-C1-01'; const MASTER1_CIBLE = 260;
let ok = 0; let ko = 0;
const verifier = (c, l, d = '') => { console.log(`${c ? 'OK ' : 'KO '} ${l}${d ? ` — ${d}` : ''}`); c ? ok++ : ko++; };

let decision = null;
PV.calculerResultatsAnnuelsEtudiant = async () => (decision === undefined ? (() => { throw new Error('non évaluée'); })() : { decision });
Paiement.getSituationFinanciere = async () => ({ is_solde: true, scolarite_restante: 0 });

const appelHttp = (fn, req) => new Promise((resolve) => {
  const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { resolve({ statut: this.statusCode, corps: b }); return this; } };
  fn(req, res);
});

const ECRITURE_INTERCEPTEE = 'ECRITURE_INTERCEPTEE';
async function soumission() {
  const brut = new Client({ host: process.env.DB_HOST, port: process.env.DB_PORT, user: process.env.DB_USER,
    password: process.env.DB_PASSWORD, database: 'iipea_recette_c1', options: '-c default_transaction_read_only=off' });
  await brut.connect();
  // Seuls les SELECT passent ; le reste (BEGIN, INSERT, UPDATE…) lève une erreur sans être envoyé.
  const client = { query: (sql, p) => {
    if (!/^\s*SELECT\b/i.test(String(sql))) { const e = new Error(`${ECRITURE_INTERCEPTEE}: ${String(sql).trim().split(/\s+/)[0]}`); e.code = ECRITURE_INTERCEPTEE; return Promise.reject(e); }
    return brut.query(sql, p);
  } };
  try {
    return await reinscription.traiterDemandeReinscription(client, {
      etudiantId: ETUDIANT, niveauRetenuId: MASTER1_CIBLE, idFiliereChoisie: null, curcusId: null,
      nombreVersementsPrevu: 1, modalitePaiement: null, identiteFields: {}, photoUrl: null,
      traitePar: 1, sourceInscription: 'agent', mode: 'creation'
    });
  } catch (e) {
    return { exception: e.code === ECRITURE_INTERCEPTEE ? e.message : (e.code || e.message) };
  } finally {
    await brut.end();
  }
}

(async () => {
  const { rows: [b] } = await db.query("SELECT current_database() AS d, current_setting('default_transaction_read_only') AS ro");
  if (b.d !== 'iipea_recette_c1' || b.ro !== 'on') throw new Error(`garde-fou : base ${b.d}, lecture seule ${b.ro}`);
  console.log(`Base ${b.d}, lecture seule : ${b.ro}\n`);

  for (const [d, autorise] of [['ADMIS', true], ['DÉROGÉ', true], ['AJOURNÉ', false], [undefined, false]]) {
    decision = d; const nom = d || 'non évaluée';
    const r = await soumission();
    const refus = r.erreur?.code === 'ACCES_MASTER_REFUSE';
    verifier(autorise ? !refus : refus,
      `Soumission L3 → M1, décision ${nom} : ${autorise ? 'acceptée par la règle Master' : 'refusée (ACCES_MASTER_REFUSE)'}`,
      r.erreur ? `${r.erreur.code} — ${r.erreur.message}` : `garde-fous franchis, arrêt à la première écriture (${r.exception})`);
    if (autorise) verifier(!r.erreur && /ECRITURE_INTERCEPTEE: BEGIN/.test(r.exception || ''), `  … décision ${nom} : tous les garde-fous franchis jusqu'à l'ouverture de la transaction`, r.exception || r.erreur?.code);

    const agent = await appelHttp(reinscription.getDossierReinscription, { params: { id: String(ETUDIANT) }, user: { id: 1, role: 'admin', departement_id: 1, ecole_id: null } });
    const propAgent = agent.corps?.data?.niveau_propose?.id ?? null;
    verifier(agent.statut === 200 && (autorise ? propAgent === MASTER1_CIBLE : propAgent === null),
      `Dossier agent, décision ${nom} : MASTER 1 ${autorise ? 'proposé' : 'non proposé'}`, `niveau_propose = ${propAgent}`);

    const web = await appelHttp(portail.getSituationReinscriptionPublic, { params: { id: String(ETUDIANT) }, query: { matricule_iipea: MATRICULE } });
    const d0 = web.corps?.data || {};
    const propWeb = d0.options?.progression?.niveau_id ?? null;
    verifier(web.statut === 200 && (autorise ? propWeb === MASTER1_CIBLE : propWeb === null),
      `Portail Web, décision ${nom} : MASTER 1 ${autorise ? 'proposé' : 'non proposé'}`, `HTTP ${web.statut}, niveau proposé = ${propWeb}`);
  }
  console.log(`\nBILAN : ${ok} OK, ${ko} KO`);
  await db.end?.();
  process.exit(ko ? 1 : 0);
})().catch(e => { console.error('ECHEC', e); process.exit(1); });

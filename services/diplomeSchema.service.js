// Module Diplômes : contrôle que la base du serveur porte bien le schéma dont il dépend.
//
// CONSTAT (22/12/2026) : sur une base où les migrations 047 à 050 ne sont pas appliquées,
// `/eligibles` et `/registre` échouaient en HTTP 500 (« relation document_delivre n'existe
// pas », code PostgreSQL 42P01), sans que rien ne dise à l'utilisateur ni à l'exploitant
// ce qui manquait. Ce contrôle nomme, migration par migration, les objets RÉELLEMENT lus
// ou écrits par le module (services diplomeData / diplomeRegistre / diplomeGeneration) :
//   047 : document_delivre, document_delivre_evenement, type_document_delivre, session_jury,
//         lot_generation, fonction journal_ajout_seul ;
//   048 : colonne document_delivre_evenement.details, index uq_document_delivre_successeur ;
//   049 : type d'événement REEMISSION_AUTORISEE admis par la contrainte CHECK ;
//   050 : table diplome_remise, index uq_document_delivre_diplome_actif, types DIPLOME_*.
// Lecture du catalogue uniquement : rien n'est créé ni modifié ici.
const db = require('../config/db.config');

const SQL = `
  SELECT to_regclass('public.document_delivre')            IS NOT NULL AS document_delivre,
         to_regclass('public.document_delivre_evenement')  IS NOT NULL AS document_delivre_evenement,
         to_regclass('public.type_document_delivre')       IS NOT NULL AS type_document_delivre,
         to_regclass('public.session_jury')                IS NOT NULL AS session_jury,
         to_regclass('public.lot_generation')              IS NOT NULL AS lot_generation,
         EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'journal_ajout_seul') AS journal_ajout_seul,
         EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'document_delivre_evenement'
                    AND column_name = 'details')            AS colonne_details,
         to_regclass('public.uq_document_delivre_successeur') IS NOT NULL AS index_successeur,
         COALESCE((SELECT pg_get_constraintdef(c.oid) LIKE '%REEMISSION_AUTORISEE%'
                     FROM pg_constraint c
                    WHERE c.conname = 'document_delivre_evenement_type_valide' LIMIT 1), false) AS evenement_reemission,
         to_regclass('public.diplome_remise')              IS NOT NULL AS diplome_remise,
         to_regclass('public.uq_document_delivre_diplome_actif') IS NOT NULL AS index_diplome_actif`;

const OBJETS = [
  ['047', 'document_delivre', 'table document_delivre'],
  ['047', 'document_delivre_evenement', 'table document_delivre_evenement'],
  ['047', 'type_document_delivre', 'table type_document_delivre'],
  ['047', 'session_jury', 'table session_jury'],
  ['047', 'lot_generation', 'table lot_generation'],
  ['047', 'journal_ajout_seul', 'fonction journal_ajout_seul()'],
  ['048', 'colonne_details', 'colonne document_delivre_evenement.details'],
  ['048', 'index_successeur', 'index uq_document_delivre_successeur'],
  ['049', 'evenement_reemission', "type d'événement REEMISSION_AUTORISEE (contrainte document_delivre_evenement_type_valide)"],
  ['050', 'diplome_remise', 'table diplome_remise'],
  ['050', 'index_diplome_actif', 'index uq_document_delivre_diplome_actif'],
];
const TYPES_DIPLOME = ['DIPLOME_LICENCE', 'DIPLOME_LICENCE_PRO', 'DIPLOME_MASTER', 'DIPLOME_MASTER_PRO'];

// Une base complète le reste : le résultat n'est mémorisé qu'une fois complet (une base
// migrée pendant que le serveur tourne est reconnue sans redémarrage).
let complet = null;

async function etatInstallation() {
  if (complet) return complet;
  const { rows: [r] } = await db.query(SQL);
  const manquants = OBJETS.filter(([, cle]) => !r[cle]).map(([migration, , objet]) => ({ migration, objet }));
  if (r.type_document_delivre) {
    const { rows } = await db.query('SELECT code FROM type_document_delivre WHERE code = ANY($1::text[])', [TYPES_DIPLOME]);
    const presents = new Set(rows.map(x => x.code));
    for (const code of TYPES_DIPLOME) if (!presents.has(code)) manquants.push({ migration: '050', objet: `type de document ${code}` });
  } else {
    manquants.push({ migration: '050', objet: `types de document ${TYPES_DIPLOME.join(', ')}` });
  }
  const migrations = [...new Set(manquants.map(m => m.migration))].sort();
  const etat = { complete: manquants.length === 0, migrations_manquantes: migrations, manquants };
  if (etat.complete) complet = etat;
  return etat;
}

const MESSAGE = (etat) => `Le module Diplômes n'est pas installé sur la base de données de ce serveur : `
  + `migration(s) ${etat.migrations_manquantes.join(', ')} non appliquée(s). Contactez l'administrateur technique.`;

// Erreur 503 explicite (au lieu d'un 500 générique) si le schéma est incomplet.
async function exigerInstallation() {
  const etat = await etatInstallation();
  if (etat.complete) return etat;
  const e = new Error(MESSAGE(etat));
  e.statusCode = 503;
  e.details = { code: 'MODULE_DIPLOMES_NON_INSTALLE', migrations_manquantes: etat.migrations_manquantes, manquants: etat.manquants };
  throw e;
}

// Codes PostgreSQL d'un objet absent : relation (42P01), colonne (42703), fonction (42883).
const estErreurSchema = (e) => ['42P01', '42703', '42883'].includes(e && e.code);

module.exports = { etatInstallation, exigerInstallation, estErreurSchema, MESSAGE };

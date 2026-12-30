// Test des endpoints /api/diplomes/eligibles et /api/diplomes/registre (correctif HTTP 500).
//
// Usage : node test-diplomesEndpoints.js <portNonMigre> <portTest> <portProd> <dossierPreuves>
//   portNonMigre : serveur sur une base SANS 047-050, en LECTURE SEULE, p. ex.
//       DB_DATABASE=iipea_dump_prod PGOPTIONS="-c default_transaction_read_only=on" PORT=5015 node server.js
//   portTest : serveur sur la base JETABLE iipea_recette_c1, paramétrage de test des diplômes :
//       DB_DATABASE=iipea_recette_c1 DIPLOME_PARAMETRAGE_TEST=<json fictif> PORT=5013 node server.js
//   portProd : même base, SANS paramétrage de test (règles de production, toutes non décidées) :
//       DB_DATABASE=iipea_recette_c1 PORT=5014 node server.js
// Données : fictifs FICTIF-C1 / FICTIF-A1 de iipea_recette_c1 uniquement. Aucune écriture :
// seules des requêtes GET sont émises, et la base est relue en lecture seule.
require('dotenv').config({ path: require('path').resolve(__dirname, '.env.local'), quiet: true });
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const { Client } = require('pg');

const [P_NON_MIGRE, P_TEST, P_PROD, PREUVES] = process.argv.slice(2);
if (!PREUVES) { console.error('Usage : node test-diplomesEndpoints.js <portNonMigre> <portTest> <portProd> <dossierPreuves>'); process.exit(2); }
fs.mkdirSync(PREUVES, { recursive: true });
const BASE_FICTIVE = 'iipea_recette_c1';

let ok = 0; let ko = 0; const journal = [];
const verifier = (c, libelle, detail = '') => {
  const l = `${c ? 'OK ' : 'KO '} ${libelle}${detail ? ` — ${detail}` : ''}`; journal.push(l); console.log(l); c ? ok++ : ko++;
};
const jeton = ({ role = 'admin', site = 1, ecole = null, id = 1 } = {}) => jwt.sign(
  { id, role, code: `TEST-${role}`, departement_id: site, ecole_id: ecole, userType: 'utilisateur', permissions: [] },
  process.env.JWT_SECRET, { expiresIn: '1h' });
const preuve = (nom, x) => fs.writeFileSync(path.join(PREUVES, `${nom}.json`), JSON.stringify(x, null, 2));
async function get(port, chemin, j = jeton()) {
  const r = await fetch(`http://localhost:${port}/api/diplomes${chemin}`, { headers: j ? { Authorization: `Bearer ${j}` } : {} });
  let corps = null; try { corps = await r.json(); } catch { /* non JSON */ }
  return { statut: r.status, corps };
}
const A = { anneeAcademiqueId: 1, filiereId: 16, niveauId: 85 }; // LICENCE 3 SOC (fictifs C1-01..06, A1-01..06)
const B = { anneeAcademiqueId: 1, filiereId: 2, niveauId: 9 };   // MASTER 2 PRO FCGE (fictifs C1-07, 08)
const qs = (o) => new URLSearchParams(o).toString();

async function baseNonMigree() {
  console.log(`\n── 1. Base sans 047-050 (port ${P_NON_MIGRE}, lecture seule) : plus aucun 500`);
  const ref = await get(P_NON_MIGRE, '/referentiel');
  verifier(ref.statut === 200 && ref.corps.installation?.complete === false
    && ['047', '048', '049', '050'].every(m => ref.corps.installation.migrations_manquantes.includes(m)),
  '1a /referentiel : 200, installation incomplète, migrations 047-050 nommées', JSON.stringify(ref.corps?.installation?.migrations_manquantes));
  const el = await get(P_NON_MIGRE, '/eligibles?anneeAcademiqueId=1&filiereId=14&niveauId=75');
  verifier(el.statut === 503 && el.corps.details?.code === 'MODULE_DIPLOMES_NON_INSTALLE' && /047/.test(el.corps.message),
    '1b /eligibles?anneeAcademiqueId=1&filiereId=14&niveauId=75 : 503 explicite (était 500)', `${el.statut} — ${el.corps?.message}`);
  const reg = await get(P_NON_MIGRE, '/registre?limite=500');
  verifier(reg.statut === 503 && reg.corps.details?.code === 'MODULE_DIPLOMES_NON_INSTALLE',
    '1c /registre?limite=500 : 503 explicite (était 500)', `${reg.statut} — ${reg.corps?.message}`);
  const autres = await Promise.all(['/sessions?anneeAcademiqueId=1', '/registre/IIPEA-X', '/etudiants/1/situation?anneeAcademiqueId=1'].map(c => get(P_NON_MIGRE, c)));
  verifier(autres.every(x => x.statut === 503), '1d Autres routes du module : 503, jamais 500', autres.map(x => x.statut).join(','));
  const manquants = el.corps?.details?.manquants || [];
  verifier(manquants.some(m => m.objet.includes('document_delivre')) && manquants.some(m => m.objet.includes('diplome_remise')),
    '1e Objets manquants listés (document_delivre, diplome_remise…)', `${manquants.length} objets`);
  const sansJeton = await get(P_NON_MIGRE, '/eligibles?anneeAcademiqueId=1&filiereId=14&niveauId=75', null);
  verifier(sansJeton.statut === 401, '1f Sans jeton : 401 avant tout contrôle de schéma', String(sansJeton.statut));
  preuve('1_base_non_migree', { referentiel_installation: ref.corps?.installation, eligibles: el, registre: reg });
}

async function baseFictive(db) {
  console.log(`\n── 2. Base fictive migrée (port ${P_TEST}, paramétrage de TEST)`);
  const ref = await get(P_TEST, '/referentiel');
  verifier(ref.statut === 200 && ref.corps.installation?.complete === true, '2a /referentiel : installation complète');

  const el = await get(P_TEST, `/eligibles?${qs(A)}`);
  const pop = el.corps?.population || [];
  verifier(el.statut === 200 && pop.length > 0, `2b /eligibles LICENCE 3 SOC : 200, ${pop.length} étudiants`);
  // Les résultats correspondent aux critères : chaque étudiant renvoyé est, en base, inscrit
  // en 2025-2026 dans la filière 16 au niveau 85 ; les fictifs de la combinaison B en sont absents.
  const { rows: positions } = await db.query(
    `SELECT id, bool_or(annee_academique_id = 1 AND id_filiere = 16 AND niveau_id = 85) AS conforme
       FROM vue_position_academique WHERE id = ANY($1::int[]) GROUP BY id`, [pop.map(l => l.etudiant_id)]);
  const nonConformes = positions.filter(p => !p.conforme).map(p => p.id);
  verifier(positions.length === pop.length && nonConformes.length === 0, '2c Chaque étudiant renvoyé est bien en 2025-2026 / filière 16 / niveau 85 (contrôle SQL indépendant)',
    `${positions.length} vérifiés, ${nonConformes.length} non conformes`);
  const { rows: fictifs } = await db.query("SELECT id, matricule FROM etudiant WHERE matricule ~ '^FICTIF-(A1|C1)-0[1-8]$' ORDER BY matricule");
  const ids = new Set(pop.map(l => l.etudiant_id));
  const attendusA = fictifs.filter(f => /-0[1-6]$/.test(f.matricule));
  const exclusB = fictifs.filter(f => /-0[78]$/.test(f.matricule));
  verifier(attendusA.every(f => ids.has(f.id)) && exclusB.every(f => !ids.has(f.id)),
    `2d Fictifs 01-06 présents (${attendusA.length}), fictifs 07-08 de l'autre combinaison absents (${exclusB.length})`);
  const parMat = (m) => pop.find(l => l.matricule === m);
  verifier(parMat('FICTIF-C1-02')?.statut_diplome === 'NON_ELIGIBLE' && parMat('FICTIF-C1-05')?.statut_diplome === 'A_COMPLETER'
    && parMat('FICTIF-C1-01')?.diplome_existant?.numero === 'IIPEA-DLU-20252026-FICTIF-C1-01',
  '2e Contrôles d\'éligibilité intacts : C1-02 ajourné NON_ELIGIBLE, C1-05 sans identifiant A_COMPLETER, C1-01 diplôme existant signalé');
  verifier(el.corps.recapitulatif.total === pop.length, '2f Récapitulatif cohérent avec la population', JSON.stringify(el.corps.recapitulatif));
  preuve('2_eligibles_A', { contexte: el.corps?.contexte, recapitulatif: el.corps?.recapitulatif,
    fictifs: pop.filter(l => /^FICTIF-/.test(l.matricule || '')).map(l => ({ matricule: l.matricule, statut: l.statut_diplome, existant: l.diplome_existant?.numero || null })) });

  // Registre : données, filtres, pagination, vide ≠ erreur.
  const reg = await get(P_TEST, '/registre?limite=500');
  verifier(reg.statut === 200 && reg.corps.total > 0 && reg.corps.documents.length === Math.min(reg.corps.total, 500),
    `2g /registre?limite=500 : 200, ${reg.corps?.total} diplômes`);
  const f1 = await get(P_TEST, '/registre?etudiant=FICTIF-C1&limite=500');
  verifier(f1.statut === 200 && f1.corps.total > 0 && f1.corps.documents.every(d => /FICTIF-C1/.test(d.numero_document)),
    `2h Filtre étudiant FICTIF-C1 : ${f1.corps?.total} diplômes, tous de FICTIF-C1`);
  const f2 = await get(P_TEST, '/registre?type=DIPLOME_MASTER_PRO&limite=500');
  verifier(f2.statut === 200 && f2.corps.total > 0 && f2.corps.documents.every(d => d.type_code === 'DIPLOME_MASTER_PRO'), `2i Filtre type DIPLOME_MASTER_PRO : ${f2.corps?.total}`);
  const f3 = await get(P_TEST, '/registre?statut=annule&limite=500');
  verifier(f3.statut === 200 && f3.corps.total > 0 && f3.corps.documents.every(d => d.statut === 'annule'), `2j Filtre statut annulé : ${f3.corps?.total}`);
  const f4 = await get(P_TEST, '/registre?remis=true&limite=500');
  verifier(f4.statut === 200 && f4.corps.total > 0 && f4.corps.documents.every(d => d.remis === true), `2k Filtre remis : ${f4.corps?.total}`);
  const f5 = await get(P_TEST, '/registre?reference=IIPEA-DMP-20252026-FICTIF-C1-07-V2');
  verifier(f5.statut === 200 && f5.corps.total === 1, '2l Filtre référence exacte : 1 diplôme');
  const p1 = await get(P_TEST, '/registre?limite=1');
  verifier(p1.statut === 200 && p1.corps.documents.length === 1 && p1.corps.total === reg.corps.total && p1.corps.limite === 1,
    `2m Pagination : limite=1 → 1 document, total inchangé (${p1.corps?.total})`);
  const p2 = await get(P_TEST, '/registre?limite=99999');
  verifier(p2.statut === 200 && p2.corps.limite === 500, '2n Pagination : limite bornée à 500');
  const vide = await get(P_TEST, '/registre?etudiant=AUCUN-ETUDIANT-ZZZ');
  verifier(vide.statut === 200 && vide.corps.total === 0 && vide.corps.documents.length === 0 && vide.corps.success === true,
    '2o Liste vide : 200, total 0 (distinct d\'une erreur)');
  const invalide = await get(P_TEST, '/registre?statut=nimporte');
  verifier(invalide.statut === 400, '2p Filtre invalide : 400 (jamais 500)', String(invalide.statut));
  const elInvalide = await get(P_TEST, '/eligibles?anneeAcademiqueId=1&filiereId=abc&niveauId=85');
  verifier(elInvalide.statut === 400, '2q Paramètre non entier : 400', String(elInvalide.statut));
  preuve('2_registre', { total: reg.corps?.total, synthese: reg.corps?.synthese, filtres: { fictif_c1: f1.corps?.total, master_pro: f2.corps?.total, annules: f3.corps?.total, remis: f4.corps?.total } });

  // Périmètre et droits.
  console.log('\n── 3. Périmètre et droits (port ' + P_TEST + ')');
  const compta = await Promise.all([`/eligibles?${qs(A)}`, '/registre?limite=500'].map(c => get(P_TEST, c, jeton({ role: 'comptabilite', id: 9 }))));
  verifier(compta.every(x => x.statut === 403), 'Rôle comptabilité : 403 sur les deux endpoints', compta.map(x => x.statut).join(','));
  const etu = await get(P_TEST, '/registre?limite=500', jeton({ role: 'etudiant', id: 1 }));
  verifier(etu.statut === 403, 'Rôle étudiant : 403', String(etu.statut));
  const site2 = jeton({ role: 'admin', site: 2 });
  const elS2 = await get(P_TEST, `/eligibles?${qs(A)}`, site2);
  const fuite = (elS2.corps?.population || []).some(l => /^FICTIF-/.test(l.matricule || ''));
  verifier(elS2.statut !== 500 && !fuite, `Admin du site 2 : aucun fictif du site 1 dans l'éligibilité (HTTP ${elS2.statut})`);
  const regS2 = await get(P_TEST, '/registre?etudiant=FICTIF&limite=500', site2);
  verifier(regS2.statut === 200 && regS2.corps.total === 0, 'Admin du site 2 : registre sans aucun diplôme du site 1', `total ${regS2.corps?.total}`);
  const ficheS2 = await get(P_TEST, '/registre/IIPEA-DLU-20252026-FICTIF-C1-01', site2);
  verifier(ficheS2.statut === 404, 'Admin du site 2 : fiche d\'un diplôme du site 1 → 404', String(ficheS2.statut));
  const { rows: [ec] } = await db.query('SELECT d.ecole_id FROM filiere f JOIN departement d ON d.id = f.departement_id WHERE f.id = 16');
  const autreEcole = ec && ec.ecole_id ? (Number(ec.ecole_id) === 1 ? 2 : 1) : 1;
  const scol = jeton({ role: 'scolarite', id: 9, ecole: autreEcole });
  const elEc = await get(P_TEST, `/eligibles?${qs(A)}`, scol);
  const regEc = await get(P_TEST, '/registre?etudiant=FICTIF-C1-01&limite=500', scol);
  verifier(elEc.statut !== 500 && !(elEc.corps?.population || []).some(l => /^FICTIF-/.test(l.matricule || '')) && regEc.statut === 200 && regEc.corps.total === 0,
    `Scolarité d'une autre école (${autreEcole}) : ni éligibilité ni registre des fictifs (HTTP ${elEc.statut} / total ${regEc.corps?.total})`);
  const scolOk = await get(P_TEST, `/eligibles?${qs(A)}`, jeton({ role: 'scolarite', id: 9, ecole: ec?.ecole_id ?? null }));
  verifier(scolOk.statut === 200 && (scolOk.corps.population || []).length === pop.length, 'Scolarité de la bonne école : même population que l\'admin');
}

async function parametrageProduction() {
  console.log(`\n── 4. Règles de production, non décidées (port ${P_PROD}) : liste chargée, aucun éligible`);
  const el = await get(P_PROD, `/eligibles?${qs(A)}`);
  const rc = el.corps?.recapitulatif;
  verifier(el.statut === 200 && rc.total > 0 && rc.eligibles === 0 && rc.en_attente_decision + rc.a_completer + rc.non_eligibles + rc.indeterminables + rc.deja_delivres >= 1,
    `4a /eligibles : 200, ${rc?.total} étudiants, 0 éligible (règles non décidées : génération toujours bloquée)`, JSON.stringify(rc));
  const elB = await get(P_PROD, `/eligibles?${qs(B)}`);
  verifier(elB.statut === 200 && elB.corps.recapitulatif.eligibles === 0, '4b Combinaison MASTER 2 PRO : 200, 0 éligible');
  preuve('4_production', { A: rc, B: elB.corps?.recapitulatif });
}

(async () => {
  const db = new Client({ host: process.env.DB_HOST, port: process.env.DB_PORT, user: process.env.DB_USER, password: process.env.DB_PASSWORD,
    database: BASE_FICTIVE, options: '-c default_transaction_read_only=on' });
  await db.connect();
  if ((await db.query('SELECT current_database() AS d')).rows[0].d !== BASE_FICTIVE) throw new Error('mauvaise base');
  await baseNonMigree();
  await baseFictive(db);
  await parametrageProduction();
  await db.end();
  console.log(`\nBILAN : ${ok} OK, ${ko} KO`);
  fs.writeFileSync(path.join(PREUVES, 'resultats.txt'), journal.join('\n') + `\nBILAN : ${ok} OK, ${ko} KO\n`, 'utf8');
  process.exit(ko ? 1 : 0);
})().catch(e => { console.error('ECHEC', e); process.exit(1); });

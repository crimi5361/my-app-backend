// ============================================================================
//  Génère openapi/integration-b.openapi.json à partir de openapi/integrationB.openapi.js
//  (fichier à transmettre à l'équipe de l'Application B ; aucun accès à la base).
//
//    npm run docs:integration-b            écrit le fichier
//    npm run docs:integration-b -- --check  échoue si le fichier n'est pas à jour
// ============================================================================

const fs = require('fs');
const path = require('path');
const { spec } = require('../openapi/integrationB.openapi');

const FICHIER = path.join(__dirname, '..', 'openapi', 'integration-b.openapi.json');

function contenu() {
  return `${JSON.stringify(spec, null, 2)}\n`;
}

if (require.main === module) {
  if (process.argv.includes('--check')) {
    const actuel = fs.existsSync(FICHIER) ? fs.readFileSync(FICHIER, 'utf8').replace(/\r\n/g, '\n') : '';
    if (actuel !== contenu()) {
      console.error(`${path.relative(process.cwd(), FICHIER)} n'est pas à jour : lancer npm run docs:integration-b.`);
      process.exit(1);
    }
    console.log('Document OpenAPI à jour.');
  } else {
    fs.writeFileSync(FICHIER, contenu());
    console.log(`Écrit : ${path.relative(process.cwd(), FICHIER)} (${Object.keys(spec.paths).length} chemins).`);
  }
}

module.exports = { FICHIER, contenu };

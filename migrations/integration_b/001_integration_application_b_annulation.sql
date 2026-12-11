-- Annulation de 001_integration_application_b.sql : retire tout ce que la migration a ajouté.
-- Les données de MyIIPEA ne sont pas touchées (seules les colonnes et tables ajoutées partent).

BEGIN;

DROP TRIGGER IF EXISTS integration_b_historique_groupe ON etudiant;
DROP TRIGGER IF EXISTS integration_b_version_maquette ON matiere;
DROP TRIGGER IF EXISTS integration_b_version_maquette ON ue;
DROP TRIGGER IF EXISTS integration_b_version ON maquette;

DO $$
DECLARE
  nom_table text;
BEGIN
  FOREACH nom_table IN ARRAY ARRAY['site', 'anneeacademique', 'anneeacademique_site', 'semestre',
    'ecole', 'departement', 'filiere', 'niveau', 'classe', 'groupe', 'etudiant', 'maquette', 'ue',
    'matiere']
  LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS integration_b_modification ON %I', nom_table);
    EXECUTE format('DROP TRIGGER IF EXISTS integration_b_suppression ON %I', nom_table);
    EXECUTE format('DROP INDEX IF EXISTS %I', nom_table || '_modifie_le_idx');
    EXECUTE format('DROP INDEX IF EXISTS %I', nom_table || '_uuid_public_key');
    EXECUTE format('ALTER TABLE %I DROP COLUMN IF EXISTS modifie_le', nom_table);
    EXECUTE format('ALTER TABLE %I DROP COLUMN IF EXISTS uuid_public', nom_table);
  END LOOP;
END;
$$;

ALTER TABLE maquette DROP COLUMN IF EXISTS version;

DROP TABLE IF EXISTS appartenance_groupe;
DROP TABLE IF EXISTS integration_b_evenement;
DROP TABLE IF EXISTS integration_b_jeton_vu;
DROP TABLE IF EXISTS integration_b_suppression;

DROP FUNCTION IF EXISTS integration_b_historiser_groupe();
DROP FUNCTION IF EXISTS integration_b_version_par_matiere();
DROP FUNCTION IF EXISTS integration_b_version_par_ue();
DROP FUNCTION IF EXISTS integration_b_version_maquette();
DROP FUNCTION IF EXISTS integration_b_journaliser_suppression();
DROP FUNCTION IF EXISTS integration_b_marquer_modification();

COMMIT;

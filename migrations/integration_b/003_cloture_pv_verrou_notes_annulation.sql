-- ============================================================================
--  ANNULATION de la migration 003 (MyIIPEA A) — NE PAS EXÉCUTER sans autorisation écrite.
--  Lève TOUS les verrous de PV (notes A et B redeviennent modifiables) et efface l'historique
--  des clôtures. Les verrous déjà posés sur integration_b_note (verrouillee_le, migration 002)
--  restent, eux, définitifs. À n'utiliser que sur une base de recette.
-- ============================================================================
BEGIN;
DROP TRIGGER IF EXISTS integration_b_note_verrou_pv ON integration_b_note;
DROP TRIGGER IF EXISTS note_verrou_pv ON note;
DROP TRIGGER IF EXISTS note_verrou_pv_truncate ON note;
DROP FUNCTION IF EXISTS integration_b_note_verrou_pv();
DROP FUNCTION IF EXISTS note_verrou_pv();
DROP TABLE IF EXISTS pv_cloture_perimetre;
DROP TABLE IF EXISTS pv_cloture_note;
DROP TABLE IF EXISTS pv_cloture;
DROP FUNCTION IF EXISTS pv_cloture_ajout_seul();
DROP FUNCTION IF EXISTS pv_cloture_cle_verrou();
DROP FUNCTION IF EXISTS pv_cloture_creer_declencheur(text, text, text);
COMMIT;

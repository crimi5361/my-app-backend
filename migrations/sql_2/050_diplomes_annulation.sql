-- Annulation de la migration 050 (module Diplômes).
--
-- Refuse de s'exécuter si un diplôme, un lot de diplômes ou une remise existe : le registre est
-- indélébile par conception (047), et ces lignes ne peuvent de toute façon pas être supprimées.
-- Exporter le registre avant toute annulation.
-- IDEMPOTENCE : rejouée après succès, elle ne fait rien (IF EXISTS).
-- TRANSACTION : tout ou rien.

BEGIN;

DO $$
BEGIN
  IF to_regclass('diplome_remise') IS NOT NULL AND EXISTS (SELECT 1 FROM diplome_remise) THEN
    RAISE EXCEPTION 'ANNULATION_050_REFUSEE: des remises de diplômes existent';
  END IF;
  IF EXISTS (SELECT 1 FROM document_delivre WHERE left(type_code, 8) = 'DIPLOME_') THEN
    RAISE EXCEPTION 'ANNULATION_050_REFUSEE: des diplômes figurent au registre';
  END IF;
  IF EXISTS (SELECT 1 FROM lot_generation WHERE left(type_code, 8) = 'DIPLOME_') THEN
    RAISE EXCEPTION 'ANNULATION_050_REFUSEE: des lots de diplômes existent';
  END IF;
END $$;

DROP TABLE IF EXISTS diplome_remise;
DROP FUNCTION IF EXISTS diplome_remise_garde();
DROP INDEX IF EXISTS uq_document_delivre_diplome_actif;
DELETE FROM type_document_delivre
 WHERE code IN ('DIPLOME_LICENCE', 'DIPLOME_LICENCE_PRO', 'DIPLOME_MASTER', 'DIPLOME_MASTER_PRO');

COMMIT;

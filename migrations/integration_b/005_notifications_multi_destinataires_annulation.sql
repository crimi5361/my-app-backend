-- ============================================================================
--  ANNULATION de la migration 005 — NE PAS EXÉCUTER sans autorisation écrite.
--  Refuse s'il existe des notifications pour un autre destinataire que l'Application B (elles
--  seraient perdues). Efface les accusés de réception enregistrés (colonnes supprimées) et
--  rétablit la contrainte de type de la migration 002. À n'utiliser que sur une base de recette.
-- ============================================================================
BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_name = 'integration_b_notification' AND column_name = 'destination'
                AND table_schema = current_schema()) THEN
    IF EXISTS (SELECT 1 FROM integration_b_notification WHERE destination <> 'iipea-application-b') THEN
      RAISE EXCEPTION 'Annulation 005 refusée : notifications pour un autre destinataire que B présentes.';
    END IF;
  END IF;
END $$;

DROP INDEX IF EXISTS integration_b_notification_a_envoyer_destination;
ALTER TABLE integration_b_notification
  DROP CONSTRAINT IF EXISTS integration_b_notification_accuse_statut,
  DROP CONSTRAINT IF EXISTS integration_b_notification_type_destination,
  DROP CONSTRAINT IF EXISTS integration_b_notification_destination,
  DROP CONSTRAINT IF EXISTS integration_b_notification_type_check;
ALTER TABLE integration_b_notification
  ADD CONSTRAINT integration_b_notification_type_check
    CHECK (type IN ('reference_modifiee', 'appartenance_modifiee', 'accuse_traitement'));
ALTER TABLE integration_b_notification
  DROP COLUMN IF EXISTS relancee_le,
  DROP COLUMN IF EXISTS accuse_le,
  DROP COLUMN IF EXISTS accuse,
  DROP COLUMN IF EXISTS accuse_statut,
  DROP COLUMN IF EXISTS destination;

COMMIT;

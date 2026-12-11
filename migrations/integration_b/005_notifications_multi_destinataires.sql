-- ============================================================================
--  Intégration — migration 005 : notifications A → plusieurs destinataires, accusés de réception
--  Prérequis : migration 002 (table integration_b_notification). Ajouts uniquement sur cette
--  table d'intégration : aucune table métier de A n'est touchée.
--
--  1. `destination` : destinataire de la notification. Les lignes existantes et tout appel qui
--     ne la précise pas restent pour l'Application B (`iipea-application-b`, valeur par défaut) ;
--     `iipea-elearning` = e-learning (format de l'étape 4 du document de Christopher).
--  2. Types admis PAR destinataire :
--       B          : reference_modifiee, appartenance_modifiee, accuse_traitement (contrat A ↔ B) ;
--       e-learning : etudiant.groupe_modifie (seul type dont le nom et la charge sont fixés ; les
--                    autres événements attendent le contrat de l'e-learning).
--  3. Accusé de réception du destinataire : `accuse_statut` (recue / deja_recue / sans_accuse),
--     `accuse` (réponse JSON du destinataire, bornée par l'application), `accuse_le`.
--  4. `relancee_le` : relance manuelle d'une notification abandonnée (la durée maximale de reprise
--     repart de cette date ; `emise_le` n'est jamais réécrit).
--
--  Idempotente : peut être rejouée sans effet. Annulation : 005_..._annulation.sql (refuse s'il
--  existe des notifications pour un autre destinataire que B).
-- ============================================================================

BEGIN;

ALTER TABLE integration_b_notification
  ADD COLUMN IF NOT EXISTS destination   varchar(40)  NOT NULL DEFAULT 'iipea-application-b',
  ADD COLUMN IF NOT EXISTS accuse_statut varchar(20),
  ADD COLUMN IF NOT EXISTS accuse        jsonb,
  ADD COLUMN IF NOT EXISTS accuse_le     timestamptz,
  ADD COLUMN IF NOT EXISTS relancee_le   timestamptz;

-- Retire l'ancienne contrainte de type de 002 (nom généré par PostgreSQL), quel que soit son nom.
DO $$
DECLARE
  contrainte record;
BEGIN
  FOR contrainte IN
    SELECT conname FROM pg_constraint
     WHERE conrelid = 'integration_b_notification'::regclass AND contype = 'c'
       AND conname NOT IN ('integration_b_notification_type_destination',
                           'integration_b_notification_destination',
                           'integration_b_notification_accuse_statut')
       AND pg_get_constraintdef(oid) LIKE '%reference_modifiee%'
  LOOP
    EXECUTE format('ALTER TABLE integration_b_notification DROP CONSTRAINT %I', contrainte.conname);
  END LOOP;
END $$;

ALTER TABLE integration_b_notification
  DROP CONSTRAINT IF EXISTS integration_b_notification_destination,
  DROP CONSTRAINT IF EXISTS integration_b_notification_type_destination,
  DROP CONSTRAINT IF EXISTS integration_b_notification_accuse_statut;

ALTER TABLE integration_b_notification
  ADD CONSTRAINT integration_b_notification_destination
    CHECK (destination IN ('iipea-application-b', 'iipea-elearning')),
  ADD CONSTRAINT integration_b_notification_type_destination
    CHECK ((destination = 'iipea-application-b'
              AND type IN ('reference_modifiee', 'appartenance_modifiee', 'accuse_traitement'))
        OR (destination = 'iipea-elearning' AND type IN ('etudiant.groupe_modifie'))),
  ADD CONSTRAINT integration_b_notification_accuse_statut
    CHECK (accuse_statut IS NULL OR accuse_statut IN ('recue', 'deja_recue', 'sans_accuse'));

-- File d'envoi par destinataire (un destinataire non configuré n'est pas réservé).
CREATE INDEX IF NOT EXISTS integration_b_notification_a_envoyer_destination
  ON integration_b_notification (destination, prochain_essai_le, id) WHERE statut = 'a_envoyer';

COMMIT;

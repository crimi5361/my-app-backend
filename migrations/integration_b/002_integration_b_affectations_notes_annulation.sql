-- Annulation de 002_integration_b_affectations_notes.sql : retire ce que la migration a ajouté.
-- ATTENTION : les affectations, notes et notifications reçues ou émises depuis sont perdues
-- (elles restent dans B, qui peut les renvoyer : nouvelles clés d'idempotence nécessaires).
-- Les tables et colonnes historiques de MyIIPEA ne sont pas touchées.

BEGIN;

DROP VIEW IF EXISTS integration_b_notes_officielles;
DROP TABLE IF EXISTS integration_b_curseur;
DROP TABLE IF EXISTS integration_b_notification;
DROP TABLE IF EXISTS integration_b_note;
DROP TABLE IF EXISTS integration_b_lot_notes;
DROP TABLE IF EXISTS integration_b_affectation_version;
DROP TABLE IF EXISTS integration_b_affectation;
DROP FUNCTION IF EXISTS integration_b_note_figee();
DROP FUNCTION IF EXISTS integration_b_lot_fige();

ALTER TABLE integration_b_evenement DROP COLUMN IF EXISTS dernier_essai_le;
ALTER TABLE integration_b_evenement DROP COLUMN IF EXISTS derniere_erreur;
ALTER TABLE integration_b_evenement DROP COLUMN IF EXISTS nb_traitements;

COMMIT;

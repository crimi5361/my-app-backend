-- Annulation de la migration 047 (sessions de jury et registre des documents délivrés).
--
-- SÉCURITÉ  : refuse de s'exécuter si la moindre session de jury ou le moindre document délivré
--             existe — un registre ne se supprime pas par accident. Pour annuler malgré tout,
--             EXPORTER d'abord le registre (plan §8 : « les traces accumulées seraient perdues »),
--             puis traiter les données explicitement, hors de ce script.
-- EFFET     : supprime les déclencheurs, fonctions et six tables créés par 047, dans l'ordre
--             inverse des dépendances. Aucune table antérieure à 047 n'est touchée.
-- TRANSACTION : tout ou rien.

BEGIN;

DO $$
DECLARE n_sessions bigint := 0; n_documents bigint := 0;
BEGIN
  IF to_regclass('public.session_jury') IS NOT NULL THEN
    EXECUTE 'SELECT count(*) FROM session_jury' INTO n_sessions;
  END IF;
  IF to_regclass('public.document_delivre') IS NOT NULL THEN
    EXECUTE 'SELECT count(*) FROM document_delivre' INTO n_documents;
  END IF;
  IF n_sessions > 0 OR n_documents > 0 THEN
    RAISE EXCEPTION 'Annulation 047 refusée : % session(s) et % document(s) présents. Exporter le registre avant toute suppression.',
      n_sessions, n_documents;
  END IF;
END $$;

DROP TABLE IF EXISTS document_delivre_evenement;
DROP TABLE IF EXISTS document_delivre;
DROP TABLE IF EXISTS lot_generation;
DROP TABLE IF EXISTS type_document_delivre;
DROP TABLE IF EXISTS session_jury_evenement;
DROP TABLE IF EXISTS session_jury;

DROP FUNCTION IF EXISTS document_delivre_evenement_garde();
DROP FUNCTION IF EXISTS document_delivre_garde();
DROP FUNCTION IF EXISTS journal_ajout_seul();
DROP FUNCTION IF EXISTS session_jury_garde();

COMMIT;

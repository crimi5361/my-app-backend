-- Annulation de la migration 048 (cycle de vie des documents délivrés).
--
-- SÉCURITÉ  : refuse de s'exécuter si des données dépendent de 048 : événement d'un type introduit
--             par 048, colonne `details` renseignée, ou document de version > 1. Supprimer ces
--             traces effacerait l'historique de corrections ou d'annulations : exporter le registre
--             et décider explicitement, hors de ce script.
-- EFFET     : rétablit les déclencheurs et la contrainte de type de 047, supprime l'index des
--             successeurs et la colonne `details`. Les tables de 047 restent en place.
-- TRANSACTION : tout ou rien.

BEGIN;

DO $$
DECLARE n bigint;
BEGIN
  SELECT count(*) INTO n FROM document_delivre_evenement
   WHERE type_evenement IN ('CORRECTION', 'REIMPRESSION_EXCEPTIONNELLE', 'DEMANDE_RECTIFICATION', 'DEMANDE_CLASSEE')
      OR details IS NOT NULL;
  IF n > 0 THEN
    RAISE EXCEPTION 'Annulation 048 refusée : % événement(s) dépendent de 048. Exporter le registre avant toute suppression.', n;
  END IF;
  SELECT count(*) INTO n FROM document_delivre WHERE version > 1;
  IF n > 0 THEN
    RAISE EXCEPTION 'Annulation 048 refusée : % document(s) de version > 1.', n;
  END IF;
END $$;

DROP INDEX IF EXISTS uq_document_delivre_successeur;
ALTER TABLE document_delivre_evenement DROP CONSTRAINT IF EXISTS document_delivre_evenement_type_valide;
ALTER TABLE document_delivre_evenement ADD CONSTRAINT document_delivre_evenement_type_valide
  CHECK (type_evenement IN ('EMISSION', 'REIMPRESSION', 'ANNULATION', 'REMPLACEMENT'));
ALTER TABLE document_delivre_evenement DROP COLUMN IF EXISTS details;
-- Sûr : le contrôle ci-dessus garantit qu'aucun type de plus de 20 caractères ne subsiste.
ALTER TABLE document_delivre_evenement ALTER COLUMN type_evenement TYPE varchar(20);

-- Déclencheurs de 047, à l'identique.
CREATE OR REPLACE FUNCTION document_delivre_garde() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  s session_jury%ROWTYPE;
  exige boolean;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'DOCUMENT_IMMUABLE: suppression d''un document délivré interdite (%)', OLD.numero_document;
  END IF;

  IF TG_OP = 'INSERT' THEN
    SELECT exige_session_jury INTO exige FROM type_document_delivre WHERE code = NEW.type_code;
    IF exige AND NEW.session_jury_id IS NULL THEN
      RAISE EXCEPTION 'SESSION_JURY_REQUISE: un document % exige une session de jury', NEW.type_code;
    END IF;
    IF NEW.session_jury_id IS NOT NULL THEN
      SELECT * INTO s FROM session_jury WHERE id = NEW.session_jury_id;
      IF s.statut IS DISTINCT FROM 'OUVERTE' THEN
        RAISE EXCEPTION 'SESSION_JURY_NON_OUVERTE: session % au statut %', NEW.session_jury_id, s.statut;
      END IF;
      IF s.annee_academique_id <> NEW.annee_academique_id OR s.site_id <> NEW.site_id
         OR (s.ecole_id IS NOT NULL AND s.ecole_id IS DISTINCT FROM NEW.ecole_id) THEN
        RAISE EXCEPTION 'SESSION_JURY_INCOMPATIBLE: session % (année %, site %, école %) / document (année %, site %, école %)',
          s.id, s.annee_academique_id, s.site_id, s.ecole_id, NEW.annee_academique_id, NEW.site_id, NEW.ecole_id;
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  IF ROW(NEW.id, NEW.numero_document, NEW.jeton_verification, NEW.type_code, NEW.etudiant_id,
         NEW.annee_academique_id, NEW.site_id, NEW.ecole_id, NEW.filiere_id, NEW.niveau_id,
         NEW.session_jury_id, NEW.lot_id, NEW.version, NEW.remplace_document_id,
         NEW.contenu_instantane, NEW.empreinte, NEW.signataire, NEW.emis_le, NEW.emis_par)
     IS DISTINCT FROM
     ROW(OLD.id, OLD.numero_document, OLD.jeton_verification, OLD.type_code, OLD.etudiant_id,
         OLD.annee_academique_id, OLD.site_id, OLD.ecole_id, OLD.filiere_id, OLD.niveau_id,
         OLD.session_jury_id, OLD.lot_id, OLD.version, OLD.remplace_document_id,
         OLD.contenu_instantane, OLD.empreinte, OLD.signataire, OLD.emis_le, OLD.emis_par) THEN
    RAISE EXCEPTION 'DOCUMENT_IMMUABLE: le contenu d''un document délivré ne se modifie pas (%)', OLD.numero_document;
  END IF;
  IF NEW.statut <> OLD.statut AND NOT (OLD.statut = 'delivre' AND NEW.statut IN ('annule', 'remplace')) THEN
    RAISE EXCEPTION 'DOCUMENT_TRANSITION: passage de % à % interdit (%)', OLD.statut, NEW.statut, OLD.numero_document;
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION document_delivre_evenement_garde() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE st varchar(20);
BEGIN
  IF NEW.type_evenement = 'REIMPRESSION' THEN
    SELECT s.statut INTO st FROM document_delivre d JOIN session_jury s ON s.id = d.session_jury_id
     WHERE d.id = NEW.document_id;
    IF st IS DISTINCT FROM 'OUVERTE' THEN
      RAISE EXCEPTION 'SESSION_JURY_NON_OUVERTE: réimpression refusée, session au statut %', st;
    END IF;
  END IF;
  RETURN NEW;
END $$;

COMMIT;

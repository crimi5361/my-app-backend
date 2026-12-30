-- Annulation de la migration 049 (autorisation de réémission après annulation).
--
-- SÉCURITÉ  : refuse de s'exécuter si une autorisation REEMISSION_AUTORISEE existe : la supprimer
--             effacerait la trace d'une décision administrative. Exporter le registre avant.
-- EFFET     : rétablit la contrainte de type et les deux fonctions de garde de 048 — reprises
--             À L'IDENTIQUE du fichier 048 (extraites automatiquement, pas recopiées à la main).
-- TRANSACTION : tout ou rien.

BEGIN;

DO $$
DECLARE n bigint;
BEGIN
  SELECT count(*) INTO n FROM document_delivre_evenement WHERE type_evenement = 'REEMISSION_AUTORISEE';
  IF n > 0 THEN
    RAISE EXCEPTION 'Annulation 049 refusée : % autorisation(s) de réémission enregistrée(s).', n;
  END IF;
END $$;

ALTER TABLE document_delivre_evenement DROP CONSTRAINT IF EXISTS document_delivre_evenement_type_valide;
ALTER TABLE document_delivre_evenement ADD CONSTRAINT document_delivre_evenement_type_valide
  CHECK (type_evenement IN ('EMISSION', 'REIMPRESSION', 'ANNULATION', 'REMPLACEMENT',
                            'CORRECTION', 'REIMPRESSION_EXCEPTIONNELLE',
                            'DEMANDE_RECTIFICATION', 'DEMANDE_CLASSEE'));

-- Fonctions de garde de 048, à l'identique.
CREATE OR REPLACE FUNCTION document_delivre_garde() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  s session_jury%ROWTYPE;
  p document_delivre%ROWTYPE;
  exige boolean;
  hors_session_ouverte boolean := false;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'DOCUMENT_IMMUABLE: suppression d''un document délivré interdite (%)', OLD.numero_document;
  END IF;

  IF TG_OP = 'INSERT' THEN
    SELECT exige_session_jury INTO exige FROM type_document_delivre WHERE code = NEW.type_code;
    IF exige AND NEW.session_jury_id IS NULL THEN
      RAISE EXCEPTION 'SESSION_JURY_REQUISE: un document % exige une session de jury', NEW.type_code;
    END IF;

    -- Version n > 1 : successeur direct d'une version n-1 qui n'est plus en vigueur.
    IF NEW.version > 1 THEN
      SELECT * INTO p FROM document_delivre WHERE id = NEW.remplace_document_id;
      IF p.id IS NULL OR p.etudiant_id <> NEW.etudiant_id OR p.type_code <> NEW.type_code
         OR p.annee_academique_id <> NEW.annee_academique_id OR p.version + 1 <> NEW.version THEN
        RAISE EXCEPTION 'VERSION_INVALIDE: la version % ne succède pas directement au document %', NEW.version, NEW.remplace_document_id;
      END IF;
      IF NEW.numero_document <> regexp_replace(p.numero_document, '-V[0-9]+$', '') || '-V' || NEW.version THEN
        RAISE EXCEPTION 'VERSION_INVALIDE: référence % attendue, % reçue',
          regexp_replace(p.numero_document, '-V[0-9]+$', '') || '-V' || NEW.version, NEW.numero_document;
      END IF;
      IF p.statut = 'remplace' THEN
        -- Correction : la version reste rattachée à la session d'origine, même clôturée.
        IF NEW.session_jury_id IS DISTINCT FROM p.session_jury_id THEN
          RAISE EXCEPTION 'VERSION_INVALIDE: une correction reste dans la session d''origine (%)', p.session_jury_id;
        END IF;
        hors_session_ouverte := true;
      ELSIF p.statut <> 'annule' THEN
        RAISE EXCEPTION 'VERSION_INVALIDE: le document % est encore en vigueur (statut %)', p.numero_document, p.statut;
      END IF;
    END IF;

    IF NEW.session_jury_id IS NOT NULL THEN
      SELECT * INTO s FROM session_jury WHERE id = NEW.session_jury_id;
      IF s.statut IS DISTINCT FROM 'OUVERTE' AND NOT hors_session_ouverte THEN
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

  -- UPDATE : un document qui n'est plus en vigueur est définitivement figé.
  IF OLD.statut <> 'delivre' THEN
    RAISE EXCEPTION 'DOCUMENT_IMMUABLE: le document % est %, il ne change plus', OLD.numero_document, OLD.statut;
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
  IF NEW.statut <> OLD.statut AND NOT (NEW.statut IN ('annule', 'remplace')) THEN
    RAISE EXCEPTION 'DOCUMENT_TRANSITION: passage de % à % interdit (%)', OLD.statut, NEW.statut, OLD.numero_document;
  END IF;
  IF NEW.statut = 'annule'
     AND (btrim(COALESCE(NEW.motif_annulation, '')) = '' OR NEW.annule_par IS NULL) THEN
    RAISE EXCEPTION 'ANNULATION_INCOMPLETE: motif et auteur obligatoires (%)', OLD.numero_document;
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION document_delivre_evenement_garde() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  d document_delivre%ROWTYPE;
  st varchar(20);
BEGIN
  SELECT * INTO d FROM document_delivre WHERE id = NEW.document_id;
  SELECT s.statut INTO st FROM session_jury s WHERE s.id = d.session_jury_id;

  IF NEW.type_evenement IN ('REIMPRESSION_EXCEPTIONNELLE', 'CORRECTION', 'ANNULATION', 'REMPLACEMENT',
                            'DEMANDE_RECTIFICATION', 'DEMANDE_CLASSEE')
     AND btrim(COALESCE(NEW.motif, '')) = '' THEN
    RAISE EXCEPTION 'MOTIF_OBLIGATOIRE: un événement % exige un motif', NEW.type_evenement;
  END IF;
  IF NEW.type_evenement IN ('REIMPRESSION', 'REIMPRESSION_EXCEPTIONNELLE') AND d.statut <> 'delivre' THEN
    RAISE EXCEPTION 'DOCUMENT_NON_VALIDE: réimpression refusée, document %', d.statut;
  END IF;
  IF NEW.type_evenement = 'REIMPRESSION' AND st IS DISTINCT FROM 'OUVERTE' THEN
    RAISE EXCEPTION 'SESSION_JURY_NON_OUVERTE: réimpression refusée, session au statut %', st;
  END IF;
  IF NEW.type_evenement = 'ANNULATION' AND d.statut <> 'annule' THEN
    RAISE EXCEPTION 'EVENEMENT_INCOHERENT: annulation journalisée sur un document %', d.statut;
  END IF;
  IF NEW.type_evenement = 'REMPLACEMENT' AND d.statut <> 'remplace' THEN
    RAISE EXCEPTION 'EVENEMENT_INCOHERENT: remplacement journalisé sur un document %', d.statut;
  END IF;
  IF NEW.type_evenement = 'CORRECTION' AND d.version < 2 THEN
    RAISE EXCEPTION 'EVENEMENT_INCOHERENT: une correction porte sur une version 2 ou suivante';
  END IF;
  RETURN NEW;
END $$;

COMMIT;

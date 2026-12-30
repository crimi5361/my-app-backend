-- Migration 050 : module Diplômes — types de document, unicité, remise au titulaire
--
-- CONSTAT   : le registre des documents délivrés (047 → 049) ne connaît que les deux
--             attestations. Un diplôme y serait insérable (le déclencheur document_delivre_garde
--             est générique par type_code), mais :
--             1. aucun type DIPLOME n'existe dans type_document_delivre ;
--             2. l'index d'unicité uq_document_delivre_attestation_active ne couvre QUE les deux
--                codes d'attestation : rien n'empêcherait deux diplômes en vigueur pour le même
--                étudiant ;
--             3. rien ne trace la REMISE physique du diplôme au titulaire (« généré » ≠ « remis »).
--
-- EFFET     : 1. quatre types DIPLOME_* (un par grade), exigeant une session de jury — condition
--                nécessaire au socle : réimpression ordinaire et lectures du registre supposent une
--                session (document_delivre_evenement_garde, JOIN session_jury des services) ;
--                libellés = intitulés de grade arrêtés le 2026-11-06 (LIBELLE_DIPLOME,
--                services/attestationData.service.js). Pas de BTS (décision D1 non tranchée) ;
--             2. index unique : au plus UN diplôme « delivre » par (étudiant, type, filière), toutes
--                années confondues — clé PROVISOIRE (décision D17) ;
--             3. table diplome_remise : une remise par document, en ajout seul, uniquement pour un
--                diplôme en vigueur.
--
-- INCHANGÉ  : la contrainte CHECK document_delivre_evenement_type_valide (partagée, définie par 049)
--             N'EST PAS TOUCHÉE ; les déclencheurs de 047-049 ne sont pas modifiés ; aucune donnée
--             existante n'est modifiée.
-- PRÉREQUIS : 047, 048, 049 appliquées (journal_ajout_seul, document_delivre).
-- IDEMPOTENCE : rejouée, elle ne modifie rien (ON CONFLICT, IF NOT EXISTS, CREATE OR REPLACE,
--             DROP TRIGGER IF EXISTS).
-- TRANSACTION : tout ou rien.
-- ANNULATION : 050_diplomes_annulation.sql — refuse si un diplôme, un lot ou une remise existe.
-- NB         : migrations/sql_2/ est ignoré par git.

BEGIN;

-- ─── 1. Types de document ────────────────────────────────────────────────────
-- exige_soldee reste false et n'est PAS lu : la règle « scolarité soldée » est une décision non
-- prise (D5), portée par le paramétrage du module (services/diplomeRegles.service.js).
INSERT INTO type_document_delivre
  (code, libelle, prefixe_numero, gabarit, exige_resultats, exige_soldee, exige_session_jury, actif)
VALUES ('DIPLOME_LICENCE',     'Diplôme de Licence Universitaire',   'DLU', 'diplome', true, false, true, true),
       ('DIPLOME_LICENCE_PRO', 'Diplôme de Licence Professionnelle', 'DLP', 'diplome', true, false, true, true),
       ('DIPLOME_MASTER',      'Diplôme de Master',                  'DM',  'diplome', true, false, true, true),
       ('DIPLOME_MASTER_PRO',  'Diplôme de Master Professionnel',    'DMP', 'diplome', true, false, true, true)
ON CONFLICT (code) DO NOTHING;

-- ─── 2. Unicité d'un diplôme en vigueur (clé provisoire D17) ─────────────────
CREATE UNIQUE INDEX IF NOT EXISTS uq_document_delivre_diplome_actif
  ON document_delivre (etudiant_id, type_code, filiere_id)
  WHERE statut = 'delivre' AND left(type_code, 8) = 'DIPLOME_';

-- ─── 3. Remise du diplôme au titulaire ───────────────────────────────────────
CREATE TABLE IF NOT EXISTS diplome_remise (
  id               bigserial    PRIMARY KEY,
  document_id      bigint       NOT NULL UNIQUE REFERENCES document_delivre(id),
  remis_le         date         NOT NULL,
  beneficiaire     varchar(20)  NOT NULL,
  mandataire_nom   varchar(150),
  piece_presentee  varchar(150),
  observations     text,
  enregistre_par   integer      NOT NULL REFERENCES utilisateur(id),
  enregistre_le    timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT diplome_remise_beneficiaire_valide CHECK (beneficiaire IN ('TITULAIRE', 'MANDATAIRE')),
  CONSTRAINT diplome_remise_mandataire_coherent
    CHECK ((beneficiaire = 'MANDATAIRE') = (mandataire_nom IS NOT NULL AND btrim(mandataire_nom) <> ''))
);

-- Ajout seul : une remise ne se modifie ni ne se supprime (fonction de 047).
DROP TRIGGER IF EXISTS trg_diplome_remise_ajout_seul ON diplome_remise;
CREATE TRIGGER trg_diplome_remise_ajout_seul BEFORE UPDATE OR DELETE ON diplome_remise
  FOR EACH ROW EXECUTE FUNCTION journal_ajout_seul();

-- Une remise ne porte que sur un DIPLÔME EN VIGUEUR.
CREATE OR REPLACE FUNCTION diplome_remise_garde() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE d document_delivre%ROWTYPE;
BEGIN
  SELECT * INTO d FROM document_delivre WHERE id = NEW.document_id;
  IF d.id IS NULL OR left(d.type_code, 8) <> 'DIPLOME_' THEN
    RAISE EXCEPTION 'REMISE_INVALIDE: le document % n''est pas un diplôme', NEW.document_id;
  END IF;
  IF d.statut <> 'delivre' THEN
    RAISE EXCEPTION 'REMISE_INVALIDE: le diplôme % est %, il ne se remet pas', d.numero_document, d.statut;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_diplome_remise_garde ON diplome_remise;
CREATE TRIGGER trg_diplome_remise_garde BEFORE INSERT ON diplome_remise
  FOR EACH ROW EXECUTE FUNCTION diplome_remise_garde();

COMMIT;

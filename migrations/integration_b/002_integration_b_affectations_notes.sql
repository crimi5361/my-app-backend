-- ============================================================================
--  Intégration avec l'Application B (ERP IIPEA, module pédagogique)
--  Migration 002 — ajouts uniquement : aucune table, colonne ni contrainte existante de A
--  n'est modifiée. Annulation : 002_integration_b_affectations_notes_annulation.sql
--  Prérequis : migration 001.
--
--  Règle (décision du 10/12/2026) : B est l'unique source des professeurs, des affectations et
--  des notes validées. La table `professeur` de A et l'ancienne table `enseignement` ne sont
--  ni lues ni écrites : l'enseignant n'est connu de A que par sa référence publique de B.
--
--  Ce que la migration ajoute :
--   1. `integration_b_affectation` : affectation en vigueur publiée par B (une ligne par
--      référence d'affectation), et `integration_b_affectation_version` : chaque version reçue ;
--   2. `integration_b_lot_notes` et `integration_b_note` : lots de notes VALIDÉS par B, toutes
--      versions conservées ; une seule version « officielle » par lot ; une ligne verrouillée
--      par A (`verrouillee_le`) refuse toute correction ultérieure (NOTE_VERROUILLEE) ; vue
--      `integration_b_notes_officielles` (lignes en vigueur) ;
--   3. `integration_b_evenement` : compteur et dernière erreur de traitement (reprise) ;
--   4. `integration_b_notification` : file des notifications signées A → B (reprise avec délai
--      croissant) et `integration_b_curseur` : point de reprise du détecteur de modifications.
--
--  Aucune clé étrangère vers les tables métier de A (matiere, groupe, etudiant…) : une
--  suppression dans les écrans de A n'est jamais bloquée par l'intégration. Les identifiants
--  publics reçus sont conservés à côté des identifiants internes résolus.
--
--  Idempotente : peut être rejouée sans effet.
-- ============================================================================

BEGIN;

-- --------------------------------------------------------------------------
-- 1. Affectations publiées par B
-- --------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS integration_b_affectation (
  id                      bigserial    PRIMARY KEY,
  reference               uuid         NOT NULL UNIQUE,  -- affectation_reference (B)
  version                 integer      NOT NULL CHECK (version >= 1),
  enseignant_reference    uuid         NOT NULL,         -- enseignant de B, jamais professeur.id
  enseignant_nom_affiche  varchar(255) NOT NULL,
  module_uuid             uuid         NOT NULL,
  matiere_id              integer      NOT NULL,
  groupe_uuid             uuid         NOT NULL,
  groupe_id               integer      NOT NULL,
  annee_uuid              uuid         NOT NULL,
  anneeacademique_id      integer      NOT NULL,
  semestre                varchar(2)   NOT NULL CHECK (semestre IN ('S1', 'S2')),
  active                  boolean      NOT NULL,
  evenement_id            bigint       NOT NULL REFERENCES integration_b_evenement (id),
  recue_le                timestamptz  NOT NULL DEFAULT now(),
  modifie_le              timestamptz  NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS integration_b_affectation_cible
  ON integration_b_affectation (matiere_id, groupe_id, anneeacademique_id) WHERE active;
CREATE INDEX IF NOT EXISTS integration_b_affectation_enseignant
  ON integration_b_affectation (enseignant_reference);

CREATE TABLE IF NOT EXISTS integration_b_affectation_version (
  id              bigserial    PRIMARY KEY,
  affectation_id  bigint       NOT NULL REFERENCES integration_b_affectation (id),
  version         integer      NOT NULL,
  active          boolean      NOT NULL,
  donnees         jsonb        NOT NULL,
  auteur          jsonb,
  validateur      jsonb,
  evenement_id    bigint       NOT NULL REFERENCES integration_b_evenement (id),
  recue_le        timestamptz  NOT NULL DEFAULT now(),
  UNIQUE (affectation_id, version)
);

-- --------------------------------------------------------------------------
-- 2. Notes validées par B
-- --------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS integration_b_lot_notes (
  id                      bigserial     PRIMARY KEY,
  reference               uuid          NOT NULL,      -- lot.reference (B)
  version                 integer       NOT NULL CHECK (version >= 1),
  version_remplacee       integer,
  statut                  varchar(20)   NOT NULL CHECK (statut IN ('officiel', 'remplace')),
  affectation_id          bigint        NOT NULL REFERENCES integration_b_affectation (id),
  enseignant_reference    uuid          NOT NULL,
  module_uuid             uuid          NOT NULL,
  matiere_id              integer       NOT NULL,
  groupe_uuid             uuid          NOT NULL,
  groupe_id               integer       NOT NULL,
  annee_uuid              uuid          NOT NULL,
  anneeacademique_id      integer       NOT NULL,
  semestre                varchar(2)    NOT NULL CHECK (semestre IN ('S1', 'S2')),
  session_ref             varchar(64),
  composante              varchar(10)   NOT NULL CHECK (composante IN ('note1', 'note2', 'partiel')),
  bareme                  numeric(6,2)  NOT NULL CHECK (bareme > 0),
  valide_le               timestamptz   NOT NULL,
  validateur_reference    uuid          NOT NULL,
  validateur_nom_affiche  varchar(255)  NOT NULL,
  evenement_id            bigint        NOT NULL REFERENCES integration_b_evenement (id),
  recu_le                 timestamptz   NOT NULL DEFAULT now(),
  remplace_le             timestamptz,
  UNIQUE (reference, version),
  CONSTRAINT integration_b_lot_remplace_date CHECK ((statut = 'remplace') = (remplace_le IS NOT NULL))
);
-- Une seule version officielle par lot.
CREATE UNIQUE INDEX IF NOT EXISTS integration_b_lot_notes_officiel
  ON integration_b_lot_notes (reference) WHERE statut = 'officiel';
CREATE INDEX IF NOT EXISTS integration_b_lot_notes_cible
  ON integration_b_lot_notes (matiere_id, groupe_id, anneeacademique_id, semestre, composante);

CREATE TABLE IF NOT EXISTS integration_b_note (
  id               bigserial     PRIMARY KEY,
  lot_id           bigint        NOT NULL REFERENCES integration_b_lot_notes (id),
  etudiant_id      integer       NOT NULL,
  etudiant_uuid    uuid          NOT NULL,
  matricule_iipea  varchar(64)   NOT NULL,
  valeur           numeric(6,2)  CHECK (valeur >= 0),
  valeur_sur_20    numeric(5,2)  CHECK (valeur_sur_20 BETWEEN 0 AND 20),
  motif_absence    varchar(5)    CHECK (motif_absence IN ('ABS', 'ABJ', 'DISP', 'NR')),
  -- Ligne en vigueur pour cet étudiant (une ligne refusée ou remplacée reste conservée).
  officielle       boolean       NOT NULL,
  -- Refus motivé de la ligne (code du contrat), la version précédente restant en vigueur.
  rejet_code       varchar(30),
  -- Verrou posé par A (note utilisée dans un PV, validée par le jury…) : jamais levé par B.
  verrouillee_le   timestamptz,
  verrou_motif     text,
  UNIQUE (lot_id, etudiant_id),
  CONSTRAINT integration_b_note_valeur_ou_motif CHECK ((valeur IS NULL) <> (motif_absence IS NULL)),
  CONSTRAINT integration_b_note_sur_20 CHECK ((valeur IS NULL) = (valeur_sur_20 IS NULL)),
  CONSTRAINT integration_b_note_rejet_non_officiel CHECK (rejet_code IS NULL OR NOT officielle),
  CONSTRAINT integration_b_note_verrou_motive CHECK (verrouillee_le IS NULL OR verrou_motif IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS integration_b_note_etudiant ON integration_b_note (etudiant_id) WHERE officielle;

-- Les valeurs reçues ne se réécrivent jamais : seuls changent le drapeau « officielle » (nouvelle
-- version), le verrou de A (posé une fois, jamais levé) ; aucune suppression.
CREATE OR REPLACE FUNCTION integration_b_note_figee() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Une note reçue de B ne se supprime jamais.' USING ERRCODE = 'P0001';
  END IF;
  IF (NEW.lot_id, NEW.etudiant_id, NEW.etudiant_uuid, NEW.matricule_iipea, NEW.valeur,
      NEW.valeur_sur_20, NEW.motif_absence, NEW.rejet_code)
     IS DISTINCT FROM
     (OLD.lot_id, OLD.etudiant_id, OLD.etudiant_uuid, OLD.matricule_iipea, OLD.valeur,
      OLD.valeur_sur_20, OLD.motif_absence, OLD.rejet_code) THEN
    RAISE EXCEPTION 'Note reçue de B figée : une correction arrive comme nouvelle version.'
      USING ERRCODE = 'P0001';
  END IF;
  IF OLD.verrouillee_le IS NOT NULL AND (NEW.verrouillee_le IS DISTINCT FROM OLD.verrouillee_le
      OR NEW.verrou_motif IS DISTINCT FROM OLD.verrou_motif OR NEW.officielle <> OLD.officielle) THEN
    RAISE EXCEPTION 'Note verrouillée par A : le verrou ne se lève pas.' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS integration_b_note_figee ON integration_b_note;
CREATE TRIGGER integration_b_note_figee BEFORE UPDATE OR DELETE ON integration_b_note
  FOR EACH ROW EXECUTE FUNCTION integration_b_note_figee();

CREATE OR REPLACE FUNCTION integration_b_lot_fige() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Un lot de notes reçu de B ne se supprime jamais.' USING ERRCODE = 'P0001';
  END IF;
  IF OLD.statut = 'remplace' OR NOT (NEW.statut = 'remplace' AND
     (to_jsonb(NEW) - 'statut' - 'remplace_le') = (to_jsonb(OLD) - 'statut' - 'remplace_le')) THEN
    RAISE EXCEPTION 'Lot de notes reçu de B figé : seul son remplacement par une version suivante est permis.'
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS integration_b_lot_fige ON integration_b_lot_notes;
CREATE TRIGGER integration_b_lot_fige BEFORE UPDATE OR DELETE ON integration_b_lot_notes
  FOR EACH ROW EXECUTE FUNCTION integration_b_lot_fige();

-- Notes en vigueur reçues de B, lues par les bulletins et PV de A comme seconde source
-- (services/integrationB/notesBulletin.js, voir INTEGRATION_APPLICATION_B.md).
CREATE OR REPLACE VIEW integration_b_notes_officielles AS
SELECT n.id AS note_id, n.etudiant_id, n.matricule_iipea, l.matiere_id, l.groupe_id,
       l.anneeacademique_id, l.semestre, l.session_ref, l.composante, l.bareme, n.valeur,
       n.valeur_sur_20, n.motif_absence, n.verrouillee_le, l.reference AS lot_reference,
       l.version AS lot_version, l.enseignant_reference, l.validateur_reference, l.valide_le
  FROM integration_b_note n
  JOIN integration_b_lot_notes l ON l.id = n.lot_id
 WHERE n.officielle;

-- --------------------------------------------------------------------------
-- 3. Reprise des événements reçus
-- --------------------------------------------------------------------------

ALTER TABLE integration_b_evenement ADD COLUMN IF NOT EXISTS nb_traitements integer NOT NULL DEFAULT 0;
ALTER TABLE integration_b_evenement ADD COLUMN IF NOT EXISTS derniere_erreur text;
ALTER TABLE integration_b_evenement ADD COLUMN IF NOT EXISTS dernier_essai_le timestamptz;

-- --------------------------------------------------------------------------
-- 4. Notifications A → B
-- --------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS integration_b_notification (
  id                 bigserial     PRIMARY KEY,
  id_evenement       uuid          NOT NULL DEFAULT gen_random_uuid() UNIQUE,
  type               varchar(40)   NOT NULL CHECK (type IN
                       ('reference_modifiee', 'appartenance_modifiee', 'accuse_traitement')),
  donnees            jsonb         NOT NULL,
  -- Une même modification n'est mise en file qu'une fois (détecteur rejoué, accusé rejoué).
  cle_dedoublonnage  varchar(300)  NOT NULL UNIQUE,
  statut             varchar(20)   NOT NULL DEFAULT 'a_envoyer'
                       CHECK (statut IN ('a_envoyer', 'envoyee', 'abandonnee')),
  tentatives         integer       NOT NULL DEFAULT 0,
  prochain_essai_le  timestamptz   NOT NULL DEFAULT now(),
  dernier_code_http  integer,
  derniere_erreur    text,
  emise_le           timestamptz   NOT NULL DEFAULT now(),
  envoyee_le         timestamptz,
  CONSTRAINT integration_b_notification_envoyee CHECK ((statut = 'envoyee') = (envoyee_le IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS integration_b_notification_a_envoyer
  ON integration_b_notification (prochain_essai_le, id) WHERE statut = 'a_envoyer';

CREATE TABLE IF NOT EXISTS integration_b_curseur (
  nom         varchar(60)  PRIMARY KEY,
  horodatage  timestamptz  NOT NULL,
  dernier_id  text         NOT NULL DEFAULT '',
  modifie_le  timestamptz  NOT NULL DEFAULT now()
);

COMMIT;

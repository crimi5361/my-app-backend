-- ============================================================================
--  Intégration avec l'Application B (ERP IIPEA, module pédagogique)
--  Migration 001 — ajouts uniquement : aucune colonne existante n'est modifiée ni supprimée,
--  aucun écran de MyIIPEA ne change. Annulation : 001_integration_application_b_annulation.sql
--
--  Ce que la migration ajoute (contrat d'intégration A ↔ B v0.2, CONTRAT_A_B_GUIDE §2) :
--   1. `uuid_public` : identifiant public stable exposé à B (les SERIAL ne sortent jamais) ;
--   2. `modifie_le` : date de dernière modification, tenue par déclencheur (lecture
--      différentielle `modifie_depuis`) ;
--   3. `integration_b_suppression` : journal des suppressions (B ne perd jamais un objet
--      sans le savoir) ;
--   4. `maquette.version` : incrémentée à chaque modification de la maquette, de ses UE ou de
--      ses matières (B gèle la version utilisée par une affectation) ;
--   5. `appartenance_groupe` : historique daté des groupes de chaque étudiant, tenu par
--      déclencheur sur `etudiant.groupe_id` (les écrans de A ne changent pas) ;
--   6. `integration_b_evenement` : réception idempotente des événements envoyés par B ;
--   7. `integration_b_jeton_vu` : jetons machine déjà utilisés (anti-rejeu).
--
--  Idempotente : peut être rejouée sans effet.
-- ============================================================================

BEGIN;

-- --------------------------------------------------------------------------
-- Fonctions communes
-- --------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION integration_b_marquer_modification() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.modifie_le := now();
  RETURN NEW;
END;
$$;

CREATE TABLE IF NOT EXISTS integration_b_suppression (
  id          bigserial PRIMARY KEY,
  ressource   varchar(40)  NOT NULL,
  uuid_public uuid         NOT NULL,
  supprime_le timestamptz  NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS integration_b_suppression_date_idx
  ON integration_b_suppression (supprime_le, id);

-- Argument du déclencheur : nom de la ressource du contrat (campus, filiere…).
CREATE OR REPLACE FUNCTION integration_b_journaliser_suppression() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO integration_b_suppression (ressource, uuid_public) VALUES (TG_ARGV[0], OLD.uuid_public);
  RETURN OLD;
END;
$$;

-- --------------------------------------------------------------------------
-- 1, 2, 3. Identifiant public, date de modification et journal des suppressions
-- --------------------------------------------------------------------------

DO $$
DECLARE
  -- table de A → ressource du contrat
  cible record;
BEGIN
  FOR cible IN
    SELECT * FROM (VALUES
      ('site', 'campus'),
      ('anneeacademique', 'annee_academique'),
      ('anneeacademique_site', 'annee_academique'),
      ('semestre', 'semestre'),
      ('ecole', 'ecole'),
      ('departement', 'departement'),
      ('filiere', 'filiere'),
      ('niveau', 'niveau'),
      ('classe', 'classe'),
      ('groupe', 'groupe'),
      ('etudiant', 'etudiant'),
      ('maquette', 'maquette'),
      ('ue', 'maquette'),
      ('matiere', 'maquette')
    ) AS t(nom_table, ressource)
  LOOP
    EXECUTE format(
      'ALTER TABLE %I ADD COLUMN IF NOT EXISTS uuid_public uuid NOT NULL DEFAULT gen_random_uuid()',
      cible.nom_table);
    EXECUTE format(
      'CREATE UNIQUE INDEX IF NOT EXISTS %I ON %I (uuid_public)',
      cible.nom_table || '_uuid_public_key', cible.nom_table);
    EXECUTE format(
      'ALTER TABLE %I ADD COLUMN IF NOT EXISTS modifie_le timestamptz NOT NULL DEFAULT now()',
      cible.nom_table);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I ON %I (modifie_le, id)',
      cible.nom_table || '_modifie_le_idx', cible.nom_table);
    EXECUTE format('DROP TRIGGER IF EXISTS integration_b_modification ON %I', cible.nom_table);
    EXECUTE format(
      'CREATE TRIGGER integration_b_modification BEFORE UPDATE ON %I '
      'FOR EACH ROW EXECUTE FUNCTION integration_b_marquer_modification()', cible.nom_table);
    -- Les UE et les matières ne sont pas des ressources à part : leur suppression modifie la
    -- maquette (déclencheurs plus bas), elle n'est pas journalisée comme une suppression.
    IF cible.nom_table NOT IN ('ue', 'matiere', 'anneeacademique_site') THEN
      EXECUTE format('DROP TRIGGER IF EXISTS integration_b_suppression ON %I', cible.nom_table);
      EXECUTE format(
        'CREATE TRIGGER integration_b_suppression AFTER DELETE ON %I '
        'FOR EACH ROW EXECUTE FUNCTION integration_b_journaliser_suppression(%L)',
        cible.nom_table, cible.ressource);
    END IF;
  END LOOP;
END;
$$;

-- --------------------------------------------------------------------------
-- 4. Version de maquette
-- --------------------------------------------------------------------------

ALTER TABLE maquette ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1;

-- Modification de la maquette elle-même (hors version et date) : nouvelle version.
CREATE OR REPLACE FUNCTION integration_b_version_maquette() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.filiere_id, NEW.niveau_id, NEW.anneeacademique_id, NEW.parcour)
     IS DISTINCT FROM (OLD.filiere_id, OLD.niveau_id, OLD.anneeacademique_id, OLD.parcour) THEN
    NEW.version := OLD.version + 1;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS integration_b_version ON maquette;
CREATE TRIGGER integration_b_version BEFORE UPDATE ON maquette
  FOR EACH ROW EXECUTE FUNCTION integration_b_version_maquette();

-- Ajout, modification ou retrait d'une UE : nouvelle version de sa (ses) maquette(s).
CREATE OR REPLACE FUNCTION integration_b_version_par_ue() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  UPDATE maquette SET version = version + 1, modifie_le = now()
   WHERE id IN (
     SELECT x FROM (VALUES
       (CASE WHEN TG_OP <> 'INSERT' THEN OLD.maquette_id END),
       (CASE WHEN TG_OP <> 'DELETE' THEN NEW.maquette_id END)) v(x)
     WHERE x IS NOT NULL);
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS integration_b_version_maquette ON ue;
CREATE TRIGGER integration_b_version_maquette AFTER INSERT OR UPDATE OR DELETE ON ue
  FOR EACH ROW EXECUTE FUNCTION integration_b_version_par_ue();

-- Ajout, modification ou retrait d'une matière : nouvelle version de la maquette de son UE.
CREATE OR REPLACE FUNCTION integration_b_version_par_matiere() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  UPDATE maquette SET version = version + 1, modifie_le = now()
   WHERE id IN (
     SELECT u.maquette_id FROM ue u
      WHERE u.id IN (
        SELECT x FROM (VALUES
          (CASE WHEN TG_OP <> 'INSERT' THEN OLD.ue_id END),
          (CASE WHEN TG_OP <> 'DELETE' THEN NEW.ue_id END)) v(x)
        WHERE x IS NOT NULL));
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS integration_b_version_maquette ON matiere;
CREATE TRIGGER integration_b_version_maquette AFTER INSERT OR UPDATE OR DELETE ON matiere
  FOR EACH ROW EXECUTE FUNCTION integration_b_version_par_matiere();

-- --------------------------------------------------------------------------
-- 5. Historique daté des groupes de chaque étudiant
-- --------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS appartenance_groupe (
  id          bigserial    PRIMARY KEY,
  uuid_public uuid         NOT NULL DEFAULT gen_random_uuid() UNIQUE,
  etudiant_id integer      NOT NULL,
  groupe_id   integer      NOT NULL,
  date_debut  date         NOT NULL,
  date_fin    date,
  modifie_le  timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT appartenance_groupe_dates CHECK (date_fin IS NULL OR date_fin >= date_debut)
);
CREATE INDEX IF NOT EXISTS appartenance_groupe_etudiant_idx ON appartenance_groupe (etudiant_id);
CREATE INDEX IF NOT EXISTS appartenance_groupe_modifie_le_idx ON appartenance_groupe (modifie_le, id);
-- Une seule appartenance ouverte par étudiant.
CREATE UNIQUE INDEX IF NOT EXISTS appartenance_groupe_une_ouverte
  ON appartenance_groupe (etudiant_id) WHERE date_fin IS NULL;

DROP TRIGGER IF EXISTS integration_b_modification ON appartenance_groupe;
CREATE TRIGGER integration_b_modification BEFORE UPDATE ON appartenance_groupe
  FOR EACH ROW EXECUTE FUNCTION integration_b_marquer_modification();

-- Changement de groupe dans les écrans de A (etudiant.groupe_id) : la ligne ouverte est close
-- la veille et une nouvelle s'ouvre aujourd'hui. Correction le jour même : la ligne du jour
-- est corrigée (pas de période d'un jour fictive).
CREATE OR REPLACE FUNCTION integration_b_historiser_groupe() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  ouverte appartenance_groupe%ROWTYPE;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.groupe_id IS NOT DISTINCT FROM OLD.groupe_id THEN
    RETURN NULL;
  END IF;
  SELECT * INTO ouverte FROM appartenance_groupe
   WHERE etudiant_id = NEW.id AND date_fin IS NULL FOR UPDATE;
  IF FOUND AND ouverte.date_debut = current_date THEN
    IF NEW.groupe_id IS NULL THEN
      DELETE FROM appartenance_groupe WHERE id = ouverte.id;
    ELSE
      UPDATE appartenance_groupe SET groupe_id = NEW.groupe_id WHERE id = ouverte.id;
    END IF;
    RETURN NULL;
  END IF;
  IF FOUND THEN
    UPDATE appartenance_groupe SET date_fin = current_date - 1 WHERE id = ouverte.id;
  END IF;
  IF NEW.groupe_id IS NOT NULL THEN
    INSERT INTO appartenance_groupe (etudiant_id, groupe_id, date_debut)
    VALUES (NEW.id, NEW.groupe_id, current_date);
  END IF;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS integration_b_historique_groupe ON etudiant;
CREATE TRIGGER integration_b_historique_groupe AFTER INSERT OR UPDATE OF groupe_id ON etudiant
  FOR EACH ROW EXECUTE FUNCTION integration_b_historiser_groupe();

-- Reprise de l'existant : le groupe actuel de chaque étudiant, depuis sa date d'inscription
-- (à défaut aujourd'hui). Les groupes inexistants (références orphelines) sont ignorés.
INSERT INTO appartenance_groupe (etudiant_id, groupe_id, date_debut)
SELECT e.id, e.groupe_id, COALESCE(e.date_inscription, current_date)
  FROM etudiant e
  JOIN groupe g ON g.id = e.groupe_id
 WHERE NOT EXISTS (SELECT 1 FROM appartenance_groupe a WHERE a.etudiant_id = e.id);

-- --------------------------------------------------------------------------
-- 6. Réception des événements de B (idempotente)
-- --------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS integration_b_evenement (
  id               bigserial    PRIMARY KEY,
  id_reception     uuid         NOT NULL DEFAULT gen_random_uuid() UNIQUE,
  cle_idempotence  varchar(200) NOT NULL UNIQUE,
  type             varchar(40)  NOT NULL,
  empreinte        char(64)     NOT NULL,
  corps            jsonb        NOT NULL,
  statut           varchar(30)  NOT NULL DEFAULT 'recu',
  rejets           jsonb        NOT NULL DEFAULT '[]'::jsonb,
  recu_le          timestamptz  NOT NULL DEFAULT now(),
  traite_le        timestamptz,
  CONSTRAINT integration_b_evenement_statut CHECK
    (statut IN ('recu', 'integre', 'rejete', 'rejete_partiellement'))
);
CREATE INDEX IF NOT EXISTS integration_b_evenement_a_traiter
  ON integration_b_evenement (recu_le) WHERE statut = 'recu';

-- --------------------------------------------------------------------------
-- 7. Anti-rejeu des jetons machine
-- --------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS integration_b_jeton_vu (
  jti       varchar(100) PRIMARY KEY,
  expire_le timestamptz  NOT NULL
);

COMMIT;

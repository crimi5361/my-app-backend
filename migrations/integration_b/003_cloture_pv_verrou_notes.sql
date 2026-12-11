-- ============================================================================
--  MyIIPEA (A) — migration 003 : clôture des PV et verrouillage des notes utilisées
--
--  Additive : trois tables nouvelles et des déclencheurs ; aucune donnée existante n'est
--  modifiée, aucune colonne n'est ajoutée à une table historique. Prérequis : migration 002.
--
--  - pv_cloture            : un PV clôturé (groupe, semestre ou année), son auteur, son motif,
--                            l'instantané exact des résultats et leur empreinte SHA-256 ;
--  - pv_cloture_note       : chaque note UTILISÉE par ce PV (source A = note.id, source B =
--                            integration_b_note.id) ;
--  - pv_cloture_perimetre  : chaque (étudiant, matière, année) couvert par une note du PV.
--
--  Verrou (posé une fois, jamais levé — tables en ajout seul) :
--  - `note` (A) : une note utilisée ne se modifie plus (valeurs, étudiant, enseignement…) ni ne
--    se supprime ; aucune NOUVELLE note n'est acceptée sur un (étudiant, matière, année) clôturé
--    (sinon une ré-importation, qui crée un nouvel enseignement, contournerait le verrou) ;
--  - `integration_b_note` (B) : verrouillee_le est posé (déclencheur de la migration 002 : jamais
--    levé) et toute nouvelle note de B sur un périmètre clôturé est refusée (NOTE_VERROUILLEE) ;
--  - sérialisation : la clôture prend un verrou consultatif exclusif, chaque écriture de note
--    (A ou B) le même verrou en mode partagé — aucune note ne s'écrit pendant une clôture.
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS pv_cloture (
  id                  bigserial     PRIMARY KEY,
  groupe_id           integer       NOT NULL REFERENCES groupe (id),
  semestre_id         integer       CHECK (semestre_id IN (1, 2)), -- NULL = PV annuel
  cloture_le          timestamptz   NOT NULL DEFAULT now(),
  cloture_par_id      integer       NOT NULL,                     -- utilisateur.id (JWT)
  cloture_par_role    varchar(60)   NOT NULL,
  motif               text          NOT NULL CHECK (btrim(motif) <> ''),
  nb_etudiants        integer       NOT NULL,
  nb_notes_a          integer       NOT NULL,
  nb_notes_b          integer       NOT NULL,
  resultat            json          NOT NULL,   -- texte exact : sha256(resultat::text) = empreinte
  empreinte           char(64)      NOT NULL
);
-- Un seul PV clôturé par groupe et par périmètre (S1, S2 ou annuel).
CREATE UNIQUE INDEX IF NOT EXISTS pv_cloture_unique
  ON pv_cloture (groupe_id, COALESCE(semestre_id, 0));

CREATE TABLE IF NOT EXISTS pv_cloture_note (
  source         char(1)   NOT NULL CHECK (source IN ('A', 'B')),
  note_id        bigint    NOT NULL,
  pv_cloture_id  bigint    NOT NULL REFERENCES pv_cloture (id),
  PRIMARY KEY (source, note_id)
);

CREATE TABLE IF NOT EXISTS pv_cloture_perimetre (
  etudiant_id         integer  NOT NULL,
  matiere_id          integer  NOT NULL,
  anneeacademique_id  integer  NOT NULL,
  pv_cloture_id       bigint   NOT NULL REFERENCES pv_cloture (id),
  PRIMARY KEY (etudiant_id, matiere_id, anneeacademique_id)
);

-- Création idempotente d'un déclencheur (aucune suppression) : rien n'est fait s'il existe déjà.
CREATE OR REPLACE FUNCTION pv_cloture_creer_declencheur(p_nom text, p_table text, p_definition text)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = p_nom AND tgrelid = p_table::regclass) THEN
    EXECUTE format('CREATE TRIGGER %I %s', p_nom, p_definition);
  END IF;
END;
$$;

-- Tables de clôture : ajout seul.
CREATE OR REPLACE FUNCTION pv_cloture_ajout_seul() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'PV_CLOTURE : % refusé sur %, une clôture ne se modifie ni ne s''efface.', TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'P0001';
END;
$$;
SELECT pv_cloture_creer_declencheur('pv_cloture_ajout_seul', 'pv_cloture', 'BEFORE UPDATE OR DELETE ON pv_cloture FOR EACH ROW EXECUTE FUNCTION pv_cloture_ajout_seul()');
SELECT pv_cloture_creer_declencheur('pv_cloture_ajout_seul', 'pv_cloture_note', 'BEFORE UPDATE OR DELETE ON pv_cloture_note FOR EACH ROW EXECUTE FUNCTION pv_cloture_ajout_seul()');
SELECT pv_cloture_creer_declencheur('pv_cloture_ajout_seul', 'pv_cloture_perimetre', 'BEFORE UPDATE OR DELETE ON pv_cloture_perimetre FOR EACH ROW EXECUTE FUNCTION pv_cloture_ajout_seul()');
-- TRUNCATE ne déclenche pas les déclencheurs de ligne : refusé par un déclencheur d'instruction.
SELECT pv_cloture_creer_declencheur('pv_cloture_sans_truncate', 'pv_cloture', 'BEFORE TRUNCATE ON pv_cloture FOR EACH STATEMENT EXECUTE FUNCTION pv_cloture_ajout_seul()');
SELECT pv_cloture_creer_declencheur('pv_cloture_sans_truncate', 'pv_cloture_note', 'BEFORE TRUNCATE ON pv_cloture_note FOR EACH STATEMENT EXECUTE FUNCTION pv_cloture_ajout_seul()');
SELECT pv_cloture_creer_declencheur('pv_cloture_sans_truncate', 'pv_cloture_perimetre', 'BEFORE TRUNCATE ON pv_cloture_perimetre FOR EACH STATEMENT EXECUTE FUNCTION pv_cloture_ajout_seul()');

-- Clé du verrou consultatif partagé entre la clôture (exclusif) et les écritures de notes (partagé).
CREATE OR REPLACE FUNCTION pv_cloture_cle_verrou() RETURNS bigint
LANGUAGE sql IMMUTABLE AS $$ SELECT 4823150917::bigint $$;

-- Notes historiques de A.
CREATE OR REPLACE FUNCTION note_verrou_pv() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_matiere integer;
  v_annee   integer;
BEGIN
  PERFORM pg_advisory_xact_lock_shared(pv_cloture_cle_verrou());
  IF TG_OP IN ('UPDATE', 'DELETE')
     AND EXISTS (SELECT 1 FROM pv_cloture_note WHERE source = 'A' AND note_id = OLD.id) THEN
    IF TG_OP = 'DELETE' OR
       (NEW.note1, NEW.note2, NEW.partiel, NEW.moyenne, NEW.coefficient, NEW.etudiant_id,
        NEW.enseignement_id, NEW.session_id, NEW.semestre_id)
       IS DISTINCT FROM
       (OLD.note1, OLD.note2, OLD.partiel, OLD.moyenne, OLD.coefficient, OLD.etudiant_id,
        OLD.enseignement_id, OLD.session_id, OLD.semestre_id) THEN
      RAISE EXCEPTION 'NOTE_VERROUILLEE : la note % est utilisée par un PV clôturé ; toute correction passe par la procédure officielle.', OLD.id
        USING ERRCODE = 'P0001';
    END IF;
  END IF;
  IF TG_OP = 'INSERT' OR (TG_OP = 'UPDATE' AND
     (NEW.etudiant_id, NEW.enseignement_id, NEW.session_id) IS DISTINCT FROM
     (OLD.etudiant_id, OLD.enseignement_id, OLD.session_id)) THEN
    SELECT matiere_id INTO v_matiere FROM enseignement WHERE id = NEW.enseignement_id;
    SELECT COALESCE((SELECT annee_academique_id FROM session WHERE id = NEW.session_id),
                    (SELECT annee_academique_id FROM etudiant WHERE id = NEW.etudiant_id))
      INTO v_annee;
    IF v_matiere IS NOT NULL AND v_annee IS NOT NULL AND EXISTS (
         SELECT 1 FROM pv_cloture_perimetre
          WHERE etudiant_id = NEW.etudiant_id AND matiere_id = v_matiere AND anneeacademique_id = v_annee) THEN
      RAISE EXCEPTION 'NOTE_VERROUILLEE : étudiant %, matière % : PV clôturé pour cette année ; nouvelle note refusée.', NEW.etudiant_id, v_matiere
        USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;
SELECT pv_cloture_creer_declencheur('note_verrou_pv', 'note', 'BEFORE INSERT OR UPDATE OR DELETE ON note FOR EACH ROW EXECUTE FUNCTION note_verrou_pv()');
SELECT pv_cloture_creer_declencheur('note_verrou_pv_truncate', 'note', 'BEFORE TRUNCATE ON note FOR EACH STATEMENT EXECUTE FUNCTION pv_cloture_ajout_seul()');

-- Notes reçues de B : aucune nouvelle note officielle sur un périmètre clôturé.
CREATE OR REPLACE FUNCTION integration_b_note_verrou_pv() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock_shared(pv_cloture_cle_verrou());
  IF NEW.officielle AND (TG_OP = 'INSERT' OR NOT OLD.officielle) AND EXISTS (
       SELECT 1 FROM integration_b_lot_notes l
         JOIN pv_cloture_perimetre p ON p.etudiant_id = NEW.etudiant_id
          AND p.matiere_id = l.matiere_id AND p.anneeacademique_id = l.anneeacademique_id
        WHERE l.id = NEW.lot_id) THEN
    RAISE EXCEPTION 'NOTE_VERROUILLEE : étudiant % : PV clôturé sur cette matière et cette année.', NEW.etudiant_id
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
SELECT pv_cloture_creer_declencheur('integration_b_note_verrou_pv', 'integration_b_note', 'BEFORE INSERT OR UPDATE ON integration_b_note FOR EACH ROW EXECUTE FUNCTION integration_b_note_verrou_pv()');

COMMIT;

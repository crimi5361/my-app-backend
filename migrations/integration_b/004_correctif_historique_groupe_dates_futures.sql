-- ============================================================================
--  MyIIPEA (A) — migration 004 (correctif de 001, préparé pendant la validation de livraison)
--
--  Défaut corrigé : la reprise de 001 date l'appartenance au groupe de date_inscription. Si
--  cette date est dans le FUTUR (saisie anticipée, constaté dans le dump de production :
--  2026-12-19), un changement de groupe avant cette date clôt la ligne à « hier », ce qui viole
--  la contrainte appartenance_groupe_dates (date_fin >= date_debut) : la mise à jour de
--  etudiant.groupe_id dans les écrans de A échoue alors.
--
--  Correction : une appartenance ouverte qui commence aujourd'hui OU PLUS TARD est corrigée sur
--  place (comme une correction le jour même), au lieu d'être close la veille.
--  Seule la fonction est remplacée (CREATE OR REPLACE, même nom et même signature : le
--  déclencheur integration_b_historique_groupe de 001 l'utilise aussitôt). Aucune donnée touchée.
--  Prérequis : 001. Idempotente. Annulation : rejouer la définition de 001 (non nécessaire).
-- ============================================================================
BEGIN;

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
  IF FOUND AND ouverte.date_debut >= current_date THEN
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

COMMIT;

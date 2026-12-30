-- Migration 047 : sessions de jury et registre des documents délivrés (attestations)
--
-- CONSTAT   : le module « Attestations en masse » (routes/attestation.routes.js) produit des
--             attestations de réussite et d'authenticité sans aucune trace : ni session de jury
--             en base (l'intitulé venait d'une variable d'environnement), ni registre de ce qui a
--             été délivré, à qui, par qui, quand. docs/PLAN_EVOLUTION_DOCUMENTS_MYIIPEA.md §3.2
--             décrit un registre `document_delivre` qui n'a jamais été créé.
--
-- EFFET     : 1. session_jury : session de jury par année et par SITE, école facultative
--                (NULL = toutes les écoles du site) ; statut BROUILLON → OUVERTE → CLOTUREE ;
--             2. session_jury_evenement : journal append-only des opérations sur une session ;
--             3. type_document_delivre : référentiel des documents délivrés (plan §3.2), amorcé
--                avec les deux attestations, qui exigent une session de jury ;
--             4. lot_generation : une ligne par génération en masse ;
--             5. document_delivre : le registre (plan §3.2), avec en plus la session de jury,
--                l'école / filière / niveau historiques, et version + remplace_document_id pour
--                les rectifications à venir ;
--             6. document_delivre_evenement : journal append-only (émission, réimpression ; puis
--                annulation / remplacement dans une phase ultérieure).
--
-- INTÉGRITÉ GARANTIE PAR LA BASE (déclencheurs), pas seulement par l'application :
--             - une session CLOTUREE est IMMUABLE (aucune mise à jour, aucune suppression) ;
--             - transitions de statut : BROUILLON → OUVERTE → CLOTUREE uniquement ;
--             - une session OUVERTE ne change plus d'année, de site ni d'école ; dès qu'un document
--               lui est rattaché, ni son intitulé ni sa date ne changent plus ;
--             - un document délivré n'est jamais supprimé ; seuls son statut et les champs
--               d'annulation peuvent évoluer (delivre → annule | remplace) ;
--             - un document d'un type qui exige une session n'est inséré que dans une session
--               OUVERTE de la même année et du même site, compatible avec son école ;
--             - au plus UN document « delivre » par (étudiant, type d'attestation, année) ;
--             - une réimpression n'est journalisée que dans une session encore OUVERTE ;
--             - les deux journaux sont en ajout seul.
--
-- PRÉREQUIS : tables anneeacademique, site, ecole, utilisateur, etudiant, filiere, niveau.
-- ORDRE     : après 046 (sql_2). Indépendante de 046. À appliquer AVANT de déployer le backend
--             qui lit ces tables (services/sessionJury.service.js, registreAttestations.service.js).
-- IDEMPOTENCE : rejouée, elle ne modifie rien (IF NOT EXISTS, CREATE OR REPLACE, ON CONFLICT).
-- DONNÉES   : strictement additive — aucune table existante modifiée, aucune ligne existante touchée.
-- TRANSACTION : tout ou rien.
--
-- ANNULATION : 047_sessions_jury_registre_attestations_annulation.sql — refuse de s'exécuter si
--             une session ou un document existe (exporter le registre avant, voir plan §8).

BEGIN;

-- ─── 1. Sessions de jury ─────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS session_jury (
  id                   serial       PRIMARY KEY,
  intitule             varchar(150) NOT NULL,
  annee_academique_id  integer      NOT NULL REFERENCES anneeacademique(id),
  site_id              integer      NOT NULL REFERENCES site(id),
  ecole_id             integer      REFERENCES ecole(id),          -- NULL = toutes les écoles du site
  date_session         date,
  observations         text,
  statut               varchar(20)  NOT NULL DEFAULT 'BROUILLON',
  cree_par             integer      NOT NULL REFERENCES utilisateur(id),
  cree_le              timestamptz  NOT NULL DEFAULT now(),
  modifie_par          integer      REFERENCES utilisateur(id),
  modifie_le           timestamptz,
  ouverte_par          integer      REFERENCES utilisateur(id),
  ouverte_le           timestamptz,
  cloturee_par         integer      REFERENCES utilisateur(id),
  cloturee_le          timestamptz,
  CONSTRAINT session_jury_statut_valide     CHECK (statut IN ('BROUILLON', 'OUVERTE', 'CLOTUREE')),
  CONSTRAINT session_jury_intitule_non_vide CHECK (btrim(intitule) <> ''),
  CONSTRAINT session_jury_ouverture_coherente CHECK ((statut = 'BROUILLON') = (ouverte_le IS NULL)),
  CONSTRAINT session_jury_cloture_coherente   CHECK ((statut = 'CLOTUREE') = (cloturee_le IS NOT NULL))
);
-- Deux sessions de même intitulé pour la même année, le même site et la même école : non.
CREATE UNIQUE INDEX IF NOT EXISTS uq_session_jury_intitule
  ON session_jury (annee_academique_id, site_id, COALESCE(ecole_id, 0), lower(btrim(intitule)));
CREATE INDEX IF NOT EXISTS idx_session_jury_site_annee ON session_jury (site_id, annee_academique_id, statut);

CREATE TABLE IF NOT EXISTS session_jury_evenement (
  id                 bigserial    PRIMARY KEY,
  session_jury_id    integer      NOT NULL REFERENCES session_jury(id),
  type_evenement     varchar(20)  NOT NULL,
  anciennes_valeurs  jsonb,
  nouvelles_valeurs  jsonb,
  motif              text,
  utilisateur_id     integer      NOT NULL REFERENCES utilisateur(id),
  cree_le            timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT session_jury_evenement_type_valide
    CHECK (type_evenement IN ('CREATION', 'MODIFICATION', 'OUVERTURE', 'CLOTURE', 'RECTIFICATION'))
);
CREATE INDEX IF NOT EXISTS idx_session_jury_evenement_session ON session_jury_evenement (session_jury_id, cree_le);

-- ─── 2. Registre des documents délivrés (plan §3.2) ──────────────────────────
CREATE TABLE IF NOT EXISTS type_document_delivre (
  code                varchar(40)  PRIMARY KEY,
  libelle             varchar(150) NOT NULL,
  prefixe_numero      varchar(10)  NOT NULL,
  gabarit             varchar(80)  NOT NULL,
  exige_resultats     boolean      NOT NULL DEFAULT false,
  exige_soldee        boolean      NOT NULL DEFAULT false,
  exige_session_jury  boolean      NOT NULL DEFAULT false,
  actif               boolean      NOT NULL DEFAULT true
);
INSERT INTO type_document_delivre (code, libelle, prefixe_numero, gabarit, exige_resultats, exige_session_jury)
VALUES ('ATTESTATION_REUSSITE',     'Attestation de réussite',      'AR', 'attestation_reussite',     true, true),
       ('ATTESTATION_AUTHENTICITE', 'Attestation d''authenticité',  'AU', 'attestation_authenticite', true, true)
ON CONFLICT (code) DO NOTHING;

CREATE TABLE IF NOT EXISTS lot_generation (
  id                   bigserial    PRIMARY KEY,
  type_code            varchar(40)  NOT NULL REFERENCES type_document_delivre(code),
  session_jury_id      integer      REFERENCES session_jury(id),
  annee_academique_id  integer      NOT NULL REFERENCES anneeacademique(id),
  filiere_id           integer      REFERENCES filiere(id),
  niveau_id            integer      REFERENCES niveau(id),
  demande_par          integer      NOT NULL REFERENCES utilisateur(id),
  demande_le           timestamptz  NOT NULL DEFAULT now(),
  total                integer      NOT NULL,
  nouveaux             integer      NOT NULL,
  reimpressions        integer      NOT NULL,
  CONSTRAINT lot_generation_total_coherent CHECK (total = nouveaux + reimpressions AND total > 0)
);
CREATE INDEX IF NOT EXISTS idx_lot_generation_session ON lot_generation (session_jury_id);

CREATE TABLE IF NOT EXISTS document_delivre (
  id                    bigserial    PRIMARY KEY,
  numero_document       varchar(60)  NOT NULL UNIQUE,
  jeton_verification    varchar(64)  NOT NULL UNIQUE,     -- pour le QR à venir (plan §3.1), non imprimé
  type_code             varchar(40)  NOT NULL REFERENCES type_document_delivre(code),
  etudiant_id           integer      NOT NULL REFERENCES etudiant(id),
  annee_academique_id   integer      NOT NULL REFERENCES anneeacademique(id),
  site_id               integer      NOT NULL REFERENCES site(id),      -- site HISTORIQUE de l'année
  ecole_id              integer      REFERENCES ecole(id),              -- école HISTORIQUE de l'année
  filiere_id            integer      REFERENCES filiere(id),
  niveau_id             integer      REFERENCES niveau(id),
  session_jury_id       integer      REFERENCES session_jury(id),
  lot_id                bigint       REFERENCES lot_generation(id),
  version               smallint     NOT NULL DEFAULT 1,
  remplace_document_id  bigint       REFERENCES document_delivre(id),
  -- Instantané figé à l'émission : c'est lui qui rend une réimpression identique à l'original
  -- même si l'état civil, les notes ou la configuration changent ensuite (plan §3.2).
  contenu_instantane    jsonb        NOT NULL,
  empreinte             char(64)     NOT NULL,              -- SHA-256 de contenu_instantane
  signataire            varchar(150),
  statut                varchar(20)  NOT NULL DEFAULT 'delivre',
  emis_le               timestamptz  NOT NULL DEFAULT now(),
  emis_par              integer      NOT NULL REFERENCES utilisateur(id),
  motif_annulation      text,
  annule_le             timestamptz,
  annule_par            integer      REFERENCES utilisateur(id),
  CONSTRAINT document_delivre_statut_valide       CHECK (statut IN ('delivre', 'annule', 'remplace')),
  CONSTRAINT document_delivre_annulation_coherente CHECK ((statut = 'annule') = (annule_le IS NOT NULL)),
  CONSTRAINT document_delivre_version_coherente   CHECK (version >= 1 AND (version = 1) = (remplace_document_id IS NULL))
);
CREATE INDEX IF NOT EXISTS idx_document_delivre_etudiant ON document_delivre (etudiant_id, emis_le DESC);
CREATE INDEX IF NOT EXISTS idx_document_delivre_type     ON document_delivre (type_code, annee_academique_id);
CREATE INDEX IF NOT EXISTS idx_document_delivre_session  ON document_delivre (session_jury_id);
CREATE INDEX IF NOT EXISTS idx_document_delivre_lot      ON document_delivre (lot_id);
CREATE INDEX IF NOT EXISTS idx_document_delivre_perimetre ON document_delivre (site_id, ecole_id, annee_academique_id);
-- « Il n'est délivré qu'une seule attestation » (mention imprimée sur les modèles).
CREATE UNIQUE INDEX IF NOT EXISTS uq_document_delivre_attestation_active
  ON document_delivre (etudiant_id, type_code, annee_academique_id)
  WHERE statut = 'delivre' AND type_code IN ('ATTESTATION_REUSSITE', 'ATTESTATION_AUTHENTICITE');

CREATE TABLE IF NOT EXISTS document_delivre_evenement (
  id               bigserial    PRIMARY KEY,
  document_id      bigint       NOT NULL REFERENCES document_delivre(id),
  type_evenement   varchar(20)  NOT NULL,
  lot_id           bigint       REFERENCES lot_generation(id),
  utilisateur_id   integer      NOT NULL REFERENCES utilisateur(id),
  motif            text,
  cree_le          timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT document_delivre_evenement_type_valide
    CHECK (type_evenement IN ('EMISSION', 'REIMPRESSION', 'ANNULATION', 'REMPLACEMENT'))
);
CREATE INDEX IF NOT EXISTS idx_document_delivre_evenement_document ON document_delivre_evenement (document_id, cree_le);

-- ─── 3. Gardes d'intégrité ───────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION session_jury_garde() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'SESSION_JURY_IMMUABLE: suppression d''une session de jury interdite (session %)', OLD.id;
  END IF;
  IF OLD.statut = 'CLOTUREE' THEN
    RAISE EXCEPTION 'SESSION_JURY_IMMUABLE: la session % est clôturée et ne peut plus être modifiée', OLD.id;
  END IF;
  IF NEW.statut <> OLD.statut
     AND NOT ((OLD.statut = 'BROUILLON' AND NEW.statut = 'OUVERTE')
           OR (OLD.statut = 'OUVERTE'   AND NEW.statut = 'CLOTUREE')) THEN
    RAISE EXCEPTION 'SESSION_JURY_TRANSITION: passage de % à % interdit (session %)', OLD.statut, NEW.statut, OLD.id;
  END IF;
  IF NEW.id <> OLD.id OR NEW.site_id <> OLD.site_id
     OR NEW.cree_par <> OLD.cree_par OR NEW.cree_le <> OLD.cree_le THEN
    RAISE EXCEPTION 'SESSION_JURY_IMMUABLE: identité, site ou création non modifiables (session %)', OLD.id;
  END IF;
  IF OLD.statut = 'OUVERTE'
     AND (NEW.annee_academique_id <> OLD.annee_academique_id OR NEW.ecole_id IS DISTINCT FROM OLD.ecole_id) THEN
    RAISE EXCEPTION 'SESSION_JURY_IMMUABLE: année et école figées depuis l''ouverture (session %)', OLD.id;
  END IF;
  IF (NEW.intitule <> OLD.intitule OR NEW.date_session IS DISTINCT FROM OLD.date_session)
     AND EXISTS (SELECT 1 FROM document_delivre d WHERE d.session_jury_id = OLD.id) THEN
    RAISE EXCEPTION 'SESSION_JURY_IMMUABLE: intitulé et date figés, des documents sont rattachés (session %)', OLD.id;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_session_jury_garde ON session_jury;
CREATE TRIGGER trg_session_jury_garde BEFORE UPDATE OR DELETE ON session_jury
  FOR EACH ROW EXECUTE FUNCTION session_jury_garde();

CREATE OR REPLACE FUNCTION journal_ajout_seul() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'JOURNAL_AJOUT_SEUL: % interdit sur %', TG_OP, TG_TABLE_NAME;
END $$;
DROP TRIGGER IF EXISTS trg_session_jury_evenement_ajout_seul ON session_jury_evenement;
CREATE TRIGGER trg_session_jury_evenement_ajout_seul BEFORE UPDATE OR DELETE ON session_jury_evenement
  FOR EACH ROW EXECUTE FUNCTION journal_ajout_seul();
DROP TRIGGER IF EXISTS trg_document_delivre_evenement_ajout_seul ON document_delivre_evenement;
CREATE TRIGGER trg_document_delivre_evenement_ajout_seul BEFORE UPDATE OR DELETE ON document_delivre_evenement
  FOR EACH ROW EXECUTE FUNCTION journal_ajout_seul();
DROP TRIGGER IF EXISTS trg_lot_generation_ajout_seul ON lot_generation;
CREATE TRIGGER trg_lot_generation_ajout_seul BEFORE UPDATE OR DELETE ON lot_generation
  FOR EACH ROW EXECUTE FUNCTION journal_ajout_seul();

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

  -- UPDATE : seuls le statut et les champs d'annulation évoluent, dans un seul sens.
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
DROP TRIGGER IF EXISTS trg_document_delivre_garde ON document_delivre;
CREATE TRIGGER trg_document_delivre_garde BEFORE INSERT OR UPDATE OR DELETE ON document_delivre
  FOR EACH ROW EXECUTE FUNCTION document_delivre_garde();

-- Une réimpression n'est possible que tant que la session du document est OUVERTE.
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
DROP TRIGGER IF EXISTS trg_document_delivre_evenement_garde ON document_delivre_evenement;
CREATE TRIGGER trg_document_delivre_evenement_garde BEFORE INSERT ON document_delivre_evenement
  FOR EACH ROW EXECUTE FUNCTION document_delivre_evenement_garde();

COMMIT;

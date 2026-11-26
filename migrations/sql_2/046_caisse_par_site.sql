-- Migration 046 : une caisse PRINCIPALE par site physique (COCODY, ABOBO, YAMOUSSOUKRO, …)
--
-- CONSTAT   : caisse.controller.js::ouvrirSession rattache toute session de caisse à LA caisse du
--             site de l'agent. La table `caisse` ne contenait que LEGACY-COCODY (site 1) : sur les
--             autres sites, l'ouverture répondait 404 « Aucune caisse configurée pour votre site ».
--             Le schéma admet plusieurs caisses par site (supervision : liste des caisses d'un
--             site) mais rien ne désignait celle à utiliser : le code prenait la première ligne.
--
-- EFFET     : 1. ajoute caisse.principale (BOOLEAN NOT NULL DEFAULT false) ;
--             2. ARRÊTE la migration si un site compte plusieurs caisses sans en désigner une
--                seule comme principale — aucun choix arbitraire n'est fait (voir RÉSOLUTION) ;
--             3. désigne comme principale la caisse UNIQUE d'un site (id, code, libellé, statut,
--                sessions, paiements, dépenses : rien d'autre ne change — LEGACY-COCODY reste
--                LEGACY-COCODY) ;
--             4. crée une caisse principale pour chaque site qui n'en a aucune
--                (« CAISSE-<SITE> », statut et mode_reouverture par défaut de la table) ;
--             5. garantit l'unicité : un seul index unique partiel (site_id) WHERE principale —
--                les caisses secondaires restent possibles, deux principales sur un site non ;
--             6. vérifie que chaque site possède exactement une caisse principale.
--
-- PÉRIMÈTRE : `site` = campus physiques. La table n'a aucune colonne d'état : TOUS ses sites sont
--             traités. Les écoles / départements académiques ne sont pas concernés.
-- PRÉREQUIS : tables `site` et `caisse` (code VARCHAR(20) UNIQUE, libelle VARCHAR(100),
--             FK caisse.site_id → site.id). Aucune autre migration requise.
-- ORDRE     : après 045 (sql_2). À appliquer AVANT de déployer le backend qui lit
--             caisse.principale (services/sessionCaisse.service.js::getCaissePrincipaleSite).
-- IDEMPOTENCE : rejouée, elle ne modifie rien (IF NOT EXISTS, NOT EXISTS, ON CONFLICT DO NOTHING).
-- DONNÉES   : aucune suppression ; aucune session, aucun paiement, aucune dépense, aucun solde
--             touché. Seule écriture sur une caisse existante : principale = true quand elle est
--             la seule de son site.
-- TRANSACTION : tout ou rien. En cas d'anomalie, rien n'est appliqué.
--
-- RÉSOLUTION d'une anomalie « plusieurs caisses » : désigner la principale puis relancer —
--             ALTER TABLE caisse ADD COLUMN IF NOT EXISTS principale BOOLEAN NOT NULL DEFAULT false;
--             UPDATE caisse SET principale = true WHERE id = <id choisi>;
--
-- ANNULATION (seulement si aucune session n'a été ouverte sur les caisses créées) :
--             DROP INDEX IF EXISTS uq_caisse_principale_par_site;
--             ALTER TABLE caisse DROP CONSTRAINT IF EXISTS chk_caisse_principale_site;
--             DELETE FROM caisse c WHERE c.code LIKE 'CAISSE-%'
--               AND NOT EXISTS (SELECT 1 FROM session_caisse sc WHERE sc.caisse_id = c.id)
--               AND NOT EXISTS (SELECT 1 FROM paiement p WHERE p.caisse_id = c.id);
--             ALTER TABLE caisse DROP COLUMN IF EXISTS principale;

BEGIN;

-- 0. Prérequis
DO $$
BEGIN
  IF to_regclass('public.site') IS NULL OR to_regclass('public.caisse') IS NULL THEN
    RAISE EXCEPTION 'Tables site / caisse absentes : migration 046 non applicable.';
  END IF;
END $$;

-- 1. Désignation de la caisse principale (colonne additive, false pour toute ligne existante)
ALTER TABLE public.caisse
  ADD COLUMN IF NOT EXISTS principale BOOLEAN NOT NULL DEFAULT false;

COMMENT ON COLUMN public.caisse.principale IS
  'Caisse utilisée par défaut sur son site (ouverture des sessions). Une seule par site : index uq_caisse_principale_par_site.';

-- Une caisse principale est forcément rattachée à un site.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                 WHERE conname = 'chk_caisse_principale_site'
                   AND conrelid = 'public.caisse'::regclass) THEN
    ALTER TABLE public.caisse
      ADD CONSTRAINT chk_caisse_principale_site CHECK (NOT principale OR site_id IS NOT NULL);
  END IF;
END $$;

-- 2. Anomalies : un site avec plusieurs caisses doit en désigner EXACTEMENT une principale.
DO $$
DECLARE
  anomalies text;
  orphelines text;
BEGIN
  SELECT string_agg(format('%s (site %s) : %s caisses, %s principale(s) [%s]',
                           s.nom, s.id, x.nb, x.nb_principales, x.liste), ' ; ' ORDER BY s.id)
    INTO anomalies
  FROM public.site s
  JOIN (SELECT site_id,
               count(*) AS nb,
               count(*) FILTER (WHERE principale) AS nb_principales,
               string_agg(id || '=' || coalesce(code, '?'), ', ' ORDER BY id) AS liste
          FROM public.caisse
         WHERE site_id IS NOT NULL
         GROUP BY site_id) x ON x.site_id = s.id
  WHERE (x.nb > 1 AND x.nb_principales <> 1) OR x.nb_principales > 1;

  IF anomalies IS NOT NULL THEN
    RAISE EXCEPTION 'Caisse principale ambiguë — aucun choix arbitraire, rien n''est appliqué : %. '
      'Désignez la principale (UPDATE caisse SET principale = true WHERE id = <id>) puis relancez.', anomalies;
  END IF;

  SELECT string_agg(id || '=' || coalesce(code, '?'), ', ' ORDER BY id) INTO orphelines
  FROM public.caisse WHERE site_id IS NULL;
  IF orphelines IS NOT NULL THEN
    RAISE NOTICE 'Caisses sans site (ignorées, jamais principales) : %', orphelines;
  END IF;
END $$;

-- 3. Caisse unique d'un site → principale (aucune autre colonne modifiée).
UPDATE public.caisse c
   SET principale = true
 WHERE c.principale = false
   AND c.site_id IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM public.caisse c2
                    WHERE c2.site_id = c.site_id AND c2.id <> c.id);

-- 4. Site sans aucune caisse → création de sa caisse principale.
--    code VARCHAR(20) UNIQUE : préfixe « IIPEA » retiré (« IIPEA YAMOUSSOUKRO » →
--    CAISSE-YAMOUSSOUKRO, 19 caractères), puis borné à 20. Un code déjà pris n'écrase rien
--    (ON CONFLICT DO NOTHING) : le contrôle final signale alors le site resté sans caisse.
INSERT INTO public.caisse (code, libelle, site_id, principale)
SELECT left('CAISSE-' || trim(BOTH '-' FROM regexp_replace(
              regexp_replace(upper(s.nom), '^IIPEA[^A-Z0-9]*', ''), '[^A-Z0-9]+', '-', 'g')), 20),
       left('Caisse principale ' || s.nom, 100),
       s.id,
       true
FROM public.site s
WHERE NOT EXISTS (SELECT 1 FROM public.caisse c WHERE c.site_id = s.id)
ON CONFLICT (code) DO NOTHING;

-- 5. Unicité : au plus une caisse principale par site (les secondaires restent libres).
CREATE UNIQUE INDEX IF NOT EXISTS uq_caisse_principale_par_site
  ON public.caisse (site_id) WHERE principale;

-- 6. Contrôle final : chaque site a exactement une caisse principale.
DO $$
DECLARE
  sans_principale text;
BEGIN
  SELECT string_agg(format('%s (site %s)', s.nom, s.id), ', ' ORDER BY s.id) INTO sans_principale
  FROM public.site s
  WHERE NOT EXISTS (SELECT 1 FROM public.caisse c WHERE c.site_id = s.id AND c.principale);
  IF sans_principale IS NOT NULL THEN
    RAISE EXCEPTION 'Sites sans caisse principale (code déjà utilisé ?) : %', sans_principale;
  END IF;
END $$;

COMMIT;

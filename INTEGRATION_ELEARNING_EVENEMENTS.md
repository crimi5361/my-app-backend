# Notifications A → e-learning : état et matrice des événements

Document de travail entre MyIIPEA (A) et l'e-learning, mis à jour le 11/12/2026.

Sources, par ordre de priorité :
- le contrat `contrat-api-elearning.yaml` v1.0.0 (OpenAPI 3.1) ;
- le guide `README-integration-elearning.md` v1 du 10/12/2026 (reçus le 11/12/2026) ;
- le document de Christopher « API que Boga doit intégrer » (étapes 2 à 4).

Le contrat fixe l'**enveloppe** des notifications reçues par l'e-learning (`POST /evenements`) : corps, signature, réponses. Il ne fixe ni le nom ni la charge des événements que A doit émettre, à l'exception d'`etudiant.groupe_modifie`, qui sert d'exemple dans le contrat et dans le document. C'est le seul type implémenté dans A.

## 1. `etudiant.groupe_modifie` : implémenté et testé selon le contrat

| Exigence (contrat v1.0.0 / README § 6.5) | Implémentation dans A | Test (données fictives, base locale) |
| --- | --- | --- |
| `POST https://iipea.tech/api/integration/v1/evenements` | URL lue dans `URL_NOTIFICATIONS_ELEARNING` ; https obligatoire en production ; une redirection n'est jamais suivie | `notifications_elearning*.test.js` |
| `Content-Type: application/json` | Oui | Oui |
| `X-IIPEA-Client: iipea-application-a` (recommandé) | Oui | Oui |
| `X-IIPEA-Signature: t=<secondes Unix>,v1=<hex>`, hex = HMAC-SHA256(secret, `t` + "." + corps brut) | Oui, même fonction `signer()` que pour B, secret `SECRET_NOTIFICATIONS_ELEARNING`. `t` est l'horodatage de l'**envoi**, recalculé à chaque essai : un nouvel essai tardif reste dans la tolérance de 5 minutes | Signature recalculée indépendamment par le faux serveur sur le corps reçu ; notification émise 2 h plus tôt : `t` courant |
| Corps signé envoyé octet pour octet, sans re-sérialisation | Le corps est sérialisé une fois ; cette même chaîne est signée puis envoyée | Le faux serveur vérifie la signature sur les octets reçus |
| Ancien format (`X-IIPEA-Horodatage` + `sha256=`) : encore accepté par l'e-learning | **N'est plus émis** | Absence de `X-IIPEA-Horodatage` vérifiée |
| Corps `{ id, type, donnees }` ; `id` ≤ 128 caractères ; `type` conforme à `^[a-z_]+(\.[a-z_]+)+$` | `id` = UUID de la notification (36 caractères), **stable d'un essai à l'autre** ; `donnees` = `{ etudiant_id, groupe_id }` (identifiants publics de A) | Clés exactes, longueur et motif vérifiés |
| 202 `{ statut: recu }` | Envoi terminé, accusé `recue`, réponse conservée | Oui |
| 200 `{ statut: deja_recu }` (dédoublonnage sur client + `id`) | Envoi terminé, accusé `deja_recue` | Rejeu du même `id` |
| 2xx d'une autre forme (proxy, page HTML) | Envoi terminé, accusé `sans_accuse` : n'est pas pris pour un accusé | Oui |
| 401 : signature ou horodatage refusés | Nouvel essai (horloge, rotation de secret) | Faux serveur qui refuse un mauvais secret → 401, puis succès après correction |
| 400, 413 | Abandon (`abandonnee`), comme 404 et 422 ; relance manuelle `node scripts/integrationB.js relancer` | 413 et 422 testés |
| Autres échecs | Injoignable, délai dépassé (10 s), 3xx, 5xx : nouvel essai à 1 min, 5 min, 30 min, 2 h, puis toutes les 6 h pendant 3 jours | Oui |
| Deux secrets au plus pendant une rotation (côté e-learning) | A signe avec un seul secret : l'e-learning accepte l'ancien et le nouveau, puis A change le sien | Non testable côté A |
| Journalisation | Une ligne par envoi : type, `id`, destinataire, code HTTP, accusé. Jamais le secret, jamais les données | Oui |

**Déclenchement** : à chaque changement du groupe principal d'un étudiant (`etudiant.groupe_id`), historisé dans `appartenance_groupe`.
- Le retrait d'un groupe donne `groupe_id: null`.
- Un étudiant sans matricule IIPEA ne produit rien.
- Rien n'est mis en file tant que `URL_NOTIFICATIONS_ELEARNING` est absente.
- Au premier passage, A n'envoie pas l'historique : l'e-learning fait sa synchronisation initiale par l'API (`/etudiants`, `/etudiants/contacts`, `/appartenances`, `/groupes`). Son README la classe d'ailleurs dans son « reste à faire ».

**Défaut constaté côté A (existait déjà, touche aussi B)** : un étudiant affecté à un groupe puis retiré **le même jour** n'est pas notifié.
- Le déclencheur `integration_b_historiser_groupe` (migrations 001/004) supprime alors la ligne d'historique, et le détecteur ne la voit plus.
- Conséquence : le destinataire garde le dernier groupe annoncé.
- Démontré sur la base de test. Correction à décider (voir § 4).

## 2. Matrice des événements

Le README (§ 5) attend de A trois notifications : « changement de groupe », « nouvel étudiant » et « étudiant sorti ». Il les marque « À créer chez A ». Le document de Christopher citait aussi « changement de statut d'inscription » et « maquette modifiée ».

Le README, lui, ne demande pas de notification pour les maquettes : l'e-learning relit `/maquettes` en différentiel. `etudiant.nouveau` et `etudiant.sorti` restent des **noms de travail** : ni le contrat ni le README ne fixent leur nom de type ni leur charge.

| | `etudiant.groupe_modifie` | `etudiant.nouveau` (nom de travail) | `etudiant.sorti` (nom de travail) | Maquette modifiée |
| --- | --- | --- | --- | --- |
| **Connu (contrat, README)** | Nom (exemple du contrat), enveloppe, signature, réponses ; charge `{ etudiant_id, groupe_id }` (document) | Attendu de A (README § 5) ; l'e-learning crée un compte par étudiant (matricule, nom, e-mail) | Attendu de A (README § 5) ; règle commune : un objet supprimé à la source est désactivé, pas effacé | **Non demandé** par le README : l'e-learning relit `/maquettes` (`referentiel:read`) |
| **Connu (A)** | Historique daté des groupes (`appartenance_groupe`) ; un seul groupe principal par étudiant | Trois points de création : inscription par la scolarité, pré-inscription publique, équivalence. Matricule IIPEA et e-mail institutionnel attribués **à la création**. Statut initial `en attente`. E-mail lu dans `/etudiants/contacts` | A ne connaît pas de statut « sorti » à proprement parler. `/etudiants` expose `statut_inscription` normalisé (`en_attente`, `inscrit`, autre valeur en minuscules). Un étudiant supprimé apparaît dans `/suppressions` | `maquette.version` incrémentée par déclencheur (001) ; `/maquettes` expose `version` et `modifie_le` ; B reçoit déjà `reference_modifiee` |
| **Manquant** | Rien pour l'envoi ; voir confirmations | Nom de type, charge utile, moment du déclenchement | Nom de type, charge utile, **définition de « sorti » dans A** | Rien, sauf si l'e-learning le demande |
| **À confirmer avec Christopher** | `groupe_id` = identifiant public du groupe de A (comme `/groupes`) ; `groupe_id: null` accepté pour un retrait ; une première affectation est-elle un `groupe_modifie` ? | Déclencher à la création (`en attente`) ou au passage `Inscrit` ? Une réinscription est-elle « nouvelle » ? A recommande de ne mettre aucune donnée personnelle dans l'avis : l'e-learning relit `/etudiants/contacts` | Quels statuts de A valent « sorti » (abandon, exclusion, diplômé, non réinscrit) ? Faut-il l'ancien statut ? | Confirmer qu'aucune notification n'est attendue |
| **Travail dans A une fois confirmé** | Aucun (sauf correction du défaut du § 1) | Détecteur sur les nouveaux étudiants, **sans migration** (curseur sur l'identifiant), ou au passage `Inscrit` | Selon la définition : sans historique des statuts dans A, il faut une migration 006 (journal des changements de statut) ou un état « dernier statut notifié ». La contrainte de 005 (types e-learning limités à `etudiant.groupe_modifie`) sera alors élargie dans cette même migration | Aucun |

Hors e-learning : le « rejet de notes » cité dans le document concerne B.

## 3. Questions pour Christopher

Réglées par le contrat :
- l'URL de production (`servers`) ;
- les réponses 202 et 200 et leurs corps ;
- le format `t=…,v1=…` ;
- la longueur de l'`id` et le motif du `type` ;
- le principe de l'avis suivi d'une relecture (README § 3) ;
- la tolérance de 5 minutes ;
- l'échange des secrets hors dépôt.

Restent ouvertes :

1. **E-mail des étudiants.** Le README (§ 5) prévoit que l'e-learning lise « matricule, nom, e-mail » avec le seul `etudiants:read`. Or `/etudiants` n'expose pas l'e-mail, par minimisation pour B, conformément à l'étape 3 du document. L'e-mail est servi par `GET /etudiants/contacts` (scope `etudiants:contact`, accordé à l'e-learning seulement). Le client de l'e-learning doit demander ce scope et lire cette route ; le README doit le mentionner.
2. **Noms et charges** de « nouvel étudiant » et « étudiant sorti » ; définition de « sorti ».
3. **Codes non décrits** : 409, 422, 429, 5xx. A abandonne sur 400, 404, 413 et 422 et réessaie sur tout le reste. Faut-il traiter 429 avec `Retry-After` ?
4. **Délais** : A coupe à 10 s. L'e-learning répond-il vite (enregistrement puis traitement différé, README § 6.6) ?
5. **Secret A ↔ e-learning** : génération (`openssl rand -hex 32`), canal de transmission hors dépôt et hors messagerie, calendrier de rotation.
6. **A appelant l'e-learning (optionnel, README § 5 et § 6.3)** : page « Cours » (`/etudiants/{matricule}/cours`) et indicateurs. Il faut d'abord une paire de clés propre à A (kid proposé `a-2026`), générée et gardée par l'exploitant de A ; seule la clé publique est transmise. Non commencé.
7. **Notifications de l'e-learning vers A (optionnel)** : l'exemple de configuration du README cite `https://<A>/api/integration/v1/evenements-elearning`. Cette route **n'existe pas** dans A et n'est pas créée. Sans elle, A pourra lire le flux `GET /evenements` de l'e-learning. À décider plus tard.

## 4. Décisions attendues côté A

- **Retrait d'un groupe le jour même** (défaut du § 1). Trois options :
  - clôturer la ligne au lieu de la supprimer : modifie le déclencheur, nouvelle migration, effet sur l'historique lu par B ;
  - journaliser les suppressions d'`appartenance_groupe` : nouvelle migration ;
  - dans le détecteur, repérer les étudiants modifiés sans appartenance ouverte : sans migration, mais plus fragile.
- **Activation des notifications en production** : refusée jusqu'ici. Prérequis : migration 005 appliquée, secret échangé, URL confirmée.

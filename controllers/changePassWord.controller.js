const db = require('../config/db.config');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');


exports.changePassword = async (req, res) => {
  // ── 1. Récupérer et vérifier le token ──────────────────────────────────────
  const authHeader = req.headers['authorization'];
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ message: 'Token manquant ou invalide.' });
  }

  const token = authHeader.split(' ')[1];
  let decoded;
  try {
    // Algorithme épinglé, même politique que middleware/auth.middleware.js :
    // ce second point de vérification ne doit pas constituer une porte dérobée.
    decoded = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
  } catch {
    return res.status(401).json({ message: 'Token expiré ou invalide.' });
  }

  // ── 2. Déterminer le compte concerné ───────────────────────────────────────
  // Phase 0 (2026-11-11) : les étudiants étaient refusés ici (403), sans aucune
  // autre voie pour changer leur mot de passe. Ils sont désormais pris en charge.
  //
  // Un étudiant agit sur SON compte dans `etudiant`, un agent sur le sien dans
  // `utilisateur` : seuls le nom de la table, la colonne d'empreinte et le
  // contrôle de statut diffèrent. Tout le reste — vérification de l'ancien mot
  // de passe, règles de robustesse, hachage bcrypt — est commun aux deux.
  //
  // Les deux marqueurs du jeton sont testés : `userType` est celui qu'émet
  // auth.controller, `role` le double. Un jeton auquel il manquerait l'un des
  // deux ne doit pas être traité comme un compte d'agent — sans quoi un étudiant
  // viserait la ligne de `utilisateur` qui porte le même identifiant numérique.
  const estCompteEtudiant =
    decoded.userType === 'etudiant' || decoded.role === 'etudiant';

  // Noms figés dans le code, jamais construits à partir d'une donnée reçue.
  const COMPTE = estCompteEtudiant
    ? { table: 'etudiant', colonne: 'password', verifierStatut: false }
    : { table: 'utilisateur', colonne: 'mot_de_passe', verifierStatut: true };

  // ── 3. Valider le corps de la requête ─────────────────────────────────────
  const { oldPassword, newPassword } = req.body;

  if (!oldPassword || !newPassword) {
    return res.status(400).json({
      message: 'Les champs oldPassword et newPassword sont obligatoires.',
    });
  }

  // ── 4. Règles de sécurité (cohérence avec le frontend) ────────────────────
  const passwordRegex = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z0-9]).{8,}$/;
  if (!passwordRegex.test(newPassword)) {
    return res.status(400).json({
      message:
        'Le nouveau mot de passe doit contenir au moins 8 caractères, une majuscule, une minuscule, un chiffre et un caractère spécial.',
    });
  }

  if (oldPassword === newPassword) {
    return res.status(400).json({
      message: 'Le nouveau mot de passe doit être différent de l\'ancien.',
    });
  }

  // ── 5. Récupérer l'utilisateur en base ────────────────────────────────────
  try {
    // `empreinte` : alias commun aux deux tables, pour que la suite soit identique.
    // La table `etudiant` n'a pas de colonne `statut` (vérifié) — le contrôle de
    // compte actif reste donc propre aux agents, et aucune règle nouvelle n'est
    // introduite pour les étudiants.
    const result = await db.query(
      `SELECT id, ${COMPTE.colonne} AS empreinte
              ${COMPTE.verifierStatut ? ', statut' : ''}
       FROM public.${COMPTE.table}
       WHERE id = $1`,
      [decoded.id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ message: 'Compte introuvable.' });
    }

    const compte = result.rows[0];

    if (COMPTE.verifierStatut && compte.statut !== 'active') {
      return res.status(403).json({ message: 'Compte inactif. Opération refusée.' });
    }

    if (!compte.empreinte) {
      return res.status(409).json({
        message: "Aucun mot de passe n'est défini sur ce compte. Contactez l'administration.",
      });
    }

    // ── 6. Vérifier l'ancien mot de passe ─────────────────────────────────
    const isMatch = await bcrypt.compare(oldPassword, compte.empreinte);
    if (!isMatch) {
      // 400 et non 401 (Phase 0) : le client traite tout 401 comme une session
      // expirée et déconnecte (src/lib/api.ts). Avec un 401, se tromper de mot de
      // passe actuel éjectait l'utilisateur au lieu d'afficher l'erreur. La
      // session est bien valide ici — seule la saisie est fausse.
      return res.status(400).json({ message: 'Ancien mot de passe incorrect.' });
    }

    // ── 7. Hacher le nouveau mot de passe ─────────────────────────────────
    const saltRounds = 12;
    const hashedPassword = await bcrypt.hash(newPassword, saltRounds);

    // ── 8. Mettre à jour en base ───────────────────────────────────────────
    await db.query(
      `UPDATE public.${COMPTE.table}
       SET ${COMPTE.colonne} = $1
       WHERE id = $2`,
      [hashedPassword, compte.id]
    );

    console.log(`[motdepasse] changement effectué — ${COMPTE.table} #${compte.id}`);

    // ── 9. Réponse succès ──────────────────────────────────────────────────
    return res.status(200).json({
      message: 'Mot de passe modifié avec succès.',
    });

  } catch (error) {
    console.error('[changePassword]', error);
    return res.status(500).json({ message: 'Erreur serveur. Veuillez réessayer.' });
  }
};
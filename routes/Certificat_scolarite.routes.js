const express = require('express');
const QRCode = require('qrcode');
const db = require('../config/db.config');
const router = express.Router();
const path = require('path');
const fs = require('fs');
const authenticateToken = require('../middleware/auth.middleware');
const authorizeRoles = require('../middleware/authorize.middleware');
const staffOnly = [authenticateToken, authorizeRoles('admin', 'scolarite')];

// Ces routes servent le rendu HTML via un formulaire POST (pas un fetch) : le
// navigateur n'envoie alors ni en-tête Authorization ni x-access-token, et le jeton
// arrive dans req.body.
//
// EXPRESS 5 : `req.query` est un ACCESSEUR recalculé à chaque lecture, et non un
// objet mutable. L'ancien `req.query.token = req.body.token` était donc perdu
// silencieusement (mesuré), et ces routes répondaient « Token manquant ». On recopie
// le jeton dans un en-tête, qui est bien mutable et que `authenticateToken` lit déjà.
//
// L'authentification n'est ni désactivée ni contournée : le jeton passe ensuite par
// jwt.verify (algorithme épinglé) puis par authorizeRoles. La reprise ne vaut que
// pour ces quatre routes — rien n'est changé globalement.
const bodyTokenToHeader = (req, res, next) => {
    if (req.body?.token && !req.headers['x-access-token']) {
        req.headers['x-access-token'] = req.body.token;
    }
    next();
};
const staffOnlyFromBody = [bodyTokenToHeader, authenticateToken, authorizeRoles('admin', 'scolarite')];

const { creerVerificationPublique } = require('../middleware/verificationLimiter.middleware');
const { journaliserErreur, rediger } = require('../services/journalSecurite.service');

// Message d'erreur d'un traitement par lot, débarrassé des valeurs identifiantes de
// l'étudiant concerné. On conserve le diagnostic — c'est le seul indice sur un échec
// individuel au sein d'un lot — mais une erreur dont le texte reprendrait le nom, les
// prénoms ou le matricule (ex. contrainte PostgreSQL citant une valeur) ne peut plus
// les faire ressortir dans les journaux.
const messageErreurLot = (error, student) => rediger(
    String((error && error.message) || '').slice(0, 300),
    [student?.nom, student?.prenoms, student?.matricule]
        .filter(v => typeof v === 'string' && v.length >= 3)
);
const {
    PORTEE,
    MENTION_CORRESPONDANCE,
    ECHEC_VERIFICATION,
    reponsePubliqueMinimale
} = require('../services/verificationPublique.service');

const ROUTE_VERIFY = 'certificat_scolarite/verify';
const verificationPublique = creerVerificationPublique(ROUTE_VERIFY);

// === FONCTIONS AMÉLIORÉES ===
function generateQRCodeValue(studentData) {
    const data = {
        matricule: studentData.informations_personnelles.matricule,
        code_unique: studentData.informations_personnelles.code_unique,
        nom: studentData.informations_personnelles.nom,
        prenoms: studentData.informations_personnelles.prenoms,
        type: 'certificat de scolarite',
    };
    return JSON.stringify(data);
}

// Fonction pour récupérer tous les étudiants d'un département
async function getAllStudentsByDepartement(departementId) {
    try {
        const query = `
        SELECT id, nom, prenoms, matricule
        FROM etudiant
        WHERE site_id = $1
        AND standing = 'Inscrit'
        ORDER BY nom ASC, prenoms ASC, matricule ASC
        `;
        const result = await db.query(query, [departementId]);
        return result.rows.map(row => ({
            id: row.id,
            nom: row.nom,
            prenoms: row.prenoms,
            matricule: row.matricule
        }));
    } catch (error) {
        console.error('❌ Erreur récupération étudiants:', error);
        throw error;
    }
}

// NOUVELLE FONCTION : Récupérer les étudiants d'un groupe spécifique
async function getStudentsByGroupe(groupeId) {
    try {
        const query = `
        SELECT 
            e.id,
            e.nom,
            e.prenoms,
            e.matricule,
            e.matricule_iipea,
            e.code_unique,
            e.date_naissance,
            e.lieu_naissance,
            e.telephone,
            e.email,
            e.lieu_residence,
            e.contact_parent,
            e.contact_parent_2,
            e.nationalite,
            e.sexe,
            e.photo_url,
            e.date_inscription,
            e.statut_scolaire,
            f.nom as filiere_nom,
            f.sigle as filiere_sigle,
            n.libelle as niveau_libelle,
            a.annee as annee_academique
        FROM etudiant e
        LEFT JOIN filiere f ON e.id_filiere = f.id
        LEFT JOIN niveau n ON e.niveau_id = n.id
        LEFT JOIN anneeacademique a ON e.annee_academique_id = a.id
        WHERE e.groupe_id = $1
        AND e.standing = 'Inscrit'
        ORDER BY e.nom ASC, e.prenoms ASC, e.matricule ASC
        `;
        const result = await db.query(query, [groupeId]);
        return result.rows;
    } catch (error) {
        console.error('❌ Erreur récupération étudiants du groupe:', error);
        throw error;
    }
}

// Fonction pour récupérer les détails d'un groupe
async function getGroupeDetail(groupeId) {
    try {
        const query = `
        SELECT 
            g.id,
            g.nom,
            g.capacite_max,
            c.nom as classe_nom,
            COUNT(e.id) as effectif,
            CASE 
                WHEN g.capacite_max > 0 
                THEN ROUND((COUNT(e.id) * 100.0 / g.capacite_max), 2)
                ELSE 0 
            END as taux_remplissage
        FROM groupe g
        LEFT JOIN classe c ON g.classe_id = c.id
        LEFT JOIN etudiant e ON e.groupe_id = g.id
        WHERE g.id = $1
        GROUP BY g.id, g.nom, g.capacite_max, c.nom
        `;
        const result = await db.query(query, [groupeId]);
        return result.rows[0] || null;
    } catch (error) {
        console.error('❌ Erreur récupération détail groupe:', error);
        throw error;
    }
}

async function getCertificatData(studentId) {
    try {
        const query = `
        SELECT 
            e.id,
            e.matricule,
            e.nom,
            e.prenoms,
            e.date_naissance,
            e.lieu_naissance,
            e.telephone,
            e.email,
            e.lieu_residence,
            e.contact_parent,
            e.code_unique,
            e.annee_bac,
            e.serie_bac,
            e.etablissement_origine,
            e.photo_url,
            e.date_inscription,
            e.statut_scolaire,
            e.nationalite,
            e.sexe,
            e.contact_etudiant,
            e.contact_parent_2,
            e.matricule_iipea,
            e.pays_naissance,
            e.nom_parent_1,
            e.nom_parent_2,
            f.id as filiere_id,
            f.nom as filiere_nom,
            f.sigle as filiere_sigle,
            n.id as niveau_id,
            n.libelle as niveau_libelle,
            n.prix_formation as niveau_prix,
            a.id as annee_academique_id,
            a.annee as annee_academique,
            aas.etat as annee_etat
        FROM etudiant e
        LEFT JOIN filiere f ON e.id_filiere = f.id
        LEFT JOIN niveau n ON e.niveau_id = n.id
        LEFT JOIN anneeacademique a ON e.annee_academique_id = a.id
        LEFT JOIN anneeacademique_site aas ON aas.anneeacademique_id = a.id AND aas.site_id = e.site_id
        WHERE e.id = $1
        `;

        const result = await db.query(query, [studentId]);
        if (result.rows.length === 0) {
            console.warn('⚠️ Aucune donnée de scolarité trouvée pour la requête');
            return null;
        }

        const etudiantData = result.rows[0];
        return {
            informations_personnelles: {
                id: etudiantData.id,
                matricule: etudiantData.matricule,
                code_unique: etudiantData.code_unique,
                nom: etudiantData.nom,
                prenoms: etudiantData.prenoms,
                date_naissance: etudiantData.date_naissance,
                lieu_naissance: etudiantData.lieu_naissance,
                sexe: etudiantData.sexe,
                nationalite: etudiantData.nationalite,
                telephone: etudiantData.telephone,
                email: etudiantData.email,
                contact_etudiant: etudiantData.contact_etudiant,
                contact_parent: etudiantData.contact_parent,
                contact_parent_2: etudiantData.contact_parent_2,
                lieu_residence: etudiantData.lieu_residence,
                photo_url: etudiantData.photo_url,
                matricule_iipea: etudiantData.matricule_iipea,
                pays_naissance: etudiantData.pays_naissance,
                nom_parent_1: etudiantData.nom_parent_1,
                nom_parent_2: etudiantData.nom_parent_2
            },
            informations_academiques: {
                filiere: {
                    id: etudiantData.filiere_id,
                    nom: etudiantData.filiere_nom,
                    sigle: etudiantData.filiere_sigle
                },
                niveau: {
                    id: etudiantData.niveau_id,
                    libelle: etudiantData.niveau_libelle,
                    prix_formation: etudiantData.niveau_prix
                },
                annee_academique: {
                    id: etudiantData.annee_academique_id,
                    annee: etudiantData.annee_academique,
                    etat: etudiantData.annee_etat
                }
            },
            historique: {
                annee_bac: etudiantData.annee_bac,
                serie_bac: etudiantData.serie_bac,
                etablissement_origine: etudiantData.etablissement_origine,
                date_inscription: etudiantData.date_inscription,
                statut_scolaire: etudiantData.statut_scolaire
            }
        };
    } catch (error) {
        console.error('❌ Erreur récupération données étudiant:', error);
        throw error;
    }
}

// Fonction pour vérifier si un fichier photo existe
function checkPhotoExists(photoUrl) {
    if (!photoUrl || photoUrl === '/public/logo.png') {
        return false;
    }
    
    try {
        // Supprimer le slash initial si présent
        const cleanPath = photoUrl.startsWith('/') ? photoUrl.substring(1) : photoUrl;
        const fullPath = path.join(__dirname, '..', cleanPath);
        
        const exists = fs.existsSync(fullPath);
        if (!exists) {
            // Ni chemin absolu (il révèle l'arborescence du conteneur) ni nom de
            // fichier (identifiant stable renvoyant à un étudiant précis). Le
            // compteur photosDefaut porte déjà le volume côté génération en masse.
            console.log('📸 Photo introuvable sur le disque');
        }
        return exists;
    } catch (error) {
        console.error('❌ Erreur vérification photo:', error);
        return false;
    }
}

// Fonction pour obtenir l'URL complète de la photo
function getCompletePhotoUrl(originalPhotoUrl) {
    if (originalPhotoUrl && originalPhotoUrl.startsWith('http')) {
        return originalPhotoUrl;
    } else if (originalPhotoUrl && checkPhotoExists(originalPhotoUrl)) {
        const cleanPath = originalPhotoUrl.startsWith('/') ? originalPhotoUrl : `/${originalPhotoUrl}`;
        // UTILISER LE CHEMIN RELATIF pour la production
        return cleanPath;
    } else {
        // Chemin corrigé pour l'image par défaut
        return '/public/default-avatar.png';
    }
}

async function prepareTemplateData(studentData, typeCertificat) {
    let qrCodeImage = null;
    
    try {
        const qrCodeValue = generateQRCodeValue(studentData);
        if (qrCodeValue) {
            qrCodeImage = await QRCode.toDataURL(qrCodeValue, {
                width: 120,
                margin: 1,
                errorCorrectionLevel: 'M'
            });
        }
    } catch (error) {
        console.error('❌ Erreur génération QR Code:', error);
    }

    // Gestion optimisée des photos
    const originalPhotoUrl = studentData.informations_personnelles.photo_url;
    const photoUrlComplete = getCompletePhotoUrl(originalPhotoUrl);

    // Nom retiré : les compteurs photosTrouvees / photosDefaut agrègent déjà
    // l'information utile côté génération en masse.
    if (photoUrlComplete.includes('default-avatar')) {
        console.log('🔄 Photo par défaut appliquée');
    } else {
        console.log('✅ Photo trouvée');
    }

    return {
    ...studentData,
    date_naissance_formatee: formatDate(studentData.informations_personnelles.date_naissance),
    date_inscription_formatee: formatDate(studentData.historique.date_inscription),
    nationalite_formatee: formatNationalite(studentData.informations_personnelles.nationalite),
    photo_url_complete: photoUrlComplete,
    date_emission: new Date().toLocaleDateString('fr-FR'),
    // SUPPRIMER CETTE LIGNE ↓
    // baseUrl: process.env.API_URL || 'http://localhost:5000',
    qrCodeImage: qrCodeImage
};
}

function formatDate(dateString) {
    if (!dateString) return 'Non spécifié';
    try {
        return new Date(dateString).toLocaleDateString('fr-FR');
    } catch (error) {
        console.error('❌ Erreur formatage date:', error);
        return 'Date invalide';
    }
}

function formatNationalite(nationalite) {
    if (!nationalite) return 'Non spécifiée';
    const nationalites = {
        'CI': 'IVOIRIENNE',
        'BF': 'BURKINABÉ',
        'ML': 'MALIENNE',
        'SN': 'SÉNÉGALAISE',
        'GN': 'GUINÉENNE',
        'NE': 'NIGÉRIENNE',
        'TG': 'TOGOLAISE',
        'BJ': 'BÉNINOISE'
    };
    return nationalites[nationalite] || nationalite;
}

// === ROUTE POUR AFFICHAGE HTML EN MASSE PAR DÉPARTEMENT ===
router.post('/certificats/html/masse', staffOnlyFromBody, async (req, res) => {
    let startTime = Date.now();
    
    try {
        const { departement_id, type_certificat = 'scolarite' } = req.body;
        
        console.log('🚀 Début génération certificats HTML en masse');
        console.log('📊 Paramètres:', { departement_id, type_certificat });
        console.log('📁 Dossier uploads:', path.join(__dirname, '../uploads'));

        // Validation des paramètres
        if (!departement_id) {
            return res.status(400).json({
                success: false,
                message: 'Le paramètre departement_id est obligatoire'
            });
        }

        // Récupérer tous les étudiants triés par ordre alphabétique
        const students = await getAllStudentsByDepartement(departement_id);
        console.log(`📋 ${students.length} étudiants trouvés pour le département ${departement_id}`);

        if (students.length === 0) {
            return res.status(404).json({
                success: false,
                message: 'Aucun étudiant trouvé pour ce département'
            });
        }

        // Liste nominative retirée : nom, prénoms et matricule sont des données
        // personnelles et n'ont pas à figurer dans les journaux du conteneur.
        // Le tri lui-même est inchangé, seule sa trace l'est.
        console.log(`📝 ${students.length} étudiants triés par ordre alphabétique`);

        const certificatsData = [];
        let succesCount = 0;
        let echecCount = 0;
        let photosTrouvees = 0;
        let photosDefaut = 0;

        // Préparer les données pour chaque étudiant avec gestion de la concurrence
        const promises = students.map(async (student, index) => {
            try {
                console.log(`🔄 ${index + 1}/${students.length}`);
                
                const studentData = await getCertificatData(student.id);
                if (!studentData) {
                    console.log(`❌ Données manquantes pour l'étudiant ${index + 1}/${students.length}`);
                    echecCount++;
                    return null;
                }

                // Préparer les données du template
                const templateData = await prepareTemplateData(studentData, type_certificat);
                
                // Compter les types de photos
                if (templateData.photo_url_complete.includes('default-avatar')) {
                    photosDefaut++;
                } else {
                    photosTrouvees++;
                }
                
                succesCount++;
                return templateData;

            } catch (error) {
                console.error(`❌ Erreur sur l'étudiant ${index + 1}/${students.length} :`, messageErreurLot(error, student));
                echecCount++;
                return null;
            }
        });

        // Attendre que toutes les promesses soient résolues
        const results = await Promise.allSettled(promises);
        
        // Filtrer les résultats valides
        results.forEach(result => {
            if (result.status === 'fulfilled' && result.value) {
                certificatsData.push(result.value);
            }
        });

        // Vérifier si des certificats ont été générés
        if (certificatsData.length === 0) {
            return res.status(500).json({
                success: false,
                message: 'Aucun certificat généré avec succès'
            });
        }

        // Calculer le temps d'exécution
        const executionTime = Date.now() - startTime;

        console.log('\n🎉 RÉSULTATS DE LA GÉNÉRATION:');
        console.log(`✅ ${succesCount} certificats générés avec succès`);
        console.log(`❌ ${echecCount} échecs de génération`);
        console.log(`📸 Photos: ${photosTrouvees} trouvées, ${photosDefaut} par défaut`);
        console.log(`⏱️ Temps d'exécution: ${executionTime}ms`);
        console.log(`📊 Taux de réussite: ${((succesCount / students.length) * 100).toFixed(1)}%`);

        // Rendre le template EJS avec tous les certificats
        res.render('Certificats_multiple', {
            certificats: certificatsData,
            type_certificat: type_certificat,
            stats: {
                total: students.length,
                succes: succesCount,
                echec: echecCount,
                photos_trouvees: photosTrouvees,
                photos_defaut: photosDefaut,
                temps_execution: executionTime
            }
        });

    } catch (error) {
        console.error('💥 Erreur génération HTML masse:', error);
        res.status(500).json({
            success: false,
            message: 'Erreur lors de la génération des certificats',
            error: error.message,
            stack: process.env.NODE_ENV === 'development' ? error.stack : undefined
        });
    }
});

// === NOUVELLE ROUTE : GÉNÉRATION PAR GROUPE ===
router.post('/certificats/html/masse/groupe', staffOnlyFromBody, async (req, res) => {
    let startTime = Date.now();
    
    try {
        const { departement_id, groupe_id, type_certificat = 'scolarite' } = req.body;
        
        console.log('🚀 Début génération certificats HTML en masse PAR GROUPE');
        console.log('📊 Paramètres:', { departement_id, groupe_id, type_certificat });

        // Validation des paramètres
        if (!departement_id || !groupe_id) {
            return res.status(400).json({
                success: false,
                message: 'Les paramètres departement_id et groupe_id sont obligatoires'
            });
        }

        // Récupérer les informations du groupe
        const groupe = await getGroupeDetail(groupe_id);
        if (!groupe) {
            return res.status(404).json({
                success: false,
                message: 'Groupe non trouvé'
            });
        }

        // Récupérer les étudiants du groupe triés par ordre alphabétique
        const students = await getStudentsByGroupe(groupe_id);
        console.log(`📋 ${students.length} étudiants trouvés pour le groupe ${groupe.nom}`);

        if (students.length === 0) {
            return res.status(404).json({
                success: false,
                message: 'Aucun étudiant trouvé dans ce groupe'
            });
        }

        // Liste nominative retirée : nom, prénoms et matricule sont des données
        // personnelles et n'ont pas à figurer dans les journaux du conteneur.
        // Le tri lui-même est inchangé, seule sa trace l'est.
        console.log(`📝 ${students.length} étudiants du groupe triés par ordre alphabétique`);

        const certificatsData = [];
        let succesCount = 0;
        let echecCount = 0;
        let photosTrouvees = 0;
        let photosDefaut = 0;

        // Préparer les données pour chaque étudiant avec gestion de la concurrence
        const promises = students.map(async (student, index) => {
            try {
                console.log(`🔄 ${index + 1}/${students.length}`);
                
                const studentData = await getCertificatData(student.id);
                if (!studentData) {
                    console.log(`❌ Données manquantes pour l'étudiant ${index + 1}/${students.length}`);
                    echecCount++;
                    return null;
                }

                // Préparer les données du template
                const templateData = await prepareTemplateData(studentData, type_certificat);
                
                // Compter les types de photos
                if (templateData.photo_url_complete.includes('default-avatar')) {
                    photosDefaut++;
                } else {
                    photosTrouvees++;
                }
                
                succesCount++;
                return templateData;

            } catch (error) {
                console.error(`❌ Erreur sur l'étudiant ${index + 1}/${students.length} :`, messageErreurLot(error, student));
                echecCount++;
                return null;
            }
        });

        // Attendre que toutes les promesses soient résolues
        const results = await Promise.allSettled(promises);
        
        // Filtrer les résultats valides
        results.forEach(result => {
            if (result.status === 'fulfilled' && result.value) {
                certificatsData.push(result.value);
            }
        });

        // Vérifier si des certificats ont été générés
        if (certificatsData.length === 0) {
            return res.status(500).json({
                success: false,
                message: 'Aucun certificat généré avec succès pour ce groupe'
            });
        }

        // Calculer le temps d'exécution
        const executionTime = Date.now() - startTime;

        console.log('\n🎉 RÉSULTATS DE LA GÉNÉRATION PAR GROUPE:');
        console.log(`🏫 Groupe: ${groupe.nom}`);
        console.log(`👥 Effectif: ${groupe.effectif} étudiants`);
        console.log(`✅ ${succesCount} certificats générés avec succès`);
        console.log(`❌ ${echecCount} échecs de génération`);
        console.log(`📸 Photos: ${photosTrouvees} trouvées, ${photosDefaut} par défaut`);
        console.log(`⏱️ Temps d'exécution: ${executionTime}ms`);
        console.log(`📊 Taux de réussite: ${((succesCount / students.length) * 100).toFixed(1)}%`);

        // Rendre le template EJS avec tous les certificats
        res.render('Certificats_multiple', {
            certificats: certificatsData,
            type_certificat: type_certificat,
            groupe: {
                nom: groupe.nom,
                classe_nom: groupe.classe_nom,
                effectif: groupe.effectif,
                taux_remplissage: groupe.taux_remplissage
            },
            stats: {
                total: students.length,
                succes: succesCount,
                echec: echecCount,
                photos_trouvees: photosTrouvees,
                photos_defaut: photosDefaut,
                temps_execution: executionTime
            }
        });

    } catch (error) {
        console.error('💥 Erreur génération HTML masse par groupe:', error);
        res.status(500).json({
            success: false,
            message: 'Erreur lors de la génération des certificats du groupe',
            error: error.message,
            stack: process.env.NODE_ENV === 'development' ? error.stack : undefined
        });
    }
});

// Vérification PUBLIQUE — aucune authentification.
//
// PORTÉE : confronte un identifiant et un code_unique au dossier étudiant.
// N'ATTESTE PAS qu'IIPEA a délivré le document présenté — il n'existe aucun
// registre des documents délivrés. La réponse ne doit jamais être présentée comme
// une validation définitive d'authenticité. Mécanisme réel : registre + jeton
// aléatoire par document (Lot 4).
//
// Justificatif présenté aujourd'hui : code_unique, faible — non contraint UNIQUE,
// 43 valeurs partagées par 88 étudiants, 5 à 16 caractères, dérivé du nom, imprimé
// en clair dans le QR. La divulgation est calibrée sur cette faiblesse.
router.get('/verify-certificat', verificationPublique, async (req, res) => {
    try {
        const { id, code_unique, matricule } = req.query;

        // Le garde numérique évite un 500 : `id` part dans une requête paramétrée
        // contre une colonne integer, et `?id=abc` remonte une erreur Postgres 22P02.
        if (!id || !code_unique || !/^\d{1,9}$/.test(String(id))) {
            return res.status(400).json({
                success: false,
                message: 'Les paramètres id et code_unique sont obligatoires'
            });
        }

        const studentData = await getCertificatData(id);

        // Un seul et même échec pour les trois causes possibles : sans cela, la
        // différence 404 / 401 permet d'énumérer les identifiants étudiants
        // existants sans connaître aucun code.
        if (!studentData
            || studentData.informations_personnelles.code_unique !== code_unique
            || (matricule && studentData.informations_personnelles.matricule !== matricule)) {
            return res.status(404).json(ECHEC_VERIFICATION);
        }

        return res.json({
            success: true,
            correspondance: true,
            portee: PORTEE,
            message: MENTION_CORRESPONDANCE,
            data: reponsePubliqueMinimale(studentData, 'certificat_scolarite'),
            date_verification: new Date().toISOString()
        });

    } catch (error) {
        // Journalisation filtrée : une erreur PostgreSQL porte `detail` et `where`,
        // qui peuvent contenir des valeurs de colonnes. Voir journalSecurite.service.
        journaliserErreur(ROUTE_VERIFY, error, req);
        return res.status(500).json({
            success: false,
            message: 'Erreur lors de la vérification du certificat'
        });
    }
});

// Nouvelle route pour obtenir la liste des étudiants triés
router.get('/etudiants/departement/:departement_id', staffOnly, async (req, res) => {
    try {
        const { departement_id } = req.params;
        
        const students = await getAllStudentsByDepartement(departement_id);
        
        res.json({
            success: true,
            data: students,
            count: students.length
        });
        
    } catch (error) {
        console.error('❌ Erreur récupération étudiants:', error);
        res.status(500).json({
            success: false,
            message: 'Erreur lors de la récupération des étudiants'
        });
    }
});

// Nouvelle route pour obtenir les étudiants d'un groupe
router.get('/etudiants/groupe/:groupe_id', staffOnly, async (req, res) => {
    try {
        const { groupe_id } = req.params;
        
        const students = await getStudentsByGroupe(groupe_id);
        
        res.json({
            success: true,
            data: students,
            count: students.length
        });
        
    } catch (error) {
        console.error('❌ Erreur récupération étudiants du groupe:', error);
        res.status(500).json({
            success: false,
            message: 'Erreur lors de la récupération des étudiants du groupe'
        });
    }
});

// Route de santé du module
router.get('/health', (req, res) => {
    res.json({
        success: true,
        message: 'Module certificats opérationnel',
        timestamp: new Date().toISOString(),
        version: '1.0.0'
    });
});

module.exports = router;
// Signature « release » lue dans l'environnement (jamais de secret dans le dépôt).
// Variables : ANDROID_KEYSTORE_PATH, ANDROID_KEYSTORE_PASSWORD, ANDROID_KEY_ALIAS, ANDROID_KEY_PASSWORD.
// Sans ANDROID_KEYSTORE_PATH, le build « release » reste signé avec la clé de test d'Expo
// (APK d'essai) ; avec, il est signé avec votre clé d'upload (AAB du Play Store).
//
// Le plugin modifie le build.gradle généré par Expo. Si la structure de ce fichier change, il
// ÉCHOUE avec un message clair plutôt que de produire en silence un AAB signé avec la clé de test.
const { withAppBuildGradle } = require("expo/config-plugins");

const MARQUEUR = "ANDROID_KEYSTORE_PATH";

function appliquer(gradle) {
  if (gradle.includes(MARQUEUR)) return gradle; // déjà appliqué

  // 1. Ajoute signingConfigs.release à la suite de signingConfigs.debug.
  const apresSigning = gradle.replace(
    /(signingConfigs\s*\{\s*debug\s*\{[\s\S]*?\n\s{8}\}\n)(\s{4}\})/,
    `$1        release {
            if (System.getenv("ANDROID_KEYSTORE_PATH")) {
                storeFile file(System.getenv("ANDROID_KEYSTORE_PATH"))
                storePassword System.getenv("ANDROID_KEYSTORE_PASSWORD")
                keyAlias System.getenv("ANDROID_KEY_ALIAS")
                keyPassword System.getenv("ANDROID_KEY_PASSWORD")
            }
        }
$2`
  );
  if (apresSigning === gradle) {
    throw new Error("withReleaseSigning : bloc « signingConfigs { debug { … } } » introuvable dans build.gradle ; adapter plugins/withReleaseSigning.js au nouveau gabarit Expo.");
  }

  // 2. Dans buildTypes.release UNIQUEMENT (pas signingConfigs.release ni buildTypes.debug).
  const apresBuildType = apresSigning.replace(
    /(buildTypes\s*\{[\s\S]*?\n\s+release\s*\{[\s\S]*?)signingConfig signingConfigs\.debug/,
    `$1signingConfig System.getenv("ANDROID_KEYSTORE_PATH") ? signingConfigs.release : signingConfigs.debug`
  );
  if (apresBuildType === apresSigning) {
    throw new Error("withReleaseSigning : ligne « signingConfig signingConfigs.debug » du type de build release introuvable dans build.gradle ; adapter plugins/withReleaseSigning.js au nouveau gabarit Expo.");
  }

  // 3. Contrôle final : définition (signingConfigs.release) + usage (buildTypes.release).
  if ((apresBuildType.match(/ANDROID_KEYSTORE_PATH/g) || []).length < 3) {
    throw new Error("withReleaseSigning : la configuration de signature release est incomplète après modification de build.gradle.");
  }
  return apresBuildType;
}

module.exports = function withReleaseSigning(config) {
  return withAppBuildGradle(config, (cfg) => {
    cfg.modResults.contents = appliquer(cfg.modResults.contents);
    return cfg;
  });
};
module.exports.appliquer = appliquer; // exposé pour le test de simulation

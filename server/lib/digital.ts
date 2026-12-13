// Livres numériques : validation du fichier, jetons de téléchargement, règles d'accès.
//
// Tout ce qui est décidable sans réseau est ici, en fonctions pures testables : la détection du
// vrai type d'un fichier, le rejet des contenus actifs, la fabrication et le hachage des jetons,
// la validité d'un lien.
import crypto from "crypto";

export const BUCKET_LIVRES = "livres-prives";
export const TAILLE_MAX_OCTETS = 25 * 1024 * 1024;
export const VALIDITE_LIEN_JOURS = 7;
export const TELECHARGEMENTS_MAX = 5;
export const DUREE_URL_SIGNEE_SECONDES = 60;

export type TypeFichier = "application/pdf" | "application/epub+zip";
export type ResultatValidation = { ok: true; mime: TypeFichier } | { ok: false; raison: string };

function contient(buf: Buffer, motif: string): boolean {
  return buf.indexOf(motif, 0, "latin1") !== -1;
}

// Extensions refusées à l'intérieur d'un ePub : un livre n'a besoin que de texte, d'images, de
// styles et de polices. Un script ou un exécutable n'a rien à y faire.
const EXTENSIONS_INTERDITES = [".js", ".mjs", ".exe", ".dll", ".bat", ".cmd", ".sh", ".php", ".jar", ".msi", ".vbs", ".ps1", ".apk"];

// Noms des entrées d'une archive ZIP, lus dans le répertoire central.
function nomsDEntrees(buf: Buffer): string[] {
  const noms: string[] = [];
  let i = 0;
  while (true) {
    i = buf.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]), i);
    if (i === -1 || i + 46 > buf.length) break;
    const longueurNom = buf.readUInt16LE(i + 28);
    const longueurExtra = buf.readUInt16LE(i + 30);
    const longueurCommentaire = buf.readUInt16LE(i + 32);
    if (i + 46 + longueurNom > buf.length) break;
    noms.push(buf.subarray(i + 46, i + 46 + longueurNom).toString("utf8"));
    i += 46 + longueurNom + longueurExtra + longueurCommentaire;
  }
  return noms;
}

// Détermine le type RÉEL d'un fichier d'après ses octets (jamais d'après son nom ni le type
// annoncé par le navigateur, tous deux falsifiables) et refuse les contenus actifs.
export function validerFichierLivre(buf: Buffer): ResultatValidation {
  if (buf.length === 0) return { ok: false, raison: "Le fichier est vide." };
  if (buf.length > TAILLE_MAX_OCTETS) return { ok: false, raison: "Le fichier dépasse 25 Mo." };

  // PDF : signature %PDF- dans les premiers octets.
  if (buf.subarray(0, 1024).includes("%PDF-", 0, "latin1")) {
    // Les noms de clés PDF peuvent s'écrire avec des séquences #xx (« /Java#53cript »). Un
    // PDF qui en utilise pour ces clés actives est suspect en soi : on le refuse.
    const texte = buf.toString("latin1");
    if (/\/(Java#|Lau#|Open#)/.test(texte)) {
      return { ok: false, raison: "Ce PDF contient du contenu actif et ne peut pas être accepté." };
    }
    // Les clés courtes (/JS, /AA) sont suivies d'un délimiteur PDF : sans cela, trois octets
    // se retrouvent par hasard dans les flux compressés d'un gros fichier sain.
    const actif = ["/JavaScript", "/Launch", "/OpenAction", "/RichMedia", "/EmbeddedFile"].some((m) => contient(buf, m))
      || /\/(JS|AA)[\s<(\/\[]/.test(texte);
    if (actif) {
      return { ok: false, raison: "Ce PDF contient du contenu actif (script, lancement ou fichier incorporé) et ne peut pas être accepté." };
    }
    return { ok: true, mime: "application/pdf" };
  }

  // ePub : archive ZIP dont la PREMIÈRE entrée est « mimetype », non compressée, valant
  // « application/epub+zip ».
  if (buf.length > 60 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) {
    const longueurNom = buf.readUInt16LE(26);
    const longueurExtra = buf.readUInt16LE(28);
    const nom = buf.subarray(30, 30 + longueurNom).toString("utf8");
    const debut = 30 + longueurNom + longueurExtra;
    const contenu = buf.subarray(debut, debut + "application/epub+zip".length).toString("utf8");
    if (nom !== "mimetype" || contenu !== "application/epub+zip") {
      return { ok: false, raison: "Ce fichier n'est ni un PDF ni un ePub valide." };
    }
    for (const entree of nomsDEntrees(buf)) {
      const minuscule = entree.toLowerCase();
      if (entree.includes("..") || entree.startsWith("/") || EXTENSIONS_INTERDITES.some((ext) => minuscule.endsWith(ext))) {
        return { ok: false, raison: "Cet ePub contient un fichier non autorisé (script, exécutable ou chemin suspect)." };
      }
    }
    return { ok: true, mime: "application/epub+zip" };
  }

  return { ok: false, raison: "Format non pris en charge : envoyez un PDF ou un ePub." };
}

export function sha256Hex(data: Buffer | string): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

// Jeton de téléchargement : 32 octets aléatoires. Seul son empreinte est stockée : une fuite de
// la base ne permet donc pas de télécharger les livres.
export function genererJeton(): { jeton: string; hash: string } {
  const jeton = crypto.randomBytes(32).toString("hex");
  return { jeton, hash: sha256Hex(jeton) };
}

export const FORMAT_JETON = /^[a-f0-9]{64}$/;

// Un lien est valable VALIDITE_LIEN_JOURS jours après son émission et TELECHARGEMENTS_MAX fois.
export function lienUtilisable(
  etat: { emisLe: string | Date | null; telechargements: number },
  maintenant: Date = new Date()
): { ok: true } | { ok: false; raison: "expire" | "plafond" } {
  if (!etat.emisLe) return { ok: false, raison: "expire" };
  const emis = new Date(etat.emisLe).getTime();
  if (Number.isNaN(emis) || maintenant.getTime() > emis + VALIDITE_LIEN_JOURS * 24 * 3600 * 1000) {
    return { ok: false, raison: "expire" };
  }
  if (etat.telechargements >= TELECHARGEMENTS_MAX) return { ok: false, raison: "plafond" };
  return { ok: true };
}

// Chemin d'un fichier dans le bucket : « <idÉvénement>/<uuid> », sans extension ni nom fourni
// par l'utilisateur.
export function nouveauChemin(eventId: string): string {
  return `${eventId}/${crypto.randomUUID()}`;
}

export function cheminValide(eventId: string, chemin: unknown): chemin is string {
  if (typeof chemin !== "string") return false;
  const [dossier, nom, ...reste] = chemin.split("/");
  return reste.length === 0 && dossier === eventId && /^[0-9a-f-]{36}$/.test(nom ?? "");
}

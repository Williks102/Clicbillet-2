// Livres numériques : envoi du fichier (organisateur), téléchargement (acheteur), consultation
// (admin). Le fichier vit dans un bucket Supabase PRIVÉ ; il n'a jamais d'adresse publique. Un
// acheteur n'y accède que par un jeton à usage limité, converti en URL signée de 60 secondes.
import express from "express";
import { supabaseAdmin, isSupabaseEnabled, BOOKS_ENABLED } from "../lib/config.js";
import { requireRole, optionalAuth } from "../lib/auth.js";
import { makeSharedRateLimiter, quotaDisponible } from "../lib/rateLimiters.js";
import { runInBackground, echapperLike } from "../lib/utils.js";
import { emettreLienLivre } from "../lib/digitalDelivery.js";
import {
  BUCKET_LIVRES, TAILLE_MAX_OCTETS, DUREE_URL_SIGNEE_SECONDES, FORMAT_JETON,
  validerFichierLivre, sha256Hex, nouveauChemin, cheminValide, lienUtilisable
} from "../lib/digital.js";

const router = express.Router();

const limiteTelechargement = makeSharedRateLimiter("digital-download", 20, 15 * 60 * 1000, "Trop de téléchargements. Réessayez dans quelques minutes.");
const limiteRenvoi = makeSharedRateLimiter("digital-resend", 10, 15 * 60 * 1000, "Trop de demandes. Réessayez dans quelques minutes.");

const stockage = () => supabaseAdmin!.storage.from(BUCKET_LIVRES);

function indisponible(res: express.Response) {
  return res.status(404).json({ error: "Introuvable." });
}

function trace(action: string, details: Record<string, unknown>) {
  // Journal structuré (jamais le jeton ni le contenu du fichier).
  console.log(`[Livres] ${action} ${JSON.stringify(details)}`);
}

// Charge l'événement et vérifie que l'appelant en est propriétaire (ou admin) et qu'il s'agit
// bien d'un livre numérique.
async function evenementNumerique(req: express.Request, res: express.Response, eventId: string) {
  const user = (req as any).user;
  const { data: evt } = await supabaseAdmin!.from("events").select("id, organizer_id, product_type, status").eq("id", eventId).maybeSingle();
  if (!evt) { res.status(404).json({ error: "Produit introuvable." }); return null; }
  if (user.role !== "admin" && evt.organizer_id !== user.id) { res.status(403).json({ error: "Accès refusé." }); return null; }
  if ((evt.product_type || "event") !== "digital") { res.status(400).json({ error: "Ce produit n'est pas un livre numérique." }); return null; }
  return evt;
}

// --- Organisateur : 1/2, URL d'envoi signée ---------------------------------------------------
// Le fichier est envoyé DIRECTEMENT à Supabase Storage : le corps d'une requête vers une
// fonction Vercel est plafonné à environ 4,5 Mo, trop peu pour un livre.
router.post("/api/organizer/events/:id/digital-asset/init", requireRole("organizer", "admin"), async (req, res) => {
  if (!BOOKS_ENABLED || !isSupabaseEnabled || !supabaseAdmin) return indisponible(res);
  const user = (req as any).user;
  const evt = await evenementNumerique(req, res, req.params.id);
  if (!evt) return;
  if (!(await quotaDisponible(`digital-upload:${user.id}`, 10, 60 * 60))) {
    return res.status(429).json({ error: "Trop d'envois. Réessayez dans une heure." });
  }
  const chemin = nouveauChemin(evt.id);
  const { data, error } = await stockage().createSignedUploadUrl(chemin);
  if (error || !data) {
    console.error("[Livres] URL d'envoi impossible :", error?.message);
    return res.status(503).json({ error: "Envoi indisponible pour le moment (le bucket « livres-prives » existe-t-il ?)." });
  }
  res.json({ path: chemin, token: data.token, signedUrl: data.signedUrl, maxBytes: TAILLE_MAX_OCTETS });
});

// --- Organisateur : 2/2, validation du fichier envoyé -----------------------------------------
router.post("/api/organizer/events/:id/digital-asset/finalize", requireRole("organizer", "admin"), async (req, res) => {
  if (!BOOKS_ENABLED || !isSupabaseEnabled || !supabaseAdmin) return indisponible(res);
  const user = (req as any).user;
  const evt = await evenementNumerique(req, res, req.params.id);
  if (!evt) return;

  const { path: chemin, rightsConfirmed } = req.body || {};
  if (!cheminValide(evt.id, chemin)) {
    return res.status(400).json({ error: "Chemin de fichier invalide." });
  }
  // Le chemin du fichier actuellement en ligne n'est jamais supprimé ni « réenregistré » :
  // un échec de finalisation ne doit pas détruire le livre que les acheteurs téléchargent.
  const { data: enLigne } = await supabaseAdmin.from("digital_assets").select("storage_path").eq("event_id", evt.id).maybeSingle();
  if (enLigne?.storage_path === chemin) {
    return res.status(400).json({ error: "Ce fichier est déjà celui du produit : envoyez-en un nouveau." });
  }
  const supprimer = async () => { await stockage().remove([chemin]).catch(() => {}); };

  if (rightsConfirmed !== true) {
    await supprimer();
    return res.status(400).json({ error: "Vous devez confirmer détenir les droits de diffusion de ce livre." });
  }

  // Taille connue avant de télécharger quoi que ce soit.
  const nom = chemin.split("/")[1];
  const { data: listing } = await stockage().list(evt.id, { search: nom, limit: 1 });
  const taille = Number((listing?.[0] as any)?.metadata?.size);
  // Taille illisible = refus : sans elle, on ne peut pas borner la mémoire consommée.
  if (!Number.isFinite(taille) || taille <= 0 || taille > TAILLE_MAX_OCTETS) {
    await supprimer();
    return res.status(400).json({ error: "Fichier vide, illisible ou supérieur à 25 Mo." });
  }

  const { data: blob, error: dlErr } = await stockage().download(chemin);
  if (dlErr || !blob) {
    return res.status(400).json({ error: "Fichier introuvable : l'envoi a-t-il abouti ?" });
  }
  if (blob.size > TAILLE_MAX_OCTETS) {
    await supprimer();
    return res.status(400).json({ error: "Le fichier dépasse 25 Mo." });
  }
  const contenu = Buffer.from(await blob.arrayBuffer());
  const verdict = validerFichierLivre(contenu);
  if (verdict.ok === false) {
    await supprimer();
    trace("fichier refusé", { eventId: evt.id, user: user.id, raison: verdict.raison });
    return res.status(400).json({ error: verdict.raison });
  }

  // Le contenu va changer : un produit approuvé repasse d'abord en modération, AVANT que le
  // nouveau fichier soit en ligne, sinon des acheteurs téléchargeraient un fichier non relu.
  let repasseEnModeration = false;
  if (evt.status === "approved") {
    const { error: modErr } = await supabaseAdmin.from("events").update({ status: "pending" }).eq("id", evt.id);
    if (modErr) {
      await supprimer();
      console.error("[Livres] Remise en modération impossible :", modErr.message);
      return res.status(503).json({ error: "Remplacement impossible pour le moment. Réessayez." });
    }
    repasseEnModeration = true;
  }

  const ancien = enLigne;
  const { error: upErr } = await supabaseAdmin.from("digital_assets").upsert({
    event_id: evt.id,
    storage_path: chemin,
    mime_type: verdict.mime,
    size_bytes: contenu.length,
    sha256: sha256Hex(contenu),
    rights_confirmed_at: new Date().toISOString(),
    rights_confirmed_by: user.id
  }, { onConflict: "event_id" });
  if (upErr) {
    await supprimer();
    console.error("[Livres] Enregistrement du fichier impossible :", upErr.message);
    return res.status(503).json({ error: "Enregistrement impossible (la migration « produits-livres » est-elle appliquée ?)." });
  }
  if (ancien?.storage_path && ancien.storage_path !== chemin) {
    await stockage().remove([ancien.storage_path]).catch(() => {});
  }
  trace("fichier enregistré", { eventId: evt.id, user: user.id, mime: verdict.mime, octets: contenu.length, remodere: repasseEnModeration });
  res.json({ ok: true, mime: verdict.mime, sizeBytes: contenu.length, backToModeration: repasseEnModeration });
});

// --- Admin : consulter le fichier avant approbation -------------------------------------------
// Sous /api/admin : authentification, rôle admin, 2FA et journal d'audit s'appliquent déjà.
router.get("/api/admin/events/:id/digital-asset-url", async (req, res) => {
  if (!BOOKS_ENABLED || !isSupabaseEnabled || !supabaseAdmin) return indisponible(res);
  const { data: asset } = await supabaseAdmin.from("digital_assets").select("*").eq("event_id", req.params.id).maybeSingle();
  if (!asset) return res.status(404).json({ error: "Aucun fichier pour ce produit." });
  const { data, error } = await stockage().createSignedUrl(asset.storage_path, 300);
  if (error || !data) return res.status(503).json({ error: "Lien indisponible." });
  res.json({ url: data.signedUrl, mime: asset.mime_type, sizeBytes: asset.size_bytes, sha256: asset.sha256, rightsConfirmedAt: asset.rights_confirmed_at });
});

// --- Acheteur : page d'accueil du lien (sans effet) -------------------------------------------
router.get("/telecharger/:jeton", limiteTelechargement, (req, res) => {
  if (!BOOKS_ENABLED) return res.status(404).send("Introuvable.");
  const jeton = req.params.jeton;
  if (!FORMAT_JETON.test(jeton)) return res.status(404).send("Lien invalide.");
  res.set("Cache-Control", "no-store");
  res.set("Referrer-Policy", "no-referrer");
  res.type("html").send(`<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Télécharger votre livre</title></head>
<body style="font-family:Arial,sans-serif;background:#f4f4f5;margin:0;padding:32px 16px"><div style="max-width:440px;margin:0 auto;background:#fff;border:1px solid #e5e7eb;border-radius:14px;padding:28px;text-align:center">
<h1 style="font-size:20px;margin:0 0 12px;color:#0f172a">Votre livre est prêt</h1>
<p style="color:#374151;font-size:14px;line-height:1.6">Cliquez sur le bouton pour lancer le téléchargement. Ce lien est personnel et limité en nombre de téléchargements.</p>
<a href="/api/digital/download/${jeton}" style="display:inline-block;margin-top:12px;background:#ea580c;color:#fff;font-weight:bold;padding:12px 26px;border-radius:8px;text-decoration:none">Télécharger</a></div></body></html>`);
});

// --- Acheteur : téléchargement ----------------------------------------------------------------
router.get("/api/digital/download/:jeton", limiteTelechargement, async (req, res) => {
  if (!BOOKS_ENABLED || !isSupabaseEnabled || !supabaseAdmin) return indisponible(res);
  const jeton = req.params.jeton;
  // Réponse identique pour « jeton inconnu », « billet non payé » ou « mauvais format » : rien
  // à apprendre pour qui essaie des valeurs.
  if (!FORMAT_JETON.test(jeton)) return indisponible(res);
  const hash = sha256Hex(jeton);

  if (!(await quotaDisponible(`digital-token:${hash}`, 10, 60 * 60))) {
    return res.status(429).json({ error: "Trop de téléchargements pour ce lien. Réessayez plus tard." });
  }

  const { data: billet } = await supabaseAdmin
    .from("tickets")
    .select("id, event_id, transaction_ref, download_count, download_issued_at")
    .eq("download_token_hash", hash)
    .maybeSingle();
  if (!billet || !String(billet.transaction_ref || "").startsWith("PAID-")) return indisponible(res);

  const etat = lienUtilisable({ emisLe: billet.download_issued_at, telechargements: Number(billet.download_count) || 0 });
  if (etat.ok === false) {
    return res.status(410).json({ error: etat.raison === "plafond"
      ? "Vous avez atteint le nombre maximal de téléchargements. Demandez un nouveau lien depuis la page du livre."
      : "Ce lien a expiré. Demandez un nouveau lien depuis la page du livre." });
  }

  const { data: asset } = await supabaseAdmin.from("digital_assets").select("storage_path").eq("event_id", billet.event_id).maybeSingle();
  if (!asset) return indisponible(res);

  // Compteur incrémenté de façon conditionnelle à la valeur lue : de deux requêtes simultanées
  // sur le dernier téléchargement autorisé, une seule passe.
  const { data: incremente } = await supabaseAdmin
    .from("tickets")
    .update({ download_count: Number(billet.download_count) + 1 })
    .eq("id", billet.id)
    .eq("download_count", billet.download_count)
    .select("id")
    .maybeSingle();
  if (!incremente) {
    return res.status(429).json({ error: "Téléchargement déjà en cours pour ce lien. Réessayez." });
  }

  const { data: signe, error } = await stockage().createSignedUrl(asset.storage_path, DUREE_URL_SIGNEE_SECONDES, { download: true });
  if (error || !signe) {
    // Le téléchargement n'a pas eu lieu : on rend la tentative.
    await supabaseAdmin.from("tickets").update({ download_count: Number(billet.download_count) }).eq("id", billet.id);
    return res.status(503).json({ error: "Téléchargement indisponible pour le moment. Réessayez." });
  }

  runInBackground(Promise.resolve(supabaseAdmin.from("digital_downloads").insert({ ticket_id: billet.id, ip: req.ip || null })).then(() => {}));
  res.set("Cache-Control", "no-store");
  res.set("Referrer-Policy", "no-referrer");
  res.redirect(302, signe.signedUrl);
});

// --- Acheteur : nouveau lien ------------------------------------------------------------------
// Réponse toujours identique, que l'adresse ait acheté ou non : aucune énumération possible.
//
// Un nouveau lien REMPLACE l'ancien (seul le hachage du dernier jeton est conservé). Pour qu'un
// tiers connaissant l'adresse d'un acheteur ne puisse pas casser son lien :
//  - connecté avec CETTE adresse : on renouvelle toujours (c'est le propriétaire) ;
//  - anonyme : on ne renouvelle que si le lien actuel est inutilisable (expiré, plafond atteint
//    ou jamais émis). Un lien encore valide n'est jamais touché, et le quota n'est consommé
//    que lorsqu'un renvoi a réellement lieu.
router.post("/api/digital/resend", limiteRenvoi, optionalAuth, async (req, res) => {
  const reponse = { message: "Si cette adresse a acheté un livre numérique, un nouveau lien vient de lui être envoyé." };
  if (!BOOKS_ENABLED || !isSupabaseEnabled || !supabaseAdmin) return res.json(reponse);
  const email = String(req.body?.email || "").trim().toLowerCase();
  if (!/^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(email) || email.length > 254) return res.json(reponse);
  const proprietaire = Boolean(req.user?.email) && req.user!.email.trim().toLowerCase() === email;

  const { data: billets } = await supabaseAdmin
    .from("tickets")
    .select("id, buyer_name, buyer_email, event_id, event_title, download_count, download_issued_at")
    .ilike("buyer_email", echapperLike(email))
    .like("transaction_ref", "PAID-%")
    .limit(50);
  const ids = Array.from(new Set((billets || []).map((b: any) => b.event_id)));
  if (ids.length === 0) return res.json(reponse);

  const { data: numeriques } = await supabaseAdmin.from("events").select("id").in("id", ids).eq("product_type", "digital");
  const autorises = new Set((numeriques || []).map((e: any) => e.id));
  const aRenvoyer = (billets || [])
    .filter((b: any) => autorises.has(b.event_id))
    .filter((b: any) => proprietaire || !lienUtilisable({ emisLe: b.download_issued_at, telechargements: Number(b.download_count) || 0 }).ok)
    .slice(0, 5);
  if (aRenvoyer.length === 0) return res.json(reponse);

  const cle = proprietaire ? `digital-resend-owner:${req.user!.id}` : `digital-resend:${email}`;
  if (!(await quotaDisponible(cle, 1, 60 * 60))) return res.json(reponse);
  for (const b of aRenvoyer) {
    runInBackground(emettreLienLivre({ id: b.id, buyerEmail: b.buyer_email, buyerName: b.buyer_name, title: b.event_title }).then(() => {}));
  }
  res.json(reponse);
});

export default router;

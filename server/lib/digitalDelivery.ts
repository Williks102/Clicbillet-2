// Émission des liens de téléchargement des livres numériques. Appelé uniquement APRÈS la
// confirmation d'un paiement (cf. paymentConfirmation.ts) ou à la demande d'un nouveau lien.
import { supabase, isSupabaseEnabled, APP_ORIGIN, BOOKS_ENABLED } from "./config.js";
import { sendBookDeliveryEmail } from "./email.js";
import { genererJeton, VALIDITE_LIEN_JOURS, TELECHARGEMENTS_MAX } from "./digital.js";

// Génère un jeton NEUF pour un billet payé, l'enregistre (empreinte seulement) en remettant le
// compteur à zéro, et envoie le lien par e-mail. L'ancien jeton cesse de fonctionner.
// Retourne false si rien n'a pu être émis (Supabase absent, mise à jour refusée).
export async function emettreLienLivre(ticket: { id: string; buyerEmail: string; buyerName: string; title: string }): Promise<boolean> {
  if (!BOOKS_ENABLED || !isSupabaseEnabled || !supabase) return false;
  const { jeton, hash } = genererJeton();
  const { data, error } = await supabase
    .from("tickets")
    .update({ download_token_hash: hash, download_count: 0, download_issued_at: new Date().toISOString() })
    .eq("id", ticket.id)
    .like("transaction_ref", "PAID-%")
    .select("id")
    .maybeSingle();
  if (error || !data) {
    console.error(`[Livres] Émission du lien impossible pour ${ticket.id} :`, error?.message ?? "billet non payé");
    return false;
  }
  await sendBookDeliveryEmail({
    buyerEmail: ticket.buyerEmail,
    buyerName: ticket.buyerName,
    title: ticket.title,
    pageUrl: `${APP_ORIGIN}/telecharger/${jeton}`,
    validityDays: VALIDITE_LIEN_JOURS,
    maxDownloads: TELECHARGEMENTS_MAX
  });
  return true;
}

// Billets d'un groupe de commande dont l'événement est un livre numérique : on émet un lien par
// billet payé. Les erreurs sont journalisées sans jamais faire échouer la confirmation du
// paiement (l'acheteur peut redemander son lien).
export async function livrerCommandeNumerique(group: Array<{ id?: string; buyerEmail: string; buyerName: string; eventTitle: string }>): Promise<void> {
  for (const t of group) {
    if (!t.id) continue;
    try {
      const ok = await emettreLienLivre({ id: t.id, buyerEmail: t.buyerEmail, buyerName: t.buyerName, title: t.eventTitle });
      if (!ok) console.error(`[Livres] ALERTE : lien non émis pour le billet ${t.id} (paiement confirmé). L'acheteur doit redemander son lien.`);
    } catch (err: any) {
      console.error("[Livres] Livraison échouée :", err.message);
    }
  }
}

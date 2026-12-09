// Expiration des réservations non payées (billets "PENDING-") et libération du stock retenu.
//
// Partagée par le cron (/api/cron/expire-pending-tickets) ET par le tunnel d'achat. Pourquoi
// le tunnel d'achat : le stock n'est rendu que par cette expiration, et le cron dépend d'un
// planificateur externe qui peut s'arrêter sans que personne ne le voie. Un attaquant (ou un
// simple abandon massif) qui réserve toutes les places sans payer les bloquerait alors pour
// toujours. En relançant l'expiration pour CET événement dès qu'un achat échoue faute de
// places, le stock se libère de lui-même, cron ou pas.
import { isSupabaseEnabled, supabase, PENDING_TICKET_EXPIRY_MINUTES } from "./config.js";
import { runInBackground } from "./utils.js";
import { sendReservationExpiredEmail } from "./email.js";
import { releaseWaitingRoomSlot } from "./waitingRoom.js";
import { groupTicketsByOrder, ticketEmailShape } from "./paymentConfirmation.js";

const TAILLE_LOT = 20;

export async function expirerBilletsEnAttente(options: { eventId?: string } = {}): Promise<number> {
  if (!isSupabaseEnabled || !supabase) return 0;

  const cutoffIso = new Date(Date.now() - PENDING_TICKET_EXPIRY_MINUTES * 60 * 1000).toISOString();
  let requete = supabase
    .from("tickets")
    .select("*")
    .like("transaction_ref", "PENDING-%")
    .lt("purchase_date", cutoffIso);
  if (options.eventId) requete = requete.eq("event_id", options.eventId);

  const { data: perimes, error } = await requete;
  if (error) {
    console.error("[Expiry] Erreur récupération billets PENDING expirés:", error.message);
    throw error;
  }
  if (!perimes || perimes.length === 0) return 0;

  // 1. On bascule d'abord, de façon CONDITIONNELLE à l'état lu (WHERE transaction_ref = valeur lue).
  //    Un paiement confirmé entre la lecture et ici a déjà changé la référence : la ligne ne
  //    correspond plus, elle n'est ni expirée ni libérée. Avant, on rendait le stock puis on
  //    écrasait sans condition : un billet tout juste payé repartait en "EXPIRED-" et sa place
  //    était revendue.
  const bascules: any[] = [];
  for (let i = 0; i < perimes.length; i += TAILLE_LOT) {
    const lot = perimes.slice(i, i + TAILLE_LOT);
    const resultats = await Promise.all(lot.map(async (t: any) => {
      const nouvelleRef = String(t.transaction_ref).replace("PENDING-", "EXPIRED-");
      const { data } = await supabase!
        .from("tickets")
        .update({ transaction_ref: nouvelleRef })
        .eq("id", t.id)
        .eq("transaction_ref", t.transaction_ref)
        .select("id")
        .maybeSingle();
      return data ? t : null;
    }));
    bascules.push(...resultats.filter(Boolean));
  }
  if (bascules.length === 0) return 0;

  // 2. On ne rend que les places des billets réellement basculés. Le détail par catégorie est
  //    nécessaire : les plafonds par tarif ont leur propre compteur.
  const parEvenement: Record<string, { total: number; tiers: Record<string, number> }> = {};
  for (const t of bascules) {
    const q = Number(t.quantity || 1);
    const e = (parEvenement[t.event_id] ||= { total: 0, tiers: {} });
    e.total += q;
    const tier = String(t.tier || "").toLowerCase();
    if (tier) e.tiers[tier] = (e.tiers[tier] || 0) + q;
  }
  for (const [eventId, { total, tiers }] of Object.entries(parEvenement)) {
    const { error: releaseError } = await supabase.rpc("release_tickets", {
      p_event_id: eventId,
      p_qty: total,
      p_items: Object.entries(tiers).map(([tier, quantity]) => ({ tier, quantity }))
    });
    if (releaseError) console.error(`[Expiry] Places non rendues pour ${eventId} :`, releaseError.message);
  }

  for (const t of bascules) {
    runInBackground(releaseWaitingRoomSlot(t.event_id, t.buyer_id));
  }
  const formes = bascules.map((t: any) => ticketEmailShape({ source: "supabase" as const, raw: t }));
  for (const groupe of groupTicketsByOrder(formes)) {
    runInBackground(sendReservationExpiredEmail(groupe[0]));
  }

  console.log(`[Expiry] ${bascules.length} billet(s) PENDING expiré(s)${options.eventId ? ` pour ${options.eventId}` : ""} (délai ${PENDING_TICKET_EXPIRY_MINUTES} min).`);
  return bascules.length;
}

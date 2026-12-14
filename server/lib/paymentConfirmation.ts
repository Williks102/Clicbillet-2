import { isSupabaseEnabled, supabase, BOOKS_ENABLED } from "./config.js";
import { getDB, saveDB } from "./db.js";
import { runInBackground } from "./utils.js";
import { sendTicketEmail, sendPaymentFailedEmail, sendOrganizerSaleEmail } from "./email.js";
import { releaseWaitingRoomSlot } from "./waitingRoom.js";
import { livrerCommandeNumerique } from "./digitalDelivery.js";

// Callback / Webhook endpoint pour recevoir les notifications de Paystack
export function normalizeReferenceIdentifier(value: any): string | null {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  if (!text) return null;
  return text.split(/[?&]/)[0].trim();
}

/**
 * RÉSOLUTION + CONFIRMATION DE PAIEMENT PAR RÉFÉRENCE
 *
 * Une commande (order_id, format ORD-xxxxx, c'est la référence Paystack) peut
 * regrouper plusieurs lignes "tickets" (un type de billet par ligne, ex: 2 Standard + 1 VIP).
 * Ces trois fonctions sont partagées par les trois points d'entrée qui confirment un
 * paiement : le webhook Paystack, la simulation dev, et la validation manuelle admin —
 * avant cette factorisation chacun dupliquait sa propre logique de recherche/mise à jour,
 * ce qui aurait rendu très facile d'oublier l'un des trois lors du passage au multi-types.
 *
 * findTicketsByReference cherche par order_id en priorité, avec repli sur id/transaction_ref
 * pour les anciens billets créés avant l'introduction des commandes (order_id NULL).
 */
export interface ResolvedTicket {
  source: "supabase" | "local";
  raw: any;
}

export async function findTicketsByReference(candidates: Array<string | null | undefined>): Promise<ResolvedTicket[]> {
  const cleaned = Array.from(new Set(candidates.filter((c): c is string => !!c)));
  if (cleaned.length === 0) return [];

  if (isSupabaseEnabled && supabase) {
    try {
      const orClause = cleaned
        .flatMap((ref) => [`order_id.eq.${ref}`, `id.eq.${ref}`, `transaction_ref.eq.${ref}`])
        .join(",");
      const { data, error } = await supabase.from("tickets").select("*").or(orClause);
      if (!error && data && data.length > 0) {
        return data.map((raw: any) => ({ source: "supabase" as const, raw }));
      }
      if (error) {
        console.error("[Payment Reference Lookup] Erreur Supabase :", error.message);
      }
    } catch (err: any) {
      console.error("[Payment Reference Lookup] Exception Supabase :", err.message || err);
    }
  }

  const db = getDB();
  const local = (db.tickets || []).filter((t: any) =>
    cleaned.some((ref) => t.orderId === ref || t.id === ref || t.transactionRef === ref)
  );
  return local.map((raw: any) => ({ source: "local" as const, raw }));
}

// Total attendu d'une commande, en XOF, RECALCULÉ depuis les billets réellement enregistrés
// (price_paid est le prix unitaire par ligne, posé côté serveur à la commande d'après la
// grille tarifaire de l'événement — jamais d'après le navigateur). C'est la seule valeur de
// référence fiable pour contrôler un encaissement.
export function expectedOrderTotalXof(resolvedTickets: ResolvedTicket[]): number {
  return resolvedTickets.reduce((sum, { source, raw }) => {
    const unit = Number(source === "local" ? raw.pricePaid : raw.price_paid) || 0;
    const qty = Number(raw.quantity) || 1;
    return sum + unit * qty;
  }, 0);
}

export interface AmountCheck {
  ok: boolean;
  reason?: string;
  expectedSubunit: number;
  paidSubunit: number;
}

/**
 * Vérifie que le montant RÉELLEMENT encaissé par Paystack couvre le total attendu de la
 * commande. Indispensable : le montant envoyé à Paystack est fixé par le navigateur
 * (CheckoutModal.tsx), donc falsifiable — sans ce contrôle côté serveur, un acheteur peut
 * régler une somme dérisoire et se voir délivrer des billets au prix fort. Paystack exprime
 * les montants en sous-unité (×100), y compris pour le XOF.
 */
export function verifyPaidAmount(paystackData: any, resolvedTickets: ResolvedTicket[]): AmountCheck {
  const expectedSubunit = Math.round(expectedOrderTotalXof(resolvedTickets) * 100);
  const paidSubunit = Number(paystackData?.amount);
  const currency = String(paystackData?.currency || "").toUpperCase();

  if (!Number.isFinite(paidSubunit)) {
    return { ok: false, reason: "montant Paystack absent ou non numérique", expectedSubunit, paidSubunit: NaN };
  }
  // L'application est mono-devise (XOF) : un paiement dans une autre devise vaudrait un montant
  // nominal identique mais une valeur réelle moindre. On n'accepte que la devise attendue, et
  // on ne bloque pas quand Paystack ne la renvoie pas (champ optionnel selon les intégrations).
  if (currency && currency !== "XOF") {
    return { ok: false, reason: `devise inattendue (${currency})`, expectedSubunit, paidSubunit };
  }
  if (paidSubunit < expectedSubunit) {
    return { ok: false, reason: "montant insuffisant", expectedSubunit, paidSubunit };
  }
  return { ok: true, expectedSubunit, paidSubunit };
}

// Met en forme un ticket résolu (Supabase snake_case ou local déjà camelCase) au format
// attendu par sendTicketEmail/sendPaymentFailedEmail.
export function ticketEmailShape(resolved: ResolvedTicket): any {
  const t = resolved.raw;
  if (resolved.source === "local") return { orderId: t.orderId || t.id, ...t };
  return {
    id: t.id,
    orderId: t.order_id || t.id,
    buyerEmail: t.buyer_email,
    buyerName: t.buyer_name,
    eventTitle: t.event_title,
    eventDate: t.event_date,
    eventTime: t.event_time,
    eventVenue: t.event_venue,
    tier: t.tier,
    quantity: t.quantity,
    qrCodeData: t.qr_code_data
  };
}

// Regroupe des billets individuels par commande (order_id, avec repli sur l'id du billet
// pour les anciens billets pré-migration sans order_id) pour n'envoyer qu'un seul email par
// commande au lieu d'un email par billet.
export function groupTicketsByOrder(shapedTickets: any[]): any[][] {
  const groups = new Map<string, any[]>();
  for (const t of shapedTickets) {
    const key = String(t.orderId);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(t);
  }
  return Array.from(groups.values());
}

// Confirme (PENDING- -> PAID-) tous les tickets résolus qui sont encore en attente.
// Idempotent par construction : un ticket déjà confirmé (transaction_ref ne commence plus
// par "PENDING-") est silencieusement ignoré, pour ne pas renvoyer l'email de billet à
// chaque retry du webhook Paystack. Retourne le nombre de tickets effectivement confirmés.
export async function confirmPaymentForTickets(resolvedTickets: ResolvedTicket[]): Promise<number> {
  let confirmedCount = 0;
  // findTicketsByReference() a sa propre copie en mémoire de db.json (un getDB() distinct) :
  // on ne peut pas muter resolved.raw pour les tickets locaux et sauvegarder, ça mute un objet
  // orphelin. On recharge une copie fraîche ici et on mute CETTE copie-là, par id.
  const hasLocal = resolvedTickets.some((r) => r.source === "local");
  const db = hasLocal ? getDB() : null;
  const newlyConfirmed: any[] = [];

  for (const resolved of resolvedTickets) {
    const t = resolved.raw;
    const currentRef = String(resolved.source === "supabase" ? t.transaction_ref : t.transactionRef) || "";
    if (!currentRef.startsWith("PENDING-")) continue;
    const newRef = currentRef.replace("PENDING-", "PAID-");

    if (resolved.source === "supabase" && supabase) {
      // Conditionnelle à l'état lu : si l'expiration (cron ou tunnel d'achat) a basculé ce billet
      // en "EXPIRED-" entre la lecture et ici, la ligne ne correspond plus et on ne la ressuscite
      // pas — sa place a déjà été rendue au stock et peut être revendue. Les deux écritures
      // (expiration, confirmation) portent la même condition : exactement une des deux gagne.
      const { data: majLigne, error } = await supabase
        .from("tickets")
        .update({ transaction_ref: newRef })
        .eq("id", t.id)
        .eq("transaction_ref", currentRef)
        .select("id")
        .maybeSingle();
      if (error) {
        console.error(`[Payment Confirmation] Échec mise à jour Supabase pour id=${t.id}:`, error.message);
        continue;
      }
      if (!majLigne) {
        console.warn(`[Payment Confirmation] Billet ${t.id} déjà modifié (expiré ou confirmé entre-temps) : non confirmé ici.`);
        continue;
      }
      t.transaction_ref = newRef;
      runInBackground(releaseWaitingRoomSlot(t.event_id, t.buyer_id));
    } else if (db) {
      const localTicket = (db.tickets || []).find((lt: any) => lt.id === t.id);
      if (!localTicket) {
        console.error(`[Payment Confirmation] Ticket local id=${t.id} introuvable lors de la sauvegarde.`);
        continue;
      }
      localTicket.transactionRef = newRef;
      runInBackground(releaseWaitingRoomSlot(localTicket.eventId, localTicket.buyerId));
    }

    newlyConfirmed.push({
      ...ticketEmailShape(resolved),
      eventId: resolved.source === "supabase" ? t.event_id : t.eventId,
      pricePaid: Number((resolved.source === "supabase" ? t.price_paid : t.pricePaid) ?? 0)
    });
    confirmedCount++;
  }

  if (db) saveDB(db);

  // Un seul email de confirmation par commande, listant le QR code de chaque billet, plutôt
  // qu'un email par billet (cf. /api/checkout : une commande = N lignes "tickets" désormais).
  for (const group of groupTicketsByOrder(newlyConfirmed)) {
    const first = group[0];

    // Type de produit de l'événement : un livre numérique reçoit un LIEN de téléchargement (pas
    // de QR d'entrée), un livre à retirer un QR avec le texte « retrait ». Sans la colonne
    // product_type (base non migrée) on retombe sur le comportement d'un événement ordinaire.
    let typeProduit = "event";
    let finRetrait: string | null = null;
    if (BOOKS_ENABLED && isSupabaseEnabled && supabase) {
      // Une erreur transitoire ne doit pas faire passer un livre numérique pour un événement
      // (il recevrait un e-mail de billet sans lien) : on réessaie, puis on alerte bruyamment.
      let evt: any = null;
      let echec: any = null;
      for (let essai = 1; essai <= 3; essai++) {
        const r = await supabase.from("events").select("product_type, end_date").eq("id", first.eventId).maybeSingle();
        if (!r.error) { evt = r.data; echec = null; break; }
        echec = r.error;
        await new Promise((ok) => setTimeout(ok, 300 * essai));
      }
      if (echec) {
        console.error(`[Livres] ALERTE : type de produit illisible pour l'événement ${first.eventId} (${echec.message}). Commande ${first.id ?? "?"} traitée comme un événement ordinaire ; si c'est un livre numérique, l'acheteur doit redemander son lien.`);
      }
      typeProduit = evt?.product_type || "event";
      finRetrait = evt?.end_date ?? null;
    }

    if (typeProduit === "digital") {
      runInBackground(livrerCommandeNumerique(group));
    } else {
      runInBackground(sendTicketEmail({
        buyerEmail: first.buyerEmail,
        buyerName: first.buyerName,
        eventTitle: first.eventTitle,
        eventDate: first.eventDate,
        eventTime: first.eventTime,
        eventVenue: first.eventVenue,
        tickets: group.map((t) => ({ tier: t.tier, qrCodeData: t.qrCodeData })),
        productType: typeProduit,
        pickupUntil: finRetrait
      }));
    }

    // L'organisateur n'est prévenu d'une vente qu'ICI, une fois le paiement confirmé — et non à la
    // création de la commande : sinon n'importe qui, sans payer, pouvait inonder sa boîte de
    // fausses « nouvelles ventes » (et lui faire croire à un chiffre d'affaires inexistant).
    runInBackground(notifierVenteOrganisateur(group));
  }

  return confirmedCount;
}

// Prévient l'organisateur d'une vente confirmée (commande = un groupe de billets).
export async function notifierVenteOrganisateur(group: any[]): Promise<void> {
  const first = group[0];
  const quantity = group.length;
  const pricePaid = group.reduce((sum, t) => sum + (Number(t.pricePaid) || 0), 0);
  try {
    let organizerEmail: string | undefined;
    let organizerName = "";
    if (isSupabaseEnabled && supabase) {
      const { data: evt } = await supabase.from("events").select("organizer_id, organizer_name").eq("id", first.eventId).maybeSingle();
      if (!evt) return;
      organizerName = evt.organizer_name || "";
      const { data: org } = await supabase.from("users").select("email").eq("id", evt.organizer_id).maybeSingle();
      organizerEmail = org?.email;
    } else {
      const db = getDB();
      const evt = (db.events || []).find((e: any) => e.id === first.eventId) as any;
      if (!evt) return;
      organizerName = evt.organizerName || "";
      organizerEmail = (db.users || []).find((u: any) => u.id === evt.organizerId)?.email;
    }
    if (!organizerEmail) return;
    await sendOrganizerSaleEmail(organizerEmail, organizerName, first.eventTitle, {
      buyerName: first.buyerName,
      quantity,
      pricePaid
    });
  } catch (err: any) {
    console.warn("[Email] Notification organisateur (vente) échouée :", err.message);
  }
}

export async function notifyPaymentFailedForTickets(resolvedTickets: ResolvedTicket[]): Promise<void> {
  const shaped = resolvedTickets.map(ticketEmailShape);
  for (const group of groupTicketsByOrder(shaped)) {
    runInBackground(sendPaymentFailedEmail(group[0]));
  }
}


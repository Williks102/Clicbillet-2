import crypto from "crypto";
import express from "express";
import { isSupabaseEnabled, supabase, supabaseAdmin } from "../lib/config.js";
import { getDB, saveDB } from "../lib/db.js";
import { requireAuth, requireRole } from "../lib/auth.js";
import { validateEvent, validateContactMessage } from "../lib/validators.js";
import { compterVendusParTarif, refusModificationTarifs } from "../lib/ticketTypes.js";
import { PASS_DESIGN_PAR_DEFAUT, fusionnerPassDesign } from "../lib/passDesign.js";
import { getCategories } from "../lib/categories.js";
import { runInBackground } from "../lib/utils.js";
import { sendOrganizerEventStatusEmail, sendAdminContactMessageEmail } from "../lib/email.js";
import { getDefaultCommissionRate } from "../lib/commission.js";
import { contactRateLimiter } from "../lib/rateLimiters.js";
import { findPublicEventById } from "../lib/socialPreview.js";

const router = express.Router();

// Formulaire de contact public (page /contact) : best-effort, comme tous les autres emails
// de ce projet — un souci d'envoi ne doit jamais empêcher le visiteur de recevoir une
// confirmation que son message a bien été reçu côté serveur.
router.post("/api/contact", contactRateLimiter, validateContactMessage, async (req: express.Request, res: express.Response) => {
  const { name, email, subject, message } = req.body;
  runInBackground(sendAdminContactMessageEmail({ name, email, subject, message }));
  res.json({ success: true });
});

// Référentiel des catégories : une seule source pour le formulaire organisateur ET les
// filtres du catalogue, qui divergeaient tant qu'ils étaient codés en dur chacun de leur côté.
// Mis en cache par le CDN — cette liste change au rythme des décisions éditoriales.
router.get("/api/categories", async (_req: express.Request, res: express.Response) => {
  res.set("Cache-Control", "public, max-age=300, stale-while-revalidate=3600");
  res.json(await getCategories());
});

// API Endpoints: Event Fetching
router.get("/api/events", async (req: express.Request, res: express.Response) => {
  const { includePending, category } = req.query;

  // Catalogue public (sans includePending) : identique pour tout visiteur anonyme, peut
  // être mis en cache par le CDN Vercel quelques secondes pour absorber le trafic sans
  // retaper Supabase à chaque requête. La variante includePending (événements non
  // approuvés) ne doit jamais être mise en cache publiquement.
  if (!includePending) {
    res.set("Cache-Control", "public, max-age=20, stale-while-revalidate=60");
  } else {
    res.set("Cache-Control", "no-store");
  }

  if (isSupabaseEnabled && supabase) {
    try {
      let query = supabase.from("events").select("*").order("created_at", { ascending: false });
      if (!includePending) {
        query = query.eq("status", "approved");
      }
      // Le paramètre ?category=<clé> était accepté puis ignoré : il filtre désormais
      // réellement, en base. Le catalogue restant filtré côté navigateur pour la réactivité,
      // ce filtre sert surtout aux appels directs à l'API et aux liens partagés.
      if (category) {
        query = query.eq("category_slug", String(category));
      }
      let { data, error } = await query;

      // Handle missing 'status' column in legacy Supabase schemas gracefully
      if (error && error.message.includes('status')) {
        const fallbackQuery = await supabase.from("events").select("*").order("created_at", { ascending: false });
        if (!fallbackQuery.error) {
           data = fallbackQuery.data;
           error = null;
        } else {
           throw fallbackQuery.error;
        }
      }

      if (error) throw error;

      // Places vendues par tarif, agrégées EN BASE (fonction get_public_events_tier_sold,
      // supabase_setup.sql section 12 — déjà utilisée par le catalogue lu directement depuis
      // le navigateur, cf. src/lib/publicEvents.ts).
      //
      // Cette route refaisait le comptage à la main en ramenant les billets un par un : l'API
      // REST de Supabase plafonnant à 1 000 lignes, les ventes au-delà n'étaient pas comptées
      // et chaque tarif paraissait donc plus disponible qu'il ne l'est. Sur une billetterie,
      // c'est le pire sens de l'erreur — on propose des places déjà vendues.
      const tierSoldByEvent: Record<string, Record<string, number>> = {};
      const { data: tierRows, error: tierErr } = await supabase.rpc("get_public_events_tier_sold");
      if (tierErr) {
        console.warn(`[Events] get_public_events_tier_sold indisponible (${tierErr.message}) : disponibilités par tarif non renseignées.`);
      }
      for (const row of tierRows || []) {
        if (!tierSoldByEvent[row.event_id]) tierSoldByEvent[row.event_id] = {};
        tierSoldByEvent[row.event_id][row.tier] = Number(row.sold) || 0;
      }

      // Alias public de chaque organisateur (si défini) : permet au frontend de rendre le
      // nom de l'organisateur cliquable vers sa page /o/:alias, sans requête par événement.
      const organizerAliasById: Record<string, string> = {};
      const organizerIds = [...new Set((data || []).map((e: any) => e.organizer_id).filter(Boolean))];
      if (organizerIds.length > 0) {
        const { data: organizerUsers } = await supabase
          .from("users")
          .select("id, organizer_alias")
          .in("id", organizerIds);
        for (const u of organizerUsers || []) {
          if (u.organizer_alias) organizerAliasById[u.id] = u.organizer_alias;
        }
      }

      // Map snake_case columns back to camelCase frontend expectations
      const mappedEvents = (data || []).map((e: any) => ({
        id: e.id,
        title: e.title,
        description: e.description,
        date: e.date,
        time: e.time,
        endDate: e.end_date ?? null,
        endTime: e.end_time ?? null,
        price: Number(e.price),
        ticketTypes: e.ticket_types,
        venue: e.venue,
        category: e.category,
        categorySlug: e.category_slug,
        banner: e.banner,
        ticketsSold: e.tickets_sold ?? 0,
        totalTickets: e.total_tickets,
        organizerId: e.organizer_id,
        organizerName: e.organizer_name,
        organizerAlias: organizerAliasById[e.organizer_id] || null,
        status: e.status || "approved",
        productType: e.product_type || "event",
        scheduledOnsale: e.scheduled_onsale,
        ticketsSoldByTier: tierSoldByEvent[e.id] || {}
      }));
      return res.json(mappedEvents);
    } catch (err: any) {
      console.error("[Supabase Error] Fetching events, falling back to local file DB:", err.message);
    }
  }

  const db = getDB();
  let events = db.events || [];
  if (!includePending) {
    events = events.filter((e: any) => e.status === "approved" || !e.status);
  }
  // Compute per-tier sold counts from local tickets
  const allTickets: any[] = db.tickets || [];
  const tierSoldLocal: Record<string, Record<string, number>> = {};
  for (const t of allTickets) {
    const ref = String(t.transactionRef || t.transaction_ref || "");
    if (ref.startsWith("PENDING-") || ref.startsWith("FAILED-")) continue;
    const eid = t.eventId || t.event_id;
    if (!tierSoldLocal[eid]) tierSoldLocal[eid] = {};
    const tierKey = String(t.tier || "standard").toLowerCase();
    tierSoldLocal[eid][tierKey] = (tierSoldLocal[eid][tierKey] || 0) + 1;
  }
  res.json(events.map((e: any) => {
    const organizerUser = (db.users || []).find((u: any) => u.id === e.organizerId) as any;
    return {
      ...e,
      organizerAlias: organizerUser?.organizerAlias || null,
      ticketsSoldByTier: tierSoldLocal[e.id] || {}
    };
  }));
});

// Affiche d'un événement servie comme une vraie image, pour l'aperçu de partage.
//
// Les bannières uploadées sont stockées en data: URI base64 (cf. src/lib/imageCompress.ts).
// Les robots d'aperçu (WhatsApp, Facebook...) refusent une image en data: URI dans og:image :
// il leur faut une URL http(s) qu'ils puissent aller chercher. Cet endpoint la leur fournit.
//
// Public et en lecture seule, comme le catalogue : il ne sert que des événements approuvés.
router.get("/api/events/:id/banner", async (req: express.Request, res: express.Response) => {
  const event = await findPublicEventById(String(req.params.id || ""));
  if (!event || !event.banner) {
    return res.status(404).json({ error: "Affiche introuvable." });
  }

  // Bannière déjà hébergée ailleurs : on renvoie le robot vers l'original plutôt que de
  // faire transiter l'image par nos serveurs.
  if (/^https?:\/\//i.test(event.banner)) {
    return res.redirect(302, event.banner);
  }

  const match = /^data:image\/([a-zA-Z0-9.+-]+);base64,(.+)$/.exec(event.banner);
  if (!match) {
    return res.status(404).json({ error: "Format d'affiche non pris en charge." });
  }

  const [, sousType, base64] = match;
  // Content-Type tiré d'une LISTE BLANCHE, jamais directement du data URI stocké : une
  // affiche enregistrée avant le durcissement de la validation pourrait être un SVG, que l'on
  // ne doit pas resservir comme document exécutable de même origine. Tout type hors liste
  // (svg+xml compris) est refusé ici aussi — double verrou avec la validation à l'écriture.
  const TYPES_SERVIS: Record<string, string> = {
    png: "image/png", jpeg: "image/jpeg", jpg: "image/jpeg",
    webp: "image/webp", gif: "image/gif", avif: "image/avif"
  };
  const contentType = TYPES_SERVIS[sousType.toLowerCase()];
  if (!contentType) {
    return res.status(404).json({ error: "Format d'affiche non pris en charge." });
  }

  const buffer = Buffer.from(base64, "base64");
  res.set("Content-Type", contentType);
  // Défense en profondeur : empêche le navigateur de « renifler » un autre type que celui
  // annoncé, et neutralise tout script/ressource si le contenu était malgré tout interprété
  // comme un document.
  res.set("X-Content-Type-Options", "nosniff");
  res.set("Content-Security-Policy", "default-src 'none'; sandbox");
  // Une affiche ne change quasiment jamais, et les robots la retéléchargent à chaque partage.
  res.set("Cache-Control", "public, max-age=86400, stale-while-revalidate=604800");
  res.send(buffer);
});

// Page publique organisateur (/o/:alias côté frontend) : nom, alias, bio, et ses
// événements approuvés. Public, aucune authentification requise — mêmes données que le
// catalogue général, simplement filtrées à un organisateur.
router.get("/api/organizers/:alias", async (req: express.Request, res: express.Response) => {
  const alias = String(req.params.alias || "").trim().toLowerCase();
  if (!alias) return res.status(404).json({ error: "Organisateur introuvable." });

  res.set("Cache-Control", "public, max-age=20, stale-while-revalidate=60");

  if (isSupabaseEnabled && supabase) {
    try {
      const { data: organizerUser, error: userError } = await supabase
        .from("users")
        .select("id, name, organizer_alias, organizer_bio")
        .ilike("organizer_alias", alias)
        .eq("role", "organizer")
        .maybeSingle();
      if (userError) throw userError;
      if (!organizerUser) return res.status(404).json({ error: "Organisateur introuvable." });

      const { data: events, error: eventsError } = await supabase
        .from("events")
        .select("*")
        .eq("organizer_id", organizerUser.id)
        .eq("status", "approved")
        .order("created_at", { ascending: false });
      if (eventsError) throw eventsError;

      const eventIds = (events || []).map((e: any) => e.id);
      const tierSoldByEvent: Record<string, Record<string, number>> = {};
      if (eventIds.length > 0) {
        const { data: tierTickets } = await supabase
          .from("tickets")
          .select("event_id, tier")
          .in("event_id", eventIds)
          .not("transaction_ref", "like", "PENDING-%")
          .not("transaction_ref", "like", "FAILED-%");
        for (const t of tierTickets || []) {
          if (!tierSoldByEvent[t.event_id]) tierSoldByEvent[t.event_id] = {};
          tierSoldByEvent[t.event_id][t.tier] = (tierSoldByEvent[t.event_id][t.tier] || 0) + 1;
        }
      }

      return res.json({
        organizer: {
          id: organizerUser.id,
          name: organizerUser.name,
          alias: organizerUser.organizer_alias,
          bio: organizerUser.organizer_bio || null,
        },
        events: (events || []).map((e: any) => ({
          id: e.id,
          title: e.title,
          description: e.description,
          date: e.date,
          time: e.time,
          endDate: e.end_date ?? null,
          endTime: e.end_time ?? null,
          price: Number(e.price),
          ticketTypes: e.ticket_types,
          venue: e.venue,
          category: e.category,
          categorySlug: e.category_slug,
          banner: e.banner,
          ticketsSold: e.tickets_sold ?? 0,
          totalTickets: e.total_tickets,
          organizerId: e.organizer_id,
          organizerName: e.organizer_name,
          status: e.status || "approved",
          scheduledOnsale: e.scheduled_onsale,
          ticketsSoldByTier: tierSoldByEvent[e.id] || {},
        })),
      });
    } catch (err: any) {
      console.error("[Supabase Error] Fetching organizer profile, falling back to local file DB:", err.message);
    }
  }

  const db = getDB();
  const dbUser = (db.users || []).find((u: any) =>
    u.role === "organizer" && String(u.organizerAlias || "").toLowerCase() === alias
  ) as any;
  if (!dbUser) return res.status(404).json({ error: "Organisateur introuvable." });

  const events = (db.events || []).filter((e: any) =>
    e.organizerId === dbUser.id && (e.status === "approved" || !e.status)
  );
  const allTickets: any[] = db.tickets || [];
  const tierSoldLocal: Record<string, Record<string, number>> = {};
  for (const t of allTickets) {
    const ref = String(t.transactionRef || t.transaction_ref || "");
    if (ref.startsWith("PENDING-") || ref.startsWith("FAILED-")) continue;
    const eid = t.eventId || t.event_id;
    if (!tierSoldLocal[eid]) tierSoldLocal[eid] = {};
    const tierKey = String(t.tier || "standard").toLowerCase();
    tierSoldLocal[eid][tierKey] = (tierSoldLocal[eid][tierKey] || 0) + 1;
  }

  res.json({
    organizer: { id: dbUser.id, name: dbUser.name, alias: dbUser.organizerAlias, bio: dbUser.organizerBio || null },
    events: events.map((e: any) => ({ ...e, ticketsSoldByTier: tierSoldLocal[e.id] || {} })),
  });
});

// Create Event Endpoint for Organizers
router.post("/api/events", requireAuth, requireRole("organizer", "admin"), validateEvent, async (req: express.Request, res: express.Response) => {
  const authUser = (req as any).user;
  const { title, description, date, time, endDate, endTime, price, ticketTypes, venue, category, banner, totalTickets, organizerName, scheduledOnsale, passDesign } = req.body;
  const productType: string = req.body.productType || "event";
  // Un organisateur ne peut créer un événement que pour lui-même ; un admin peut le créer
  // au nom d'un organisateur précis (organizerId du body), sinon pour lui-même par défaut.
  const organizerId = authUser.role === "admin" ? (req.body.organizerId || authUser.id) : authUser.id;

  if (!title || !date || !time || isNaN(price) || !venue || !category || !totalTickets || !organizerId) {
    return res.status(400).json({ error: "Veuillez remplir tous les champs obligatoires correctement." });
  }

  const newEventId = `evt-${crypto.randomUUID()}`;
  const bannerUrl = banner || "https://images.unsplash.com/photo-1540039155733-5bb30b53aa14?w=800&auto=format&fit=crop&q=60";

  if (isSupabaseEnabled && supabase) {
    try {
      let insertedData;
      let { data, error } = await supabase
        .from("events")
        .insert({
          id: newEventId,
          title,
          description: description || "Aucune description fournie.",
          date,
          time,
          end_date: endDate || null,
          end_time: endTime || null,
          price: Number(price),
          ticket_types: ticketTypes,
          venue,
          category,
          category_slug: req.body.categorySlug,
          banner: bannerUrl,
          tickets_sold: 0,
          total_tickets: Number(totalTickets),
          organizer_id: organizerId,
          organizer_name: organizerName || "Organisateur ClicBillet",
          status: 'pending',
          scheduled_onsale: Boolean(scheduledOnsale),
          pass_design: passDesign ?? PASS_DESIGN_PAR_DEFAUT,
          // Colonne ajoutée seulement pour les livres : une base sans la migration continue de
          // créer des événements normalement.
          ...(productType !== "event" ? { product_type: productType } : {})
        })
        .select()
        .single();

      // Un livre ne doit jamais être créé « sans son type » par le repli ci-dessous : il
      // deviendrait un événement ordinaire (QR masqué, date de fin implicite…).
      if (error && productType !== "event") {
        console.error("[Supabase Error] Création d'un produit livre :", error.message);
        return res.status(503).json({ error: "Création impossible pour le moment (la migration « produits-livres » est-elle appliquée ?)." });
      }

      // Repli pour les bases antérieures aux migrations : 'status' (section 5),
      // 'end_date'/'end_time' (section 20) ou 'pass_design' (section 29). On réinsère sans
      // ces colonnes plutôt que de renvoyer une 500 à l'organisateur.
      if (error && (error.message.includes('status') || error.message.includes('end_date') || error.message.includes('end_time') || error.message.includes('category_slug') || error.message.includes('pass_design'))) {
        const fallback = await supabase
          .from("events")
          .insert({
            id: newEventId,
            title,
            description: description || "Aucune description fournie.",
            date,
            time,
            price: Number(price),
            ticket_types: ticketTypes,
            venue,
            category,
            banner: bannerUrl,
            tickets_sold: 0,
            total_tickets: Number(totalTickets),
            organizer_id: organizerId,
            organizer_name: organizerName || "Organisateur ClicBillet"
          })
          .select()
          .single();
          
          if (fallback.error) throw fallback.error;
          data = fallback.data;
          error = null;
      }

      if (error) throw error;

      const mappedEvent = {
        id: data.id,
        title: data.title,
        description: data.description,
        date: data.date,
        time: data.time,
        endDate: data.end_date ?? null,
        endTime: data.end_time ?? null,
        price: Number(data.price),
        ticketTypes: data.ticket_types,
        venue: data.venue,
        category: data.category,
        categorySlug: data.category_slug,
        banner: data.banner,
        ticketsSold: data.tickets_sold,
        totalTickets: data.total_tickets,
        organizerId: data.organizer_id,
        organizerName: data.organizer_name,
        scheduledOnsale: data.scheduled_onsale,
        productType: data.product_type || "event",
        passDesign: fusionnerPassDesign(data.pass_design)
      };

      return res.status(201).json(mappedEvent);
    } catch (err: any) {
      console.error("[Supabase Error] Creating event, falling back to local file DB:", err.message);
    }
  }

  const db = getDB();
  const newEvent = {
    id: newEventId,
    title,
    description: description || "Aucune description fournie.",
    date,
    time,
    endDate: endDate || null,
    endTime: endTime || null,
    price: Number(price),
    ticketTypes,
    venue,
    category,
    categorySlug: req.body.categorySlug,
    productType,
    banner: bannerUrl,
    ticketsSold: 0,
    totalTickets: Number(totalTickets),
    organizerId,
    organizerName: organizerName || "Organisateur ClicBillet",
    passDesign: passDesign ?? PASS_DESIGN_PAR_DEFAUT
  };

  db.events.unshift(newEvent); // put on top
  saveDB(db);

  res.status(201).json(newEvent);
});

// Ventes par tarif d'un événement, telles qu'elles font foi pour protéger une modification
// de grille tarifaire. La colonne `tier_sold` est la référence : c'est elle que reserve_tickets
// avance sous le verrou de la ligne, donc elle inclut les places retenues par un paiement en
// cours. Sur une base où la section 25 n'a pas encore été jouée, on recompte depuis les
// billets — au mieux (l'API REST plafonne à 1 000 lignes), ce qui ne peut qu'assouplir le
// garde-fou, jamais bloquer à tort une modification légitime.
async function vendusParTarifSupabase(eventId: string, originalEvent: any): Promise<Record<string, number>> {
  const tierSold = originalEvent?.tier_sold;
  if (tierSold && typeof tierSold === "object" && !Array.isArray(tierSold)) {
    const compte: Record<string, number> = {};
    for (const [cle, valeur] of Object.entries(tierSold)) {
      compte[String(cle).toLowerCase()] = Number(valeur) || 0;
    }
    return compte;
  }

  const { data, error } = await supabase!
    .from("tickets")
    .select("tier, transaction_ref")
    .eq("event_id", eventId);
  if (error) {
    console.warn(`[Events] Ventes par tarif indisponibles pour ${eventId} (${error.message}).`);
    return {};
  }
  return compterVendusParTarif(data || []);
}

// Habillage du pass d'un événement, pour le formulaire de modification de l'organisateur.
//
// Endpoint dédié plutôt qu'un champ de plus sur /api/events : le logo et l'image de fond sont
// des data: URI, et le catalogue public renvoie TOUS les événements à chaque visiteur de
// l'accueil. Les y embarquer alourdirait la page la plus visitée du site pour une donnée dont
// seuls l'organisateur (ici) et l'acheteur (via /api/my-tickets) ont besoin.
router.get("/api/events/:id/pass-design", requireAuth, requireRole("organizer", "admin"), async (req: express.Request, res: express.Response) => {
  const authUser = (req as any).user;
  const { id } = req.params;
  res.set("Cache-Control", "no-store");

  if (isSupabaseEnabled && supabase) {
    try {
      const { data, error } = await supabase
        .from("events")
        .select("organizer_id, pass_design")
        .eq("id", id)
        .maybeSingle();

      if (error) throw error;
      if (!data) return res.status(404).json({ error: "Événement introuvable." });
      if (authUser.role !== "admin" && data.organizer_id !== authUser.id) {
        return res.status(403).json({ error: "Vous n'êtes pas autorisé à consulter cet événement." });
      }
      return res.json(fusionnerPassDesign(data.pass_design));
    } catch (err: any) {
      // Colonne absente (section 29 non jouée) : l'organisateur repart du thème par défaut
      // plutôt que de voir le formulaire refuser de s'ouvrir.
      console.warn(`[Events] Habillage du pass indisponible pour ${id} (${err.message}).`);
      return res.json(PASS_DESIGN_PAR_DEFAUT);
    }
  }

  const db = getDB();
  const event = (db.events || []).find((e: any) => e.id === id);
  if (!event) return res.status(404).json({ error: "Événement introuvable." });
  if (authUser.role !== "admin" && event.organizerId !== authUser.id) {
    return res.status(403).json({ error: "Vous n'êtes pas autorisé à consulter cet événement." });
  }
  res.json(fusionnerPassDesign((event as any).passDesign));
});

// Update/Modify Event Endpoint
router.put("/api/events/:id", requireAuth, requireRole("organizer", "admin"), validateEvent, async (req: express.Request, res: express.Response) => {
  const authUser = (req as any).user;
  const { id } = req.params;
  const { title, description, endDate, endTime, price, ticketTypes, venue, category, banner, totalTickets, scheduledOnsale, passDesign } = req.body;
  let { date, time } = req.body;

  if (!title || !date || !time || isNaN(price) || !venue || !category || !totalTickets) {
    return res.status(400).json({ error: "Veuillez remplir tous les champs obligatoires correctement." });
  }

  if (isSupabaseEnabled && supabase) {
    try {
      const { data: originalEvent, error: fetchErr } = await supabase
        .from("events")
        .select("*")
        .eq("id", id)
        .single();

      if (fetchErr || !originalEvent) {
        return res.status(404).json({ error: "Événement introuvable." });
      }

      // L'ownership se vérifie sur l'identité authentifiée, jamais sur un organizerId
      // fourni par le client (qui pourrait sinon usurper n'importe quel organisateur).
      if (authUser.role !== "admin" && originalEvent.organizer_id !== authUser.id) {
        return res.status(403).json({ error: "Vous n'êtes pas autorisé à modifier cet événement." });
      }

      // Le type de produit ne change jamais après la création. Pour un livre, la date de mise
      // en vente d'origine est conservée : la recalculer à chaque modification déplacerait
      // la fenêtre de scan.
      const typeOriginal: string = originalEvent.product_type || "event";
      if ((req.body.productType || "event") !== typeOriginal) {
        return res.status(409).json({ error: "Le type de produit ne peut pas être modifié." });
      }
      if (typeOriginal !== "event") {
        date = originalEvent.date;
        time = originalEvent.time;
      }

      const refusTarifs = refusModificationTarifs(
        originalEvent.ticket_types,
        ticketTypes,
        await vendusParTarifSupabase(id, originalEvent),
        { totalTickets: Number(totalTickets), ticketsSold: Number(originalEvent.tickets_sold) || 0 }
      );
      if (refusTarifs) {
        return res.status(409).json({ error: refusTarifs });
      }

      const bannerUrl = banner || originalEvent.banner;
      let { data, error } = await supabase
        .from("events")
        .update({
          title,
          description: description || "Aucune description fournie.",
          date,
          time,
          end_date: endDate || null,
          end_time: endTime || null,
          price: Number(price),
          ticket_types: ticketTypes,
          venue,
          category,
          category_slug: req.body.categorySlug,
          banner: bannerUrl,
          total_tickets: Number(totalTickets),
          ...(scheduledOnsale !== undefined ? { scheduled_onsale: Boolean(scheduledOnsale) } : {}),
          // Habillage absent du corps de la requête = inchangé (cf. validateEvent).
          ...(passDesign !== undefined ? { pass_design: passDesign } : {})
        })
        .eq("id", id)
        .select()
        .single();

      // Même prudence qu'à la création : sur une base où la section 27 (category_slug) ou 29
      // (pass_design) n'a pas encore été jouée, on réécrit sans ces clés plutôt que de refuser
      // la modification. Le libellé de catégorie, lui, est déjà canonique — la validation s'en
      // est chargée.
      if (error && (error.message.includes('category_slug') || error.message.includes('pass_design'))) {
        const repli = await supabase
          .from("events")
          .update({
            title,
            description,
            date,
            time,
            end_date: endDate || null,
            end_time: endTime || null,
            price: Number(price),
            ticket_types: ticketTypes,
            venue,
            category,
            banner: bannerUrl,
            total_tickets: Number(totalTickets),
            ...(scheduledOnsale !== undefined ? { scheduled_onsale: Boolean(scheduledOnsale) } : {})
          })
          .eq("id", id)
          .select()
          .single();
        data = repli.data;
        error = repli.error;
      }

      if (error) throw error;

      // Update associated tickets as well
      const { error: ticketSyncErr } = await supabase
        .from("tickets")
        .update({
          event_title: title,
          event_date: date,
          event_time: time,
          event_venue: venue
        })
        .eq("event_id", id);

      if (ticketSyncErr) {
        console.warn("Supabase Warning syncing tickets:", ticketSyncErr.message);
      }

      const mappedEvent = {
        id: data.id,
        title: data.title,
        description: data.description,
        date: data.date,
        time: data.time,
        endDate: data.end_date ?? null,
        endTime: data.end_time ?? null,
        price: Number(data.price),
        ticketTypes: data.ticket_types,
        venue: data.venue,
        category: data.category,
        categorySlug: data.category_slug,
        banner: data.banner,
        ticketsSold: data.tickets_sold,
        totalTickets: data.total_tickets,
        organizerId: data.organizer_id,
        organizerName: data.organizer_name,
        scheduledOnsale: data.scheduled_onsale,
        passDesign: fusionnerPassDesign(data.pass_design)
      };

      return res.json({ success: true, message: "Événement modifié avec succès !", event: mappedEvent });
    } catch (err: any) {
      console.error("[Supabase Error] Event update, falling back to local file DB:", err.message);
    }
  }

  const db = getDB();
  const event = db.events.find(e => e.id === id);

  if (!event) {
    return res.status(404).json({ error: "Événement introuvable." });
  }

  // Security check: must belong to correct organizer unless it is admin
  if (authUser.role !== "admin" && event.organizerId !== authUser.id) {
    return res.status(403).json({ error: "Vous n'êtes pas autorisé à modifier cet événement." });
  }

  const refusTarifsLocal = refusModificationTarifs(
    event.ticketTypes,
    ticketTypes,
    compterVendusParTarif((db.tickets || []).filter((t: any) => t.eventId === id)),
    { totalTickets: Number(totalTickets), ticketsSold: Number(event.ticketsSold) || 0 }
  );
  if (refusTarifsLocal) {
    return res.status(409).json({ error: refusTarifsLocal });
  }

  event.title = title;
  event.description = description || "Aucune description fournie.";
  event.date = date;
  event.time = time;
  event.endDate = endDate || null;
  event.endTime = endTime || null;
  event.price = Number(price);
  event.ticketTypes = ticketTypes;
  event.venue = venue;
  event.category = category;
  if (banner) {
    event.banner = banner;
  }
  if (passDesign !== undefined) {
    event.passDesign = passDesign;
  }
  event.totalTickets = Number(totalTickets);

  saveDB(db);

  // Sync event values into tickets as well if they exist
  db.tickets.forEach(t => {
    if (t.eventId === id) {
      t.eventTitle = title;
      t.eventDate = date;
      t.eventTime = time;
      t.eventVenue = venue;
    }
  });
  saveDB(db);

  res.json({ success: true, message: "Événement modifié avec succès !", event });
});

router.delete("/api/admin/events/:id", async (req: express.Request, res: express.Response) => {
  const { id } = req.params;
  const adminClient = supabaseAdmin;

  if (adminClient) {
    try {
      const { error } = await adminClient
        .from("events")
        .delete()
        .eq("id", id);

      if (error) throw error;
      return res.json({ success: true, message: "Événement de la plateforme supprimé avec succès." });
    } catch (err: any) {
      console.error("[Supabase Error] Deleting event, falling back to local file DB:", err.message);
    }
  }

  const db = getDB();
  const index = db.events.findIndex(e => e.id === id);
  if (index !== -1) {
    db.events.splice(index, 1);
    saveDB(db);
    return res.json({ success: true, message: "Événement de la plateforme supprimé avec succès." });
  }
  res.status(404).json({ error: "Événement introuvable." });
});


// --- Modération Events ---
router.patch("/api/admin/events/:id/status", async (req: express.Request, res: express.Response) => {
  const { id } = req.params;
  const { status } = req.body;
  if (!status || !["approved", "rejected"].includes(status)) return res.status(400).json({ error: "Statut invalide" });

  const adminClient = supabaseAdmin;
  if (adminClient) {
    try {
      // Un livre numérique ne s'approuve pas sans fichier rattaché : sinon des acheteurs
      // paieraient un produit qu'on ne pourrait pas leur livrer.
      if (status === "approved") {
        const { data: cible } = await adminClient.from("events").select("product_type").eq("id", id).maybeSingle();
        if (cible?.product_type === "digital") {
          const { data: fichier } = await adminClient.from("digital_assets").select("id").eq("event_id", id).maybeSingle();
          if (!fichier) {
            return res.status(409).json({ error: "Ce livre numérique n'a pas de fichier : impossible de l'approuver." });
          }
        }
      }
      const { data: updatedEvent, error } = await adminClient.from("events").update({ status }).eq("id", id).select().maybeSingle();
      if (error) {
         if (error.message.includes('status')) {
            throw new Error('Supabase column events.status is missing. Update supabase_setup.sql');
         }
         throw error;
      }

      if (updatedEvent) {
        try {
          const { data: organizerUser } = await adminClient
            .from("users")
            .select("email")
            .eq("id", updatedEvent.organizer_id)
            .maybeSingle();
          runInBackground(sendOrganizerEventStatusEmail(organizerUser?.email, updatedEvent.organizer_name, updatedEvent.title, status));
        } catch (e: any) {
          console.warn("[Email] Notification organisateur (statut événement) échouée :", e.message);
        }
      }

      return res.json({ success: true, message: `Événement ${status}` });
    } catch(e: any) {
      console.warn("[Supabase Error] Admin event status update:", e.message);
    }
  }

  const db = getDB();
  const event = db.events.find(e => e.id === id);
  if (event) {
    event.status = status;
    saveDB(db);

    try {
      const organizerUser = db.users.find((u: any) => u.id === event.organizerId);
      runInBackground(sendOrganizerEventStatusEmail(organizerUser?.email, event.organizerName, event.title, status));
    } catch (e: any) {
      console.warn("[Email] Notification organisateur (statut événement) échouée :", e.message);
    }

    return res.json({ success: true, message: `Événement ${status}` });
  }
  res.status(404).json({ error: "Événement introuvable" });
});

// Surcharge de commission par événement (accord négocié avec un organisateur, offre
// promotionnelle). commissionRate: null réinitialise l'événement sur le taux par défaut
// de platform_config (cf. getDefaultCommissionRate).
router.patch("/api/admin/events/:id/commission", async (req: express.Request, res: express.Response) => {
  const { id } = req.params;
  const { commissionRate } = req.body;

  if (commissionRate !== null && (typeof commissionRate !== "number" || !Number.isFinite(commissionRate) || commissionRate < 0 || commissionRate > 1)) {
    return res.status(400).json({ error: "Taux de commission invalide (attendu : nombre entre 0 et 1, ou null pour réinitialiser)." });
  }

  const adminClient = supabaseAdmin;
  if (adminClient) {
    try {
      const { error } = await adminClient.from("events").update({ commission_rate: commissionRate }).eq("id", id);
      if (error) throw error;
      return res.json({ success: true, message: "Taux de commission mis à jour." });
    } catch (err: any) {
      console.warn("[Supabase Error] Admin event commission update:", err.message);
    }
  }

  const db = getDB();
  const event = db.events.find((e: any) => e.id === id) as any;
  if (!event) return res.status(404).json({ error: "Événement introuvable." });
  event.commissionRate = commissionRate;
  saveDB(db);
  res.json({ success: true, message: "Taux de commission mis à jour." });
});

// Taux de commission par défaut de la plateforme (platform_config), utilisé pour tout
// événement sans surcharge individuelle (cf. route ci-dessus).
router.get("/api/admin/commission-config", async (req: express.Request, res: express.Response) => {
  const defaultRate = await getDefaultCommissionRate();
  res.json({ defaultCommissionRate: defaultRate });
});

router.put("/api/admin/commission-config", async (req: express.Request, res: express.Response) => {
  const { defaultCommissionRate } = req.body;
  if (typeof defaultCommissionRate !== "number" || !Number.isFinite(defaultCommissionRate) || defaultCommissionRate < 0 || defaultCommissionRate > 1) {
    return res.status(400).json({ error: "Taux de commission invalide (attendu : nombre entre 0 et 1)." });
  }

  if (!supabase) {
    return res.status(400).json({ error: "Supabase non configuré : le taux par défaut reste celui codé en dur côté serveur." });
  }

  const { error } = await supabase
    .from("platform_config")
    .upsert({ key: "ticket_commission_rate", value: String(defaultCommissionRate), updated_at: new Date().toISOString() });

  if (error) {
    return res.status(500).json({ error: "Échec de la mise à jour du taux de commission par défaut." });
  }

  res.json({ success: true, defaultCommissionRate });
});

export default router;


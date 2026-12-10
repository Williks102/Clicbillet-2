// Journal d'audit des actions d'administration.
//
// Un compte admin peut valider un paiement, supprimer un compte, changer un rôle, modifier une
// commission ou marquer un retrait « versé ». Si l'un de ces comptes est un jour pris, la seule
// façon de savoir ce qui a été fait — et par qui — est une trace écrite AU MOMENT des faits,
// ailleurs que dans le compte compromis. Sans elle, une enquête repart de zéro.
//
// Parti pris : on journalise la méthode, le chemin, le code de réponse, l'auteur et l'adresse IP,
// JAMAIS le corps de la requête. Certaines réponses et requêtes admin portent des secrets (mot de
// passe généré à la création d'un compte, coordonnées de retrait) qui n'ont rien à faire dans un
// journal.
import express from "express";
import crypto from "crypto";
import { isSupabaseEnabled, supabase } from "./config.js";

export function auditAdminActions(req: express.Request, res: express.Response, next: express.NextFunction) {
  // Les lectures ne modifient rien : on ne journalise que les écritures.
  if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return next();

  const chemin = req.originalUrl.split("?")[0];

  res.on("finish", () => {
    const entree = {
      id: `aud-${crypto.randomUUID()}`,
      actor_id: req.user?.id ?? null,
      actor_email: req.user?.email ?? null,
      method: req.method,
      path: chemin,
      status_code: res.statusCode,
      ip: req.ip || null,
    };

    // Toujours dans les logs de la plateforme : seconde trace, indépendante de la base.
    console.log(`[Audit] ${JSON.stringify(entree)}`);

    if (!isSupabaseEnabled || !supabase) return;
    // Meilleur effort : une panne du journal ne doit jamais bloquer ni annuler l'action admin.
    Promise.resolve(supabase.from("admin_audit_log").insert(entree))
      .then(({ error }: any) => {
        if (error) console.warn(`[Audit] Écriture en base impossible (${error.message}) — trace conservée dans les logs.`);
      })
      .catch((err: any) => console.warn(`[Audit] Écriture en base impossible (${err?.message}).`));
  });

  next();
}

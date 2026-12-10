-- À exécuter une fois dans le SQL Editor Supabase (équivaut à la section 32 de supabase_setup.sql).
-- ==========================================
-- 32. JOURNAL D'AUDIT DES ACTIONS ADMIN
-- ==========================================
-- Une ligne par écriture sur /api/admin/* (cf. server/lib/audit.ts) : qui, quoi, quand, depuis
-- quelle adresse, avec quel résultat. Jamais le corps de la requête (mots de passe générés,
-- coordonnées de retrait). Sert à reconstituer les faits si un compte admin est un jour pris.
CREATE TABLE IF NOT EXISTS public.admin_audit_log (
    id TEXT PRIMARY KEY,
    actor_id TEXT,
    actor_email TEXT,
    method TEXT NOT NULL,
    path TEXT NOT NULL,
    status_code INTEGER,
    ip TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_admin_audit_log_created ON public.admin_audit_log (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_admin_audit_log_actor ON public.admin_audit_log (actor_id, created_at DESC);

ALTER TABLE public.admin_audit_log ENABLE ROW LEVEL SECURITY;
-- Aucune policy anon/authenticated : alimentée et lue exclusivement par le backend (service_role).
-- Un journal que l'intéressé pourrait modifier ou effacer ne prouverait rien.

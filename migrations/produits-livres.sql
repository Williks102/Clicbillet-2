-- Vente de livres : type de produit, fichier numérique privé, journal de téléchargements.
-- À jouer une fois dans le SQL Editor Supabase. Idempotent.
--
-- ÉTAPE MANUELLE : créer le bucket Storage « livres-prives » en mode PRIVÉ (Storage > New
-- bucket, « Public bucket » décoché), sans aucune policy. Le serveur y accède avec la clé
-- service_role uniquement.

ALTER TABLE public.events ADD COLUMN IF NOT EXISTS product_type TEXT NOT NULL DEFAULT 'event';
DO $$ BEGIN
  ALTER TABLE public.events ADD CONSTRAINT events_product_type_check
    CHECK (product_type IN ('event', 'pickup', 'digital'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE INDEX IF NOT EXISTS idx_events_product_type ON public.events (product_type);

CREATE TABLE IF NOT EXISTS public.digital_assets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id TEXT NOT NULL UNIQUE REFERENCES public.events(id) ON DELETE CASCADE,
  storage_path TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes BIGINT NOT NULL,
  sha256 TEXT NOT NULL,
  rights_confirmed_at TIMESTAMPTZ NOT NULL,
  rights_confirmed_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE public.digital_assets ENABLE ROW LEVEL SECURITY; -- aucune policy : service_role seul

CREATE TABLE IF NOT EXISTS public.digital_downloads (
  id BIGSERIAL PRIMARY KEY,
  ticket_id TEXT NOT NULL,
  ip TEXT,
  downloaded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE public.digital_downloads ENABLE ROW LEVEL SECURITY; -- aucune policy

ALTER TABLE public.tickets ADD COLUMN IF NOT EXISTS download_token_hash TEXT;
ALTER TABLE public.tickets ADD COLUMN IF NOT EXISTS download_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE public.tickets ADD COLUMN IF NOT EXISTS download_issued_at TIMESTAMPTZ;
CREATE UNIQUE INDEX IF NOT EXISTS uniq_tickets_download_token
  ON public.tickets (download_token_hash) WHERE download_token_hash IS NOT NULL;

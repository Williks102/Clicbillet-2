-- Un seul retrait « pending » par organisateur : c'est la base, pas le code, qui tranche la course
-- entre deux demandes simultanées (le contrôle applicatif seul lit puis écrit, sans verrou).
-- À jouer une fois dans le SQL Editor Supabase. S'il échoue sur « duplicate key », c'est qu'un
-- organisateur a déjà plusieurs demandes en attente : les traiter (paid/rejected) puis relancer.
CREATE UNIQUE INDEX IF NOT EXISTS uniq_payouts_un_seul_en_attente
  ON public.payouts (organizer_id)
  WHERE status = 'pending';

# Plan : vente de livres numériques sur ClicBillet

Statut : **plan, rien n'est codé.** Les hypothèses à valider sont en section 1.

## 1. Hypothèses à valider (décisions à prendre avant de coder)

| # | Question | Hypothèse retenue dans ce plan |
|---|---|---|
| H1 | Qui vend ? | Les organisateurs approuvés (pas seulement l'admin). |
| H2 | Commission ? | La commission habituelle de la plateforme s'applique. |
| H3 | Formats | PDF et ePub, 25 Mo maximum par fichier. |
| H4 | Un livre = combien de fichiers ? | Un seul fichier par produit (v1). |
| H5 | Compte acheteur obligatoire ? | Non : achat invité possible comme pour les billets, lien de téléchargement envoyé par e-mail. |
| H6 | Papier et numérique | Le livre papier reste un événement « retrait sur place » (aucun développement). |

## 2. Ce que le code actuel offre déjà (à réutiliser)

- Paiement Paystack, vérification du montant, webhook : `server/lib/paymentConfirmation.ts` (`confirmPaymentForTickets`).
- Réservation atomique du stock : fonctions SQL `reserve_tickets` / `release_tickets`.
- Expiration des paiements non finalisés : `server/lib/pendingExpiry.ts`.
- Commission et solde organisateur : `server/lib/commission.ts`, route de retrait `organizer.ts`.
- File d'e-mails avec reprise : table `email_outbox`.
- Limites partagées par compte/e-mail : `quotaDisponible`, `makeSharedRateLimiter`.
- Journal d'audit : `server/lib/audit.ts`.

Ce que le code **n'a pas** : aucun usage de Supabase Storage (les bannières sont des `data:` URI en base). Il faut donc introduire le stockage de fichiers privés. C'est la partie sensible.

## 3. Choix d'architecture

**Option A (recommandée) : un livre numérique est un `events` avec `product_type = 'digital'`, un achat est une ligne `tickets`.**
- Avantage : paiement, stock (copies illimitées = grand nombre de places), commission, solde et retraits fonctionnent sans réécriture.
- Coût : chaque requête qui suppose un événement physique doit exclure ou adapter les produits numériques (liste publique, date « terminé », fenêtre de scan, manifeste hors ligne, e-mails « billet »). **Cette liste d'exclusions est le principal risque de régression** et se traite par tests.

**Option B : tables dédiées `digital_products` / `digital_orders`.**
- Avantage : propre, sans pollution des écrans de billetterie.
- Coût : il faut redupliquer paiement, stock, commission, solde, expiration. Environ trois fois plus de travail et deux fois plus de surface à tester.

Le reste du plan suppose l'option A.

## 4. Modèle de données (migration SQL)

```sql
-- Type de produit : 'event' (défaut) ou 'digital'
ALTER TABLE public.events ADD COLUMN IF NOT EXISTS product_type TEXT NOT NULL DEFAULT 'event'
  CHECK (product_type IN ('event', 'digital'));

-- Fichier du livre (un par produit en v1). Jamais exposé publiquement.
CREATE TABLE IF NOT EXISTS public.digital_assets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id TEXT NOT NULL REFERENCES public.events(id) ON DELETE CASCADE UNIQUE,
  storage_path TEXT NOT NULL,          -- nom aléatoire dans le bucket privé
  mime_type TEXT NOT NULL,             -- vérifié sur les octets, jamais sur le nom
  size_bytes BIGINT NOT NULL,
  sha256 TEXT NOT NULL,                -- détecte une substitution
  rights_confirmed_at TIMESTAMPTZ NOT NULL,   -- case « je détiens les droits »
  rights_confirmed_by UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Journal des téléchargements (preuve et détection d'abus)
CREATE TABLE IF NOT EXISTS public.digital_downloads (
  id BIGSERIAL PRIMARY KEY,
  ticket_id TEXT NOT NULL,
  ip TEXT,
  user_agent TEXT,
  downloaded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE public.digital_assets ENABLE ROW LEVEL SECURITY;      -- aucune policy
ALTER TABLE public.digital_downloads ENABLE ROW LEVEL SECURITY;   -- aucune policy
```

Compteur de téléchargements et jeton : colonnes `download_count INT DEFAULT 0` et `download_token_hash TEXT` sur `tickets` (ou table liée), jamais le jeton en clair.

Bucket Supabase Storage `livres-prives` : **privé**, sans aucune policy publique, accessible uniquement avec la clé service_role côté serveur.

## 5. Étapes d'implémentation

### Étape 1 : stockage privé et envoi du fichier (organisateur)
- Route `POST /api/organizer/events/:id/digital-asset` (rôle organisateur propriétaire).
- Contrôles, dans cet ordre :
  1. authentification, propriété de l'événement, produit de type `digital` ;
  2. limite de taille (25 Mo) **avant** de lire le corps ; limite de débit par compte ;
  3. type réel lu dans les premiers octets (PDF `%PDF-`, ePub = ZIP avec `mimetype`), liste blanche `application/pdf` et `application/epub+zip` ;
  4. rejet des PDF contenant du JavaScript actif (`/JS`, `/JavaScript`, `/Launch`, `/OpenAction`), et des ePub contenant des scripts ou des fichiers exécutables ;
  5. nom de fichier remplacé par un UUID, aucune extension fournie par l'utilisateur ;
  6. calcul du SHA-256, case de confirmation des droits d'auteur obligatoire (horodatée et rattachée à l'utilisateur).
- Stockage dans le bucket privé via `supabaseAdmin.storage`.
- Remplacement du fichier : ancien objet supprimé, nouveau SHA-256 enregistré, action auditée.

### Étape 2 : création du produit et du tarif
- `validateCreateEvent` : si `product_type = 'digital'`, date, heure et lieu deviennent facultatifs, la date de fin de vente optionnelle ; le nombre de copies est un grand nombre (ou illimité, à décider).
- L'événement numérique n'est **pas publié** tant qu'aucun fichier n'est rattaché et que les droits ne sont pas confirmés.
- Modération admin conservée : un nouveau produit numérique passe par la file d'approbation existante. **Modifier le fichier après approbation repasse en modération** (sinon un organisateur peut remplacer un livre approuvé par un autre contenu).

### Étape 3 : achat
- Réutilise le tunnel de paiement existant. Adaptations :
  - ignorer le contrôle « événement terminé » et les fenêtres de scan pour `digital` ;
  - achat invité : e-mail obligatoire et confirmé par la livraison du lien ;
  - **quantité limitée à 1 par commande** (un livre numérique n'a pas de raison d'être acheté en plusieurs exemplaires), et un acheteur ne peut pas racheter un livre qu'il possède déjà sans avertissement.
- Anti-fraude : les limites par e-mail/téléphone du checkout s'appliquent déjà.

### Étape 4 : livraison après paiement
- Dans `confirmPaymentForTickets`, après confirmation du paiement (jamais avant), pour chaque ligne `digital` :
  - générer un jeton aléatoire de 32 octets, stocker **son hash** ;
  - envoyer un e-mail (via `email_outbox`, donc avec reprise) contenant le lien `/telecharger/<jeton>`.
- Le lien n'est jamais montré avant paiement confirmé, et pas dans la réponse du checkout.

### Étape 5 : téléchargement
- Route `GET /api/digital/download/:jeton` :
  1. hash du jeton, recherche du billet, statut payé obligatoire ;
  2. durée de validité (par exemple 7 jours à partir de l'achat) ;
  3. plafond de téléchargements (par exemple 5) ; au-delà, refus avec message et possibilité de demander un nouveau lien (limite de débit par e-mail) ;
  4. limite de débit par IP et par jeton ;
  5. création d'une **URL signée Supabase de 60 secondes** puis redirection ; le jeton lui-même n'ouvre jamais le fichier directement ;
  6. ligne dans `digital_downloads`, incrément du compteur de façon atomique.
- En-têtes : `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`.
- Filigrane (v2, optionnel) : inscrire le nom et l'e-mail de l'acheteur dans le PDF pour dissuader le partage.

### Étape 6 : interface
- Organisateur : formulaire « Produit numérique » avec envoi du fichier, case des droits, aperçu du statut de modération.
- Acheteur : page produit sans date ni lieu, libellés adaptés (« Acheter », pas « Réserver une place »), e-mail et écran de confirmation spécifiques, section « Mes livres » dans l'espace client avec relance du lien.
- Admin : revue du fichier avant approbation (téléchargement via URL signée), bouton de retrait d'un produit signalé.

### Étape 7 : exclusions à traiter (régressions à tester)

| Zone | Adaptation |
|---|---|
| Liste publique des événements | Section ou filtre « Livres » à part, ou masqués de l'accueil. |
| `isEventPast` / « événement terminé » | Jamais vrai pour `digital`. |
| Scan, manifeste hors ligne, `scan/sync` | Exclure les billets `digital`. |
| Rappels et e-mails « billet » | E-mail dédié, aucun QR d'entrée. |
| Expiration des paniers | Inchangée (réutilisée). |
| Statistiques et export organisateur | Inclure, avec libellé « téléchargements ». |
| Pass / PDF de billet | Ne pas générer de pass pour `digital`. |

## 6. Sécurité : points que le pentest regardera

1. **Envoi de fichiers** : type réel, taille, scripts actifs, nom aléatoire, pas de stockage sur le disque du serveur.
2. **Accès direct au fichier** : bucket privé, aucune URL publique, signatures courtes.
3. **Jeton de téléchargement** : aléatoire, stocké haché, durée limitée, plafond d'usage.
4. **IDOR** : un acheteur ne peut jamais obtenir le fichier d'un autre produit en changeant un identifiant.
5. **Contournement du paiement** : le lien n'est émis qu'après confirmation serveur du paiement et vérification du montant.
6. **Course** : plafond de téléchargements incrémenté en conditionnel (comme pour le scan).
7. **Substitution de fichier après approbation** : repasse en modération.
8. **Journal d'audit** de tout envoi, remplacement, retrait et refus.

## 7. Juridique et opérationnel

- Engagement de droits d'auteur à l'envoi (horodaté), procédure de signalement et de retrait, mention dans les CGV.
- Politique de remboursement : un fichier livré n'est en principe pas remboursable ; à écrire dans les CGV avant lancement.
- TVA et fiscalité des biens numériques : à valider avec un comptable.
- Mention claire que la plateforme n'est pas éditeur du contenu.

## 8. Tests à prévoir

- Unitaires : détection du type réel, rejet des PDF avec scripts, jetons, plafonds.
- Intégration (Supabase de test) : paiement → livraison → téléchargement → plafond atteint → lien expiré.
- Sécurité : tentatives d'accès sans jeton, avec jeton d'un autre produit, avec jeton expiré, en rafale, avec fichier déguisé.
- Régression : parcours d'achat d'un billet classique, scan, manifeste hors ligne, expiration, solde et retrait.

## 9. Découpage et estimation indicative

| Lot | Contenu | Ordre de grandeur |
|---|---|---|
| 1 | Migration, bucket privé, envoi et validation du fichier | 1 à 2 jours |
| 2 | Produit numérique, modération, achat sans date/lieu | 1 à 2 jours |
| 3 | Livraison par e-mail et téléchargement signé, plafonds, journal | 1 à 2 jours |
| 4 | Interface organisateur, acheteur, admin, libellés | 2 jours |
| 5 | Exclusions, tests, revue de sécurité | 2 jours |

Total indicatif : environ une à deux semaines de travail et de tests. À réviser après le lot 1.

## 10. Prérequis côté toi

- Valider les hypothèses de la section 1.
- Créer le bucket privé dans Supabase (ou me laisser fournir le SQL).
- Faire valider les CGV et la politique de remboursement.
- Prévoir un environnement de test Supabase pour les essais de paiement et de téléchargement.

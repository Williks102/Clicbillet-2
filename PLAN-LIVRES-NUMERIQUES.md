# Plan : vendre des livres sur ClicBillet (papier à retirer + numérique)

Statut : plan arrêté, rien n'est codé. Les décisions ci-dessous sont **fermes** : on les change seulement si tu le demandes.

## 0. Décisions prises

| Sujet | Décision |
|---|---|
| Qui vend | Les organisateurs approuvés. Chaque produit passe par la modération admin avant publication. |
| Commission | La commission habituelle (taux par défaut ou taux propre à l'événement). Aucun nouveau calcul. |
| Types de produit | `event` (existant), `pickup` (livre papier à retirer), `digital` (livre numérique). |
| Formats numériques | PDF et ePub, 25 Mo maximum. Un fichier par produit. |
| Quantité | 1 par commande pour `pickup` et `digital`. |
| Achat sans compte | Autorisé. Le lien (numérique) ou le QR (papier) arrive par e-mail. Les comptes connectés les retrouvent dans « Mon espace ». |
| Livraison du papier | Aucune. Retrait en un lieu, pendant une période fixée par l'organisateur. |
| Déploiement | Derrière une variable `BOOKS_ENABLED` (désactivée par défaut), une PR par phase. |

Principe technique : un produit est une ligne `events`, un achat est une ligne `tickets`. On réutilise donc paiement, stock atomique, expiration des paniers, commission, solde et retraits. Rien de cela n'est réécrit.

## 1. Le point que tu as soulevé : le QR masqué jusqu'au jour J

Aujourd'hui le QR n'apparaît qu'à **H-4** avant l'heure de l'événement, et la fenêtre de scan s'ouvre en même temps (`server/lib/utils.ts`, `getQrUnlockTime`, `getScanWindow`). Pour un livre à retirer, c'est inadapté : l'acheteur doit pouvoir présenter son QR **tout de suite**.

Solution **sans toucher à la logique du QR** : pour un produit `pickup`, le serveur enregistre :
- `date` = jour de mise en vente, `time` = `00:00` ;
- `end_date` / `end_time` = dernier jour et heure de retrait, saisis par l'organisateur.

Résultat : le QR est déjà déverrouillé à l'achat, la fenêtre de scan est ouverte depuis le début et se ferme à la fin du retrait plus la marge de tolérance, et `isEventPast` ne devient vrai qu'à la fin du retrait.

Vérification obligatoire au début de la phase 1 : lister les usages de `hasEventStarted` (« l'événement a commencé ») pour s'assurer qu'aucun n'interdit une action utile (transfert de billet, par exemple) quand l'événement est « déjà commencé ». Ce point est le seul risque de cette astuce.

Pour `digital`, il n'y a ni QR ni scan : le lien arrive à la confirmation du paiement.

## 2. Phase 1 : livre papier à retirer (`pickup`)

Objectif : un organisateur vend des exemplaires, les acheteurs reçoivent un QR immédiatement, l'organisateur scanne pour marquer « remis ».

**Base de données** (`migrations/produits-livres.sql` + section dans `supabase_setup.sql`)
- `ALTER TABLE events ADD COLUMN product_type TEXT NOT NULL DEFAULT 'event' CHECK (product_type IN ('event','pickup','digital'))`.
- Index sur `product_type` pour les listes.

**Serveur**
- `server/lib/validators.ts` (`validateEvent`) : si `productType = 'pickup'` → date et heure facultatives (le serveur pose aujourd'hui / 00:00), `endDate` et `endTime` **obligatoires** et dans le futur, lieu = point de retrait obligatoire, `totalTickets` = stock.
- `server/routes/events.ts` (POST et PUT) : accepter et normaliser `productType`, refuser tout changement de type après la première vente, refuser le produit si `BOOKS_ENABLED` est faux.
- `server/routes/checkout.ts` : plafonner la quantité à 1 pour `pickup` (Supabase et repli local).
- `server/lib/email.ts` : variante du texte de billet (« Présentez ce QR au point de retrait avant le … », jamais « événement » / « entrée »).
- `server/routes/events.ts` GET : exposer `productType` dans la liste et la fiche.

**Interface**
- `OrganizerDashboard.tsx` : interrupteur « Produit à retirer (livre) », champs adaptés (point de retrait, retrait jusqu'au).
- `EventCard.tsx` / `EventPage.tsx` : badge « Livre », libellés « Acheter », « Retrait jusqu'au … » à la place de la date, bouton adapté.
- `ClientDashboard.tsx` : le billet affiche « Retrait » au lieu d'une date d'événement.
- `QrScannerTab.tsx` : message « Livre remis » au lieu de « Entrée validée » pour ce type.

**Critères d'acceptation**
1. Un organisateur crée un livre à 50 exemplaires, l'admin l'approuve, il apparaît avec le badge « Livre ».
2. L'achat de 2 exemplaires dans la même commande est refusé ; l'achat d'un exemplaire marche (Paystack test).
3. L'e-mail contient le QR visible immédiatement et le texte « retrait ».
4. Le scan marque l'exemplaire remis ; un second scan est refusé.
5. À 50 ventes, le 51e acheteur reçoit « complet » (stock atomique, test de 2 achats simultanés sur le dernier exemplaire).
6. Après la fin du retrait, l'achat est refusé et le scan est fermé.
7. Un billet d'événement classique se comporte exactement comme avant (tests de non-régression : achat, scan, transfert, manifeste hors ligne).

Effort : 2 à 3 jours.

## 3. Phase 2 : livre numérique (`digital`)

### 3.1 Contraintes techniques à respecter
- **Vercel limite le corps d'une requête à environ 4,5 Mo.** Un PDF de 25 Mo ne peut donc pas passer par Express. Le fichier doit être envoyé **directement vers Supabase Storage** avec une URL d'envoi signée, puis le serveur le vérifie.
- Supabase Storage n'est utilisé nulle part aujourd'hui : c'est une nouveauté à sécuriser.

### 3.2 Base de données
```sql
CREATE TABLE IF NOT EXISTS public.digital_assets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id TEXT NOT NULL UNIQUE REFERENCES public.events(id) ON DELETE CASCADE,
  storage_path TEXT NOT NULL,            -- nom aléatoire dans le bucket privé
  mime_type TEXT NOT NULL,               -- déduit des octets, jamais du nom
  size_bytes BIGINT NOT NULL,
  sha256 TEXT NOT NULL,
  rights_confirmed_at TIMESTAMPTZ NOT NULL,
  rights_confirmed_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS public.digital_downloads (
  id BIGSERIAL PRIMARY KEY,
  ticket_id TEXT NOT NULL,
  ip TEXT,
  downloaded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE public.tickets ADD COLUMN IF NOT EXISTS download_token_hash TEXT;
ALTER TABLE public.tickets ADD COLUMN IF NOT EXISTS download_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE public.digital_assets ENABLE ROW LEVEL SECURITY;     -- aucune policy
ALTER TABLE public.digital_downloads ENABLE ROW LEVEL SECURITY;  -- aucune policy
```
Bucket Supabase `livres-prives` : **privé**, aucune policy publique, accès par clé service_role uniquement.

### 3.3 Envoi du fichier (organisateur)
1. `POST /api/organizer/events/:id/digital-asset/init` : propriétaire + produit `digital` + limite de débit ; renvoie une URL d'envoi signée vers un chemin aléatoire (`<uuid>`), valable quelques minutes.
2. Le navigateur envoie le fichier directement à Supabase.
3. `POST /api/organizer/events/:id/digital-asset/finalize` (avec la case « je détiens les droits » cochée) : le serveur télécharge le fichier, puis :
   - rejette au-delà de 25 Mo ;
   - lit le **type réel** dans les octets (PDF = `%PDF-`, ePub = ZIP contenant `mimetype` = `application/epub+zip`), liste blanche stricte ;
   - rejette un PDF contenant `/JavaScript`, `/JS`, `/Launch` ou `/OpenAction`, et un ePub contenant des scripts ou des exécutables ;
   - calcule le SHA-256 ;
   - en cas d'échec, **supprime l'objet** du bucket ;
   - en cas de succès, enregistre la ligne `digital_assets` et journalise l'action (`audit`).
4. Toute **modification du fichier après approbation** remet le produit en modération (`status = 'pending'`).

### 3.4 Achat et livraison
- `server/routes/checkout.ts` : pour `digital`, pas de contrôle de date, quantité 1, e-mail obligatoire, refus du rachat d'un livre déjà payé par le même e-mail (avertissement plutôt que doublon).
- `server/lib/paymentConfirmation.ts` (`confirmPaymentForTickets`), **après** la confirmation du paiement et la vérification du montant uniquement : génération d'un jeton de 32 octets aléatoires, enregistrement de son **hash** dans `tickets.download_token_hash`, envoi de l'e-mail avec le lien `/telecharger/<jeton>` via `email_outbox` (reprise automatique en cas d'échec).
- Aucun QR généré pour ces billets.

### 3.5 Téléchargement
`GET /api/digital/download/:jeton` :
1. hash du jeton → billet ; statut payé obligatoire ; sinon 404 générique ;
2. lien valable 7 jours ; 5 téléchargements maximum (compteur incrémenté par `UPDATE … WHERE download_count < 5 RETURNING`, donc sans course) ;
3. limite de débit par IP et par jeton ;
4. URL signée Supabase de **60 secondes** vers le fichier, redirection ; le jeton n'ouvre jamais le fichier directement ;
5. ligne dans `digital_downloads` ;
6. en-têtes `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`.
Un acheteur qui a épuisé ses essais ou perdu l'e-mail demande un **nouveau lien** (`POST /api/digital/resend`, limité par e-mail, une fois par heure).

### 3.6 Interface
- Organisateur : formulaire « Livre numérique » (envoi direct, barre de progression, case des droits, statut de modération).
- Acheteur : fiche produit sans date ni lieu ; page « Mes livres » (acheteurs connectés) avec relance du lien.
- Admin : consultation du fichier d'un produit en attente via URL signée, avant approbation ; bouton de retrait d'un produit signalé.

### 3.7 Exclusions à traiter (zones de régression)

| Zone | Adaptation |
|---|---|
| Liste d'accueil des événements | Section « Livres » séparée, ou filtre. |
| `isEventPast` et « terminé » | Jamais vrai pour `digital`. |
| Scan, `/api/scan/manifest`, `/api/scan/sync` | Exclure les billets `digital`. |
| E-mails de billet, PDF de pass | Variante « livre numérique », aucun QR. |
| Statistiques / export organisateur | Inclus, libellé « téléchargements ». |
| Expiration des paniers | Inchangée (réutilisée). |

### 3.8 Critères d'acceptation
1. Un PDF de 20 Mo est envoyé directement, validé, et visible côté admin.
2. Un fichier `.exe` renommé en `.pdf`, un PDF avec JavaScript actif et un fichier de 30 Mo sont refusés, et l'objet est supprimé du bucket.
3. L'acheteur reçoit le lien **uniquement après** paiement confirmé ; un paiement échoué ou expiré ne génère aucun lien.
4. Le 6e téléchargement, un lien de 8 jours, un jeton d'un autre livre et un jeton inventé sont refusés.
5. 10 requêtes simultanées sur un lien à 4 téléchargements n'en autorisent qu'un.
6. L'URL signée expire en 60 secondes et ne fonctionne qu'une fois le jeton validé.
7. Remplacer le fichier d'un produit approuvé le renvoie en modération.
8. Tous les tests de non-régression de la phase 1.

Effort : 5 à 7 jours.

## 4. Phase 3 : durcissement et mise en production

- Revue de sécurité ciblée (envoi, jeton, IDOR, course) et test manuel des 8 critères ci-dessus.
- Journal d'audit des envois, remplacements et retraits de produit.
- Rédaction des CGV : engagement de droits d'auteur, remboursement (fichier livré non remboursable sauf défaut), responsabilité de l'éditeur, procédure de signalement.
- TVA des biens numériques : validation par un comptable.
- Activation progressive : `BOOKS_ENABLED=true` d'abord sur un organisateur pilote.
- Surveillance : volume de téléchargements par produit, alertes sur les rafales.

Effort : 1 à 2 jours.

## 5. Calendrier et ordre des PR

| PR | Contenu | Effort |
|---|---|---|
| 1 | Migration `product_type`, phase 1 complète | 2 à 3 jours |
| 2 | Bucket privé, envoi direct, validation, modération | 2 jours |
| 3 | Achat `digital`, livraison, téléchargement signé, journal | 2 à 3 jours |
| 4 | Interface acheteur et admin, exclusions, tests | 1 à 2 jours |
| 5 | CGV, audit, activation pilote | 1 à 2 jours |

Total : environ 9 à 13 jours de travail et de tests. La phase 1 est livrable seule et apporte déjà le livre papier.

## 6. Ce que je ne peux pas faire seul

- Créer le bucket privé et exécuter les migrations dans ton Supabase.
- Valider les CGV et la TVA (juriste, comptable).
- Tester le paiement réel Paystack : je teste en mode test, toi en production.

## 7. Risques connus

| Risque | Parade |
|---|---|
| Régression sur la billetterie existante | Variable `BOOKS_ENABLED`, tests de non-régression à chaque PR, une PR par phase. |
| Fichier malveillant envoyé par un organisateur | Validation des octets, rejet des scripts, modération manuelle, bucket privé. |
| Partage du livre numérique | Plafond de téléchargements, journal ; le filigrane nominatif est une v2 (non prévue). |
| Contenu illégal ou piraté | Case des droits horodatée, modération, retrait rapide. |
| Limite de 4,5 Mo de Vercel | Envoi direct vers Supabase (conçu dès le départ). |

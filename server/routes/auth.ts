import express from "express";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import { isSupabaseEnabled, supabase, supabaseAdmin, createEphemeralAuthClient, APP_ORIGIN } from "../lib/config.js";
import { getDB, saveDB } from "../lib/db.js";
import { runInBackground, echapperLike } from "../lib/utils.js";
import { sendWelcomeEmail, sendAdminNewOrganizerEmail, sendPasswordResetEmail, sendPasswordChangedEmail, sendExistingAccountNoticeEmail } from "../lib/email.js";
import { registerRateLimiter, loginRateLimiter, resetPasswordRateLimiter, mfaVerifyRateLimiter, forgotPasswordRateLimiter, resendConfirmationRateLimiter, quotaDisponible } from "../lib/rateLimiters.js";
import { validateRegister, validateLogin, validateForgotPassword, validateResetPassword } from "../lib/validators.js";
import {
  requireAuth, requireRole,
  setSessionCookies, clearSessionCookies, SESSION_ACCESS_COOKIE, SESSION_REFRESH_COOKIE,
  setMfaPendingCookies, clearMfaPendingCookies, MFA_PENDING_ACCESS_COOKIE, MFA_PENDING_REFRESH_COOKIE
} from "../lib/auth.js";
import { ensureUserPublicCode } from "../lib/publicCode.js";

const router = express.Router();

// Rattache à ce compte les billets achetés en tant qu'invité (buyer_id "guest-*", posé par
// /api/checkout en optionalAuth) sous la même adresse email, avant même que le compte
// n'existe. N'est appelée qu'après une connexion pleinement réussie (email confirmé par
// Supabase Auth, ou compte local de dev) : seule la personne qui contrôle réellement cette
// boîte mail peut donc en bénéficier, jamais un tiers qui se contenterait de saisir l'adresse
// de quelqu'un d'autre à l'inscription.
async function claimGuestTickets(userId: string, email: string): Promise<void> {
  const normalizedEmail = email.toLowerCase();

  if (isSupabaseEnabled && supabase) {
    try {
      const { error } = await supabase
        .from("tickets")
        .update({ buyer_id: userId })
        .ilike("buyer_email", echapperLike(normalizedEmail))
        .like("buyer_id", "guest-%");
      if (error) throw error;
      return;
    } catch (err: any) {
      console.error("[Guest Ticket Claim] Échec Supabase, tentative sur db.json:", err.message);
    }
  }

  const db = getDB();
  let changed = false;
  for (const t of db.tickets as any[]) {
    if (typeof t.buyerId === "string" && t.buyerId.startsWith("guest-") && t.buyerEmail?.toLowerCase() === normalizedEmail) {
      t.buyerId = userId;
      changed = true;
    }
  }
  if (changed) saveDB(db);
}

// Verrouillage par compte (voir /api/auth/login) : au-delà de ce nombre d'échecs consécutifs,
// le compte reste bloqué pendant ACCOUNT_LOCKOUT_DURATION_MS, indépendamment de l'IP d'origine.
const ACCOUNT_LOCKOUT_THRESHOLD = 5;
const ACCOUNT_LOCKOUT_DURATION_MS = 15 * 60 * 1000;

// Authentication Endpoints
// Plafonne l'e-mail « une inscription a été tentée » à un envoi par adresse et par heure.
// Sans cela, un attaquant qui répète l'inscription avec l'adresse d'une victime inonderait sa
// boîte (email bombing) et épuiserait le quota d'envoi Resend — le rate limit par IP ne suffit
// pas (rotation d'IP). Compteur partagé en base, fiable en serverless. Sans Supabase (dev
// local) on laisse passer : aucun enjeu d'abus.
async function peutEnvoyerNoticeInscription(email: string): Promise<boolean> {
  if (!isSupabaseEnabled || !supabase) return true;
  try {
    const { data, error } = await supabase.rpc("rate_limit_check", {
      p_key: `register-notice:${email}`,
      p_max: 1,
      p_window_seconds: 3600,
    });
    if (error) throw error;
    const ligne = Array.isArray(data) ? data[0] : data;
    return ligne?.allowed !== false;
  } catch (err: any) {
    console.warn(`[Register] Throttle de la notification indisponible (${err?.message}) : envoi laissé passer.`);
    return true;
  }
}

router.post("/api/auth/register", registerRateLimiter, validateRegister, async (req: express.Request, res: express.Response) => {
  const { email, password, name, role } = req.body;

  if (!email || !password || !name || !role) {
    return res.status(400).json({ error: "Informations d'inscription incomplètes." });
  }

  const normalizedEmail = email.toLowerCase();

  // Réponse d'inscription « en attente de confirmation » — STRICTEMENT identique que l'adresse
  // soit nouvelle ou déjà prise, pour ne pas confirmer à un inconnu l'existence d'un compte
  // (énumération de comptes). Le titulaire d'un compte déjà inscrit est averti par e-mail, lui.
  const pendingConfirmationResponse = {
    requiresEmailConfirmation: true,
    email: normalizedEmail,
    message: "Un e-mail de confirmation vient de vous être envoyé. Cliquez sur le lien qu'il contient avant de vous connecter."
  };

  if (isSupabaseEnabled && supabase) {
    try {
      // On interroge notre table users, mais SANS court-circuiter la réponse ici : renvoyer
      // immédiatement pour un compte existant (une seule requête) alors que le chemin « nouveau
      // compte » enchaîne signUp + INSERT (plusieurs allers-retours) se distingue au chronomètre
      // et rouvre l'énumération. On appelle donc signUp dans les DEUX cas, pour aligner la latence.
      const { data: existingUser } = await supabase
        .from("users")
        .select("id, name, email")
        .eq("email", normalizedEmail)
        .maybeSingle();

      // Register inside Supabase Auth via le flux signUp() standard : c'est le seul chemin
      // qui déclenche l'email de confirmation natif de Supabase Auth. L'API Admin
      // (auth.admin.createUser avec email_confirm: true) créait auparavant des comptes déjà
      // confirmés sans jamais vérifier que l'email appartient réellement à la personne qui
      // s'inscrit — n'importe qui pouvait créer un compte organisateur avec l'email de
      // quelqu'un d'autre et recevoir des billets/paiements en son nom.
      const { data: clientData, error: clientError } = await createEphemeralAuthClient().auth.signUp({
        email: normalizedEmail,
        password: password,
        options: {
          data: { name, role },
          // Sans ceci, le lien de confirmation dans l'email pointe vers le "Site URL" configuré
          // dans le tableau de bord Supabase (Authentication > URL Configuration) — qui doit
          // aussi lister cette URL dans "Redirect URLs" pour que Supabase l'accepte.
          emailRedirectTo: APP_ORIGIN
        }
      });

      // Compte déjà inscrit, détecté SANS jamais le révéler au client. Trois signaux : notre
      // propre table (fait autorité) ; l'erreur « already registered » de Supabase (cas d'un
      // compte orphelin présent dans l'Auth mais pas dans users — sinon son message brut,
      // renvoyé tel quel, rouvrait l'énumération) ; et l'utilisateur « obfusqué » (identities
      // vide) que signUp renvoie sans erreur pour une adresse déjà confirmée.
      const dejaInscrit =
        Boolean(existingUser) ||
        /already|registered|exist|déjà/i.test(clientError?.message || "") ||
        (!clientError && Array.isArray(clientData?.user?.identities) && clientData.user.identities.length === 0);

      if (dejaInscrit) {
        const cible = existingUser ?? { email: normalizedEmail, name: "" };
        if (await peutEnvoyerNoticeInscription(normalizedEmail)) {
          runInBackground(sendExistingAccountNoticeEmail({ email: cible.email, name: cible.name || "" }));
        }
        return res.status(201).json(pendingConfirmationResponse);
      }

      if (clientError) {
        // Erreur non liée à l'existence (rare : email et mot de passe sont déjà validés en
        // amont). Message générique ; le texte brut de Supabase reste en log seulement, le
        // renvoyer pouvait divulguer l'état d'un compte.
        console.warn(`[Register] Échec signUp pour ${normalizedEmail} : ${clientError.message}`);
        return res.status(400).json({ error: "Inscription impossible pour le moment. Vérifiez vos informations et réessayez." });
      }

      const authUser = clientData?.user;
      if (!authUser) {
        return res.status(500).json({ error: "Échec de l'enregistrement de l'utilisateur sur l'authentification Supabase." });
      }

      // 3. Create public profile row linking to the native Supabase auth user.id
      const { data, error: profileError } = await supabase
        .from("users")
        .insert({
          id: authUser.id,
          email: normalizedEmail,
          password: "[SECURE_SUPABASE_AUTH]", // Mots de passe gérés en toute sécurité par Supabase Auth
          name,
          role: role === "organizer" ? "organizer" : "client"
        })
        .select()
        .single();

      if (profileError) {
        throw profileError;
      }

      // Code public de support : attribué dans un second temps plutôt que dans l'INSERT
      // ci-dessus, pour réutiliser la boucle de réessai sur collision d'unicité (cf.
      // server/lib/publicCode.ts) au lieu de la dupliquer ici.
      const publicCode = await ensureUserPublicCode(data.id);

      // Tant que l'email n'est pas confirmé, signInWithPassword échoue (comportement Supabase
      // Auth par défaut) — on ne tente donc plus d'ouvrir une session immédiatement après
      // l'inscription. Le frontend doit inviter l'utilisateur à confirmer son adresse avant de
      // se connecter normalement via /api/auth/login.
      if (!clientData?.session) {
        // Même réponse, au mot près, que la branche « compte déjà existant » ci-dessus :
        // c'est ce qui rend les deux cas indiscernables côté client.
        return res.status(201).json(pendingConfirmationResponse);
      }

      setSessionCookies(res, { token: clientData.session.access_token, refreshToken: clientData.session.refresh_token });
      return res.status(201).json({
        id: data.id,
        email: data.email,
        name: data.name,
        role: data.role,
        publicCode
      });
    } catch (err: any) {
      console.error("[Supabase Error] User registration, falling back to local file DB:", err.message);
    }
  }

  // Fallback Database
  const db = getDB();
  const exists = db.users.find((u: any) => u.email.toLowerCase() === email.toLowerCase());
  if (exists) {
    // Repli local : même traitement anti-énumération que la branche Supabase.
    if (await peutEnvoyerNoticeInscription(exists.email.toLowerCase())) {
      runInBackground(sendExistingAccountNoticeEmail({ email: exists.email, name: exists.name || "" }));
    }
    return res.status(201).json(pendingConfirmationResponse);
  }

  const newUser = {
    id: `usr-${crypto.randomUUID()}`,
    email: email.toLowerCase(),
    password: bcrypt.hashSync(password, 10),
    name,
    role: role === "organizer" ? ("organizer" as const) : ("client" as const)
  };

  db.users.push(newUser);
  saveDB(db);
  const localPublicCode = await ensureUserPublicCode(newUser.id);
  await claimGuestTickets(newUser.id, newUser.email);

  // Webhook DB Supabase indisponible sur ce repli local : on envoie directement
  // l'email de bienvenue (+ notification admin si organisateur) en filet de sécurité.
  runInBackground(sendWelcomeEmail({ email: newUser.email, name: newUser.name, role: newUser.role }));
  if (newUser.role === "organizer") {
    runInBackground(sendAdminNewOrganizerEmail({ name: newUser.name, email: newUser.email }));
  }

  // Return user without password; le token de dev "local-<id>" est posé en cookie httpOnly,
  // jamais renvoyé dans le corps JSON (cf. server/lib/auth.ts).
  const { password: _, ...userWithoutPassword } = newUser;
  setSessionCookies(res, { token: `local-${newUser.id}` });
  res.status(201).json({ ...userWithoutPassword, publicCode: localPublicCode });
});

router.post("/api/auth/login", loginRateLimiter, validateLogin, async (req: express.Request, res: express.Response) => {
  const { email, password } = req.body;

  if (!email || !password) {
    return res.status(400).json({ error: "Veuillez saisir votre email et mot de passe." });
  }

  const normalizedEmail = email.toLowerCase();

  if (isSupabaseEnabled && supabase) {
    try {
      // 0. Verrouillage par compte (complémentaire au rate limit par IP de loginRateLimiter,
      // contournable avec plusieurs IP) : un compte ayant dépassé ACCOUNT_LOCKOUT_THRESHOLD
      // échecs consécutifs reste bloqué jusqu'à l'expiration de locked_until, quelle que soit
      // l'IP d'origine des tentatives suivantes.
      const { data: lockRow } = await supabase
        .from("users")
        .select("id, failed_login_count, locked_until")
        .eq("email", normalizedEmail)
        .maybeSingle();

      if (lockRow?.locked_until && new Date(lockRow.locked_until) > new Date()) {
        return res.status(429).json({ error: "Trop de tentatives échouées pour ce compte. Réessayez plus tard ou réinitialisez votre mot de passe." });
      }

      // 1. Authenticate using Supabase Auth (Native cryptographic match).
      // Utilise un client jetable pour ne pas faire perdre à `supabase`/`supabaseAdmin` son
      // accès service_role sur les requêtes de table suivantes (cf. createEphemeralAuthClient).
      // Ce même client est réutilisé juste après pour vérifier le niveau d'authentification
      // (AAL) : il porte la session tout juste ouverte, nécessaire à mfa.getAuthenticatorAssuranceLevel().
      const authClient = createEphemeralAuthClient();
      const { data: authData, error: authError } = await authClient.auth.signInWithPassword({
        email: normalizedEmail,
        password: password,
      });

      if (authError) {
        if (lockRow) {
          const newCount = (lockRow.failed_login_count || 0) + 1;
          const update: Record<string, any> = { failed_login_count: newCount };
          if (newCount >= ACCOUNT_LOCKOUT_THRESHOLD) {
            update.locked_until = new Date(Date.now() + ACCOUNT_LOCKOUT_DURATION_MS).toISOString();
          }
          await supabase.from("users").update(update).eq("id", lockRow.id);
        }

        if (authError.code === "email_not_confirmed" || /confirm/i.test(authError.message)) {
          return res.status(401).json({ error: "Veuillez confirmer votre adresse e-mail avant de vous connecter (vérifiez votre boîte de réception)." });
        }
        // Message strictement générique : recoller le message brut de Supabase pouvait
        // exposer des détails internes selon l'état du compte. Le détail reste en log serveur.
        console.warn(`[Login] Échec d'authentification pour ${normalizedEmail} : ${authError.message}`);
        return res.status(401).json({ error: "Identifiant ou mot de passe incorrect." });
      }

      const authUser = authData?.user;
      if (!authUser) {
        return res.status(401).json({ error: "Identifiants de connexion invalides." });
      }

      // Connexion réussie : réinitialise le compteur d'échecs de ce compte.
      if (lockRow && (lockRow.failed_login_count || lockRow.locked_until)) {
        await supabase.from("users").update({ failed_login_count: 0, locked_until: null }).eq("id", lockRow.id);
      }

      // Double authentification (TOTP) : signInWithPassword réussit toujours au premier
      // facteur (AAL1), même si ce compte a enregistré un second facteur — c'est à
      // l'application de refuser l'accès complet tant que l'AAL2 n'est pas atteint. On pose
      // une session temporaire (5 min, cookie distinct de la session réelle) le temps que
      // l'utilisateur saisisse son code, sans jamais accorder l'accès aux routes protégées
      // avec ce jeton AAL1 seul.
      const { data: aalData } = await authClient.auth.mfa.getAuthenticatorAssuranceLevel();
      if (aalData && aalData.nextLevel === "aal2" && aalData.currentLevel !== "aal2") {
        setMfaPendingCookies(res, {
          token: authData!.session!.access_token,
          refreshToken: authData!.session!.refresh_token
        });
        return res.json({ mfaRequired: true });
      }

      // 2. Fetch profile from our public user table matching the authenticating user UUID
      let { data: profile, error: profileError } = await supabase
        .from("users")
        .select("*")
        .eq("id", authUser.id)
        .maybeSingle();

      // Auto-healing: If user exists in Auth but not in public table, let's create it on-the-fly
      if (!profile) {
        const userMetaName = authUser.user_metadata?.name || authUser.email?.split("@")[0] || "Abonné ClicBillet";

        // Les métadonnées de Supabase Auth sont contrôlées par l'utilisateur lors de son
        // inscription directe avec la clé anon. Elles ne doivent donc JAMAIS décider d'un
        // privilège applicatif : sans cette valeur fixe, un compte Auth sans ligne public.users
        // pouvait fournir { role: "admin" } puis se connecter pour que ce bloc de réparation
        // lui crée un profil administrateur. Les élévations vers organisateur/admin passent
        // exclusivement par les flux serveur explicitement autorisés.
        const userMetaRole = "client";

        const { data: newProfile, error: createProfileError } = await supabase
          .from("users")
          .insert({
            id: authUser.id,
            email: normalizedEmail,
            password: "[SECURE_SUPABASE_AUTH]",
            name: userMetaName,
            role: userMetaRole
          })
          .select()
          .single();

        if (createProfileError) {
          console.error("[Supabase Error] Impossibilité de créer le profil manquant :", createProfileError.message);
        } else {
          profile = newProfile;
        }
      }

      await claimGuestTickets(authUser.id, normalizedEmail);
      setSessionCookies(res, { token: authData?.session?.access_token, refreshToken: authData?.session?.refresh_token });

      if (profile) {
        // Comptes créés avant l'introduction du code public : on le complète à la volée plutôt
        // que de dépendre d'un script de migration. Aucun coût quand le code existe déjà
        // (ensureUserPublicCode rend la main immédiatement sur une valeur non nulle).
        const publicCode = await ensureUserPublicCode(profile.id, profile.public_code);
        return res.json({
          id: profile.id,
          email: profile.email,
          name: profile.name,
          role: profile.role,
          publicCode
        });
      }

      // Safe placeholder if table entry failed completely
      return res.json({
        id: authUser.id,
        email: authUser.email,
        name: authUser.email?.split("@")[0] || "Abonné ClicBillet",
        role: "client"
      });
    } catch (err: any) {
      console.error("[Supabase Error] User login, falling back to local file DB:", err.message);
    }
  }

  // Fallback database lookup
  const db = getDB();
  const user = db.users.find((u: any) => u.email.toLowerCase() === email.toLowerCase()) as any;

  if (user?.lockedUntil && new Date(user.lockedUntil) > new Date()) {
    return res.status(429).json({ error: "Trop de tentatives échouées pour ce compte. Réessayez plus tard ou réinitialisez votre mot de passe." });
  }

  if (!user || !bcrypt.compareSync(password, user.password)) {
    if (user) {
      user.failedLoginCount = (user.failedLoginCount || 0) + 1;
      if (user.failedLoginCount >= ACCOUNT_LOCKOUT_THRESHOLD) {
        user.lockedUntil = new Date(Date.now() + ACCOUNT_LOCKOUT_DURATION_MS).toISOString();
      }
      saveDB(db);
    }
    return res.status(401).json({ error: "Identifiants de connexion invalides." });
  }

  if (user.failedLoginCount || user.lockedUntil) {
    user.failedLoginCount = 0;
    user.lockedUntil = null;
    saveDB(db);
  }

  await claimGuestTickets(user.id, user.email);
  const publicCode = await ensureUserPublicCode(user.id, user.publicCode);

  const { password: _, ...userWithoutPassword } = user;
  setSessionCookies(res, { token: `local-${user.id}` });
  res.json({ ...userWithoutPassword, publicCode });
});

// Demande de réinitialisation de mot de passe : génère un jeton à usage unique (valable 1h)
// et envoie un lien de réinitialisation par e-mail. Répond toujours avec le même message
// générique, que l'e-mail corresponde ou non à un compte existant, pour ne pas permettre à un
// attaquant de découvrir quels e-mails sont enregistrés sur la plateforme (énumération).
// Renvoi du lien de confirmation d'inscription.
//
// L'inscription n'ouvre pas de session : Supabase Auth exige que l'adresse soit confirmée
// avant tout signInWithPassword. Entre la création du compte et ce clic, l'organisateur quitte
// le site — et si l'e-mail atterrit en spam, se perd, ou arrive après qu'il a fermé l'onglet,
// son compte reste inutilisable sans qu'il puisse rien y faire. Il ne pouvait alors que
// recommencer une inscription, refusée pour « e-mail déjà utilisé ».
//
// Réponse volontairement identique quel que soit le cas (compte inexistant, déjà confirmé,
// renvoi effectué) : même raison qu'au mot de passe oublié, ne pas transformer cet endpoint en
// détecteur d'adresses inscrites.
router.post("/api/auth/resend-confirmation", resendConfirmationRateLimiter, validateForgotPassword, async (req: express.Request, res: express.Response) => {
  const normalizedEmail = String(req.body.email).toLowerCase();
  const genericResponse = { message: "Si ce compte existe et n'est pas encore confirmé, un nouveau lien vient de lui être envoyé." };

  if (isSupabaseEnabled) {
    try {
      const { error } = await createEphemeralAuthClient().auth.resend({
        type: "signup",
        email: normalizedEmail,
        options: { emailRedirectTo: APP_ORIGIN }
      });
      // Une adresse déjà confirmée fait répondre Supabase en erreur : c'est un cas normal ici,
      // pas un incident, et il ne doit surtout pas se distinguer dans la réponse.
      if (error) {
        console.warn(`[Resend Confirmation] Renvoi non effectué : ${error.message}`);
      }
    } catch (err: any) {
      console.error("[Resend Confirmation] Échec du renvoi :", err.message);
    }
  }

  res.json(genericResponse);
});

router.post("/api/auth/forgot-password", forgotPasswordRateLimiter, validateForgotPassword, async (req: express.Request, res: express.Response) => {
  const { email } = req.body;
  const normalizedEmail = String(email).toLowerCase();
  const genericResponse = { message: "Si un compte existe avec cette adresse e-mail, un lien de réinitialisation vient de lui être envoyé." };

  const rawToken = crypto.randomBytes(32).toString("hex");
  const tokenHash = crypto.createHash("sha256").update(rawToken).digest("hex");
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000); // 1h
  const resetUrl = `${APP_ORIGIN}/?reset_token=${rawToken}`;

  if (isSupabaseEnabled && supabase) {
    try {
      const { data: profile } = await supabase
        .from("users")
        .select("id, name, email")
        .eq("email", normalizedEmail)
        .maybeSingle();

      if (profile) {
        const { error: insertError } = await supabase.from("password_resets").insert({
          token_hash: tokenHash,
          user_id: profile.id,
          email: profile.email,
          expires_at: expiresAt.toISOString()
        });

        if (insertError) {
          console.error("[Password Reset] Échec de la création du jeton :", insertError.message);
        } else {
          runInBackground(sendPasswordResetEmail({ email: profile.email, name: profile.name, resetUrl }));
        }
      }

      return res.json(genericResponse);
    } catch (err: any) {
      console.error("[Supabase Error] Forgot password, falling back to local file DB:", err.message);
    }
  }

  // Fallback database
  const db = getDB();
  const user = db.users.find((u: any) => u.email.toLowerCase() === normalizedEmail);
  if (user) {
    db.passwordResets = db.passwordResets || [];
    // Purge les jetons expirés au passage, pour ne pas faire grossir db.json indéfiniment.
    db.passwordResets = db.passwordResets.filter((r: any) => new Date(r.expiresAt) > new Date());
    db.passwordResets.push({
      tokenHash,
      userId: user.id,
      email: user.email,
      expiresAt: expiresAt.toISOString()
    });
    saveDB(db);
    runInBackground(sendPasswordResetEmail({ email: user.email, name: user.name, resetUrl }));
  }

  res.json(genericResponse);
});

// Finalisation de la réinitialisation : vérifie le jeton (à usage unique, 1h de validité),
// met à jour le mot de passe puis ouvre directement une session, pour éviter à l'utilisateur
// de devoir se reconnecter manuellement juste après avoir choisi son nouveau mot de passe.
router.post("/api/auth/reset-password", resetPasswordRateLimiter, validateResetPassword, async (req: express.Request, res: express.Response) => {
  const { token, newPassword } = req.body;
  const tokenHash = crypto.createHash("sha256").update(String(token)).digest("hex");

  if (isSupabaseEnabled && supabase) {
    try {
      const { data: resetEntry, error: lookupError } = await supabase
        .from("password_resets")
        .select("*")
        .eq("token_hash", tokenHash)
        .maybeSingle();

      if (lookupError) throw lookupError;

      if (!resetEntry || new Date(resetEntry.expires_at) < new Date()) {
        if (resetEntry) await supabase.from("password_resets").delete().eq("token_hash", tokenHash);
        return res.status(400).json({ error: "Ce lien de réinitialisation est invalide ou a expiré. Veuillez refaire une demande." });
      }

      if (!supabaseAdmin) {
        return res.status(500).json({ error: "Service de réinitialisation indisponible pour le moment." });
      }

      const { error: updateError } = await supabaseAdmin.auth.admin.updateUserById(resetEntry.user_id, { password: newPassword });
      if (updateError) throw updateError;

      // Lève le verrouillage éventuel du compte (cf. /api/auth/login) : sans ça, un
      // utilisateur qui suit le conseil du message de verrouillage ("réinitialisez votre mot
      // de passe") resterait bloqué jusqu'à 15 minutes de plus malgré une réinitialisation réussie.
      await supabase.from("users").update({ failed_login_count: 0, locked_until: null }).eq("id", resetEntry.user_id);

      // Jeton à usage unique : on le supprime immédiatement après consommation.
      await supabase.from("password_resets").delete().eq("token_hash", tokenHash);

      const { data: profile } = await supabase
        .from("users")
        .select("*")
        .eq("id", resetEntry.user_id)
        .maybeSingle();

      // Ouvre une session directement après la réinitialisation, comme à l'inscription
      // (cf. /api/auth/register), pour que le frontend reparte avec un token valide.
      //
      // EXCEPTION — comptes avec double authentification : le lien reçu par e-mail ne prouve
      // QUE la maîtrise de la boîte de réception. Ouvrir ici une session complète
      // contournerait le second facteur (TOTP) : quiconque contrôle la boîte d'un organisateur
      // ou d'un admin passerait de « e-mail compromis » à « compte compromis », sans jamais
      // voir le code. On exige donc de repasser par /api/auth/login, qui le demande.
      //
      // Dans tous les cas, les sessions déjà ouvertes sont révoquées : un mot de passe réinitialisé
      // parce qu'on le croit compromis ne doit pas laisser vivre la session de l'intrus.
      let sessionToken: string | undefined;
      let sessionRefreshToken: string | undefined;
      let requiresLogin = true; // échec fermé : sans preuve que la session est sûre, pas de session
      try {
        const resetAuthClient = createEphemeralAuthClient();
        const { data: signInData } = await resetAuthClient.auth.signInWithPassword({
          email: resetEntry.email,
          password: newPassword
        });
        const nouvelleSession = signInData?.session;
        if (nouvelleSession) {
          const { data: aalData } = await resetAuthClient.auth.mfa.getAuthenticatorAssuranceLevel();
          const secondFacteurRequis = !aalData || (aalData.nextLevel === "aal2" && aalData.currentLevel !== "aal2");
          // "others" garde la session qu'on vient d'ouvrir ; "global" révoque tout, elle comprise.
          await supabaseAdmin.auth.admin.signOut(nouvelleSession.access_token, secondFacteurRequis ? "global" : "others");
          if (!secondFacteurRequis) {
            sessionToken = nouvelleSession.access_token;
            sessionRefreshToken = nouvelleSession.refresh_token;
            requiresLogin = false;
          }
        }
      } catch (signInErr: any) {
        console.warn("[Supabase Warning] Session post-réinitialisation non ouverte :", signInErr.message);
      }

      // Prévient le titulaire : si ce n'est pas lui qui a changé le mot de passe, c'est ainsi qu'il le sait.
      runInBackground(sendPasswordChangedEmail({ email: resetEntry.email, name: profile?.name || "" }));

      if (requiresLogin) {
        clearSessionCookies(res);
        return res.json({ passwordReset: true, requiresLogin: true });
      }

      setSessionCookies(res, { token: sessionToken, refreshToken: sessionRefreshToken });
      return res.json({
        id: profile?.id || resetEntry.user_id,
        email: profile?.email || resetEntry.email,
        name: profile?.name || resetEntry.email.split("@")[0],
        role: profile?.role || "client"
      });
    } catch (err: any) {
      console.error("[Supabase Error] Reset password:", err.message);
      return res.status(500).json({ error: "Impossible de réinitialiser le mot de passe pour le moment." });
    }
  }

  // Fallback database
  const db = getDB();
  db.passwordResets = db.passwordResets || [];
  const resetEntry = db.passwordResets.find((r: any) => r.tokenHash === tokenHash);

  if (!resetEntry || new Date(resetEntry.expiresAt) < new Date()) {
    db.passwordResets = db.passwordResets.filter((r: any) => r.tokenHash !== tokenHash);
    saveDB(db);
    return res.status(400).json({ error: "Ce lien de réinitialisation est invalide ou a expiré. Veuillez refaire une demande." });
  }

  const user = db.users.find((u: any) => u.id === resetEntry.userId);
  if (!user) {
    return res.status(400).json({ error: "Compte introuvable pour ce lien de réinitialisation." });
  }

  user.password = bcrypt.hashSync(newPassword, 10);
  user.failedLoginCount = 0;
  user.lockedUntil = null;
  db.passwordResets = db.passwordResets.filter((r: any) => r.tokenHash !== tokenHash);
  saveDB(db);

  const { password: _, ...userWithoutPassword } = user;
  setSessionCookies(res, { token: `local-${user.id}` });
  res.json(userWithoutPassword);
});

// Rafraîchissement de session : les access_token Supabase expirent (par défaut au bout
// d'1h). Le frontend appelle cette route avec le refresh_token stocké pour obtenir un
// nouveau access_token sans forcer l'utilisateur à se reconnecter manuellement. Le refresh
// token n'est plus lu depuis le corps de la requête : il vit dans un cookie httpOnly, envoyé
// automatiquement par le navigateur (cf. server/lib/auth.ts), jamais accessible en JS.
router.post("/api/auth/refresh", async (req: express.Request, res: express.Response) => {
  const refreshToken = req.cookies?.[SESSION_REFRESH_COOKIE];

  if (!isSupabaseEnabled) {
    return res.status(400).json({ error: "Rafraîchissement de session non disponible." });
  }

  if (!refreshToken) {
    return res.status(401).json({ error: "Session expirée, veuillez vous reconnecter." });
  }

  try {
    const { data, error } = await createEphemeralAuthClient().auth.refreshSession({ refresh_token: refreshToken });
    if (error || !data.session) {
      clearSessionCookies(res);
      return res.status(401).json({ error: "Session expirée, veuillez vous reconnecter." });
    }
    setSessionCookies(res, { token: data.session.access_token, refreshToken: data.session.refresh_token });
    return res.json({ success: true });
  } catch (err: any) {
    console.error("[Supabase Error] Refresh session:", err.message);
    clearSessionCookies(res);
    return res.status(401).json({ error: "Session expirée, veuillez vous reconnecter." });
  }
});

// Session Supabase ouverte par signInWithIdToken mais refusée ensuite (compte verrouillé,
// conflit d'e-mail) : elle n'est jamais remise au client ; on la ferme quand même, en portée
// « local » pour ne pas déconnecter les autres appareils du titulaire. Best-effort.
async function revokeUnusedSession(accessToken: string): Promise<void> {
  if (!supabaseAdmin) return;
  try {
    await supabaseAdmin.auth.admin.signOut(accessToken, "local");
  } catch (err: any) {
    console.warn("[Google Login] Révocation de la session refusée impossible :", err.message);
  }
}

// Connexion avec Google pour l'app mobile native. La bibliothèque Google Sign-In du téléphone
// rend un ID token signé par Google ; Supabase Auth en vérifie la signature et l'audience
// (les ID client doivent figurer dans Authentication > Providers > Google > Authorized Client IDs),
// c'est donc lui — pas ce code — qui décide de la validité du jeton.
//
// Garde-fous réellement appliqués ici (Supabase uniquement : pas de repli db.json) :
//   - rate limit (loginRateLimiter) ;
//   - e-mail Google vérifié obligatoire ;
//   - verrouillage par compte : un compte verrouillé (users.locked_until, cf. /api/auth/login)
//     reste refusé via Google tant que le verrou court. Le compteur d'échecs, lui, n'est ni
//     incrémenté ni remis à zéro : il ne concerne que les essais de mot de passe ;
//   - double authentification (MFA) : un compte organisateur lié à Google ne contourne pas
//     son second facteur ;
//   - profil créé uniquement avec le rôle "client" ;
//   - jamais de rattachement automatique à un profil existant sous un autre identifiant : une
//     adresse déjà inscrite avec un autre compte renvoie 409 (le titulaire se connecte avec son
//     mot de passe), pour qu'une identité Google ne puisse pas prendre la place d'un compte.
router.post("/api/auth/google", loginRateLimiter, async (req: express.Request, res: express.Response) => {
  const { idToken } = req.body || {};
  if (typeof idToken !== "string" || idToken.length < 20 || idToken.length > 4096) {
    return res.status(400).json({ error: "Jeton Google manquant ou invalide." });
  }
  if (!isSupabaseEnabled || !supabase) {
    return res.status(503).json({ error: "Connexion Google indisponible." });
  }

  try {
    const authClient = createEphemeralAuthClient();
    const { data: authData, error: authError } = await authClient.auth.signInWithIdToken({
      provider: "google",
      token: idToken
    });

    if (authError || !authData?.user || !authData.session) {
      console.warn("[Google Login] Refusé par Supabase Auth :", authError?.message);
      return res.status(401).json({ error: "Connexion Google refusée. Réessayez ou utilisez votre e-mail." });
    }

    const authUser = authData.user;
    const email = (authUser.email || "").toLowerCase();
    if (!email || !authUser.email_confirmed_at) {
      return res.status(401).json({ error: "L'adresse e-mail de ce compte Google n'est pas vérifiée." });
    }

    let { data: profile } = await supabase
      .from("users")
      .select("*")
      .eq("id", authUser.id)
      .maybeSingle();

    // Profil existant sous la même adresse mais un AUTRE identifiant : on ne rattache pas
    // (voir en-tête), on refuse proprement au lieu de laisser l'unicité de l'e-mail échouer en 500.
    let sameEmailRow: { id: string; locked_until: string | null } | null = null;
    if (!profile) {
      const { data: byEmail } = await supabase
        .from("users")
        .select("id, locked_until")
        .eq("email", email)
        .maybeSingle();
      sameEmailRow = byEmail ?? null;
    }

    // Compte verrouillé (cf. /api/auth/login) : refus AVANT toute pose de cookie.
    const lockedUntil = profile?.locked_until ?? sameEmailRow?.locked_until;
    if (lockedUntil && new Date(lockedUntil) > new Date()) {
      await revokeUnusedSession(authData.session.access_token);
      return res.status(429).json({ error: "Trop de tentatives échouées pour ce compte. Réessayez plus tard ou réinitialisez votre mot de passe." });
    }

    const emailConflict = { error: "Un compte existe déjà avec cette adresse. Connectez-vous avec votre mot de passe." };
    if (!profile && sameEmailRow && sameEmailRow.id !== authUser.id) {
      await revokeUnusedSession(authData.session.access_token);
      return res.status(409).json(emailConflict);
    }

    // Double authentification : APRÈS le verrouillage et le conflit d'e-mail, jamais avant.
    const { data: aalData } = await authClient.auth.mfa.getAuthenticatorAssuranceLevel();
    if (aalData && aalData.nextLevel === "aal2" && aalData.currentLevel !== "aal2") {
      setMfaPendingCookies(res, {
        token: authData.session.access_token,
        refreshToken: authData.session.refresh_token
      });
      return res.json({ mfaRequired: true });
    }

    if (!profile) {
      const googleName = String(authUser.user_metadata?.full_name || authUser.user_metadata?.name || email.split("@")[0]).slice(0, 100);
      const { data: newProfile, error: createError } = await supabase
        .from("users")
        .insert({
          id: authUser.id,
          email,
          password: "[SECURE_SUPABASE_AUTH]",
          name: googleName.length >= 2 ? googleName : "Abonné ClicBillet",
          role: "client"
        })
        .select()
        .single();
      if (createError || !newProfile) {
        // 23505 = violation d'unicité : une inscription concurrente avec la même adresse vient de passer.
        if ((createError as any)?.code === "23505") {
          await revokeUnusedSession(authData.session.access_token);
          return res.status(409).json(emailConflict);
        }
        console.error("[Google Login] Création du profil impossible :", createError?.message);
        return res.status(500).json({ error: "Impossible de créer votre profil. Réessayez." });
      }
      profile = newProfile;
    }

    await claimGuestTickets(authUser.id, email);
    setSessionCookies(res, { token: authData.session.access_token, refreshToken: authData.session.refresh_token });

    const publicCode = await ensureUserPublicCode(profile.id, profile.public_code);
    return res.json({
      id: profile.id,
      email: profile.email,
      name: profile.name,
      role: profile.role,
      publicCode
    });
  } catch (err: any) {
    console.error("[Google Login] Erreur :", err.message);
    return res.status(500).json({ error: "Erreur lors de la connexion Google." });
  }
});

// Déconnexion : révoque la session côté Supabase (best-effort) puis efface les cookies.
// Auparavant purement client (localStorage.removeItem), ce qui laissait le refresh token
// valide côté Supabase même après une "déconnexion" — un jeton volé avant la déconnexion
// restait utilisable indéfiniment jusqu'à expiration naturelle.
router.post("/api/auth/logout", async (req: express.Request, res: express.Response) => {
  const accessToken = req.cookies?.[SESSION_ACCESS_COOKIE];
  if (isSupabaseEnabled && supabaseAdmin && accessToken && !accessToken.startsWith("local-")) {
    try {
      await supabaseAdmin.auth.admin.signOut(accessToken, "global");
    } catch (err: any) {
      console.warn("[Supabase Warning] Échec de la révocation de session au logout :", err.message);
    }
  }
  clearSessionCookies(res);
  res.json({ success: true });
});

// Bootstrap de session au chargement de l'app : le frontend ne conserve plus aucune donnée de
// session en localStorage (le jeton vit uniquement dans le cookie httpOnly), donc il interroge
// cette route au montage pour savoir "qui suis-je d'après mon cookie ?" plutôt que de faire
// confiance à un état mis en cache côté client.
router.get("/api/auth/me", requireAuth, async (req: express.Request, res: express.Response) => {
  const authUser = req.user!;

  if (isSupabaseEnabled && supabase) {
    try {
      // L'erreur de requête était auparavant déstructurée hors de l'objet (seul `data` était
      // lu) : un échec Supabase passager donnait donc profile = null en silence, et la route
      // repartait sur le repli db.json — inopérant en serverless. L'alerte remontée décrivait
      // alors un problème de fichier en lecture seule, pas la vraie panne. On la journalise ici.
      const { data: profile, error } = await supabase
        .from("users")
        .select("id, email, name, role, public_code")
        .eq("id", authUser.id)
        .maybeSingle();
      if (error) throw error;
      if (profile) {
        const { public_code, ...rest } = profile;
        return res.json({ ...rest, publicCode: await ensureUserPublicCode(profile.id, public_code) });
      }
    } catch (err: any) {
      console.error("[Supabase Error] /api/auth/me :", err.message);
    }
  }

  const db = getDB();
  const dbUser = db.users.find((u: any) => u.id === authUser.id) as any;
  if (dbUser) {
    const { password: _, ...rest } = dbUser;
    return res.json({ ...rest, publicCode: await ensureUserPublicCode(dbUser.id, dbUser.publicCode) });
  }

  res.json({ id: authUser.id, email: authUser.email, role: authUser.role, name: authUser.email.split("@")[0] });
});

// Jeton d'accès à usage unique pour l'abonnement Realtime Supabase côté navigateur (statut de
// ses propres billets) : c'est la SEULE utilisation légitime du JWT brut côté client. Jamais
// persisté (ni localStorage ni sessionStorage) — récupéré à la demande et gardé en mémoire le
// temps de la page seulement, contrairement à l'ancien stockage permanent dans localStorage.
router.get("/api/auth/realtime-token", requireAuth, (req: express.Request, res: express.Response) => {
  if (!isSupabaseEnabled) {
    return res.status(404).json({ error: "Non disponible (Supabase non configuré)." });
  }
  const token = req.cookies?.[SESSION_ACCESS_COOKIE];
  if (!token) {
    return res.status(401).json({ error: "Session introuvable." });
  }
  res.json({ token });
});

// --- Double authentification (MFA/TOTP), organisateurs et administrateurs ---
// Ces routes délèguent entièrement à l'API MFA native de Supabase Auth (TOTP). Le backend
// étant sans état entre deux requêtes (pas de client Supabase persistant par utilisateur),
// chaque route hydrate un client jetable avec la session de l'appelant via auth.setSession()
// avant d'appeler les méthodes mfa.* — celles-ci opèrent sur la session ainsi attachée, peu
// importe la clé API utilisée pour construire le client (même principe déjà en place pour
// /api/auth/refresh et la réouverture de session après réinitialisation de mot de passe).

router.post("/api/auth/mfa/enroll", requireAuth, requireRole("organizer", "admin"), async (req: express.Request, res: express.Response) => {
  if (!isSupabaseEnabled) {
    return res.status(400).json({ error: "La double authentification nécessite Supabase (non configuré en développement local)." });
  }
  const accessToken = req.cookies?.[SESSION_ACCESS_COOKIE];
  const refreshToken = req.cookies?.[SESSION_REFRESH_COOKIE];
  if (!accessToken || !refreshToken) {
    return res.status(401).json({ error: "Session invalide." });
  }

  try {
    const client = createEphemeralAuthClient();
    const { error: setErr } = await client.auth.setSession({ access_token: accessToken, refresh_token: refreshToken });
    if (setErr) {
      return res.status(401).json({ error: "Session invalide." });
    }

    // Une tentative abandonnée (QR scanné mais code jamais validé) laisse un facteur « unverified »
    // qui bloque toute nouvelle inscription ("friendly name already exists"). On les purge : ils ne
    // protègent rien (jamais validés) et le retrait est possible au niveau AAL1.
    const { data: facteurs } = await client.auth.mfa.listFactors();
    for (const f of facteurs?.all ?? []) {
      if (f.factor_type === "totp" && f.status === "unverified") {
        await client.auth.mfa.unenroll({ factorId: f.id });
      }
    }

    const { data, error } = await client.auth.mfa.enroll({ factorType: "totp", friendlyName: "ClicBillet" });
    if (error) {
      return res.status(400).json({ error: error.message });
    }

    res.json({ factorId: data.id, qrCode: data.totp.qr_code, secret: data.totp.secret });
  } catch (err: any) {
    console.error("[Supabase Error] MFA enroll:", err.message);
    res.status(500).json({ error: "Impossible d'initialiser la double authentification pour le moment." });
  }
});

router.post("/api/auth/mfa/enroll/verify", requireAuth, requireRole("organizer", "admin"), async (req: express.Request, res: express.Response) => {
  const { factorId, code } = req.body;
  if (!factorId || !code) {
    return res.status(400).json({ error: "factorId et code requis." });
  }
  if (!isSupabaseEnabled) {
    return res.status(400).json({ error: "La double authentification nécessite Supabase (non configuré en développement local)." });
  }
  const accessToken = req.cookies?.[SESSION_ACCESS_COOKIE];
  const refreshToken = req.cookies?.[SESSION_REFRESH_COOKIE];
  if (!accessToken || !refreshToken) {
    return res.status(401).json({ error: "Session invalide." });
  }

  try {
    const client = createEphemeralAuthClient();
    const { error: setErr } = await client.auth.setSession({ access_token: accessToken, refresh_token: refreshToken });
    if (setErr) {
      return res.status(401).json({ error: "Session invalide." });
    }

    const { data: challenge, error: challengeErr } = await client.auth.mfa.challenge({ factorId });
    if (challengeErr || !challenge) {
      return res.status(400).json({ error: "Impossible de créer le défi de vérification." });
    }

    const { error: verifyErr } = await client.auth.mfa.verify({ factorId, challengeId: challenge.id, code });
    if (verifyErr) {
      return res.status(401).json({ error: "Code de vérification invalide ou expiré." });
    }

    // La vérification du premier facteur MFA fait tourner la session (et invalide les autres,
    // par design Supabase) : on resynchronise notre cookie avec la session à jour, sinon le
    // prochain appel échouerait avec l'ancien refresh token désormais révoqué.
    const { data: sessionData } = await client.auth.getSession();
    if (sessionData?.session) {
      setSessionCookies(res, { token: sessionData.session.access_token, refreshToken: sessionData.session.refresh_token });
    }

    res.json({ success: true });
  } catch (err: any) {
    console.error("[Supabase Error] MFA enroll verify:", err.message);
    res.status(500).json({ error: "Impossible de valider la double authentification pour le moment." });
  }
});

router.get("/api/auth/mfa/status", requireAuth, async (req: express.Request, res: express.Response) => {
  if (!isSupabaseEnabled) {
    return res.json({ available: false, enabled: false, factorId: null });
  }
  const accessToken = req.cookies?.[SESSION_ACCESS_COOKIE];
  const refreshToken = req.cookies?.[SESSION_REFRESH_COOKIE];
  if (!accessToken || !refreshToken) {
    return res.status(401).json({ error: "Session invalide." });
  }

  try {
    const client = createEphemeralAuthClient();
    const { error: setErr } = await client.auth.setSession({ access_token: accessToken, refresh_token: refreshToken });
    if (setErr) {
      return res.status(401).json({ error: "Session invalide." });
    }

    const { data, error } = await client.auth.mfa.listFactors();
    if (error) {
      return res.status(400).json({ error: error.message });
    }

    const verifiedFactor = (data?.totp || []).find((f: any) => f.status === "verified");
    res.json({ available: true, enabled: Boolean(verifiedFactor), factorId: verifiedFactor?.id ?? null });
  } catch (err: any) {
    console.error("[Supabase Error] MFA status:", err.message);
    res.status(500).json({ error: "Impossible de vérifier le statut de la double authentification." });
  }
});

router.post("/api/auth/mfa/unenroll", requireAuth, async (req: express.Request, res: express.Response) => {
  const { factorId } = req.body;
  if (!factorId) {
    return res.status(400).json({ error: "factorId requis." });
  }
  if (!isSupabaseEnabled) {
    return res.status(400).json({ error: "La double authentification nécessite Supabase (non configuré en développement local)." });
  }
  const accessToken = req.cookies?.[SESSION_ACCESS_COOKIE];
  const refreshToken = req.cookies?.[SESSION_REFRESH_COOKIE];
  if (!accessToken || !refreshToken) {
    return res.status(401).json({ error: "Session invalide." });
  }

  try {
    const client = createEphemeralAuthClient();
    const { error: setErr } = await client.auth.setSession({ access_token: accessToken, refresh_token: refreshToken });
    if (setErr) {
      return res.status(401).json({ error: "Session invalide." });
    }

    const { error } = await client.auth.mfa.unenroll({ factorId });
    if (error) {
      return res.status(400).json({ error: error.message });
    }

    res.json({ success: true });
  } catch (err: any) {
    console.error("[Supabase Error] MFA unenroll:", err.message);
    res.status(500).json({ error: "Impossible de désactiver la double authentification pour le moment." });
  }
});

// Finalisation de la connexion pour un compte ayant activé la double authentification (cf.
// /api/auth/login, qui pose une session AAL1 temporaire dans les cookies MFA_PENDING_* au
// lieu de la session réelle tant que le second facteur n'est pas vérifié).
router.post("/api/auth/mfa/login-verify", mfaVerifyRateLimiter, async (req: express.Request, res: express.Response) => {
  const { code } = req.body;
  const pendingAccess = req.cookies?.[MFA_PENDING_ACCESS_COOKIE];
  const pendingRefresh = req.cookies?.[MFA_PENDING_REFRESH_COOKIE];

  if (!pendingAccess || !pendingRefresh) {
    return res.status(401).json({ error: "Aucune connexion en attente de vérification. Reconnectez-vous." });
  }
  if (!code) {
    return res.status(400).json({ error: "Code de vérification requis." });
  }
  if (!isSupabaseEnabled) {
    return res.status(400).json({ error: "Fonctionnalité indisponible." });
  }

  try {
    const client = createEphemeralAuthClient();
    const { data: pendingSession, error: setErr } = await client.auth.setSession({ access_token: pendingAccess, refresh_token: pendingRefresh });
    if (setErr) {
      clearMfaPendingCookies(res);
      return res.status(401).json({ error: "Session expirée, reconnectez-vous." });
    }

    // Plafond PAR COMPTE, en plus du plafond par IP (mfaVerifyRateLimiter). Un code TOTP a un
    // million de valeurs : à 10 essais par IP, un attaquant qui change d'IP (VPN, proxies) n'est
    // jamais ralenti. L'identifiant vient de la session que Supabase vient de valider, pas du
    // cookie brut : on ne peut donc pas faire compter les essais sur le compte d'un autre.
    // Au-delà, la session en attente est détruite : il faut refaire un login complet.
    const compteVerifie = pendingSession?.user?.id;
    if (compteVerifie && !(await quotaDisponible(`mfa-account:${compteVerifie}`, 8, 15 * 60))) {
      clearMfaPendingCookies(res);
      return res.status(429).json({ error: "Trop de tentatives de vérification sur ce compte. Réessayez dans quelques minutes." });
    }

    const { data: factors, error: factorsErr } = await client.auth.mfa.listFactors();
    const factor = factorsErr ? null : (factors?.totp || []).find((f: any) => f.status === "verified");
    if (!factor) {
      clearMfaPendingCookies(res);
      return res.status(400).json({ error: "Aucun facteur de double authentification enregistré." });
    }

    const { data: challenge, error: challengeErr } = await client.auth.mfa.challenge({ factorId: factor.id });
    if (challengeErr || !challenge) {
      return res.status(500).json({ error: "Impossible de créer le défi de vérification." });
    }

    const { error: verifyErr } = await client.auth.mfa.verify({ factorId: factor.id, challengeId: challenge.id, code });
    if (verifyErr) {
      return res.status(401).json({ error: "Code de vérification invalide ou expiré." });
    }

    const { data: sessionData } = await client.auth.getSession();
    if (!sessionData?.session) {
      return res.status(500).json({ error: "Erreur lors de la finalisation de la connexion." });
    }

    clearMfaPendingCookies(res);
    setSessionCookies(res, { token: sessionData.session.access_token, refreshToken: sessionData.session.refresh_token });

    const userId = sessionData.session.user.id;
    if (sessionData.session.user.email) {
      await claimGuestTickets(userId, sessionData.session.user.email);
    }
    const { data: profile } = await supabase!
      .from("users")
      .select("id, email, name, role, public_code")
      .eq("id", userId)
      .maybeSingle();

    if (profile) {
      const { public_code, ...rest } = profile;
      return res.json({ ...rest, publicCode: await ensureUserPublicCode(profile.id, public_code) });
    }
    res.json({ id: userId, email: sessionData.session.user.email, name: sessionData.session.user.email?.split("@")[0] || "Abonné ClicBillet", role: "client" });
  } catch (err: any) {
    console.error("[Supabase Error] MFA login verify:", err.message);
    res.status(500).json({ error: "Impossible de finaliser la connexion pour le moment." });
  }
});

export default router;

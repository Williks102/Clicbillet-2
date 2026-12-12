import { useEffect, useRef, useState } from "react";
import { Linking, Text, View } from "react-native";
import { Stack, useRouter, useSegments } from "expo-router";
import * as SplashScreen from "expo-splash-screen";
import { StatusBar } from "expo-status-bar";
import { api, appVersion } from "../lib/api";
import { AuthProvider, useAuth } from "../lib/auth";
import { hasSeenOnboarding } from "../lib/onboarding";
import { colors } from "../lib/theme";
import { Button } from "../lib/ui";
import { estPlusAncienne } from "../lib/version";

SplashScreen.preventAutoHideAsync().catch(() => {});

const STORE_URL = "https://play.google.com/store/apps/details?id=ci.clicbillet.app";

// Mise à jour obligatoire : si le serveur exige une version plus récente que celle installée,
// on bloque l'usage. En cas d'échec réseau on laisse passer (l'app ne doit pas devenir
// inutilisable hors ligne). Le serveur reste l'autorité : cet écran peut être contourné.
function useMiseAJourRequise(): boolean {
  const [requise, setRequise] = useState(false);
  useEffect(() => {
    api<{ minVersion?: string }>("/api/app-config")
      .then((c) => setRequise(!!c?.minVersion && estPlusAncienne(appVersion, c.minVersion)))
      .catch(() => {});
  }, []);
  return requise;
}

function Shell() {
  const router = useRouter();
  const segments = useSegments();
  const { user, loading } = useAuth();
  const [seen, setSeen] = useState<boolean | null>(null);
  const started = useRef(false);

  useEffect(() => {
    hasSeenOnboarding().then(setSeen);
  }, []);

  const miseAJourRequise = useMiseAJourRequise();
  const ready = seen !== null && !loading;
  const first = segments[0] as string | undefined;

  useEffect(() => {
    if (!ready) return;

    // Premier affichage : intro si jamais vue, sinon écran de connexion si pas de session.
    if (!started.current) {
      started.current = true;
      if (!seen) router.replace("/onboarding");
      else if (!user) router.replace("/auth");
      SplashScreen.hideAsync().catch(() => {});
      return;
    }

    // Ensuite : le compte est obligatoire (déconnexion, session expirée…). L'intro reste
    // accessible sans compte, c'est elle qui mène à l'écran de connexion.
    if (!user && first !== "auth" && first !== "onboarding") router.replace("/auth");
  }, [ready, seen, user, first, router]);

  if (miseAJourRequise) {
    return (
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 24, backgroundColor: colors.bg }}>
        <Text style={{ fontSize: 20, fontWeight: "700", color: colors.text, marginBottom: 8, textAlign: "center" }}>Mise à jour requise</Text>
        <Text style={{ color: colors.muted, textAlign: "center", marginBottom: 20 }}>
          Cette version de ClicBillet n'est plus prise en charge. Installez la dernière version pour continuer.
        </Text>
        <Button title="Mettre à jour" onPress={() => Linking.openURL(STORE_URL)} />
      </View>
    );
  }

  return (
    <Stack screenOptions={{ headerTintColor: colors.primary, headerTitleStyle: { color: colors.text }, contentStyle: { backgroundColor: colors.bg } }}>
      <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
      <Stack.Screen name="onboarding" options={{ headerShown: false, gestureEnabled: false }} />
      <Stack.Screen name="auth" options={{ headerShown: false, gestureEnabled: false }} />
      <Stack.Screen name="event/[id]" options={{ title: "Événement" }} />
      <Stack.Screen name="web" options={{ title: "ClicBillet" }} />
    </Stack>
  );
}

export default function RootLayout() {
  return (
    <AuthProvider>
      <StatusBar style="auto" />
      <Shell />
    </AuthProvider>
  );
}

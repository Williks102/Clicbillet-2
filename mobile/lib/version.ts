// Compare deux versions « 1.4.0 ». Renvoie true si `actuelle` est strictement plus ancienne que
// `minimale`. Une version illisible n'est jamais bloquante : mieux vaut laisser passer que
// enfermer tous les utilisateurs dehors à cause d'une valeur mal saisie côté serveur.
export function estPlusAncienne(actuelle: string, minimale: string): boolean {
  const lire = (v: string) => v.split(".").map((n) => Number.parseInt(n, 10));
  const a = lire(actuelle);
  const m = lire(minimale);
  if (a.some(Number.isNaN) || m.some(Number.isNaN)) return false;
  for (let i = 0; i < Math.max(a.length, m.length); i++) {
    const x = a[i] ?? 0;
    const y = m[i] ?? 0;
    if (x !== y) return x < y;
  }
  return false;
}

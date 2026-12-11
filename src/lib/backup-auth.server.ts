import { createSupabaseServer } from "@/lib/supabase-server";
import { prisma } from "@/lib/prisma";

/**
 * Sauvegardes : super admins uniquement (l'archive contient les deux cabinets).
 *
 * Contrairement au reste de l'app (simple lecture du jeton), la signature du jeton
 * est ici vérifiée (getClaims : clés publiques Supabase, sans appel réseau par
 * requête). Un jeton déjà vérifié est mémorisé une minute : la page interroge
 * l'avancement chaque seconde et ne doit pas saturer Supabase Auth (erreur 429).
 */
const verifiedTokens = new Map<string, { userId: string; at: number }>();
const VERIFIED_TTL_MS = 60_000;

async function verifiedUserId(): Promise<string | null> {
  const supabase = createSupabaseServer();
  const { data: sessionData } = await supabase.auth
    .getSession()
    .catch(() => ({ data: { session: null } }));
  const token = sessionData.session?.access_token;
  if (!token) return null;

  const now = Date.now();
  const cached = verifiedTokens.get(token);
  if (cached && now - cached.at < VERIFIED_TTL_MS) return cached.userId;

  const { data, error } = await supabase.auth
    .getClaims(token)
    .catch(() => ({ data: null, error: new Error("auth") }));
  const userId = !error && typeof data?.claims?.sub === "string" ? data.claims.sub : null;
  if (!userId) return null;

  for (const [k, v] of verifiedTokens) if (now - v.at >= VERIFIED_TTL_MS) verifiedTokens.delete(k);
  verifiedTokens.set(token, { userId, at: now });
  return userId;
}

export async function requireBackupSuperAdmin(): Promise<
  { ok: true; staffId: string } | { ok: false; response: Response }
> {
  const userId = await verifiedUserId();
  if (!userId) {
    return { ok: false, response: Response.json({ error: "Non authentifié" }, { status: 401 }) };
  }

  const staff = await prisma.staffMember.findUnique({
    where: { id: userId },
    select: { id: true, role: true },
  });
  if (!staff || staff.role !== "super_admin") {
    return {
      ok: false,
      response: Response.json(
        { error: "Sauvegardes réservées aux super administrateurs" },
        { status: 403 },
      ),
    };
  }
  return { ok: true, staffId: staff.id };
}

/** Le formulaire de téléchargement doit venir de l'application elle-même. */
export function sameOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return false;
  let originHost: string;
  try {
    originHost = new URL(origin).host;
  } catch {
    return false;
  }
  const host =
    request.headers.get("x-forwarded-host")?.split(",")[0]?.trim() ||
    request.headers.get("host") ||
    new URL(request.url).host;
  return originHost === host;
}

/** URL publique de l'app (page d'impression des PDF fabriqués pendant la sauvegarde). */
export function publicAppUrl(request: Request): string {
  const host =
    request.headers.get("x-forwarded-host")?.split(",")[0]?.trim() || request.headers.get("host");
  const local = /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host ?? "");
  const proto =
    request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() || (local ? "http" : "https");
  if (host) return `${proto}://${host}`;
  return new URL(request.url).origin;
}

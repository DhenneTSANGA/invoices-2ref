import { createFileRoute } from "@tanstack/react-router";

function authorizeCron(request: Request): boolean {
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret) return false;
  const auth = request.headers.get("authorization");
  if (auth === `Bearer ${secret}`) return true;
  return request.headers.get("x-cron-secret") === secret;
}

/**
 * `POST /api/cron/backup-reminder` — rappel de sauvegarde du vendredi 16 h (Libreville).
 * Appelée par pg_cron (Supabase) le vendredi ; corps optionnel `{ "force": true }` pour tester.
 */
export const Route = createFileRoute("/api/cron/backup-reminder")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        if (!authorizeCron(request)) {
          return Response.json({ error: "Non autorisé" }, { status: 401 });
        }
        let force = false;
        try {
          const body = (await request.json()) as { force?: boolean };
          force = body.force === true;
        } catch {
          /* corps vide */
        }
        try {
          const { maybeSendBackupReminder } = await import("@/lib/backup-reminder.server");
          const result = await maybeSendBackupReminder({ force });
          console.info("[cron/backup-reminder]", JSON.stringify(result));
          return Response.json({ ok: true, ...result });
        } catch (err) {
          console.error("[cron/backup-reminder]", err);
          return Response.json(
            { error: err instanceof Error ? err.message : "Erreur serveur" },
            { status: 500 },
          );
        }
      },
    },
  },
});

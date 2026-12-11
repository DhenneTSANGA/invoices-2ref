import { createFileRoute } from "@tanstack/react-router";
import { publicAppUrl, requireBackupSuperAdmin, sameOrigin } from "@/lib/backup-auth.server";

/**
 * `POST /api/backups/start` (JSON `{ kind }`) — temps 1 : fabrique l'archive chiffrée
 * et la dépose dans l'espace privé. La requête reste ouverte jusqu'à la fin
 * (la page suit l'avancement via /api/backups/progress).
 * Super admins uniquement ; 503 sans BACKUP_PASSWORD ; 409 si une sauvegarde est en cours.
 */
export const Route = createFileRoute("/api/backups/start")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        if (!sameOrigin(request)) {
          return Response.json({ error: "Origine refusée" }, { status: 403 });
        }
        const auth = await requireBackupSuperAdmin();
        if (!auth.ok) return auth.response;

        const body = (await request.json().catch(() => null)) as { kind?: unknown } | null;
        const kind = body?.kind;
        if (kind !== "complete" && kind !== "nouveautes") {
          return Response.json({ error: "Type de sauvegarde invalide" }, { status: 400 });
        }

        const { backupPassword, hasRunningBackup, createBackupRun, buildBackup } =
          await import("@/lib/backup.server");
        if (!backupPassword()) {
          return Response.json(
            { error: "Mot de passe des sauvegardes non configuré (variable BACKUP_PASSWORD)" },
            { status: 503 },
          );
        }

        try {
          if (await hasRunningBackup()) {
            return Response.json({ error: "Une sauvegarde est déjà en cours" }, { status: 409 });
          }
          const { run, files } = await createBackupRun({ kind, staffId: auth.staffId });
          const result = await buildBackup({
            run,
            files,
            staffId: auth.staffId,
            appUrl: publicAppUrl(request),
          });
          return Response.json(
            result.ok
              ? { ok: true, runId: run.id, parts: result.parts }
              : { ok: false, runId: run.id, error: "Erreur pendant la création de la sauvegarde" },
            { status: result.ok ? 200 : 500, headers: { "cache-control": "private, no-store" } },
          );
        } catch (err) {
          console.error("[api/backups/start]", err);
          const migration = /P2021|P2022|does not exist|n'existe pas/i.test(
            err instanceof Error ? err.message : String(err),
          );
          return Response.json(
            {
              error: migration
                ? "Base de données pas encore prête pour les sauvegardes (migration à appliquer)"
                : "Impossible de démarrer la sauvegarde",
            },
            { status: 500 },
          );
        }
      },
    },
  },
});

import { createFileRoute } from "@tanstack/react-router";
import { requireBackupSuperAdmin } from "@/lib/backup-auth.server";

/** `GET /api/backups/progress` — avancement de la sauvegarde en cours (barre de progression). */
export const Route = createFileRoute("/api/backups/progress")({
  server: {
    handlers: {
      GET: async () => {
        const auth = await requireBackupSuperAdmin();
        if (!auth.ok) return auth.response;
        try {
          const { backupProgress } = await import("@/lib/backup.server");
          return Response.json(await backupProgress(), {
            headers: { "cache-control": "private, no-store" },
          });
        } catch (err) {
          console.error("[api/backups/progress]", err);
          return Response.json({ error: "Impossible de lire l'avancement" }, { status: 500 });
        }
      },
    },
  },
});

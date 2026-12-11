import { createFileRoute } from "@tanstack/react-router";
import { requireBackupSuperAdmin } from "@/lib/backup-auth.server";

/** `GET /api/backups/status` — état de la page « Sauvegardes » (super admins). */
export const Route = createFileRoute("/api/backups/status")({
  server: {
    handlers: {
      GET: async () => {
        const auth = await requireBackupSuperAdmin();
        if (!auth.ok) return auth.response;
        try {
          const { backupOverview } = await import("@/lib/backup.server");
          return Response.json(await backupOverview(), {
            headers: { "cache-control": "private, no-store" },
          });
        } catch (err) {
          console.error("[api/backups/status]", err);
          return Response.json(
            { error: "Impossible de lire l'état des sauvegardes" },
            { status: 500 },
          );
        }
      },
    },
  },
});

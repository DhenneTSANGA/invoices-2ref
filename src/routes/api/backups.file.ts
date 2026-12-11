import { createFileRoute } from "@tanstack/react-router";
import { requireBackupSuperAdmin } from "@/lib/backup-auth.server";

/**
 * `GET /api/backups/file?run=<id>&part=<n>` — temps 2 : redirige vers un lien
 * temporaire (2 minutes) du morceau n de l'archive, dans l'espace privé.
 * Super admins uniquement.
 */
export const Route = createFileRoute("/api/backups/file")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const auth = await requireBackupSuperAdmin();
        if (!auth.ok) return auth.response;

        const url = new URL(request.url);
        const runId = url.searchParams.get("run") ?? "";
        const part = Number(url.searchParams.get("part") ?? "1");
        if (!/^[a-z0-9]{10,40}$/i.test(runId)) {
          return Response.json({ error: "Sauvegarde invalide" }, { status: 400 });
        }
        try {
          const { archiveDownloadUrl } = await import("@/lib/backup.server");
          const link = await archiveDownloadUrl(runId, part);
          if (!link.ok) return Response.json({ error: link.error }, { status: link.status });
          return new Response(null, {
            status: 302,
            headers: {
              location: link.url,
              "cache-control": "private, no-store",
              "referrer-policy": "no-referrer",
            },
          });
        } catch (err) {
          console.error("[api/backups/file]", err);
          return Response.json({ error: "Téléchargement impossible" }, { status: 500 });
        }
      },
    },
  },
});

import { createFileRoute, redirect } from "@tanstack/react-router";
import { PageHeader } from "@/components/common/PageHeader";
import { BackupPage } from "@/components/backup/BackupPage";
import type { AppSession } from "@/lib/session.functions";

export const Route = createFileRoute("/_app/sauvegardes")({
  head: () => ({ meta: [{ title: "Sauvegardes — 2R Hub" }] }),
  beforeLoad: ({ context }) => {
    const session = (context as { session?: NonNullable<AppSession> }).session;
    // Réservé aux super admins : l'archive contient les données des deux cabinets.
    if (session && session.staff.role !== "super_admin") {
      throw redirect({ to: "/dashboard" });
    }
  },
  component: SauvegardesRoute,
});

function SauvegardesRoute() {
  return (
    <>
      <PageHeader
        title="Sauvegardes"
        subtitle="Copie chiffrée des documents et des données, à télécharger chaque vendredi."
      />
      <BackupPage />
    </>
  );
}

import { createFileRoute, redirect } from "@tanstack/react-router";
import { PageHeader } from "@/components/common/PageHeader";
import { AppLinksPage } from "@/components/links/AppLinksPage";
import type { AppSession } from "@/lib/session.functions";

export const Route = createFileRoute("/_app/link")({
  head: () => ({ meta: [{ title: "Applications — 2R Hub" }] }),
  beforeLoad: ({ context }) => {
    const session = (context as { session?: NonNullable<AppSession> }).session;
    // Réservé aux super admins.
    if (session && session.staff.role !== "super_admin") {
      throw redirect({ to: "/dashboard" });
    }
  },
  component: LinkRoute,
});

function LinkRoute() {
  return (
    <>
      <PageHeader title="Applications" subtitle="Accès rapide aux applications web du groupe 2R." />
      <AppLinksPage />
    </>
  );
}

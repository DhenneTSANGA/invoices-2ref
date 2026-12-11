import { prisma } from "@/lib/prisma";
import { getResend } from "@/lib/resend";
import { companyForPreview } from "@/lib/company-defaults";
import { escapeHtml, resolveCabinetMailAddresses, resendErrorMessage } from "@/lib/email";
import { COMPLETE_BACKUP_EVERY_DAYS } from "@/lib/backup-shared";

/**
 * Rappel du vendredi 16 h (Libreville = UTC+1) aux super admins : mail + notification
 * dans l'application. Déclenché par une tâche planifiée Supabase (pg_cron) qui appelle
 * POST /api/cron/backup-reminder (voir scripts/setup-cron-jobs.mjs) : sur Vercel il
 * n'y a pas de serveur permanent pour porter un minuteur.
 *
 * Une seule fois par semaine (table backup_reminders, réservation atomique) ; rien
 * si une sauvegarde a déjà été terminée ce jour-là.
 */

const DAY_MS = 86_400_000;

/** Date AAAA-MM-JJ à Libreville. */
function librevilleDay(d: Date) {
  return d.toLocaleDateString("sv-SE", { timeZone: "Africa/Libreville" });
}

/** Début du jour (minuit Libreville = 23 h UTC la veille). */
function startOfLibrevilleDay(d: Date) {
  return new Date(`${librevilleDay(d)}T00:00:00+01:00`);
}

function appUrl() {
  const raw =
    process.env.APP_URL?.trim() ||
    (process.env.VERCEL_PROJECT_PRODUCTION_URL
      ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`
      : "");
  return raw.replace(/\/+$/, "");
}

export type BackupReminderResult =
  | { sent: false; reason: string }
  | { sent: true; recipients: number; emails: number; errors: string[] };

export async function maybeSendBackupReminder(options?: {
  force?: boolean;
  now?: Date;
}): Promise<BackupReminderResult> {
  const now = options?.now ?? new Date();
  const force = options?.force === true;

  // Vendredi à partir de 16 h à Libreville (15 h UTC).
  if (!force && !(now.getUTCDay() === 5 && now.getUTCHours() >= 15)) {
    return { sent: false, reason: "Pas vendredi après 16 h (Libreville)" };
  }

  const todayStart = startOfLibrevilleDay(now);
  if (!force) {
    const doneToday = await prisma.backupRun.findFirst({
      where: { downloadedAt: { gte: todayStart } },
      select: { id: true },
    });
    if (doneToday) return { sent: false, reason: "Sauvegarde déjà faite aujourd'hui" };

    // Réservation atomique de la semaine (clé = date du vendredi).
    try {
      await prisma.backupReminder.create({ data: { week: librevilleDay(now) } });
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code === "P2002") return { sent: false, reason: "Rappel déjà envoyé cette semaine" };
      throw err;
    }
  }

  const [lastDone, lastComplete, revoked] = await Promise.all([
    prisma.backupRun.findFirst({
      where: { downloadedAt: { not: null } },
      orderBy: { startedAt: "desc" },
    }),
    prisma.backupRun.findFirst({
      where: { downloadedAt: { not: null }, kind: "complete" },
      orderBy: { startedAt: "desc" },
    }),
    prisma.revokedAccount.findMany({ select: { email: true, authUserId: true } }),
  ]);
  const revokedEmails = new Set(revoked.map((r) => r.email.toLowerCase()));
  const revokedIds = new Set(revoked.map((r) => r.authUserId).filter(Boolean));
  const recipients = (
    await prisma.staffMember.findMany({
      where: { role: "super_admin" },
      select: { id: true, email: true, firstName: true },
    })
  ).filter((s) => !revokedIds.has(s.id) && !revokedEmails.has(s.email.toLowerCase()));

  if (recipients.length === 0) return { sent: false, reason: "Aucun super admin" };

  const days = lastDone
    ? Math.floor(
        (todayStart.getTime() - startOfLibrevilleDay(lastDone.startedAt).getTime()) / DAY_MS,
      )
    : null;
  const completeDays = lastComplete
    ? Math.floor((now.getTime() - lastComplete.startedAt.getTime()) / DAY_MS)
    : null;
  const lastLine = lastDone
    ? `Dernière sauvegarde : le ${lastDone.startedAt.toLocaleDateString("fr-FR", {
        timeZone: "Africa/Libreville",
        day: "2-digit",
        month: "long",
        year: "numeric",
      })} (${days === 0 ? "aujourd'hui" : days === 1 ? "hier" : `il y a ${days} jours`}).`
    : "Aucune sauvegarde n'a encore été faite.";
  const completeLine =
    completeDays === null || completeDays >= COMPLETE_BACKUP_EVERY_DAYS
      ? lastComplete
        ? `La dernière sauvegarde complète date de plus de ${COMPLETE_BACKUP_EVERY_DAYS} jours : pensez à en faire une complète.`
        : "Pensez à faire une première sauvegarde complète."
      : null;
  const link = `${appUrl()}/sauvegardes`;
  const title = "Sauvegarde hebdomadaire";
  const body = [
    "C'est vendredi : téléchargez la sauvegarde des documents du cabinet.",
    lastLine,
    ...(completeLine ? [completeLine] : []),
  ].join(" ");

  // Notifications dans l'application (toujours, quelles que soient les préférences).
  await prisma.notification.createMany({
    data: recipients.map((r) => ({
      staffId: r.id,
      title,
      body,
      type: completeLine || !lastDone || (days ?? 0) > 7 ? ("warning" as const) : ("info" as const),
      cabinet: null,
    })),
  });

  // E-mails (si Resend est configuré).
  const errors: string[] = [];
  let emails = 0;
  if (process.env.RESEND_API_KEY?.trim()) {
    const companyRow = await prisma.company.findUnique({ where: { cabinet: "conseil" } });
    const { from, replyTo } = resolveCabinetMailAddresses(companyForPreview(companyRow, "conseil"));
    const resend = getResend();
    for (const r of recipients) {
      const hello = r.firstName ? `Bonjour ${r.firstName},` : "Bonjour,";
      const text = [
        hello,
        "",
        "C'est vendredi : pensez à télécharger la sauvegarde des documents du cabinet (PDF des factures, devis et courriers, fiches clients et données).",
        "",
        lastLine,
        ...(completeLine ? [completeLine] : []),
        "",
        `Faire la sauvegarde : ${link}`,
        "",
        "— 2R Hub",
      ].join("\n");
      const html = `
        <div style="font-family:Inter,Arial,sans-serif;font-size:14px;color:#0F172A;line-height:1.6;max-width:560px">
          <p>${escapeHtml(hello)}</p>
          <p>C'est vendredi : pensez à télécharger la sauvegarde des documents du cabinet
          (PDF des factures, devis et courriers, fiches clients et données).</p>
          <p style="margin:16px 0;padding:12px 14px;border-radius:10px;background:#F1F5F9">${escapeHtml(lastLine)}${
            completeLine ? `<br><strong>${escapeHtml(completeLine)}</strong>` : ""
          }</p>
          <p style="margin:24px 0">
            <a href="${escapeHtml(link)}" style="display:inline-block;padding:11px 20px;border-radius:10px;background:#1E3A8A;color:#FFFFFF;font-weight:600;text-decoration:none">Faire la sauvegarde</a>
          </p>
          <p style="color:#64748B;font-size:12px">La sauvegarde est protégée par le mot de passe du cabinet. Ouvrez-la avec 7-Zip.</p>
        </div>`;
      try {
        const { error } = await resend.emails.send({
          from,
          to: r.email,
          ...(replyTo ? { replyTo } : {}),
          subject: title,
          text,
          html,
        });
        if (error) errors.push(`${r.email}: ${resendErrorMessage(error)}`);
        else emails++;
      } catch (err) {
        errors.push(`${r.email}: ${err instanceof Error ? err.message : "échec"}`);
      }
    }
  }

  return { sent: true, recipients: recipients.length, emails, errors };
}

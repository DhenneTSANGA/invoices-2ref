import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ElementType,
  type ReactNode,
} from "react";
import { motion } from "framer-motion";
import {
  AlertTriangle,
  Building2,
  CheckCircle2,
  Database,
  Download,
  FileText,
  Folder,
  FolderOpen,
  HardDriveDownload,
  History,
  IdCard,
  KeyRound,
  Loader2,
  Lock,
  Mail,
  PackagePlus,
  ReceiptText,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import { toast } from "sonner";
import {
  BACKUP_STEP_LABELS,
  COMPLETE_BACKUP_EVERY_DAYS,
  type BackupClientRow,
  type BackupKindDto,
  type BackupOverviewDto,
  type BackupProgressDto,
  type BackupTally,
} from "@/lib/backup-shared";
import { cn } from "@/lib/utils";

const TOAST_ID = "backup-progress";

function fmtBytes(n: number) {
  if (n < 1024) return `${n} o`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1).replace(".", ",")} Ko`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1).replace(".", ",")} Mo`;
  return `${(n / 1024 ** 3).toFixed(2).replace(".", ",")} Go`;
}
const fmtDate = (iso: string) =>
  new Date(iso).toLocaleDateString("fr-FR", { day: "2-digit", month: "long", year: "numeric" });
const fmtDateTime = (iso: string) =>
  new Date(iso).toLocaleString("fr-FR", {
    day: "2-digit",
    month: "2-digit",
    year: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
const daysSince = (iso: string | null) =>
  iso ? Math.floor((Date.now() - new Date(iso).getTime()) / 86_400_000) : null;
const ago = (d: number | null) =>
  d === null ? "jamais" : d === 0 ? "aujourd'hui" : d === 1 ? "hier" : `il y a ${d} jours`;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n > 1 ? many : one}`;
const fmtDuration = (ms: number) => {
  const total = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(total / 60);
  const sec = total % 60;
  return m ? `${m} min ${String(sec).padStart(2, "0")} s` : `${sec} s`;
};

/** Pourcentage : moyenne de l'avancement en fichiers et en volume (plafonnée à 99 % avant la fin). */
function progressPercent(p: BackupProgressDto) {
  if (p.status === "terminee") return 100;
  const files = p.totalFiles ? Math.min(1, p.doneFiles / p.totalFiles) : 1;
  const bytes = p.totalBytes ? Math.min(1, p.doneBytes / p.totalBytes) : files;
  const copy = (files + bytes) / 2;
  const base = p.step === "donnees" ? 0.95 : p.step === "finalisation" ? 0.98 : copy * 0.95;
  return Math.min(99, Math.floor(base * 100));
}

/** Page « Sauvegardes » (super admins) : ZIP chiffré avec le mot de passe du cabinet. */
export function BackupPage() {
  const [data, setData] = useState<BackupOverviewDto | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  /** Sauvegarde lancée depuis cette page : on suit son statut jusqu'à la fin. */
  const [watching, setWatching] = useState<{ since: number; kind: BackupKindDto } | null>(null);
  const downloading = useRef(false);

  const load = useCallback(async () => {
    const res = await fetch("/api/backups/status", {
      cache: "no-store",
      credentials: "same-origin",
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      throw new Error(body?.error ?? "Chargement impossible");
    }
    const body = (await res.json()) as BackupOverviewDto;
    setData(body);
    setLoadError(null);
    return body;
  }, []);

  useEffect(() => {
    load().catch((e: unknown) =>
      setLoadError(e instanceof Error ? e.message : "Chargement impossible"),
    );
  }, [load]);

  /** Avancement de la sauvegarde suivie (mis à jour chaque seconde). */
  const [progress, setProgress] = useState<BackupProgressDto | null>(null);
  const followRunning = !watching && !!data?.runningId;

  /**
   * Temps 2 : téléchargement de l'archive (un fichier par morceau, à 1,5 s d'intervalle ;
   * le navigateur peut demander d'autoriser plusieurs téléchargements).
   */
  const download = useCallback(
    async (runId: string, fileNames: string[]) => {
      if (downloading.current || !fileNames.length) return;
      downloading.current = true;
      try {
        for (let i = 0; i < fileNames.length; i++) {
          const a = document.createElement("a");
          a.href = `/api/backups/file?run=${encodeURIComponent(runId)}&part=${i + 1}`;
          a.download = fileNames[i];
          a.rel = "noopener";
          document.body.appendChild(a);
          a.click();
          a.remove();
          if (i < fileNames.length - 1) await new Promise((r) => setTimeout(r, 1500));
        }
        toast.success(
          fileNames.length > 1
            ? `Téléchargement lancé : ${fileNames.length} fichiers`
            : "Téléchargement lancé",
          {
            id: TOAST_ID,
            description:
              fileNames.length > 1
                ? "Gardez-les ensemble dans le même dossier, puis ouvrez le fichier .001 avec 7-Zip."
                : "Voir votre dossier Téléchargements.",
            duration: 10_000,
          },
        );
        setTimeout(() => void load().catch(() => null), 2500);
      } finally {
        downloading.current = false;
      }
    },
    [load],
  );

  // Suivi en direct : le serveur prépare l'archive et enregistre l'avancement.
  useEffect(() => {
    if (!watching && !followRunning) return;
    let stopped = false;
    const tick = async () => {
      const res = await fetch("/api/backups/progress", {
        cache: "no-store",
        credentials: "same-origin",
      }).catch(() => null);
      if (stopped || !res?.ok) return;
      const p = (await res.json().catch(() => null)) as BackupProgressDto | null;
      if (stopped || !p) return;
      // Sauvegarde lancée d'ici : ignorer l'ancienne tant que la nouvelle n'a pas démarré.
      if (watching && new Date(p.startedAt).getTime() < watching.since - 10_000) return;
      setProgress(p);
      if (p.status === "en_cours") {
        toast.loading(`Sauvegarde en cours — ${progressPercent(p)} %`, {
          id: TOAST_ID,
          description: `${p.doneFiles} / ${p.totalFiles} fichiers · ${fmtBytes(p.doneBytes)}`,
        });
        return;
      }
      stopped = true;
      setWatching(null);
      void load().catch(() => null);
      if (p.status === "terminee") {
        toast.success("Archive prête — téléchargement…", {
          id: TOAST_ID,
          description: `${plural(p.doneFiles, "fichier")} (${fmtBytes(p.doneBytes)}).${
            p.missing ? ` ${p.missing} fichier(s) non inclus, listés dans LISEZMOI.txt.` : ""
          }`,
        });
        // Lancée depuis cette page : téléchargement automatique.
        if (watching) void download(p.id, p.fileNames);
      } else {
        toast.error("Sauvegarde non terminée", {
          id: TOAST_ID,
          description: p.error ?? undefined,
        });
      }
    };
    void tick();
    const t = setInterval(() => void tick(), 1000);
    return () => {
      stopped = true;
      clearInterval(t);
    };
  }, [watching, followRunning, load, download]);

  const start = async (kind: BackupKindDto) => {
    const fresh = await load().catch(() => null);
    if (fresh?.runningId) {
      toast.error("Une sauvegarde est déjà en cours");
      return;
    }
    setProgress(null);
    setWatching({ since: Date.now(), kind });
    // Temps 1 : la requête reste ouverte pendant la préparation ; l'avancement est suivi à part.
    void fetch("/api/backups/start", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind }),
    })
      .then(async (res) => {
        if (res.ok) return;
        const body = (await res.json().catch(() => null)) as {
          error?: string;
          runId?: string;
        } | null;
        // Refus avant le démarrage (droits, mot de passe, déjà en cours…).
        if (!body?.runId) {
          setWatching(null);
          toast.error(body?.error ?? "Sauvegarde impossible", { id: TOAST_ID });
        }
      })
      .catch(() => {
        /* coupure réseau : le suivi de l'avancement donnera le résultat */
      });
    // Toast de chargement remplacé (même id) par le succès ou l'erreur.
    toast.loading(
      kind === "complete" ? "Sauvegarde complète en cours…" : "Sauvegarde des nouveautés en cours…",
      {
        id: TOAST_ID,
        description: "Préparation de la sauvegarde…",
      },
    );
  };

  const busy = !!watching || !!data?.runningId;
  const ready = !!data && data.passwordConfigured && data.migrationReady;
  const disabled = !ready || busy;
  const lastDays = daysSince(data?.lastDoneAt ?? null);
  const completeDays = daysSince(data?.lastCompleteAt ?? null);
  const needComplete = completeDays === null || completeDays >= COMPLETE_BACKUP_EVERY_DAYS;
  const tallies: BackupTally[] = data
    ? [
        data.content.facture,
        data.content.devis,
        data.content.courrier,
        data.content.version,
        data.content.fiche,
      ]
    : [];
  const total = tallies.reduce((s, t) => s + t.files, 0);
  const totalBytes = tallies.reduce((s, t) => s + t.bytes, 0);

  const byCabinet = useMemo(() => {
    const map = new Map<string, BackupClientRow[]>();
    for (const c of data?.clients ?? []) map.set(c.cabinet, [...(map.get(c.cabinet) ?? []), c]);
    return [...map.entries()];
  }, [data]);

  if (loadError && !data) {
    return (
      <div className="glass-panel flex items-start gap-3 rounded-3xl p-5 text-sm text-destructive">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
        <span>{loadError}</span>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* ---------------------------------------------------------------- bandeau */}
      <div className="relative overflow-hidden rounded-3xl bg-gradient-primary p-6 text-primary-foreground shadow-glow sm:p-8">
        <div className="pointer-events-none absolute -right-16 -top-20 h-72 w-72 rounded-full bg-white/10 blur-2xl" />
        <div className="pointer-events-none absolute -bottom-24 left-1/3 h-64 w-64 rounded-full bg-white/5 blur-2xl" />
        <div className="relative flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
          <div>
            <div className="text-[10.5px] font-semibold uppercase tracking-[0.16em] text-primary-foreground/70">
              Sauvegarde du cabinet
            </div>
            <h2 className="mt-2 font-display text-3xl font-bold leading-tight sm:text-4xl">
              Vos documents, <span className="italic text-primary-foreground/80">à l'abri</span>
            </h2>
            <p className="mt-2 max-w-lg text-sm leading-relaxed text-primary-foreground/75">
              Chaque vendredi, téléchargez sur votre ordinateur une copie de tous les PDF (factures,
              devis, courriers), des fiches clients et des données de l'application.
            </p>
          </div>
          <div className="flex shrink-0 flex-col items-start gap-2 sm:items-end">
            {data && (
              <span
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium",
                  data.passwordConfigured
                    ? "bg-white/15"
                    : "bg-destructive text-destructive-foreground",
                )}
              >
                {data.passwordConfigured ? (
                  <Lock className="h-3.5 w-3.5" />
                ) : (
                  <AlertTriangle className="h-3.5 w-3.5" />
                )}
                {data.passwordConfigured
                  ? "Protégée par le mot de passe du cabinet"
                  : "Mot de passe non configuré"}
              </span>
            )}
            <span className="inline-flex items-center gap-1.5 text-[12.5px] text-primary-foreground/75">
              <ShieldCheck className="h-4 w-4" />
              {data ? (
                data.lastDoneAt ? (
                  <>
                    Dernière sauvegarde :{" "}
                    <strong
                      className={cn(
                        "font-semibold",
                        (lastDays ?? 0) > 7 ? "text-warning" : "text-primary-foreground",
                      )}
                    >
                      {ago(lastDays)}
                    </strong>
                  </>
                ) : (
                  "Aucune sauvegarde pour l'instant"
                )
              ) : (
                "Chargement…"
              )}
            </span>
          </div>
        </div>

        <div className="relative mt-6 grid gap-3 md:grid-cols-2">
          <ActionTile
            icon={PackagePlus}
            title="Nouveautés"
            value={data ? String(data.pending.files) : "…"}
            unit={data && data.pending.files > 1 ? "nouveaux fichiers" : "nouveau fichier"}
            hint={
              data
                ? `${fmtBytes(data.pending.bytes)} · ${data.lastDoneAt ? `depuis le ${fmtDate(data.lastDoneAt)}` : "première sauvegarde"}`
                : ""
            }
            cta="Sauvegarder les nouveautés"
            primary
            loading={watching?.kind === "nouveautes"}
            disabled={disabled}
            onClick={() => void start("nouveautes")}
          />
          <ActionTile
            icon={HardDriveDownload}
            title="Complète"
            value={data ? String(total) : "…"}
            unit={total > 1 ? "fichiers au total" : "fichier au total"}
            hint={
              data
                ? `${fmtBytes(totalBytes)} · ${data.lastCompleteAt ? `dernière : ${ago(completeDays)}` : "jamais faite"}`
                : ""
            }
            badge={data && needComplete ? "À faire" : undefined}
            cta="Sauvegarde complète"
            loading={watching?.kind === "complete"}
            disabled={disabled}
            onClick={() => void start("complete")}
          />
        </div>
        {(busy || progress?.status === "terminee") && (
          <BackupProgressPanel
            progress={progress && (busy || progress.status === "terminee") ? progress : null}
            onDownload={(p) => void download(p.id, p.fileNames)}
          />
        )}
      </div>

      {/* ----------------------------------------------------------------- alertes */}
      {data && !data.passwordConfigured && (
        <Notice tone="danger" icon={KeyRound}>
          <p className="font-semibold">Le mot de passe des sauvegardes n'est pas configuré.</p>
          <p className="mt-1">
            Dans Vercel, ouvrez le projet → Settings → Environment Variables, ajoutez{" "}
            <code className="rounded bg-background/70 px-1.5 py-0.5 font-mono text-xs">
              BACKUP_PASSWORD
            </code>{" "}
            (8 caractères minimum, le mot de passe du cabinet) pour l'environnement Production, puis
            redéployez.
          </p>
        </Notice>
      )}
      {data && !data.migrationReady && (
        <Notice tone="danger" icon={Database}>
          <p className="font-semibold">
            La base de données n'est pas encore prête pour les sauvegardes.
          </p>
          <p className="mt-1">
            La migration « backups » doit être appliquée une fois sur la base de production.
          </p>
        </Notice>
      )}
      {data && ready && needComplete && (
        <Notice tone="warning" icon={AlertTriangle}>
          {data.lastCompleteAt
            ? `La dernière sauvegarde complète date de plus de ${COMPLETE_BACKUP_EVERY_DAYS} jours. Faites-en une aujourd'hui : elle remplace toutes les sauvegardes précédentes.`
            : "Aucune sauvegarde complète n'a encore été faite. Commencez par celle-ci : elle contient tous les fichiers."}
        </Notice>
      )}

      {/* ------------------------------------------------------------- contenu */}
      <section className="glass-panel rounded-3xl p-5">
        <SectionTitle
          title="Contenu de la sauvegarde"
          description="Ce que contient le ZIP, avec les fichiers nouveaux depuis la dernière sauvegarde."
        />
        <div className="mt-4 grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          <ContentTile
            icon={ReceiptText}
            tone="primary"
            label="Factures"
            tally={data?.content.facture}
            note="Tous statuts : brouillon, envoyée, payée…"
            delay={0}
          />
          <ContentTile
            icon={FileText}
            tone="info"
            label="Devis"
            tally={data?.content.devis}
            note="Tous statuts"
            delay={0.04}
          />
          <ContentTile
            icon={Mail}
            tone="violet"
            label="Courriers"
            tally={data?.content.courrier}
            note="Lettres signées ou non"
            delay={0.08}
          />
          <ContentTile
            icon={History}
            tone="warning"
            label="Versions précédentes"
            tally={data?.content.version}
            note="PDF archivés plus anciens, suffixés (v1), (v2)…"
            delay={0.12}
          />
          <ContentTile
            icon={IdCard}
            tone="success"
            label="Fiches clients"
            tally={data?.content.fiche}
            note="Fiches circuit et statut, nom d'origine"
            delay={0.16}
          />
          <ContentTile
            icon={Database}
            tone="dark"
            label="Données de l'application"
            value={data?.data.clients}
            unit="clients"
            detail={
              data
                ? `${plural(data.data.factures, "facture")} · ${plural(data.data.devis, "devis", "devis")} · ${plural(data.data.courriers, "courrier")} · ${plural(data.data.mails, "mail")}`
                : ""
            }
            note="Toujours complètes, pour reconstruire l'app"
            delay={0.2}
          />
        </div>
        {data && data.content.toGenerate > 0 && (
          <p className="mt-4 flex items-start gap-2 rounded-2xl bg-muted/60 p-3 text-xs text-muted-foreground">
            <Sparkles className="mt-0.5 h-3.5 w-3.5 shrink-0 text-primary" />
            <span>
              {plural(data.content.toGenerate, "document n'a", "documents n'ont")} encore aucun PDF
              archivé (jamais téléchargé ni envoyé) : leur PDF est fabriqué automatiquement pendant
              la sauvegarde, à l'identique de l'aperçu.
            </span>
          </p>
        )}
      </section>

      {/* ------------------------------------------------- clients + aperçu ZIP */}
      <div className="grid gap-6 xl:grid-cols-[1fr_340px]">
        <section className="glass-panel min-w-0 rounded-3xl p-5">
          <SectionTitle
            title="Clients"
            description="Rangés comme dans la sauvegarde : cabinet, puis client."
          />
          <div className="mt-4">
            {!data ? (
              <p className="text-sm text-muted-foreground">Chargement…</p>
            ) : byCabinet.length === 0 ? (
              <p className="text-sm text-muted-foreground">Aucun document pour l'instant.</p>
            ) : (
              <div className="space-y-5">
                {byCabinet.map(([cabinet, rows]) => (
                  <div key={cabinet}>
                    <div className="mb-2 flex items-center gap-2 text-[13px] font-semibold">
                      <Building2 className="h-4 w-4 text-muted-foreground" />
                      {cabinet}
                      <span className="text-xs font-normal text-muted-foreground">
                        · {plural(rows.length, "client")}
                      </span>
                    </div>
                    <div className="max-h-[460px] overflow-y-auto rounded-2xl border border-border">
                      {rows.map((c, i) => (
                        <div
                          key={`${c.cabinet}-${c.client}`}
                          className={cn(
                            "flex flex-col gap-2 px-3.5 py-2.5 sm:flex-row sm:items-center",
                            i > 0 && "border-t border-border/70",
                          )}
                        >
                          <div className="flex min-w-0 flex-1 items-center gap-2">
                            <Folder className="h-3.5 w-3.5 shrink-0 text-primary" />
                            <span className="truncate text-[13px] font-medium">{c.client}</span>
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5 pl-[22px] sm:pl-0">
                            {c.facture > 0 && (
                              <Chip icon={ReceiptText} title="Factures">
                                {c.facture}
                              </Chip>
                            )}
                            {c.devis > 0 && (
                              <Chip icon={FileText} title="Devis">
                                {c.devis}
                              </Chip>
                            )}
                            {c.courrier > 0 && (
                              <Chip icon={Mail} title="Courriers">
                                {c.courrier}
                              </Chip>
                            )}
                            {c.version > 0 && (
                              <Chip icon={History} title="Versions précédentes">
                                {c.version}
                              </Chip>
                            )}
                            {c.fiche > 0 && (
                              <Chip icon={IdCard} title="Fiches clients">
                                {c.fiche}
                              </Chip>
                            )}
                            <span className="w-[68px] text-right font-numeric text-xs text-muted-foreground">
                              {fmtBytes(c.bytes)}
                            </span>
                            {c.pending > 0 ? (
                              <span className="rounded-md bg-warning/20 px-1.5 py-0.5 text-[11px] font-semibold text-warning-foreground dark:text-warning">
                                {c.pending} nouveau{c.pending > 1 ? "x" : ""}
                              </span>
                            ) : (
                              <span className="rounded-md bg-success/15 px-1.5 py-0.5 text-[11px] font-semibold text-success">
                                À jour
                              </span>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </section>

        <section className="glass-panel h-fit rounded-3xl p-5">
          <SectionTitle title="Dans le ZIP" description="Aperçu du rangement" />
          <div className="mt-4">
            <ZipPreview
              documentPath={data?.sample.documentPath ?? null}
              fichePath={data?.sample.fichePath ?? null}
            />
          </div>
        </section>
      </div>

      {/* ----------------------------------------------------------- historique */}
      <section className="glass-panel rounded-3xl p-5">
        <SectionTitle title="Historique" description="20 dernières sauvegardes" />
        <div className="mt-4">
          {!data ? (
            <p className="text-sm text-muted-foreground">Chargement…</p>
          ) : data.runs.length === 0 ? (
            <p className="text-sm text-muted-foreground">Aucune sauvegarde pour l'instant.</p>
          ) : (
            <div className="overflow-x-auto rounded-2xl border border-border">
              <table className="w-full min-w-[720px] text-[13px]">
                <thead className="bg-muted/50 text-left text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2.5">Date</th>
                    <th className="px-3 py-2.5">Type</th>
                    <th className="px-3 py-2.5">Fichiers</th>
                    <th className="px-3 py-2.5">Taille</th>
                    <th className="px-3 py-2.5">Par</th>
                    <th className="px-3 py-2.5">Statut</th>
                    <th className="px-3 py-2.5">Archive</th>
                  </tr>
                </thead>
                <tbody>
                  {data.runs.map((r) => (
                    <tr key={r.id} className="border-t border-border/70">
                      <td className="whitespace-nowrap px-3 py-2.5 font-numeric">
                        {fmtDateTime(r.startedAt)}
                      </td>
                      <td className="px-3 py-2.5">
                        {r.kind === "complete" ? "Complète" : "Nouveautés"}
                      </td>
                      <td className="px-3 py-2.5 font-numeric">
                        {r.status === "terminee" ? r.fileCount : "—"}
                        {r.missing ? (
                          <span className="text-destructive"> (+{r.missing} non inclus)</span>
                        ) : null}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5 font-numeric">
                        {r.status === "terminee" ? fmtBytes(r.bytes) : "—"}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5">{r.by}</td>
                      <td className="px-3 py-2.5">
                        {r.status === "terminee" ? (
                          <span className="inline-flex items-center gap-1 rounded-md bg-success/15 px-2 py-0.5 text-[11px] font-semibold text-success">
                            <CheckCircle2 className="h-3 w-3" />
                            Terminée
                          </span>
                        ) : r.status === "en_cours" ? (
                          <span className="rounded-md bg-primary/10 px-2 py-0.5 text-[11px] font-semibold text-primary">
                            En cours
                          </span>
                        ) : (
                          <span
                            title={r.error ?? undefined}
                            className="rounded-md bg-destructive/10 px-2 py-0.5 text-[11px] font-semibold text-destructive"
                          >
                            {r.error ?? "Échec"}
                          </span>
                        )}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5">
                        {r.available ? (
                          <div className="flex flex-col items-start gap-0.5">
                            <button
                              type="button"
                              onClick={() => void download(r.id, r.fileNames)}
                              className="inline-flex items-center gap-1.5 rounded-lg bg-primary/10 px-2.5 py-1 text-[12px] font-semibold text-primary transition hover:bg-primary/20"
                            >
                              <Download className="h-3.5 w-3.5" />
                              Télécharger
                              {r.parts > 1 ? ` (${r.parts} fichiers)` : ""}
                            </button>
                            <span className="text-[11px] text-muted-foreground">
                              {r.downloadedAt
                                ? `Téléchargée le ${fmtDateTime(r.downloadedAt)}`
                                : "Pas encore téléchargée"}
                              {r.expiresAt ? ` · jusqu'au ${fmtDate(r.expiresAt)}` : ""}
                            </span>
                          </div>
                        ) : r.status === "terminee" ? (
                          <span className="text-[12px] text-muted-foreground">
                            {r.parts > 0 ? "Expirée (7 jours)" : "—"}
                          </span>
                        ) : (
                          "—"
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </section>

      {/* ---------------------------------------------------------------- aide */}
      <section className="glass-panel rounded-3xl p-5">
        <SectionTitle title="Ouvrir une sauvegarde" />
        <ol className="mt-4 grid gap-3 md:grid-cols-3">
          {[
            [
              "Installez 7-Zip",
              "Gratuit, sur 7-zip.org. L'explorateur Windows seul ne sait pas ouvrir ce chiffrement.",
            ],
            [
              "Ouvrez le ZIP",
              "Ouvrez le fichier téléchargé avec 7-Zip, puis « sauvegarde.zip ». En plusieurs morceaux (.zip.001, .zip.002…) : gardez-les dans le même dossier et ouvrez le .001.",
            ],
            [
              "Saisissez le mot de passe",
              "Celui du cabinet. Vous retrouvez ensuite les dossiers Factures, Devis, Courriers et Fiches clients.",
            ],
          ].map(([t, d], i) => (
            <li key={t} className="flex gap-3 rounded-2xl bg-muted/60 p-3.5">
              <span className="grid h-7 w-7 shrink-0 place-items-center rounded-full bg-gradient-primary text-xs font-bold text-primary-foreground">
                {i + 1}
              </span>
              <div>
                <div className="text-[13px] font-semibold">{t}</div>
                <div className="mt-0.5 text-[12.5px] leading-relaxed text-muted-foreground">
                  {d}
                </div>
              </div>
            </li>
          ))}
        </ol>
        <p className="mt-4 text-[12.5px] leading-relaxed text-muted-foreground">
          L'archive reste téléchargeable 7 jours depuis l'historique, puis elle est supprimée du
          serveur. Gardez la dernière sauvegarde complète et les « nouveautés » qui suivent ; les
          plus anciennes peuvent être supprimées. Copiez-les de temps en temps sur un disque externe
          : votre ordinateur ne doit pas être le seul endroit où elles existent.
        </p>
      </section>
    </div>
  );
}

/* ------------------------------------------------------------- sous-composants */

function SectionTitle({ title, description }: { title: string; description?: string }) {
  return (
    <div>
      <h3 className="font-display text-base font-semibold">{title}</h3>
      {description && <p className="mt-0.5 text-xs text-muted-foreground">{description}</p>}
    </div>
  );
}

function Notice({
  tone,
  icon: Icon,
  children,
}: {
  tone: "danger" | "warning";
  icon: ElementType;
  children: ReactNode;
}) {
  return (
    <div
      className={cn(
        "flex items-start gap-3 rounded-2xl border p-4 text-[13px]",
        tone === "danger"
          ? "border-destructive/30 bg-destructive/10 text-destructive"
          : "border-warning/40 bg-warning/15 text-warning-foreground dark:text-warning",
      )}
    >
      <Icon className="mt-0.5 h-4 w-4 shrink-0" />
      <div>{children}</div>
    </div>
  );
}

/** Barre de progression de la sauvegarde en cours (dans le bandeau). */
function BackupProgressPanel({
  progress: p,
  onDownload,
}: {
  progress: BackupProgressDto | null;
  onDownload: (p: BackupProgressDto) => void;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (p && p.status !== "en_cours") return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [p]);

  if (!p) {
    return (
      <div className="relative mt-5 flex items-center gap-2 rounded-2xl bg-white/10 p-4 text-[13px] text-primary-foreground/85">
        <Loader2 className="h-4 w-4 animate-spin" />
        Préparation de la sauvegarde (liste des fichiers)…
      </div>
    );
  }

  const done = p.status === "terminee";
  const pct = progressPercent(p);
  const end = p.finishedAt ? new Date(p.finishedAt).getTime() : now;
  const elapsed = end - new Date(p.startedAt).getTime();
  // Estimation du temps restant, seulement une fois l'avancement significatif.
  const remaining =
    !done && pct >= 5 && pct < 95 ? Math.round((elapsed * (100 - pct)) / pct) : null;
  const speed = elapsed > 3000 ? p.doneBytes / (elapsed / 1000) : null;
  const currentName = p.current?.split("/").pop() ?? null;

  return (
    <div className="relative mt-5 rounded-2xl bg-white/10 p-4 backdrop-blur-sm">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div className="flex items-center gap-2 text-[13px] font-semibold">
          {done ? (
            <CheckCircle2 className="h-4 w-4" />
          ) : (
            <Loader2 className="h-4 w-4 animate-spin" />
          )}
          {done ? "Archive prête" : p.step ? BACKUP_STEP_LABELS[p.step] : "Sauvegarde en cours"}
        </div>
        <div className="font-numeric text-2xl font-bold leading-none">{pct} %</div>
      </div>

      <div
        className="mt-3 h-2.5 overflow-hidden rounded-full bg-white/15"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
        aria-label="Avancement de la sauvegarde"
      >
        <motion.div
          className="h-full rounded-full bg-white"
          initial={false}
          animate={{ width: `${pct}%` }}
          transition={{ ease: "easeOut", duration: 0.6 }}
        />
      </div>

      <div className="mt-3 grid grid-cols-2 gap-x-4 gap-y-1 text-[12.5px] text-primary-foreground/80 sm:grid-cols-4">
        <span>
          <strong className="font-numeric text-primary-foreground">
            {p.doneFiles} / {p.totalFiles}
          </strong>{" "}
          fichiers
        </span>
        <span>
          <strong className="font-numeric text-primary-foreground">{fmtBytes(p.doneBytes)}</strong>{" "}
          / {fmtBytes(p.totalBytes)}
        </span>
        <span>
          Écoulé :{" "}
          <strong className="font-numeric text-primary-foreground">{fmtDuration(elapsed)}</strong>
        </span>
        <span>
          {done ? (
            `Archive : ${fmtBytes(p.archiveBytes)}${p.parts > 1 ? ` en ${p.parts} fichiers` : ""}`
          ) : remaining !== null ? (
            <>
              Reste environ{" "}
              <strong className="font-numeric text-primary-foreground">
                {fmtDuration(remaining)}
              </strong>
            </>
          ) : speed ? (
            <>
              <strong className="font-numeric text-primary-foreground">{fmtBytes(speed)}</strong>/s
            </>
          ) : (
            "Calcul du temps restant…"
          )}
        </span>
      </div>

      {done && p.fileNames.length > 0 && (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => onDownload(p)}
            className="inline-flex items-center gap-2 rounded-xl bg-white px-4 py-2 text-[13px] font-semibold text-primary shadow-sm transition hover:bg-white/90"
          >
            <Download className="h-4 w-4" />
            {p.parts > 1 ? `Télécharger les ${p.parts} fichiers` : "Télécharger l'archive"}
          </button>
          <span className="text-[12px] text-primary-foreground/70">
            Le téléchargement démarre tout seul ; sinon cliquez ici. Disponible 7 jours.
          </span>
        </div>
      )}
      {!done && currentName && (
        <p className="mt-2 truncate text-[12px] text-primary-foreground/65" title={p.current ?? ""}>
          En cours : {currentName}
        </p>
      )}
      {p.missing > 0 && (
        <p className="mt-1 text-[12px] text-warning">
          {plural(p.missing, "fichier")} non inclus pour l'instant (listés dans LISEZMOI.txt).
        </p>
      )}
    </div>
  );
}

function ActionTile(props: {
  icon: ElementType;
  title: string;
  value: string;
  unit: string;
  hint: string;
  badge?: string;
  cta: string;
  primary?: boolean;
  loading?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  const Icon = props.icon;
  return (
    <div
      className={cn(
        "flex flex-col rounded-2xl p-5",
        props.primary
          ? "bg-surface text-foreground shadow-float"
          : "bg-white/10 ring-1 ring-white/20",
      )}
    >
      <div className="flex items-center justify-between">
        <span
          className={cn(
            "inline-flex items-center gap-2 text-[13px] font-semibold",
            props.primary ? "text-primary" : "",
          )}
        >
          <span
            className={cn(
              "grid h-7 w-7 place-items-center rounded-lg",
              props.primary ? "bg-gradient-primary text-primary-foreground" : "bg-white/15",
            )}
          >
            <Icon className="h-3.5 w-3.5" />
          </span>
          {props.title}
        </span>
        {props.badge && (
          <span className="rounded-md bg-warning px-2 py-0.5 text-[11px] font-semibold text-warning-foreground">
            {props.badge}
          </span>
        )}
      </div>
      <div className="mt-3 flex items-baseline gap-2">
        <span className="font-display text-5xl font-bold leading-none font-numeric">
          {props.value}
        </span>
        <span
          className={cn(
            "text-[13px]",
            props.primary ? "text-muted-foreground" : "text-primary-foreground/75",
          )}
        >
          {props.unit}
        </span>
      </div>
      <div
        className={cn(
          "mt-1 text-xs",
          props.primary ? "text-muted-foreground" : "text-primary-foreground/75",
        )}
      >
        {props.hint}
      </div>
      <button
        type="button"
        onClick={props.onClick}
        disabled={props.disabled}
        className={cn(
          "mt-4 inline-flex h-10 w-full items-center justify-center gap-2 rounded-xl text-sm font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-50",
          props.primary
            ? "bg-gradient-primary text-primary-foreground shadow-glow hover:opacity-95"
            : "bg-white text-primary hover:bg-white/90",
        )}
      >
        {props.loading ? (
          <Loader2 className="h-4 w-4 animate-spin" />
        ) : (
          <Icon className="h-4 w-4" />
        )}
        {props.cta}
      </button>
    </div>
  );
}

const TILE_TONES = {
  primary: "bg-primary/10 text-primary",
  info: "bg-sky-500/10 text-sky-600 dark:text-sky-400",
  violet: "bg-violet-500/10 text-violet-600 dark:text-violet-400",
  warning: "bg-warning/20 text-warning-foreground dark:text-warning",
  success: "bg-success/15 text-success",
  dark: "bg-gradient-primary text-primary-foreground",
} as const;

function ContentTile(props: {
  icon: ElementType;
  tone: keyof typeof TILE_TONES;
  label: string;
  tally?: BackupTally;
  value?: number;
  unit?: string;
  detail?: string;
  note: string;
  delay: number;
}) {
  const Icon = props.icon;
  const value = props.tally ? props.tally.files : props.value;
  const detail = props.tally ? fmtBytes(props.tally.bytes) : props.detail;
  const pending = props.tally?.pending;
  return (
    <motion.div
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.35, delay: props.delay, ease: [0.22, 1, 0.36, 1] }}
      className="flex flex-col rounded-2xl border border-border bg-surface/80 p-4"
    >
      <div className="flex items-start justify-between gap-2">
        <span className={cn("grid h-9 w-9 place-items-center rounded-xl", TILE_TONES[props.tone])}>
          <Icon className="h-4 w-4" />
        </span>
        {pending !== undefined && pending > 0 && (
          <span className="rounded-md bg-warning/20 px-1.5 py-px text-[11px] font-medium text-warning-foreground dark:text-warning">
            +{pending} nouveau{pending > 1 ? "x" : ""}
          </span>
        )}
      </div>
      <div className="mt-3 text-[12.5px] text-muted-foreground">{props.label}</div>
      <div className="mt-0.5 flex items-baseline gap-1.5">
        <span className="font-display text-3xl font-bold leading-none font-numeric">
          {value ?? "…"}
        </span>
        {props.unit && <span className="text-[12.5px] text-muted-foreground">{props.unit}</span>}
      </div>
      <div className="mt-1 text-xs text-foreground/80">{detail}</div>
      <div className="mt-auto pt-3 text-[11.5px] text-muted-foreground">{props.note}</div>
    </motion.div>
  );
}

function Chip({
  icon: Icon,
  title,
  children,
}: {
  icon: ElementType;
  title: string;
  children: ReactNode;
}) {
  return (
    <span
      title={title}
      className="inline-flex items-center gap-1 rounded-md bg-muted px-1.5 py-0.5 font-numeric text-[11.5px] text-foreground/80"
    >
      <Icon className="h-3 w-3 text-muted-foreground" />
      {children}
    </span>
  );
}

/** Arborescence du ZIP, illustrée avec un document et une fiche réels. */
function ZipPreview({
  documentPath,
  fichePath,
}: {
  documentPath: string | null;
  fichePath: string | null;
}) {
  const doc = (documentPath ?? "Factures/2R Conseil/Client/FA1-01-01-2026.pdf").split("/");
  const fiche = fichePath?.split("/") ?? null;
  const lines: {
    depth: number;
    label: string;
    kind: "zip" | "folder" | "file";
    muted?: boolean;
  }[] = [
    { depth: 0, label: "sauvegarde-2R-Hub-…-nouveautes.zip", kind: "zip" },
    { depth: 1, label: "sauvegarde.zip (mot de passe)", kind: "zip" },
    { depth: 2, label: doc[0] ?? "Factures", kind: "folder" },
    { depth: 3, label: doc[1] ?? "Cabinet", kind: "folder" },
    { depth: 4, label: doc[2] ?? "Client", kind: "folder" },
    { depth: 5, label: doc[3] ?? "document.pdf", kind: "file" },
    { depth: 5, label: "Versions précédentes", kind: "folder", muted: true },
    { depth: 2, label: "Devis · Courriers", kind: "folder", muted: true },
    { depth: 2, label: "Fiches clients", kind: "folder" },
    ...(fiche
      ? [
          { depth: 3, label: fiche[1] ?? "", kind: "folder" as const, muted: true },
          { depth: 4, label: fiche[2] ?? "", kind: "folder" as const, muted: true },
          { depth: 5, label: fiche[3] ?? "", kind: "file" as const, muted: true },
        ]
      : []),
    { depth: 2, label: "donnees", kind: "folder" },
    { depth: 2, label: "index-fichiers.csv", kind: "file" },
    { depth: 2, label: "empreintes-sha256.txt", kind: "file" },
    { depth: 2, label: "LISEZMOI.txt", kind: "file" },
  ];
  return (
    <ul className="space-y-1 font-mono text-[11.5px]">
      {lines.map((l, i) => {
        const Icon =
          l.kind === "folder"
            ? l.muted
              ? Folder
              : FolderOpen
            : l.kind === "zip"
              ? Lock
              : FileText;
        return (
          <li
            key={i}
            className={cn(
              "flex items-center gap-1.5 truncate",
              l.muted ? "text-muted-foreground" : "text-foreground",
            )}
            style={{ paddingLeft: l.depth * 12 }}
          >
            <Icon
              className={cn(
                "h-3.5 w-3.5 shrink-0",
                l.kind === "folder" && !l.muted
                  ? "text-primary"
                  : l.kind === "zip"
                    ? "text-warning"
                    : "text-muted-foreground",
              )}
            />
            <span className="truncate">{l.label}</span>
          </li>
        );
      })}
    </ul>
  );
}

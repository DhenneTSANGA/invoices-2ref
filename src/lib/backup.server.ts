import { createHash } from "node:crypto";
import { configure, ZipWriter } from "@zip.js/zip.js";
import type { Cabinet, DocumentType } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { createStorageAdmin } from "@/lib/client-fiches-storage";
import { CABINET_LABELS } from "@/lib/cabinets";
import {
  MIN_BACKUP_PASSWORD,
  type BackupCategory,
  type BackupClientRow,
  type BackupKindDto,
  type BackupOverviewDto,
  type BackupProgressDto,
  type BackupRunDto,
  type BackupStep,
  type BackupTally,
} from "@/lib/backup-shared";

/**
 * Sauvegarde téléchargeable (page « Sauvegardes », super admins uniquement).
 *
 * Le fichier téléchargé est un ZIP chiffré AES-256 (7-Zip) qui ne contient qu'un
 * seul élément, `sauvegarde.zip` : sans le mot de passe, même les noms des clients
 * sont illisibles. Le ZIP intérieur contient :
 *  - tous les PDF des factures, devis et courriers (quel que soit leur statut),
 *    rangés Type > Cabinet > Client ; le PDF archivé le plus récent est la version
 *    actuelle, les autres vont dans « Versions précédentes » ;
 *  - le PDF des documents qui n'en ont encore aucun, fabriqué pendant la sauvegarde
 *    (même moteur Chromium que les factures d'abonnement) ;
 *  - les fiches clients téléversées ;
 *  - l'export complet de la base (dossier donnees/), un index CSV, les empreintes.
 *
 * « nouveautes » : seuls les fichiers jamais inclus dans une sauvegarde terminée
 * (table backup_objects) ; l'export de la base est toujours complet.
 */

configure({ useWebWorkers: false });

/**
 * Une sauvegarde « en cours » sans nouvelle de son avancement depuis 3 minutes est
 * considérée comme interrompue (l'avancement est enregistré chaque seconde).
 */
const STALE_MS = 3 * 60_000;
/** Temps maximum consacré à fabriquer les PDF manquants dans une sauvegarde. */
const GENERATION_BUDGET_MS = 120_000;
const STORED_EXT = new Set(["pdf", "png", "jpg", "jpeg", "webp", "docx", "doc", "xlsx", "zip"]);

const PDF_BUCKET = "document-pdfs";
const FICHES_BUCKET = "client-fiches";

type FileSource =
  { kind: "storage"; bucket: string; path: string } | { kind: "generate"; documentId: string };

type FileEntry = {
  /** Identifiant stable du fichier (mémorisé dans backup_objects). */
  objectKey: string;
  source: FileSource;
  /** Chemin dans le ZIP intérieur. */
  path: string;
  category: BackupCategory;
  client: string;
  cabinet: string;
  kind: string;
  name: string;
  version: string;
  date: Date;
  by: string;
  /** Taille connue dans le stockage (0 pour un PDF à fabriquer). */
  size: number;
};

/* ------------------------------------------------------------- mot de passe */

/**
 * Mot de passe du cabinet pour toutes les sauvegardes : variable d'environnement
 * BACKUP_PASSWORD (Vercel). Jamais écrit dans le code ni renvoyé au navigateur.
 */
export function backupPassword(): string | null {
  const v = process.env.BACKUP_PASSWORD?.trim();
  return v && v.length >= MIN_BACKUP_PASSWORD ? v : null;
}

/* ------------------------------------------------------------------ chemins */

function safeSegment(s: string, max = 90) {
  const cleaned = s
    // eslint-disable-next-line no-control-regex -- caractères de contrôle interdits dans les noms Windows
    .replace(/[<>:"/\\|?*\u0000-\u001f]+/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/, "");
  return (cleaned || "sans-nom").slice(0, max).trim();
}

function splitExt(name: string) {
  const i = name.lastIndexOf(".");
  return i > 0 && name.length - i <= 6
    ? { base: name.slice(0, i), ext: name.slice(i + 1) }
    : { base: name, ext: "" };
}

function uniquePath(used: Set<string>, path: string) {
  const key = path.toLowerCase();
  if (!used.has(key)) {
    used.add(key);
    return path;
  }
  const slash = path.lastIndexOf("/");
  const dir = path.slice(0, slash + 1);
  const { base, ext } = splitExt(path.slice(slash + 1));
  for (let n = 2; ; n++) {
    const p = `${dir}${base} (${n})${ext ? `.${ext}` : ""}`;
    if (!used.has(p.toLowerCase())) {
      used.add(p.toLowerCase());
      return p;
    }
  }
}

/** `…/storage/v1/object/public/<bucket>/<chemin>` → bucket + chemin. */
function storageLocation(url: string | null | undefined): { bucket: string; path: string } | null {
  if (!url) return null;
  const m = /\/storage\/v1\/object\/(?:public|sign|authenticated)\/([^/]+)\/([^?#]+)/.exec(url);
  if (!m) return null;
  try {
    return { bucket: m[1]!, path: decodeURIComponent(m[2]!) };
  } catch {
    return { bucket: m[1]!, path: m[2]! };
  }
}

const TYPE_DIR: Record<DocumentType, string> = {
  invoice: "Factures",
  quotation: "Devis",
  letter: "Courriers",
};
const TYPE_CATEGORY: Record<DocumentType, BackupCategory> = {
  invoice: "facture",
  quotation: "devis",
  letter: "courrier",
};
const TYPE_KIND: Record<DocumentType, string> = {
  invoice: "Facture",
  quotation: "Devis",
  letter: "Courrier",
};

const cabinetLabel = (c: Cabinet | string) => CABINET_LABELS[c as Cabinet] ?? String(c);
const fullName = (u?: { firstName: string; lastName: string } | null) =>
  u ? `${u.firstName} ${u.lastName}`.trim() : "";

/* ------------------------------------------------------- inventaire fichiers */

/** Taille de chaque objet du stockage (table interne storage.objects de Supabase). */
async function storageSizes(): Promise<Map<string, number>> {
  const sizes = new Map<string, number>();
  try {
    const rows = await prisma.$queryRaw<
      { bucket_id: string; name: string; size: bigint | number | null }[]
    >`
      SELECT bucket_id, name, (metadata->>'size')::bigint AS size
      FROM storage.objects
      WHERE bucket_id IN (${PDF_BUCKET}, ${FICHES_BUCKET})
    `;
    for (const r of rows) sizes.set(`${r.bucket_id}/${r.name}`, Number(r.size ?? 0));
  } catch (err) {
    console.warn("[sauvegarde] tailles du stockage indisponibles", err);
  }
  return sizes;
}

/**
 * Tous les fichiers à sauvegarder :
 *   <Factures|Devis|Courriers>/<Cabinet>/<Client>/<numéro>.pdf           (version actuelle)
 *   …/<Client>/Versions précédentes/<numéro> (vN).pdf
 *   Fiches clients/<Cabinet>/<Client>/<Fiche circuit|Fiche statut> - <nom d'origine>
 */
async function collectAllFiles(): Promise<FileEntry[]> {
  const [documents, clients, sizes] = await Promise.all([
    prisma.document.findMany({
      orderBy: [{ cabinet: "asc" }, { type: "asc" }, { number: "asc" }],
      select: {
        id: true,
        number: true,
        type: true,
        cabinet: true,
        createdAt: true,
        updatedAt: true,
        client: { select: { name: true } },
        createdBy: { select: { firstName: true, lastName: true } },
        pdfTraces: {
          where: { fileUrl: { not: null } },
          orderBy: { createdAt: "desc" },
          select: {
            fileUrl: true,
            createdAt: true,
            action: true,
            staff: { select: { firstName: true, lastName: true } },
          },
        },
      },
    }),
    prisma.client.findMany({
      where: {
        OR: [{ ficheCircuitUrl: { not: null } }, { ficheStatusUrl: { not: null } }],
      },
      orderBy: [{ cabinet: "asc" }, { name: "asc" }],
      select: {
        name: true,
        cabinet: true,
        updatedAt: true,
        ficheCircuitUrl: true,
        ficheCircuitName: true,
        ficheStatusUrl: true,
        ficheStatusName: true,
      },
    }),
    storageSizes(),
  ]);

  const used = new Set<string>();
  const seen = new Set<string>();
  const out: FileEntry[] = [];

  for (const d of documents) {
    const client = d.client?.name ?? "Sans client";
    const cabinet = cabinetLabel(d.cabinet);
    const dir = `${TYPE_DIR[d.type]}/${safeSegment(cabinet)}/${safeSegment(client)}`;
    const base = safeSegment(d.number);
    const traces = d.pdfTraces
      .map((t) => ({ ...t, loc: storageLocation(t.fileUrl) }))
      .filter((t): t is typeof t & { loc: { bucket: string; path: string } } => t.loc !== null);

    if (traces.length === 0) {
      // Aucun PDF archivé : il sera fabriqué pendant la sauvegarde. La clé change
      // si le document est modifié, pour que la sauvegarde suivante le reprenne.
      out.push({
        objectKey: `generated:${d.id}:${d.updatedAt.getTime()}`,
        source: { kind: "generate", documentId: d.id },
        path: uniquePath(used, `${dir}/${base}.pdf`),
        category: TYPE_CATEGORY[d.type],
        client,
        cabinet,
        kind: `${TYPE_KIND[d.type]} (PDF fabriqué pendant la sauvegarde)`,
        name: `${d.number}.pdf`,
        version: "",
        date: d.updatedAt,
        by: fullName(d.createdBy),
        size: 0,
      });
      continue;
    }

    // Versions numérotées de la plus ancienne (v1) à la plus récente.
    const total = traces.length;
    traces.forEach((t, i) => {
      const key = `${t.loc.bucket}/${t.loc.path}`;
      if (seen.has(key)) return;
      seen.add(key);
      const versionNumber = total - i;
      const isCurrent = i === 0;
      out.push({
        objectKey: key,
        source: { kind: "storage", bucket: t.loc.bucket, path: t.loc.path },
        path: uniquePath(
          used,
          isCurrent
            ? `${dir}/${base}.pdf`
            : `${dir}/Versions précédentes/${base} (v${versionNumber}).pdf`,
        ),
        category: isCurrent ? TYPE_CATEGORY[d.type] : "version",
        client,
        cabinet,
        kind: isCurrent ? TYPE_KIND[d.type] : "Version précédente",
        name: `${d.number}.pdf`,
        version: String(versionNumber),
        date: t.createdAt,
        by: fullName(t.staff),
        size: sizes.get(key) ?? 0,
      });
    });
  }

  for (const c of clients) {
    const cabinet = cabinetLabel(c.cabinet);
    const dir = `Fiches clients/${safeSegment(cabinet)}/${safeSegment(c.name)}`;
    const fiches = [
      { label: "Fiche circuit", url: c.ficheCircuitUrl, name: c.ficheCircuitName },
      { label: "Fiche statut", url: c.ficheStatusUrl, name: c.ficheStatusName },
    ];
    for (const f of fiches) {
      const loc = storageLocation(f.url);
      if (!loc) continue;
      const key = `${loc.bucket}/${loc.path}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const original = f.name?.trim() || loc.path.split("/").pop() || "fichier";
      const { base, ext } = splitExt(original);
      const storedExt = splitExt(loc.path).ext;
      out.push({
        objectKey: key,
        source: { kind: "storage", bucket: loc.bucket, path: loc.path },
        path: uniquePath(
          used,
          `${dir}/${f.label} - ${safeSegment(base)}${ext || storedExt ? `.${ext || storedExt}` : ""}`,
        ),
        category: "fiche",
        client: c.name,
        cabinet,
        kind: f.label,
        name: original,
        version: "",
        date: c.updatedAt,
        by: "",
        size: sizes.get(key) ?? 0,
      });
    }
  }

  return out;
}

/** Fichiers déjà dans une archive téléchargée. */
async function alreadySavedKeys() {
  const rows = await prisma.$queryRaw<{ objectKey: string }[]>`
    SELECT DISTINCT o."objectKey"
    FROM backup_objects o
    JOIN backup_runs r ON r.id = o."runId"
    WHERE r."downloadedAt" IS NOT NULL
  `;
  return new Set(rows.map((r) => r.objectKey));
}

async function selectFiles(kind: BackupKindDto) {
  const all = await collectAllFiles();
  if (kind === "complete") return all;
  const saved = await alreadySavedKeys();
  return all.filter((f) => !saved.has(f.objectKey));
}

/* ------------------------------------------------------------ vue d'ensemble */

function isMissingTableError(err: unknown) {
  const msg = err instanceof Error ? err.message : String(err);
  return /P2021|does not exist|n'existe pas|42P01/i.test(msg);
}

async function closeStaleRuns() {
  const limit = new Date(Date.now() - STALE_MS);
  const stale = await prisma.backupRun.findMany({
    where: {
      status: "en_cours",
      OR: [{ heartbeatAt: { lt: limit } }, { heartbeatAt: null, startedAt: { lt: limit } }],
    },
    select: { id: true, parts: true },
  });
  for (const r of stale) {
    const closed = await prisma.backupRun.updateMany({
      where: { id: r.id, status: "en_cours" },
      data: {
        status: "echec",
        error: "Préparation interrompue (serveur arrêté)",
        finishedAt: new Date(),
        step: null,
        current: null,
      },
    });
    if (closed.count) await removeArchive(r.id, r.parts);
  }
}

const emptyTally = (): BackupTally => ({ files: 0, bytes: 0, pending: 0 });

export async function backupOverview(): Promise<BackupOverviewDto> {
  let migrationReady = true;
  let saved = new Set<string>();
  let runs: Awaited<ReturnType<typeof loadRuns>> = [];
  let lastDone: Date | null = null;
  let lastComplete: Date | null = null;
  let runningId: string | null = null;

  try {
    await closeStaleRuns();
    await cleanupExpiredArchives().catch((err) =>
      console.warn("[sauvegarde] nettoyage des archives", err),
    );
    const [s, r, done, complete, running] = await Promise.all([
      alreadySavedKeys(),
      loadRuns(),
      prisma.backupRun.findFirst({
        where: { downloadedAt: { not: null } },
        orderBy: { startedAt: "desc" },
      }),
      prisma.backupRun.findFirst({
        where: { downloadedAt: { not: null }, kind: "complete" },
        orderBy: { startedAt: "desc" },
      }),
      prisma.backupRun.findFirst({ where: { status: "en_cours" }, orderBy: { startedAt: "desc" } }),
    ]);
    saved = s;
    runs = r;
    lastDone = done?.startedAt ?? null;
    lastComplete = complete?.startedAt ?? null;
    runningId = running?.id ?? null;
  } catch (err) {
    if (!isMissingTableError(err)) throw err;
    migrationReady = false;
  }

  const [all, counts] = await Promise.all([
    collectAllFiles(),
    Promise.all([
      prisma.client.count(),
      prisma.document.count({ where: { type: "invoice" } }),
      prisma.document.count({ where: { type: "quotation" } }),
      prisma.document.count({ where: { type: "letter" } }),
      prisma.mailMessage.count(),
      prisma.staffMember.count(),
    ]),
  ]);

  const content: BackupOverviewDto["content"] = {
    facture: emptyTally(),
    devis: emptyTally(),
    courrier: emptyTally(),
    version: emptyTally(),
    fiche: emptyTally(),
    toGenerate: 0,
  };
  const byClient = new Map<string, BackupClientRow>();
  let pendingFiles = 0;
  let pendingBytes = 0;

  for (const f of all) {
    const isPending = !saved.has(f.objectKey);
    const t = content[f.category];
    t.files++;
    t.bytes += f.size;
    if (f.source.kind === "generate") content.toGenerate++;
    if (isPending) {
      t.pending++;
      pendingFiles++;
      pendingBytes += f.size;
    }
    const k = `${f.cabinet}::${f.client}`;
    const row = byClient.get(k) ?? {
      client: f.client,
      cabinet: f.cabinet,
      facture: 0,
      devis: 0,
      courrier: 0,
      version: 0,
      fiche: 0,
      bytes: 0,
      pending: 0,
    };
    row[f.category]++;
    row.bytes += f.size;
    if (isPending) row.pending++;
    byClient.set(k, row);
  }

  const [clients, factures, devis, courriers, mails, utilisateurs] = counts;
  return {
    passwordConfigured: !!backupPassword(),
    migrationReady,
    pending: { files: pendingFiles, bytes: pendingBytes },
    content,
    data: { clients, factures, devis, courriers, mails, utilisateurs },
    clients: [...byClient.values()].sort(
      (a, b) => a.cabinet.localeCompare(b.cabinet, "fr") || a.client.localeCompare(b.client, "fr"),
    ),
    sample: {
      documentPath:
        all.find((f) => f.category !== "fiche" && f.category !== "version")?.path ?? null,
      fichePath: all.find((f) => f.category === "fiche")?.path ?? null,
    },
    lastDoneAt: lastDone?.toISOString() ?? null,
    lastCompleteAt: lastComplete?.toISOString() ?? null,
    runningId,
    runs,
  };
}

async function loadRuns(): Promise<BackupRunDto[]> {
  const rows = await prisma.backupRun.findMany({
    orderBy: { startedAt: "desc" },
    take: 20,
    include: { staff: { select: { firstName: true, lastName: true } } },
  });
  return rows.map((r) => {
    const available = r.status === "terminee" && !r.archiveDeletedAt && r.parts > 0;
    return {
      id: r.id,
      kind: r.kind as BackupKindDto,
      status: r.status,
      by: fullName(r.staff),
      fileCount: r.fileCount,
      bytes: Number(r.bytes),
      missing: r.missing,
      error: r.error,
      startedAt: r.startedAt.toISOString(),
      finishedAt: r.finishedAt?.toISOString() ?? null,
      parts: r.parts,
      archiveBytes: Number(r.archiveBytes),
      downloadedAt: r.downloadedAt?.toISOString() ?? null,
      available,
      expiresAt:
        available && r.finishedAt
          ? new Date(r.finishedAt.getTime() + ARCHIVE_KEEP_DAYS * 86_400_000).toISOString()
          : null,
      fileNames: available ? runFileNames(r) : [],
    };
  });
}

/** Avancement de la dernière sauvegarde lancée (lecture légère, interrogée chaque seconde). */
export async function backupProgress(): Promise<BackupProgressDto | null> {
  try {
    await closeStaleRuns();
    const r = await prisma.backupRun.findFirst({ orderBy: { startedAt: "desc" } });
    if (!r) return null;
    return {
      id: r.id,
      kind: r.kind as BackupKindDto,
      status: r.status,
      step: (r.step as BackupStep | null) ?? null,
      current: r.current,
      totalFiles: r.totalFiles,
      doneFiles: r.fileCount,
      totalBytes: Number(r.totalBytes),
      doneBytes: Number(r.bytes),
      missing: r.missing,
      error: r.error,
      startedAt: r.startedAt.toISOString(),
      finishedAt: r.finishedAt?.toISOString() ?? null,
      parts: r.parts,
      archiveBytes: Number(r.archiveBytes),
      fileNames: r.status === "terminee" && !r.archiveDeletedAt ? runFileNames(r) : [],
    };
  } catch (err) {
    if (isMissingTableError(err)) return null;
    throw err;
  }
}

function runFileNames(r: { kind: string; startedAt: Date; parts: number }) {
  return Array.from({ length: r.parts }, (_, i) =>
    archivePartFileName(r.kind as BackupKindDto, r.startedAt, i + 1, r.parts),
  );
}

export async function hasRunningBackup() {
  await closeStaleRuns();
  return !!(await prisma.backupRun.findFirst({
    where: { status: "en_cours" },
    select: { id: true },
  }));
}

/* ------------------------------------------------------------- export base */

const jsonReplacer = (_k: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v);

/**
 * Export complet de toutes les tables de l'application (schéma public).
 * Lu directement en SQL pour inclure les colonnes ajoutées hors schéma Prisma
 * (acompte, arrondi, remise, pôle, adresses supplémentaires…).
 * L'authentification est gérée par Supabase Auth : aucun mot de passe ni jeton
 * de connexion n'est stocké dans ces tables.
 */
async function exportDatabase(): Promise<Record<string, unknown[]>> {
  const tables = await prisma.$queryRaw<{ table_name: string }[]>`
    SELECT table_name
    FROM information_schema.tables
    WHERE table_schema = 'public'
      AND table_type = 'BASE TABLE'
      AND table_name NOT LIKE '\\_prisma%'
    ORDER BY table_name
  `;
  const out: Record<string, unknown[]> = {};
  for (const { table_name } of tables) {
    // Nom issu du catalogue (jamais d'une saisie), entouré de guillemets.
    const quoted = `"${table_name.replace(/"/g, '""')}"`;
    out[table_name] = await prisma.$queryRawUnsafe<unknown[]>(`SELECT * FROM public.${quoted}`);
  }
  return out;
}

/* ---------------------------------------------------------------- textes */

const fmtDate = (d: Date) =>
  d.toLocaleString("fr-FR", {
    timeZone: "Africa/Libreville",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });

export function fmtBytes(n: number) {
  const fr = (x: number, d: number) => x.toFixed(d).replace(".", ",");
  if (n < 1024) return `${n} o`;
  if (n < 1024 ** 2) return `${fr(n / 1024, 1)} Ko`;
  if (n < 1024 ** 3) return `${fr(n / 1024 ** 2, 1)} Mo`;
  return `${fr(n / 1024 ** 3, 2)} Go`;
}

function csvCell(v: string | number) {
  const s = String(v);
  return /[;"\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function readme(input: {
  kind: BackupKindDto;
  startedAt: Date;
  by: string;
  previousAt: Date | null;
  saved: { entry: FileEntry; size: number }[];
  missing: FileEntry[];
  postponed: FileEntry[];
  tables: Record<string, unknown[]>;
}) {
  const total = input.saved.reduce((s, f) => s + f.size, 0);
  const count = (c: BackupCategory) => input.saved.filter((s) => s.entry.category === c).length;
  const generated = input.saved.filter((s) => s.entry.source.kind === "generate").length;
  const lines = [
    "SAUVEGARDE 2R HUB",
    "=================",
    "",
    `Date             : ${fmtDate(input.startedAt)} (heure de Libreville)`,
    `Réalisée par     : ${input.by}`,
    `Type             : ${
      input.kind === "complete"
        ? "Complète (tous les fichiers)"
        : "Nouveautés (fichiers ajoutés depuis la sauvegarde précédente)"
    }`,
    ...(input.kind === "nouveautes"
      ? [
          `Sauvegarde préc. : ${
            input.previousAt ? fmtDate(input.previousAt) : "aucune — tous les fichiers sont inclus"
          }`,
        ]
      : []),
    `Fichiers         : ${input.saved.length} (${fmtBytes(total)})`,
    `  dont factures             : ${count("facture")}`,
    `  dont devis                : ${count("devis")}`,
    `  dont courriers            : ${count("courrier")}`,
    `  dont versions précédentes : ${count("version")}`,
    `  dont fiches clients       : ${count("fiche")}`,
    `  dont PDF fabriqués pendant la sauvegarde : ${generated}`,
    "",
    "CONTENU",
    "-------",
    "Factures/, Devis/, Courriers/",
    "                    Les PDF des documents, quel que soit leur statut, rangés par",
    "                    Cabinet > Client. Chaque fichier est identique, octet pour octet,",
    "                    au PDF archivé dans l'application (téléchargé ou envoyé par mail).",
    "                    Le plus récent porte le numéro du document ; les plus anciens",
    "                    sont dans « Versions précédentes » (v1 = le plus ancien).",
    "                    Un document jamais téléchargé ni envoyé n'a pas de PDF archivé :",
    "                    son PDF est fabriqué pendant la sauvegarde, à l'identique de",
    "                    l'aperçu de l'application.",
    "Fiches clients/     Les fiches téléversées sur les fiches clients (circuit, statut),",
    "                    rangées par Cabinet > Client, avec leur nom d'origine.",
    "index-fichiers.csv  Liste de tous les fichiers (client, type, version, date, auteur…).",
    "                    S'ouvre avec Excel.",
    "donnees/            Export COMPLET de la base de données au jour de la sauvegarde",
    "                    (clients, documents et leurs lignes, abonnements, mails, équipe,",
    "                    prospection…), une table par fichier, au format JSON.",
    "                    Sert à reconstruire l'application si nécessaire.",
    "empreintes-sha256.txt  Empreinte de chaque fichier, pour vérifier qu'il n'est pas abîmé.",
    "",
    ...(input.kind === "nouveautes"
      ? [
          "IMPORTANT : cette sauvegarde ne contient que les NOUVEAUX fichiers. Pour tout",
          "retrouver, gardez la dernière sauvegarde complète et toutes les sauvegardes",
          "« nouveautés » réalisées depuis. Le dossier donnees/ est, lui, toujours complet.",
          "",
        ]
      : []),
    "DONNÉES EXPORTÉES (nombre de lignes)",
    "------------------------------------",
    ...Object.entries(input.tables).map(([k, rows]) => `${k.padEnd(34)} ${rows.length}`),
    "",
  ];
  if (input.missing.length) {
    lines.push(
      "FICHIERS INTROUVABLES",
      "---------------------",
      "Ces fichiers sont référencés dans l'application mais n'ont pas pu être lus ou",
      "fabriqués. Ils seront retentés à la prochaine sauvegarde « nouveautés ».",
      ...input.missing.map((f) => `- ${f.path}`),
      "",
    );
  }
  if (input.postponed.length) {
    lines.push(
      "PDF REPORTÉS À LA PROCHAINE SAUVEGARDE",
      "--------------------------------------",
      "Le temps disponible était écoulé : le PDF de ces documents sera fabriqué",
      "à la prochaine sauvegarde. Leurs données sont bien dans donnees/.",
      ...input.postponed.map((f) => `- ${f.path}`),
      "",
    );
  }
  lines.push(
    "Cette sauvegarde est protégée par le mot de passe du cabinet (variable BACKUP_PASSWORD).",
  );
  lines.push(
    "Si ce mot de passe est changé un jour, les anciennes sauvegardes gardent l'ancien : notez-les tous.",
  );
  return lines.join("\r\n");
}

/* ------------------------------------------------------------- sauvegarde */

/** Espace de stockage privé où l'archive est déposée avant d'être téléchargée. */
export const ARCHIVE_BUCKET = "backups";
/** Taille d'un morceau : l'offre Supabase actuelle refuse les fichiers de plus de 50 Mo. */
const PART_SIZE = 45 * 1024 * 1024;
/** Nombre de fichiers récupérés en même temps depuis le stockage. */
const PARALLEL_DOWNLOADS = 8;
/** Durée de conservation de l'archive dans l'espace privé. */
export const ARCHIVE_KEEP_DAYS = 7;

export function backupFileName(kind: BackupKindDto, at = new Date()) {
  const day = at.toLocaleDateString("sv-SE", { timeZone: "Africa/Libreville" });
  return `sauvegarde-2R-Hub-${day}-${kind === "complete" ? "complete" : "nouveautes"}.zip`;
}

export const archivePartPath = (runId: string, part: number) =>
  `${runId}/part-${String(part).padStart(3, "0")}`;

/** Nom du fichier téléchargé : `.zip` s'il est seul, sinon `.zip.001`, `.zip.002`… (7-Zip). */
export function archivePartFileName(
  kind: BackupKindDto,
  startedAt: Date,
  part: number,
  parts: number,
) {
  const base = backupFileName(kind, startedAt);
  return parts <= 1 ? base : `${base}.${String(part).padStart(3, "0")}`;
}

async function removeArchive(runId: string, parts: number) {
  if (parts <= 0) return;
  const paths = Array.from({ length: parts }, (_, i) => archivePartPath(runId, i + 1));
  const { error } = await createStorageAdmin().storage.from(ARCHIVE_BUCKET).remove(paths);
  if (error) console.warn("[sauvegarde] suppression de l'archive", runId, error.message);
}

/** Supprime les archives de plus de 7 jours (appelé à l'ouverture de la page). */
async function cleanupExpiredArchives() {
  const expired = await prisma.backupRun.findMany({
    where: {
      status: "terminee",
      archiveDeletedAt: null,
      finishedAt: { lt: new Date(Date.now() - ARCHIVE_KEEP_DAYS * 86_400_000) },
    },
    select: { id: true, parts: true },
  });
  for (const r of expired) {
    await removeArchive(r.id, r.parts);
    await prisma.backupRun.update({
      where: { id: r.id },
      data: { archiveDeletedAt: new Date() },
    });
  }
}

/**
 * Dépose un flux dans l'espace privé en morceaux de PART_SIZE (découpage brut, que
 * 7-Zip rassemble à l'ouverture du `.001`). Chaque morceau est complété en mémoire
 * puis envoyé d'un seul coup (3 essais) : une connexion d'envoi restée ouverte
 * pendant les pauses de la sauvegarde finit coupée par Supabase. Un seul envoi à
 * la fois pendant que le morceau suivant se remplit (mémoire : 2 morceaux au plus).
 */
async function uploadInParts(
  source: ReadableStream<Uint8Array>,
  runId: string,
  onPart: (parts: number) => void,
) {
  const bucket = createStorageAdmin().storage.from(ARCHIVE_BUCKET);
  const sendPart = async (part: number, body: Buffer) => {
    for (let attempt = 1; ; attempt++) {
      const { error } = await bucket.upload(archivePartPath(runId, part), body, {
        contentType: "application/octet-stream",
        upsert: true,
      });
      if (!error) return;
      if (attempt >= 3) throw new Error(`Envoi du morceau ${part} refusé : ${error.message}`);
      console.warn(`[sauvegarde] envoi du morceau ${part}, essai ${attempt} :`, error.message);
      await new Promise((r) => setTimeout(r, 2000 * attempt));
    }
  };

  let parts = 0;
  let total = 0;
  let chunks: Uint8Array[] = [];
  let partBytes = 0;
  let sending: Promise<void> = Promise.resolve();
  const flush = async () => {
    if (!partBytes) return;
    const body = Buffer.concat(chunks);
    chunks = [];
    partBytes = 0;
    parts++;
    onPart(parts);
    await sending; // un seul envoi à la fois
    const part = parts;
    sending = sendPart(part, body);
    sending.catch(() => {});
  };

  const reader = source.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      let chunk = value;
      while (chunk.byteLength) {
        const take = Math.min(chunk.byteLength, PART_SIZE - partBytes);
        chunks.push(chunk.slice(0, take));
        partBytes += take;
        total += take;
        chunk = chunk.subarray(take);
        if (partBytes >= PART_SIZE) await flush();
      }
    }
    await flush();
    await sending;
  } catch (err) {
    await reader.cancel(err).catch(() => {});
    await sending.catch(() => {});
    (err as { parts?: number }).parts = parts;
    throw err;
  }
  return { parts, bytes: total };
}

type PdfRenderer = Awaited<
  ReturnType<typeof import("@/lib/pdf/server-render").createDocumentPdfRenderer>
>;

/** Démarre une sauvegarde (vérifie qu'aucune autre n'est en cours). */
export async function createBackupRun(input: { kind: BackupKindDto; staffId: string }) {
  const files = await selectFiles(input.kind);
  const run = await prisma.backupRun.create({
    data: {
      kind: input.kind,
      staffId: input.staffId,
      totalFiles: files.length,
      totalBytes: BigInt(files.reduce((sum, f) => sum + f.size, 0)),
      step: "fichiers",
    },
  });
  return { run, files };
}

/**
 * Fabrique l'archive chiffrée et la dépose dans l'espace privé « backups »
 * (temps 1). Le super admin la télécharge ensuite par un lien temporaire
 * (temps 2), sans limite de durée côté serveur. Les fichiers ne comptent comme
 * « sauvegardés » qu'une fois l'archive téléchargée.
 */
export async function buildBackup(input: {
  run: Awaited<ReturnType<typeof createBackupRun>>["run"];
  files: FileEntry[];
  staffId: string;
  /** URL publique de l'app, pour la page d'impression utilisée par Chromium. */
  appUrl: string;
}) {
  const { run, files } = input;
  const password = backupPassword();
  if (!password) throw new Error("BACKUP_PASSWORD non configuré");
  const staff = await prisma.staffMember.findUnique({
    where: { id: input.staffId },
    select: { firstName: true, lastName: true },
  });
  const by = fullName(staff);
  const previous = await prisma.backupRun.findFirst({
    where: { downloadedAt: { not: null } },
    orderBy: { startedAt: "desc" },
  });

  const saved: { entry: FileEntry; sha: string; size: number }[] = [];
  const missing: FileEntry[] = [];
  const postponed: FileEntry[] = [];
  const storage = createStorageAdmin();
  let renderer: PdfRenderer | null = null;
  let rendererFailed = false;
  const startedAt = Date.now();

  // Avancement enregistré en base au plus une fois par seconde (lu par la page).
  let processed = 0;
  let doneBytes = 0;
  let step: BackupStep = "fichiers";
  let current: string | null = null;
  let parts = 0;
  let lastReport = 0;
  let reporting: Promise<unknown> = Promise.resolve();
  const report = (force = false) => {
    const now = Date.now();
    if (!force && now - lastReport < 1000) return;
    lastReport = now;
    const data = {
      fileCount: processed,
      bytes: BigInt(doneBytes),
      missing: missing.length + postponed.length,
      step,
      current,
      parts,
      heartbeatAt: new Date(),
    };
    reporting = reporting
      .then(() => prisma.backupRun.updateMany({ where: { id: run.id, status: "en_cours" }, data }))
      .catch((err) => console.warn("[sauvegarde] avancement non enregistré", err));
  };

  // Un seul PDF fabriqué à la fois (un seul navigateur Chromium).
  let renderQueue: Promise<unknown> = Promise.resolve();
  const renderPdf = (documentId: string) => {
    const job = renderQueue.then(async () => {
      if (Date.now() - startedAt > GENERATION_BUDGET_MS) return "postponed" as const;
      if (rendererFailed) return null;
      if (!renderer) {
        try {
          const { createDocumentPdfRenderer } = await import("@/lib/pdf/server-render");
          renderer = await createDocumentPdfRenderer({ appUrl: input.appUrl });
        } catch (err) {
          console.error("[sauvegarde] Chromium indisponible", err);
          rendererFailed = true;
          return null;
        }
      }
      const pdf = await renderer.render(documentId);
      return new Uint8Array(Buffer.from(pdf.base64, "base64"));
    });
    renderQueue = job.catch(() => null);
    return job;
  };

  /** Contenu d'un fichier, ou null s'il est introuvable, ou "postponed". */
  const fetchFile = async (f: FileEntry): Promise<Uint8Array | null | "postponed"> => {
    try {
      if (f.source.kind === "storage") {
        const { data, error } = await storage.storage.from(f.source.bucket).download(f.source.path);
        if (error || !data) return null;
        return new Uint8Array(await data.arrayBuffer());
      }
      return await renderPdf(f.source.documentId);
    } catch (err) {
      console.warn("[sauvegarde] fichier illisible", f.path, err);
      return null;
    }
  };

  const outer = new TransformStream<Uint8Array, Uint8Array>();
  const inner = new TransformStream<Uint8Array, Uint8Array>();
  const enc = new TextEncoder();
  const textStream = (s: string) => new Blob([enc.encode(s)]).stream();
  const uploading = uploadInParts(outer.readable, run.id, (n) => {
    parts = n;
  });
  // Évite un rejet non suivi : l'erreur est relue plus bas.
  uploading.catch(() => {});

  try {
    const outerWriter = new ZipWriter(outer.writable, {
      password,
      encryptionStrength: 3,
      zip64: true,
    });
    const outerDone = outerWriter.add("sauvegarde.zip", inner.readable, {
      level: 0,
      lastModDate: run.startedAt,
    });
    outerDone.catch(() => {});
    const innerWriter = new ZipWriter(inner.writable, { zip64: true });

    try {
      // Récupération en parallèle (fenêtre glissante), écriture dans l'ordre.
      const pending: Promise<Uint8Array | null | "postponed">[] = [];
      let next = 0;
      const fill = () => {
        while (next < files.length && pending.length < PARALLEL_DOWNLOADS) {
          pending.push(fetchFile(files[next++]));
        }
      };
      fill();
      for (const f of files) {
        step = f.source.kind === "generate" ? "pdf" : "fichiers";
        current = f.path;
        report();
        const content = await pending.shift()!;
        fill();
        processed++;
        if (content === "postponed") {
          postponed.push(f);
          continue;
        }
        if (!content) {
          missing.push(f);
          continue;
        }
        const sha = createHash("sha256").update(content).digest("hex");
        const ext = splitExt(f.path).ext.toLowerCase();
        await innerWriter.add(f.path, new Blob([content as Uint8Array<ArrayBuffer>]).stream(), {
          level: STORED_EXT.has(ext) ? 0 : 6,
          lastModDate: f.date,
        });
        doneBytes += content.byteLength;
        saved.push({ entry: f, sha, size: content.byteLength });
      }
    } finally {
      await renderQueue;
      await (renderer as PdfRenderer | null)?.close();
    }

    step = "donnees";
    current = null;
    report(true);
    const tables = await exportDatabase();
    for (const [name, rows] of Object.entries(tables)) {
      await innerWriter.add(
        `donnees/${name}.json`,
        textStream(JSON.stringify(rows, jsonReplacer, 2)),
        {
          level: 6,
        },
      );
    }

    const header = [
      "Chemin dans la sauvegarde",
      "Cabinet",
      "Client",
      "Type",
      "Nom d'origine",
      "Version",
      "Date",
      "Par",
      "Taille (octets)",
      "SHA-256",
    ];
    const csv = [
      header.join(";"),
      ...saved.map(({ entry: f, sha, size }) =>
        [f.path, f.cabinet, f.client, f.kind, f.name, f.version, fmtDate(f.date), f.by, size, sha]
          .map(csvCell)
          .join(";"),
      ),
    ].join("\r\n");
    await innerWriter.add("index-fichiers.csv", textStream(`\uFEFF${csv}\r\n`), { level: 6 });
    await innerWriter.add(
      "empreintes-sha256.txt",
      textStream(saved.map((s) => `${s.sha}  ${s.entry.path}`).join("\r\n") + "\r\n"),
      { level: 6 },
    );
    await innerWriter.add(
      "LISEZMOI.txt",
      textStream(
        readme({
          kind: run.kind as BackupKindDto,
          startedAt: run.startedAt,
          by,
          previousAt: previous?.startedAt ?? null,
          saved: saved.map((s) => ({ entry: s.entry, size: s.size })),
          missing,
          postponed,
          tables,
        }),
      ),
      { level: 6 },
    );

    step = "finalisation";
    report(true);
    await innerWriter.close();
    await outerDone;
    await outerWriter.close();
    const archive = await uploading;

    await reporting;
    await prisma.$transaction([
      prisma.backupRun.update({
        where: { id: run.id },
        data: {
          status: "terminee",
          finishedAt: new Date(),
          fileCount: saved.length,
          bytes: BigInt(saved.reduce((s, x) => s + x.size, 0)),
          missing: missing.length + postponed.length,
          parts: archive.parts,
          archiveBytes: BigInt(archive.bytes),
          step: null,
          current: null,
        },
      }),
      prisma.backupObject.createMany({
        data: saved.map((s) => ({ objectKey: s.entry.objectKey, runId: run.id })),
        skipDuplicates: true,
      }),
    ]);
    return { ok: true as const, parts: archive.parts };
  } catch (e) {
    console.error("[sauvegarde] échec :", e, "— fichier en cours :", current);
    // Coupe l'envoi en cours et supprime les morceaux déjà déposés.
    await outer.writable.abort(e).catch(() => {});
    const sentParts = await uploading.then(
      (r) => r.parts,
      (err: { parts?: number }) => err?.parts ?? parts,
    );
    await removeArchive(run.id, Math.max(sentParts, parts));
    await reporting;
    await prisma.backupRun
      .update({
        where: { id: run.id },
        data: {
          status: "echec",
          finishedAt: new Date(),
          error: "Erreur pendant la création de la sauvegarde",
          step: null,
          current: null,
        },
      })
      .catch(() => {});
    return { ok: false as const };
  }
}

/**
 * Lien de téléchargement temporaire (2 minutes) d'un morceau de l'archive.
 * Le premier téléchargement marque la sauvegarde comme récupérée : ses fichiers
 * ne seront plus proposés dans « Nouveautés ».
 */
export async function archiveDownloadUrl(runId: string, part: number) {
  const run = await prisma.backupRun.findUnique({ where: { id: runId } });
  if (!run || run.status !== "terminee" || run.archiveDeletedAt || run.parts < 1) {
    return { ok: false as const, status: 404, error: "Archive introuvable ou expirée" };
  }
  if (!Number.isInteger(part) || part < 1 || part > run.parts) {
    return { ok: false as const, status: 400, error: "Morceau invalide" };
  }
  const fileName = archivePartFileName(run.kind as BackupKindDto, run.startedAt, part, run.parts);
  const { data, error } = await createStorageAdmin()
    .storage.from(ARCHIVE_BUCKET)
    .createSignedUrl(archivePartPath(run.id, part), 120, { download: fileName });
  if (error || !data?.signedUrl) {
    console.error("[sauvegarde] lien de téléchargement", error);
    return { ok: false as const, status: 500, error: "Lien de téléchargement indisponible" };
  }
  if (!run.downloadedAt) {
    await prisma.backupRun.update({ where: { id: run.id }, data: { downloadedAt: new Date() } });
  }
  return { ok: true as const, url: data.signedUrl };
}

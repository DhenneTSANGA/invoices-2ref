/** Constantes et types partagés serveur / navigateur pour les sauvegardes. */

/** Longueur minimale du mot de passe du cabinet (variable BACKUP_PASSWORD). */
export const MIN_BACKUP_PASSWORD = 8;
/** Au-delà, la page et le rappel du vendredi proposent une sauvegarde complète. */
export const COMPLETE_BACKUP_EVERY_DAYS = 30;

export type BackupKindDto = "complete" | "nouveautes";

/** Catégorie d'un fichier de la sauvegarde. */
export type BackupCategory = "facture" | "devis" | "courrier" | "version" | "fiche";

export type BackupTally = {
  files: number;
  bytes: number;
  /** Fichiers jamais inclus dans une sauvegarde terminée. */
  pending: number;
};

export type BackupClientRow = {
  client: string;
  cabinet: string;
  facture: number;
  devis: number;
  courrier: number;
  version: number;
  fiche: number;
  bytes: number;
  pending: number;
};

export type BackupRunDto = {
  id: string;
  kind: BackupKindDto;
  status: "en_cours" | "terminee" | "echec";
  by: string;
  fileCount: number;
  bytes: number;
  missing: number;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
  /** Morceaux de l'archive (0 si aucune archive). */
  parts: number;
  archiveBytes: number;
  downloadedAt: string | null;
  /** Archive encore téléchargeable (moins de 7 jours). */
  available: boolean;
  expiresAt: string | null;
  /** Noms des fichiers à télécharger (un par morceau). */
  fileNames: string[];
};

export type BackupStep = "fichiers" | "pdf" | "donnees" | "finalisation";

export const BACKUP_STEP_LABELS: Record<BackupStep, string> = {
  fichiers: "Copie des fichiers dans l'archive",
  pdf: "Fabrication des PDF manquants",
  donnees: "Export des données",
  finalisation: "Chiffrement et dépôt de l'archive",
};

/** Avancement de la dernière sauvegarde (barre de progression). */
export type BackupProgressDto = {
  id: string;
  kind: BackupKindDto;
  status: "en_cours" | "terminee" | "echec";
  step: BackupStep | null;
  current: string | null;
  totalFiles: number;
  doneFiles: number;
  totalBytes: number;
  doneBytes: number;
  missing: number;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
  parts: number;
  archiveBytes: number;
  fileNames: string[];
};

export type BackupOverviewDto = {
  passwordConfigured: boolean;
  /** Faux tant que la migration « backups » n'est pas appliquée en base. */
  migrationReady: boolean;
  pending: { files: number; bytes: number };
  content: Record<BackupCategory, BackupTally> & {
    /** Documents sans PDF archivé : leur PDF est fabriqué pendant la sauvegarde. */
    toGenerate: number;
  };
  data: {
    clients: number;
    factures: number;
    devis: number;
    courriers: number;
    mails: number;
    utilisateurs: number;
  };
  clients: BackupClientRow[];
  /** Exemple réel pour l'aperçu de l'arborescence du ZIP. */
  sample: { documentPath: string | null; fichePath: string | null };
  lastDoneAt: string | null;
  lastCompleteAt: string | null;
  runningId: string | null;
  runs: BackupRunDto[];
};

export const BACKUP_CATEGORY_LABELS: Record<BackupCategory, string> = {
  facture: "Factures",
  devis: "Devis",
  courrier: "Courriers",
  version: "Versions précédentes",
  fiche: "Fiches clients",
};

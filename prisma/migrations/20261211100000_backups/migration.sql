-- Sauvegardes hebdomadaires (page « Sauvegardes », super admins uniquement).
-- Migration additive : aucune table existante n'est modifiée.

DO $$ BEGIN
  CREATE TYPE "BackupKind" AS ENUM ('complete', 'nouveautes');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE "BackupStatus" AS ENUM ('en_cours', 'terminee', 'echec');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Une ligne par sauvegarde téléchargée (historique de la page).
CREATE TABLE IF NOT EXISTS "backup_runs" (
    "id" TEXT NOT NULL,
    "kind" "BackupKind" NOT NULL,
    "status" "BackupStatus" NOT NULL DEFAULT 'en_cours',
    "staffId" TEXT NOT NULL,
    "fileCount" INTEGER NOT NULL DEFAULT 0,
    "bytes" BIGINT NOT NULL DEFAULT 0,
    "missing" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),
    CONSTRAINT "backup_runs_pkey" PRIMARY KEY ("id")
);

-- Avancement en direct (barre de progression de la page).
ALTER TABLE "backup_runs"
  ADD COLUMN IF NOT EXISTS "totalFiles" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "totalBytes" BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "step" TEXT,
  ADD COLUMN IF NOT EXISTS "current" TEXT,
  ADD COLUMN IF NOT EXISTS "heartbeatAt" TIMESTAMP(3),
  -- Archive déposée dans l'espace privé « backups » (morceaux de 45 Mo), puis téléchargée.
  ADD COLUMN IF NOT EXISTS "parts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "archiveBytes" BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "downloadedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "archiveDeletedAt" TIMESTAMP(3);

CREATE INDEX IF NOT EXISTS "backup_runs_startedAt_idx" ON "backup_runs"("startedAt");
CREATE INDEX IF NOT EXISTS "backup_runs_status_idx" ON "backup_runs"("status");

DO $$ BEGIN
  ALTER TABLE "backup_runs" ADD CONSTRAINT "backup_runs_staffId_fkey"
    FOREIGN KEY ("staffId") REFERENCES "staff_members"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Fichiers inclus dans chaque archive. Ils comptent comme sauvegardés (exclus des
-- « nouveautés ») une fois l'archive téléchargée (backup_runs.downloadedAt).
CREATE TABLE IF NOT EXISTS "backup_objects" (
    "objectKey" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "savedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "backup_objects_pkey" PRIMARY KEY ("runId", "objectKey")
);

-- Première version de cette table : clé sur objectKey seul -> clé (runId, objectKey).
DO $$ BEGIN
  IF (SELECT count(*) FROM information_schema.key_column_usage
      WHERE table_schema = 'public' AND table_name = 'backup_objects'
        AND constraint_name = 'backup_objects_pkey') = 1 THEN
    ALTER TABLE "backup_objects" DROP CONSTRAINT "backup_objects_pkey";
    ALTER TABLE "backup_objects" ADD CONSTRAINT "backup_objects_pkey" PRIMARY KEY ("runId", "objectKey");
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "backup_objects_objectKey_idx" ON "backup_objects"("objectKey");

-- Espace de stockage privé des archives (jamais public).
INSERT INTO storage.buckets (id, name, public)
VALUES ('backups', 'backups', false)
ON CONFLICT (id) DO UPDATE SET public = false;

-- Rappel du vendredi : une ligne par semaine envoyée (réservation atomique).
CREATE TABLE IF NOT EXISTS "backup_reminders" (
    "week" TEXT NOT NULL,
    "sentAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "backup_reminders_pkey" PRIMARY KEY ("week")
);

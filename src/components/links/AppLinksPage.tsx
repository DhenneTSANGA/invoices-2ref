import { useState } from "react";
import { motion } from "framer-motion";
import { ArrowUpRight, Check, Copy, Globe } from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";

type WebApp = {
  name: string;
  url: string;
  /** Ce que fait l'application (repris de sa propre page d'accueil). */
  description: string;
  tags: string[];
  icon: string;
  /** Couleur d'accent de la carte. */
  accent: string;
  current?: boolean;
};

/** Applications web du groupe 2R (page réservée aux super admins). */
const APPS: WebApp[] = [
  {
    name: "2R Hub",
    url: "https://www.2r-hub.com/dashboard",
    description:
      "Facturation des deux cabinets, 2R Conseil et 2R Expertise Fiscale : devis, factures, courriers, abonnements et dossiers clients.",
    tags: ["Facturation", "Clients", "Courriers"],
    icon: "/optimized/log1.webp",
    accent: "#2647b8",
    current: true,
  },
  {
    name: "2REF",
    url: "https://2ref.cloud/",
    description: "Plateforme de suivi, d'évaluation et de développement des collaborateurs.",
    tags: ["Évaluations", "Collaborateurs"],
    icon: "https://2ref.cloud/images/logo-2ref.png",
    accent: "#0f766e",
  },
  {
    name: "2R RH",
    url: "https://2r-rh.com/",
    description:
      "Le parcours d'un salarié, de l'offre à la sortie : recrutement, arrivée, temps, absences et documents.",
    tags: ["Recrutement", "Absences", "Documents RH"],
    icon: "https://2r-rh.com/apple-icon.png",
    accent: "#b45309",
  },
  {
    name: "2REF Mission",
    url: "https://metier.2ref.cloud/",
    description: "Gestion, suivi et supervision des missions professionnelles.",
    tags: ["Missions", "Suivi"],
    icon: "https://metier.2ref.cloud/apple-icon.png",
    accent: "#7c3aed",
  },
  {
    name: "2REF Paie",
    url: "https://paie.2ref.cloud/",
    description:
      "La paie gabonaise pour les cabinets : bulletins, cotisations CNSS et CNAMGS, IRPP, TCS, FNH, CFP et déclarations.",
    tags: ["Paie", "Déclarations", "FCFA"],
    icon: "https://paie.2ref.cloud/apple-icon.png",
    accent: "#be123c",
  },
];

const domainOf = (url: string) => new URL(url).host.replace(/^www\./, "");

export function AppLinksPage() {
  return (
    <div className="space-y-6">
      <div className="relative overflow-hidden rounded-3xl bg-gradient-primary p-6 text-primary-foreground shadow-glow sm:p-8">
        <div className="pointer-events-none absolute -right-16 -top-20 h-72 w-72 rounded-full bg-white/10 blur-2xl" />
        <div className="relative">
          <div className="text-[10.5px] font-semibold uppercase tracking-[0.16em] text-primary-foreground/70">
            Écosystème 2R
          </div>
          <h2 className="mt-2 font-display text-3xl font-bold leading-tight sm:text-4xl">
            Toutes vos applications,{" "}
            <span className="italic text-primary-foreground/80">en un clic</span>
          </h2>
          <p className="mt-2 max-w-xl text-sm leading-relaxed text-primary-foreground/75">
            {APPS.length} applications web du groupe. Chacune s'ouvre dans un nouvel onglet, avec
            ses propres comptes.
          </p>
        </div>
      </div>

      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {APPS.map((app, i) => (
          <AppCard key={app.url} app={app} index={i} />
        ))}
      </div>
    </div>
  );
}

function AppCard({ app, index }: { app: WebApp; index: number }) {
  const [copied, setCopied] = useState(false);
  const [iconFailed, setIconFailed] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(app.url);
      setCopied(true);
      toast.success("Lien copié", { description: app.url });
      setTimeout(() => setCopied(false), 1800);
    } catch {
      toast.error("Copie impossible");
    }
  };

  return (
    <motion.article
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ delay: index * 0.05, duration: 0.3 }}
      className="glass-panel group relative flex flex-col overflow-hidden rounded-3xl p-5 transition hover:-translate-y-0.5 hover:shadow-lg"
    >
      <div
        className="pointer-events-none absolute inset-x-0 top-0 h-1"
        style={{ background: app.accent }}
      />
      <div className="flex items-start gap-3.5">
        <div
          className="grid h-14 w-14 shrink-0 place-items-center overflow-hidden rounded-2xl border border-border bg-white"
          style={{ boxShadow: `0 6px 18px -8px ${app.accent}` }}
        >
          {iconFailed ? (
            <span className="text-sm font-bold" style={{ color: app.accent }}>
              {app.name
                .split(/\s+/)
                .map((w) => w[0])
                .join("")
                .slice(0, 3)}
            </span>
          ) : (
            <img
              src={app.icon}
              alt=""
              width={56}
              height={56}
              loading="lazy"
              referrerPolicy="no-referrer"
              className="h-full w-full object-contain p-1.5"
              onError={() => setIconFailed(true)}
            />
          )}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="font-display text-lg font-semibold leading-tight">{app.name}</h3>
            {app.current && (
              <span className="rounded-full bg-primary/10 px-2 py-0.5 text-[10.5px] font-semibold text-primary">
                Vous êtes ici
              </span>
            )}
          </div>
          <div className="mt-0.5 flex items-center gap-1 text-[12px] text-muted-foreground">
            <Globe className="h-3.5 w-3.5" />
            {domainOf(app.url)}
          </div>
        </div>
      </div>

      <p className="mt-4 flex-1 text-[13px] leading-relaxed text-muted-foreground">
        {app.description}
      </p>

      <div className="mt-4 flex flex-wrap gap-1.5">
        {app.tags.map((t) => (
          <span
            key={t}
            className="rounded-md px-2 py-0.5 text-[11px] font-medium"
            style={{ background: `${app.accent}14`, color: app.accent }}
          >
            {t}
          </span>
        ))}
      </div>

      <div className="mt-5 flex gap-2">
        <a
          href={app.url}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl px-4 py-2.5 text-[13px] font-semibold text-white transition hover:opacity-90"
          style={{ background: app.accent }}
        >
          Ouvrir
          <ArrowUpRight className="h-4 w-4 transition group-hover:translate-x-0.5 group-hover:-translate-y-0.5" />
        </a>
        <button
          type="button"
          onClick={() => void copy()}
          title="Copier le lien"
          aria-label={`Copier le lien de ${app.name}`}
          className={cn(
            "inline-flex items-center justify-center rounded-xl border border-border px-3 text-muted-foreground transition hover:bg-muted",
            copied && "text-success",
          )}
        >
          {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
        </button>
      </div>
    </motion.article>
  );
}

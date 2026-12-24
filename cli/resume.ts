import { resetLabel } from "./display.ts";
import type { DateDisplay } from "./display.ts";
import { assess, isKnown, modelReadings } from "./usage.ts";
import type { Policy } from "./policy.ts";
import type { Reading, Usage, Verdict } from "./usage.ts";

export const resumeText = "Jauge : le quota est à nouveau disponible. Reprends le travail restant à partir des demandes, de l’historique de la session et de l’état actuel du projet. Tiens compte du travail des agents déjà lancés : consulte leurs résultats ou attends ceux qui travaillent encore, sans relancer les agents terminés ni répéter les actions déjà effectuées.";
const pauseMarker = "[JAUGE: TRAVAIL RESTANT]";
export const resumeSignOff = `S'il reste du travail que tu aurais continué sans Jauge, termine ton état des lieux par cette ligne exacte : ${pauseMarker}`;
export const unconfirmed = "Jauge : le renouvellement des quotas n’a pas pu être vérifié. Travail toujours en pause.";

export function hasWorkLeft(answer: string): boolean {
  return answer.trimEnd().split("\n").at(-1)?.trim() === pauseMarker;
}

export interface QuotaCheck {
  usage: Usage;
  policy: Policy;
  model: string;
  provider?: string;
  account?: string;
}

export function claudeAccount(stdout: string): string | undefined {
  const { loggedIn, email, orgId, storedLoginOrganizationUuid } = JSON.parse(stdout);
  const organization = orgId || storedLoginOrganizationUuid;
  return loggedIn === true && typeof email === "string" && email && typeof organization === "string" && organization
    ? JSON.stringify([email.toLowerCase(), organization]) : undefined;
}

interface Pause {
  account: string;
  model: string;
  provider?: string;
  blockers: Reading[];
  watched: string[];
  attempts: number;
}

type Schedule = (delay: number, callback: () => Promise<void>) => () => void;
type Submission = "sent" | "defer" | "cancel";

export class Resume {
  phase: "off" | "armed" | "running" = "off";
  pause?: Pause;
  manualChecks = 0;
  sending = false;
  private admission = Math.random().toString(36);
  private cancelTimer?: () => void;

  get admissionKey(): string {
    return this.admission;
  }

  command(action: "resumeOn" | "resumeOff", policy: Policy | null, locale?: string): string {
    if (action === "resumeOff") {
      this.clear();
      return "Jauge : reprise automatique désactivée.";
    }
    if (!policy) return "Jauge : définis d’abord un seuil pour cette session.";
    if (this.phase === "off") this.phase = "armed";
    return this.status({ locale });
  }

  status(dates: DateDisplay = {}): string {
    if (!this.pause) {
      if (this.phase === "off") return "Reprise automatique désactivée.";
      return this.phase === "armed" ? "Reprise automatique active pour cette session."
        : "Reprise automatique active pour la tâche en cours.";
    }
    const now = Date.now();
    const blockers = this.pause.blockers.map(({ label, resetsAt }) => `${label} : ${resetLabel(resetsAt, dates, now)}`);
    return `Reprise automatique en attente · ${blockers.join(", ")}. /jauge reprise off pour annuler.`;
  }

  clear(): void {
    this.phase = "off";
    this.admit(this.admission);
  }

  finish(): void {
    if (this.phase === "off") return;
    this.admit(this.admission);
    this.phase = "armed";
  }

  admit(key: string): boolean {
    if (key !== this.admission) return false;
    this.admission = Math.random().toString(36);
    this.cancelTimer?.();
    this.cancelTimer = undefined;
    this.pause = undefined;
    this.sending = false;
    if (this.phase !== "off") this.phase = "running";
    return true;
  }

  hold(check: QuotaCheck, verdict: Verdict): boolean {
    if (this.phase !== "running" || this.pause || !check.account || !verdict.blockers?.length ||
        verdict.isMissing || check.usage.staleSeconds !== undefined) return false;
    this.pause = {
      account: check.account, model: check.model, provider: check.provider, blockers: verdict.blockers,
      watched: modelReadings(check.usage, check.policy, check.model).map(({ label }) => label),
      attempts: 0,
    };
    this.admission = Math.random().toString(36);
    return true;
  }

  manualVerdict(check: QuotaCheck): Verdict {
    const verdict = assess(check.usage, check.policy, check.model);
    if (!this.pause) return verdict;
    const readings = modelReadings(check.usage, check.policy, check.model);
    const known = this.pause.model === check.model && this.pause.provider === check.provider
      ? this.pause.watched.every(label => readings.some(reading => reading.label === label && isKnown(reading.used)))
      : true;
    return known && readings.length && check.usage.staleSeconds === undefined ? verdict : { stop: unconfirmed };
  }

  watch(schedule: Schedule, read: () => Promise<QuotaCheck | undefined>, submit: () => Promise<Submission>,
    notify: (text: string) => void, now = Date.now): void {
    const pause = this.pause;
    if (!pause || this.cancelTimer || this.sending) return;
    const dates = pause.blockers.map(({ resetsAt }) => resetsAt ?? 0);
    const backoff = Math.min(15, 2 ** Math.min(pause.attempts, 4)) * 60_000;
    const delay = Math.max(backoff, ...dates.map(date => date - now() + 1000));
    this.cancelTimer = schedule(Math.min(delay, 2_147_483_647), async () => {
      if (this.pause !== pause) return;
      this.cancelTimer = undefined;
      const check = await read().catch(() => undefined);
      if (this.pause !== pause) return;
      if (check?.account && (check.account !== pause.account || check.model !== pause.model || check.provider !== pause.provider)) {
        this.finish();
        notify("Jauge : reprise annulée, le compte ou le modèle a changé.");
        return;
      }
      const verdict = check && this.manualVerdict(check);
      if (check?.account && verdict && !verdict.stop && !verdict.warning && !this.manualChecks) {
        this.sending = true;
        const result = await submit().catch(() => "cancel");
        if (this.pause !== pause) return;
        this.sending = false;
        if (result === "sent") {
          this.admit(this.admission);
          return;
        }
        if (result === "cancel" && this.manualChecks === 0) {
          this.finish();
          notify("Jauge : reprise non envoyée. Tu peux reprendre manuellement.");
          return;
        }
      }
      if (check?.account && verdict?.blockers?.length) pause.blockers = verdict.blockers;
      pause.attempts++;
      this.watch(schedule, read, submit, notify, now);
    });
  }
}

import { Plugin } from "@opencode/plugin";
import { homedir } from "node:os";
import { setTimeout, clearTimeout } from "node:timers";
import { parseCommand } from "./command.ts";
import { withDots } from "./display.ts";
import { claudeAccountAt, claudeUsage, codexUsage, GuardError, localDateLocale, readCodex, unavailable, usageStatus } from "./limits.ts";
import { agentPolicy, agentTool, commandPolicy } from "./policy.ts";
import type { Policy, Saved, Update } from "./policy.ts";
import { hasWorkLeft, Resume, resumeSignOff, resumeText, unconfirmed } from "./resume.ts";
import type { QuotaCheck } from "./resume.ts";
import { assess, signOff } from "./usage.ts";
import type { Usage, Verdict } from "./usage.ts";

interface ResumeSession {
  ownerID: string;
  resume: Resume;
  warning?: { check: QuotaCheck; verdict: Verdict };
  automaticMessage?: string;
}

export default Plugin.define({
  id: "sygix.jauge",
  async setup(ctx) {
    const resumes = new Map<string, ResumeSession>();
    const launchedBy = new Map<string, string>();
    const resumeMetadata = "sygix.jauge.resume";
    const admissionMetadata = "sygix.jauge.admission";
    const controller = new AbortController();
    const schedule = (delay: number, callback: () => Promise<void>) => {
      const timer = setTimeout(() => { void callback(); }, delay);
      timer.unref();
      return () => clearTimeout(timer);
    };

    function resetResume(sessionID: string, disable = false, includeChildren = false) {
      for (const [id, state] of resumes) {
        if (id !== sessionID && !(includeChildren && state.ownerID === sessionID)) continue;
        if (disable || id !== sessionID) {
          state.resume.clear();
          resumes.delete(id);
        } else {
          state.resume.finish();
          state.automaticMessage = undefined;
          state.warning = undefined;
        }
      }
    }

    async function resumeOwner(sessionID: string): Promise<string> {
      const state = resumes.get(sessionID);
      if (state) return state.ownerID;
      const { parentID } = await ctx.session.get({ sessionID });
      const parent = parentID ?? launchedBy.get(sessionID);
      return parent ? resumeOwner(parent) : sessionID;
    }

    async function resumeFor(sessionID: string, policy: Policy): Promise<ResumeSession | undefined> {
      const existing = resumes.get(sessionID);
      if (existing || !resumes.size) return existing;
      const ownerID = await resumeOwner(sessionID);
      const owner = resumes.get(ownerID);
      if (!owner || owner.resume.phase === "off") return;
      const current = resumes.get(sessionID);
      if (current) return current;
      const resume = new Resume();
      resume.command("resumeOn", policy);
      const state = { ownerID, resume };
      resumes.set(sessionID, state);
      return state;
    }

    function acceptPrompt(sessionID: string, metadata?: Record<string, unknown>) {
      const marker = metadata?.[resumeMetadata];
      const key = metadata?.[admissionMetadata];
      const state = resumes.get(sessionID);
      if (!state) return;
      if (typeof marker === "string") {
        if (key !== marker || !state.resume.admit(key)) return;
        state.automaticMessage = marker;
      } else {
        if (typeof key === "string" && !state.resume.admit(key) && state.automaticMessage !== key) return;
        state.automaticMessage = undefined;
      }
      state.warning = undefined;
    }

    async function openAiSetupKey() {
      const connection = await ctx.integration.connection.active("openai");
      if (!connection || !("method" in connection) || connection.method !== "oauth" || !connection.id) {
        throw new GuardError("La connexion OpenAI n'est pas un abonnement ChatGPT.");
      }
      return `quota-login:${connection.id}`;
    }
    async function savedFor(sessionID: string): Promise<Saved> {
      const saved = await ctx.storage.get(`session:${sessionID}`) as Saved | undefined;
      if (saved) return saved;
      const session = await ctx.session.get({ sessionID });
      const origin = session.parentID ?? session.fork?.sessionID;
      return origin ? savedFor(origin) : { policy: null };
    }
    async function policyFor(sessionID: string): Promise<Policy | null> {
      return (await savedFor(sessionID)).policy;
    }
    async function ownerOf(sessionID: string): Promise<string> {
      if (await ctx.storage.get(`session:${sessionID}`)) return sessionID;
      const { parentID } = await ctx.session.get({ sessionID });
      return parentID ? ownerOf(parentID) : sessionID;
    }
    async function apply(sessionID: string, current: Policy | null, update: Update, includeUTC = false): Promise<string> {
      const { policy, last, text, isStatus } = update;
      if (policy !== current) {
        const ownerID = await ownerOf(sessionID);
        await ctx.storage.set(`session:${ownerID}`, { policy: policy && { ...policy }, ...(last ? { last: { ...last } } : {}) });
        if (!policy) resetResume(ownerID, true, true);
      }
      if (!policy) return text;
      const { model } = await ctx.session.get({ sessionID });
      if (isStatus) {
        const state = resumes.get(sessionID);
        const resume = state?.resume;
        const provider = model?.providerID ?? resume?.pause?.provider;
        const modelID = model?.id ?? resume?.pause?.model;
        const status = provider && modelID && providerIds.some(id => id === provider)
          ? await usageStatus(() => readUsage(provider, modelID), policy, includeUTC) : text;
        const dates = { locale: localDateLocale, includeUTC };
        const children = [...resumes].filter(([id, child]) => id !== sessionID && child.ownerID === sessionID && child.resume.pause);
        const recovery = [resume?.status(dates) ?? "Reprise automatique désactivée.",
          ...children.map(([id, child]) => `Sous-session ${id} · ${child.resume.status(dates)}`)];
        return withDots(`${status}\n${recovery.join("\n")}`);
      }
      if (model?.providerID !== "openai") return text;
      const key = await openAiSetupKey().catch(() => undefined);
      return key && await ctx.storage.get(key) ? text
        : `${text}\nLes appels OpenAI sont bloqués en attendant \`/jauge setup\`.`;
    }

    await ctx.command.transform(editor => editor.add({
      name: "jauge",
      description: "Utilisation, seuils et reprise : 5h 90 semaine 80, status, on, off, setup ou reprise on/off",
      execute: async ({ sessionID, prompt }) => {
        const args = prompt.text.trim();
        let text;
        if (args === "setup") {
          text = "Pour OpenAI, connecte le compte de lecture dans un autre terminal avec `jauge codex-login`, puis tape `/jauge setup confirm` si c'est le même compte et le même espace que dans OpenCode.";
        } else if (args === "setup confirm") {
          try {
            const key = await openAiSetupKey();
            const usage = await readCodex();
            if (!Number.isFinite(usage.fiveHour) && !Number.isFinite(usage.week)) {
              throw new Error("Aucun compteur.");
            }
            await ctx.storage.set(key, usage.accountTag!);
            text = `Lecture OpenAI associée : 5 h ${usage.fiveHour ?? "—"} %, semaine ${usage.week ?? "—"} %. Active les seuils avec /jauge 5h 90 semaine 80.`;
          } catch (error) {
            text = error instanceof GuardError ? error.message
              : "Connexion de lecture OpenAI indisponible. Relance `jauge codex-login`, puis réessaie.";
          }
        } else {
          const saved = await savedFor(sessionID);
          const action = parseCommand(args)?.action;
          if (action === "resumeOn" || action === "resumeOff") {
            const ownerID = await resumeOwner(sessionID);
            if (action === "resumeOff") {
              resetResume(ownerID, true, true);
              text = "Jauge : reprise automatique désactivée.";
            } else if (ownerID !== sessionID) {
              text = "Jauge : active la reprise automatique depuis la session principale.";
            } else {
              const state = resumes.get(sessionID) ?? { ownerID, resume: new Resume() };
              text = state.resume.command(action, saved.policy, localDateLocale);
              if (state.resume.phase !== "off") resumes.set(sessionID, state);
            }
          } else text = await apply(sessionID, saved.policy, commandPolicy(args, saved));
        }
        await ctx.session.synthetic({ sessionID, text, description: text, resume: false });
      },
    }));
    await ctx.tool.transform(editor => editor.add({
      name: `jauge_${agentTool.name}`,
      description: agentTool.description,
      input: agentTool.inputSchema,
      execute: async (input, { sessionID }) => {
        const saved = await savedFor(sessionID);
        return { content: await apply(sessionID, saved.policy, agentPolicy(input, saved), true) };
      },
    }));
    const providerIds = ["claude-agent", "openai"] as const;
    const meteredTools = new Set(["generate_image", "generate_video", "classify", "websearch"]);
    const readUsage = async (providerId: string, modelId: string, identify = false): Promise<Usage> => {
      if (providerId === "openai") {
        const key = await openAiSetupKey();
        const accountTag = await ctx.storage.get(key);
        if (!accountTag) {
          throw new GuardError("Lecture des quotas OpenAI non configurée. Tape /jauge setup.");
        }
        const usage = await codexUsage();
        if (usage.accountTag !== accountTag) {
          throw new GuardError("Le compte Codex a changé. Relance /jauge setup.");
        }
        if (!identify) return usage;
        const account = usage.workspaceTag && `${key}:${usage.accountTag}:${usage.workspaceTag}`;
        return { ...usage, accountTag: account };
      }

      const { data: provider } = await ctx.provider.get({ providerID: providerId });
      const { data: models } = await ctx.model.list();
      const model = models.find(item => item.providerID === providerId && item.id === modelId);
      const settings: Record<string, unknown> = { ...provider.settings, ...model?.settings };
      if (settings.apiKey || settings.authToken || settings.baseURL || Array.isArray(settings.configDir)) {
        throw new GuardError("Utilise un seul abonnement Claude, sans rotation ni passerelle.");
      }
      const configDir = typeof settings.configDir === "string" ? settings.configDir.replace(/^~(?=\/|$)/, homedir()) : undefined;
      if (!identify) return claudeUsage(configDir);
      const before = await claudeAccountAt(configDir).catch(() => undefined);
      const usage = await claudeUsage(configDir);
      const after = await claudeAccountAt(configDir).catch(() => undefined);
      return { ...usage, accountTag: before === after ? after : undefined };
    };

    const inFlight = new Map<string, Promise<Usage>>();
    async function check({ providerID, id }: { providerID: string; id: string }, policy: Policy, sessionID?: string, signOffWarning = false): Promise<Verdict> {
      const state = sessionID ? resumes.get(sessionID) : undefined;
      const resume = state?.resume;
      const identify = resume?.phase === "running" && !resume.pause;
      const admission = resume?.admissionKey;
      const key = `${providerID}/${id}/${identify}`;
      let reading = inFlight.get(key);
      if (!reading) {
        reading = readUsage(providerID, id, identify).finally(() => inFlight.delete(key));
        inFlight.set(key, reading);
      }
      try {
        const usage = await reading;
        const verdict = assess(usage, policy, id);
        if (identify && sessionID && state && resume?.phase === "running" && resume.admissionKey === admission && !resume.pause && usage.accountTag &&
            usage.staleSeconds === undefined && verdict.blockers && !verdict.isMissing) {
          const snapshot = { usage, policy, model: id, provider: providerID, account: usage.accountTag };
          if (verdict.stop && resume.hold(snapshot, verdict)) watch(sessionID, resume);
          else if (signOffWarning && verdict.warning) state.warning = { check: snapshot, verdict };
        }
        return verdict;
      } catch (error) {
        return { stop: error instanceof GuardError ? `Jauge : ${error.message}` : unavailable(error, policy) };
      }
    }

    async function readForResume(sessionID: string, resume: Resume, requireIdle = false): Promise<QuotaCheck | undefined> {
      const session = await ctx.session.get({ sessionID });
      if (session.time.archived || requireIdle && (session.time.busy ?? 0) > (session.time.idle ?? 0)) return;
      const policy = await policyFor(sessionID);
      const provider = session.model?.providerID ?? resume.pause?.provider;
      const model = session.model?.id ?? resume.pause?.model;
      if (!policy || !provider || !model || !providerIds.some(id => id === provider)) return;
      const usage = await readUsage(provider, model, true);
      return { usage, policy, model, provider, account: usage.accountTag };
    }

    function watch(sessionID: string, resume: Resume) {
      const notify = (text: string) => {
        void ctx.session.synthetic({ sessionID, text, description: text, resume: false }).catch(() => {});
        const ownerID = resumes.get(sessionID)?.ownerID;
        if (ownerID && ownerID !== sessionID) {
          const message = `Sous-session ${sessionID} · ${text}`;
          void ctx.session.synthetic({ sessionID: ownerID, text: message, description: message, resume: false }).catch(() => {});
        }
      };
      notify(resume.status({ locale: localDateLocale }));
      resume.watch(schedule, () => readForResume(sessionID, resume, true), async () => {
        const marker = resume.admissionKey;
        try {
          const input = await ctx.session.prompt({ sessionID, text: resumeText, metadata: { [resumeMetadata]: marker }, delivery: "queue" });
          acceptPrompt(sessionID, input.payload.metadata);
          return "sent";
        } catch {
          return "defer";
        }
      }, notify);
    }

    await ctx.session.hook("prompt", async event => {
      const { sessionID } = event;
      const marker = event.metadata?.[resumeMetadata];
      const isAutomatic = typeof marker === "string";
      const resume = resumes.get(sessionID)?.resume;
      if (isAutomatic && (!resume?.sending || !resume.pause || resume.manualChecks || marker !== resume.admissionKey)) {
        throw new Error(unconfirmed);
      }
      if (!resume) return;
      const key = resume.admissionKey;
      if (resume.pause) {
        const pause = resume.pause;
        resume.manualChecks++;
        try {
          const check = await readForResume(sessionID, resume);
          const verdict = check ? resume.manualVerdict(check) : { stop: unconfirmed };
          if (isAutomatic && (verdict.stop || verdict.warning || !resume.sending || resume.pause !== pause || resume.manualChecks > 1 ||
              check?.account !== pause.account || check?.model !== pause.model || check?.provider !== pause.provider)) {
            throw new Error(unconfirmed);
          }
          if (verdict.stop) throw new Error(verdict.stop);
        } finally {
          resume.manualChecks--;
        }
      }
      event.metadata = { ...event.metadata, [admissionMetadata]: key };
    });

    await ctx.session.hook("experimental.idle", async ({ sessionID, background }) => {
      const state = resumes.get(sessionID);
      if (!state || state.resume.phase !== "running" || state.resume.pause) return;
      const { resume, warning: candidate } = state;
      if (candidate) {
        const admission = resume.admissionKey;
        const last = (await ctx.session.context({ sessionID })).findLast(message => message.type === "assistant");
        if (resume.admissionKey !== admission || resume.pause) return;
        const text = last?.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n");
        state.warning = undefined;
        if (text && hasWorkLeft(text) && resume.hold(candidate.check, candidate.verdict)) {
          watch(sessionID, resume);
          return;
        }
      }
      if (!background.some(work => work.sessionID === sessionID)) resume.finish();
    });

    void (async () => {
      for await (const event of ctx.event.subscribe({ signal: controller.signal, types: [
        "session.execution.interrupted", "session.execution.failed", "session.archived", "session.deleted",
        "session.model.selected", "session.agent.selected", "session.moved", "session.inbox.enqueued",
      ] })) {
        const { sessionID } = event.data;
        if (event.type === "session.inbox.enqueued") {
          if (event.data.item.type === "user") acceptPrompt(sessionID, event.data.item.payload.metadata);
          continue;
        }
        if (event.type === "session.deleted") launchedBy.delete(sessionID);
        if (event.type === "session.execution.failed" && resumes.get(sessionID)?.resume.pause) continue;
        const disable = event.type === "session.archived" || event.type === "session.deleted" || event.type === "session.moved";
        resetResume(sessionID, disable, disable || event.type === "session.execution.interrupted");
      }
    })().catch(() => {
      for (const sessionID of resumes.keys()) resetResume(sessionID, true);
    });

    for (const providerID of providerIds) {
      const scope = { providerID };
      await ctx.session.hook("title", async event => {
        if (await policyFor(event.sessionID)) event.result = "Session protégée";
      }, scope);
      await ctx.session.hook("context", async event => {
        const metadata = event.messages.findLast(message => message.role === "user")?.metadata;
        const policy = await policyFor(event.sessionID);
        const state = policy ? await resumeFor(event.sessionID, policy) : resumes.get(event.sessionID);
        if (state && metadata?.[admissionMetadata] === state.resume.admissionKey) {
          acceptPrompt(event.sessionID, metadata);
        }
        const marker = metadata?.[resumeMetadata];
        if (typeof marker === "string" && state?.automaticMessage !== marker) {
          throw new Error("Jauge : cette relance a été remplacée ou annulée.");
        }
        if (!policy) return;
        if (state?.resume.phase === "armed") state.resume.admit(state.resume.admissionKey);
        const { stop, warning } = await check(event.model, policy, event.sessionID, true);
        if (stop) throw new Error(stop);
        if (warning) {
          const text = `${warning} ${signOff}${state?.warning ? ` ${resumeSignOff}` : ""}`;
          event.system.push({ type: "text", text });
          for (const tool of Object.keys(event.tools)) delete event.tools[tool];
          if (providerID === "claude-agent") {
            const loaded = event.options.claudeCodeInstructions;
            event.options.claudeCodeInstructions = [loaded, text].filter(Boolean).join("\n\n");
          }
        }
      }, scope);
      for (const name of ["compaction", "generate"] as const) {
        await ctx.session.hook(name, async event => {
          const policy = await policyFor(event.sessionID);
          const stop = policy && (await check(event.model, policy, name === "compaction" ? event.sessionID : undefined)).stop;
          if (stop) throw new Error(stop);
        }, scope);
      }
    }

    await ctx.tool.hook("execute.before", async event => {
      if (!meteredTools.has(event.tool)) return;
      const policy = await policyFor(event.sessionID);
      if (!policy) return;
      const { model } = await ctx.session.get({ sessionID: event.sessionID });
      if (!model || !providerIds.some(id => id === model.providerID)) return;
      const { stop } = await check(model, policy, event.sessionID);
      if (stop) throw new Error(stop);
    });
    await ctx.tool.hook("execute.after", async event => {
      if (event.tool !== "opencode_session_create" || event.status !== "completed") return;
      const { sessionID } = (event.result.output ?? {}) as { sessionID?: string };
      const policy = await policyFor(event.sessionID);
      if (sessionID && policy) {
        launchedBy.set(sessionID, event.sessionID);
        await ctx.storage.set(`session:${sessionID}`, { policy: { ...policy } });
      }
    });
    return () => {
      controller.abort();
      for (const sessionID of resumes.keys()) resetResume(sessionID, true);
    };
  },
});

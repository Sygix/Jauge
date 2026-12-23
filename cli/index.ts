import { Plugin } from "@opencode/plugin";
import { homedir } from "node:os";
import { withDots } from "./display.ts";
import { claudeUsage, codexUsage, GuardError, readCodex, unavailable, usageStatus } from "./limits.ts";
import { agentPolicy, agentTool, commandPolicy } from "./policy.ts";
import type { Policy, Saved, Update } from "./policy.ts";
import { assess, signOff } from "./usage.ts";
import type { Usage, Verdict } from "./usage.ts";

export default Plugin.define({
  id: "sygix.jauge",
  async setup(ctx) {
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
    async function apply(sessionID: string, current: Policy | null, update: Update): Promise<string> {
      const { policy, last, text, isStatus } = update;
      if (policy !== current) {
        await ctx.storage.set(`session:${await ownerOf(sessionID)}`, { policy: policy && { ...policy }, ...(last ? { last: { ...last } } : {}) });
      }
      if (!policy) return text;
      const { model } = await ctx.session.get({ sessionID });
      if (isStatus && model && providerIds.some(id => id === model.providerID)) {
        return withDots(await usageStatus(() => readUsage(model.providerID, model.id), policy));
      }
      if (model?.providerID !== "openai") return text;
      const key = await openAiSetupKey().catch(() => undefined);
      return key && await ctx.storage.get(key) ? text
        : `${text}\nLes appels OpenAI sont bloqués en attendant \`/jauge setup\`.`;
    }

    await ctx.command.transform(editor => editor.add({
      name: "jauge",
      description: "Utilisation et seuils d'arrêt : 5h 90 semaine 80, status, on, off ou setup",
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
          text = await apply(sessionID, saved.policy, commandPolicy(args, saved));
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
        return { content: await apply(sessionID, saved.policy, agentPolicy(input, saved)) };
      },
    }));
    const providerIds = ["claude-agent", "openai"] as const;
    const meteredTools = new Set(["generate_image", "generate_video", "classify", "websearch"]);
    const readUsage = async (providerId: string, modelId: string): Promise<Usage> => {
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
        return usage;
      }

      const { data: provider } = await ctx.provider.get({ providerID: providerId });
      const { data: models } = await ctx.model.list();
      const model = models.find(item => item.providerID === providerId && item.id === modelId);
      const settings: Record<string, unknown> = { ...provider.settings, ...model?.settings };
      if (settings.apiKey || settings.authToken || settings.baseURL || Array.isArray(settings.configDir)) {
        throw new GuardError("Utilise un seul abonnement Claude, sans rotation ni passerelle.");
      }
      const configDir = typeof settings.configDir === "string" ? settings.configDir.replace(/^~(?=\/|$)/, homedir()) : undefined;
      return claudeUsage(configDir);
    };

    const inFlight = new Map<string, Promise<Usage>>();
    async function check({ providerID, id }: { providerID: string; id: string }, policy: Policy): Promise<Verdict> {
      const key = `${providerID}/${id}`;
      let reading = inFlight.get(key);
      if (!reading) {
        reading = readUsage(providerID, id).finally(() => inFlight.delete(key));
        inFlight.set(key, reading);
      }
      try {
        return assess(await reading, policy, id);
      } catch (error) {
        return { stop: error instanceof GuardError ? `Jauge : ${error.message}` : unavailable(error, policy) };
      }
    }

    for (const providerID of providerIds) {
      const scope = { providerID };
      await ctx.session.hook("title", async event => {
        if (await policyFor(event.sessionID)) event.result = "Session protégée";
      }, scope);
      await ctx.session.hook("context", async event => {
        const policy = await policyFor(event.sessionID);
        if (!policy) return;
        const { stop, warning } = await check(event.model, policy);
        if (stop) throw new Error(stop);
        if (warning) {
          const text = `${warning} ${signOff}`;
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
          const stop = policy && (await check(event.model, policy)).stop;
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
      const { stop } = await check(model, policy);
      if (stop) throw new Error(stop);
    });
    await ctx.tool.hook("execute.after", async event => {
      if (event.tool !== "opencode_session_create" || event.status !== "completed") return;
      const { sessionID } = (event.result.output ?? {}) as { sessionID?: string };
      const policy = await policyFor(event.sessionID);
      if (sessionID && policy) await ctx.storage.set(`session:${sessionID}`, { policy: { ...policy } });
    });
  },
});

import { Plugin } from "@opencode/plugin";
import { homedir } from "node:os";
import { assess, claudeUsage, codexUsage, GuardError, unavailable } from "./limits.mjs";
import { commandPolicy } from "./policy.mjs";

export default Plugin.define({
  id: "local.usage-guard",
  async setup(ctx) {
    async function openAiSetupKey() {
      const connection = await ctx.integration.connection.active("openai");
      if (connection?.method !== "oauth" || !connection.id) {
        throw new GuardError("La connexion OpenAI n'est pas un abonnement ChatGPT.");
      }
      return `quota-login:${connection.id}`;
    }
    async function policyFor(sessionID) {
      const saved = await ctx.storage.get(`session:${sessionID}`);
      if (saved) return saved.policy;
      const session = await ctx.session.get({ sessionID });
      return session.parentID ? policyFor(session.parentID) : null;
    }

    await ctx.command.transform(editor => editor.add({
      name: "jauge",
      description: "Seuils d'usage locaux : 80 [40], status, off ou setup",
      execute: async ({ sessionID, prompt }) => {
        const args = prompt.text.trim();
        let text;
        if (args === "setup") {
          text = "Pour OpenAI, connecte le compte de lecture dans un autre terminal avec `usage-guard codex-login`, puis tape `/jauge setup confirm` si c'est le même compte et le même espace que dans OpenCode.";
        } else if (args === "setup confirm") {
          try {
            const key = await openAiSetupKey();
            const usage = await codexUsage();
            if (!Number.isFinite(usage.fiveHour) && !Number.isFinite(usage.week)) {
              throw new Error("Aucun compteur.");
            }
            await ctx.storage.set(key, usage.accountTag);
            text = `Lecture OpenAI associée : 5 h ${usage.fiveHour ?? "—"} %, semaine ${usage.week ?? "—"} %. Active les seuils avec /jauge 80 40.`;
          } catch (error) {
            text = error instanceof GuardError ? error.message
              : "Connexion de lecture OpenAI indisponible. Relance `usage-guard codex-login`, puis réessaie.";
          }
        } else {
          const current = await policyFor(sessionID);
          const update = commandPolicy(args, current);
          if (update.policy !== current) await ctx.storage.set(`session:${sessionID}`, { policy: update.policy });
          text = update.text;
          if (update.policy) {
            const session = await ctx.session.get({ sessionID });
            if (session.model?.providerID === "openai") {
              const key = await openAiSetupKey().catch(() => undefined);
              if (!key || !(await ctx.storage.get(key))) {
                text += " Les appels OpenAI sont bloqués en attendant `/jauge setup`.";
              }
            }
          }
        }
        await ctx.session.synthetic({ sessionID, text, description: text, resume: false });
      },
    }));
    const providerIds = ["claude-agent", "openai"];
    const readUsage = async (providerId, modelId) => {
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

      const provider = await ctx.provider.get({ providerID: providerId });
      const models = await ctx.model.list();
      const model = models.find(item => item.providerID === providerId && item.id === modelId);
      const settings = { ...provider?.settings, ...model?.settings };
      if (settings.apiKey || settings.authToken || settings.baseURL || Array.isArray(settings.configDir)) {
        throw new GuardError("Utilise un seul abonnement Claude, sans rotation ni passerelle.");
      }
      const configDir = settings.configDir?.replace(/^~(?=\/|$)/, homedir());
      return claudeUsage(configDir);
    };

    const inFlight = new Map();
    async function check(event, policy) {
      const { providerID, id } = event.model;
      const key = `${providerID}/${id}`;
      if (!inFlight.has(key)) {
        inFlight.set(key, readUsage(providerID, id).finally(() => inFlight.delete(key)));
      }
      try {
        return assess(await inFlight.get(key), policy);
      } catch (error) {
        return { stop: error instanceof GuardError ? `Usage Guard : ${error.message}` : unavailable };
      }
    }

    for (const providerID of providerIds) {
      const scope = { providerID };
      for (const name of ["context", "compaction", "generate", "title"]) {
        await ctx.session.hook(name, async event => {
          const policy = await policyFor(event.sessionID);
          if (!policy) return;
          if (name === "title") {
            event.result = "Session protégée";
            return;
          }
          const verdict = await check(event, policy);
          if (verdict.stop) throw new Error(verdict.stop);
          if (verdict.warning && name === "context") {
            event.system.push({ type: "text", text: verdict.warning });
            for (const tool of Object.keys(event.tools)) delete event.tools[tool];
            event.options.maxTokens = Math.min(event.options.maxTokens ?? 512, 512);
          }
        }, scope);
      }
      await ctx.session.hook("retry", async event => {
        if (await policyFor(event.sessionID)) event.decision = { retry: false };
      }, scope);
    }
  },
});

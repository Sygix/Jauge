import { commandPolicy } from "../policy.mjs";

export function register(on) {
  on("session.start", async ($, e, next) => {
    await $.command.register({
      name: "jauge",
      description: "Régler ou désactiver les seuils de la session",
      argumentHint: "80 [40] | status | off",
    });
    return next(e);
  });
  on("command.run", { command: "jauge" }, async ($, e) => {
    const current = JSON.parse((await $.env.get("USAGE_GUARD_POLICY")) ?? "null");
    const { policy, text } = commandPolicy(e.args, current);
    await $.env.set("USAGE_GUARD_POLICY", JSON.stringify(policy));
    return { text };
  });
}

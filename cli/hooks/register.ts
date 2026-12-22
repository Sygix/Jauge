import type { Register } from "claude-code";
import { commandPolicy } from "../policy.ts";

export const register: Register = on => {
  on("session.start", async ($, e, next) => {
    await $.command.register({
      name: "jauge",
      description: "Régler ou désactiver les seuils de la session",
      argumentHint: "80 [40] | status | off",
    });
    return next(e);
  });
  on("command.run", { command: "jauge" }, async ($, e) => {
    const current = JSON.parse((await $.env.get("JAUGE_POLICY")) ?? "null");
    const { policy, text } = commandPolicy(e.args, current);
    await $.env.set("JAUGE_POLICY", JSON.stringify(policy));
    return { text };
  });
};

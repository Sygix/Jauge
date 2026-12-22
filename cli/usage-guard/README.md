# Jauge CLI

Garde-fou local et optionnel pour Claude Code, OpenCode V2 et le CLI Codex. Il ne modifie aucun réglage de compte, de crédits ni de facturation.

## Installation locale

Depuis `cli/usage-guard` :

```bash
npm link
claude plugin marketplace add "$PWD" --scope user
claude plugin install usage-guard@usage-guard-local --scope user
```

Pour OpenCode, ajoute le chemin absolu de `cli/usage-guard` au tableau `plugins` de ta configuration utilisateur `opencode.json(c)`. Pour utiliser le CLI Codex ou les compteurs ChatGPT dans OpenCode, installe le CLI Codex officiel sur ton `PATH`.

## Utilisation

Lance **Claude Code** avec `claude` ou **OpenCode** avec `opencode`, comme d'habitude. Dans la session, active le plugin :

```text
/jauge 80 40
/jauge status
/jauge off
```

`80 40` signifie 80 % **consommés** sur 5 h ou 40 % sur la semaine, selon le premier seuil atteint. `/jauge 80` fixe le seuil 5 h ; si un compteur hebdomadaire est publié, il reste surveillé avec un seuil de 95 %. L’avertissement démarre cinq points avant le seuil et demande un bref état des lieux.

Une nouvelle session Claude Code ou OpenCode démarre sans seuil actif. En reprenant une session Claude Code, retape la commande d'activation. OpenCode conserve les seuils réglés dans une session. Les seuils de la session et la connexion de lecture OpenAI sont distincts.

Dans une fenêtre déjà ouverte, utilise `/reload` sur OpenCode ou `/reload-plugins` sur Claude Code si la commande n'apparaît pas encore.

## OpenCode avec « Sign in with ChatGPT »

Garde la connexion actuelle d’OpenCode pour le modèle. Elle ne donne pas au plugin un accès documenté aux pourcentages du forfait. Une fois, dans OpenCode, tape `/jauge setup`. Le plugin te donne la commande à lancer dans un autre terminal :

```bash
usage-guard codex-login
```

Connecte le **même compte ChatGPT et le même espace de travail** que dans OpenCode. De retour dans OpenCode, tape `/jauge setup confirm`. La confirmation affiche les pourcentages lus et enregistre l'association avec la connexion OpenAI active. Le plugin reçoit seulement les compteurs d'utilisation et une empreinte de l'identité Codex ; il ne stocke ni ne demande de jeton. L'espace de travail doit être vérifié par toi. Un changement de connexion OpenCode ou de compte Codex invalide l'association. Tu peux ensuite utiliser `/jauge 80 40`.

Avec **Claude Agent** dans OpenCode, utilise ton abonnement Claude local : pas de setup OpenAI, pas de passerelle ni de rotation de comptes.

## CLI Codex natif

```bash
usage-guard codex-login       # seulement si ton CLI Codex n’est pas déjà connecté
usage-guard codex --five-hour 80 --week 40
```

Dans le CLI Codex, ouvre `/hooks` pour examiner et approuver les hooks du lanceur avant le premier prompt. Le CLI natif ne fournit pas de commande slash personnalisée équivalente : les seuils sont choisis au lancement. Le hook bloque les nouveaux prompts et les outils pris en charge à partir du seuil rouge. Dans un tour déjà lancé, il demande un arrêt, mais le hook préalable aux appels modèle de Codex est seulement informatif : une continuation peut encore consommer du quota.

## Rafraîchissement et limites

- **Claude Code** : `/usage` structuré, avant un prompt, après un lot d’outils et avant une compaction. La lecture ne lance pas de tour modèle. Le plugin nécessite un dossier de confiance et que ton organisation autorise les hooks/plugins locaux.
- **OpenCode** : lecture avant chaque étape modèle couverte, sans report d’un ancien chiffre. Sur OpenAI, le plugin passe par le RPC `account/rateLimits/read` du serveur local Codex ; sur Claude Agent, il passe par `/usage`. Deux contrôles simultanés du même modèle partagent la lecture en cours.
- **Codex** : même RPC, via le login Codex natif, aux points de contrôle de ses hooks. La lecture est indépendante de la connexion OpenCode.

Un compteur demandé absent ou une lecture en erreur entraîne un blocage aux points où le client le permet. Pour vérifier ce que voient les lecteurs, utilise `usage-guard usage claude` ou `usage-guard usage codex`.

Ce garde-fou ne réserve pas de quota. Un appel déjà parti, un compteur retardé, un mode qui puise directement dans les crédits (par exemple `/fast` chez Claude) ou une autre session active peuvent faire dépasser la marge. Il ne couvre ni les tâches hébergées, ni `claude.ai` ou `chatgpt.com`.

Sources : [hooks Claude Code](https://code.claude.com/docs/en/hooks), [commandes de mods Claude](https://code.claude.com/docs/en/plugins/mods/api#add-a-command), [plugins OpenCode](https://opencode.ai/docs/build/plugins/server), [limites de Sign in with ChatGPT](https://github.com/openai/codex/issues/54219), [Codex App Server](https://developers.openai.com/codex/app-server/#6-rate-limits-chatgpt), [hooks Codex](https://developers.openai.com/codex/hooks).

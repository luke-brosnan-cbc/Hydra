import { loadConfig, findBoundProfile } from './profiles.js';
import { pickAccount } from './usage.js';

// Which route (if any) a prompt matches. First match wins.
export function matchRoute(prompt, cfg = loadConfig()) {
  if (!prompt) return null;
  return (
    cfg.routes.find((r) => {
      try {
        return new RegExp(r.match, 'i').test(prompt);
      } catch {
        return false; // a bad regex in config must not break launching
      }
    }) || null
  );
}

// Full launch target: explicit overrides > route > project binding > config defaults.
// Returns { agent, account, model, effort, route }.
export function resolveTarget({ prompt = '', cwd = process.cwd(), override = {}, cfg = loadConfig(), pick = pickAccount } = {}) {
  const route = matchRoute(prompt, cfg);
  const agent = override.agent || route?.agent || cfg.defaults.agent;
  // A route's model and effort only apply to the agent the route names.
  const fromRoute = route && route.agent === agent ? route : {};
  const bound = findBoundProfile(cfg, agent, cwd);
  let account = override.account || bound || cfg.defaults.account;
  if (account === 'auto') account = pick(agent, { cfg });
  return {
    agent,
    account,
    model: override.model ?? fromRoute.model ?? cfg.agents[agent].model,
    effort: override.effort ?? fromRoute.effort ?? cfg.agents[agent].effort,
    route: route?.name || null,
  };
}

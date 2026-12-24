import { AsyncLocalStorage } from 'node:async_hooks';

import { Config, validateConfig } from './config.js';
import { decide, extractPromptText } from './policy.js';

export * from './policy.js';
export { Config, validateConfig };

export const name = 'agent-router';
export const inject = ['subagents'];

/**
 * True when the delegation's provider is registered without the
 * `agentOptions` capability (out-of-process backends such as ACP advertise
 * `false`; DSH also rejects a missing flag). Routing such a delegation would
 * turn it into an UNSUPPORTED_CAPABILITY failure, so it passes through
 * instead. Unknown providers or hosts without `getProvider` are not held back.
 */
function providerRejectsAgentOptions(service, spec) {
  if (typeof service.getProvider !== 'function') return false;
  const provider = service.getProvider(spec.provider);
  return provider !== undefined && provider.capabilities?.agentOptions !== true;
}

/**
 * The options the caller asked for. DSH's subagent tool puts the default model
 * from Settings in the same fields as a route the agent chose, so only the tool
 * call shows which one it is. The shared signal ties the spec to that call: a
 * workflow, for one, starts children with explicit routes from inside its own.
 */
function requestedOptions(ctx, call, spec) {
  const { provider, model, reasoningEffort, ...rest } = spec.agentOptions ?? {};
  const args = call?.arguments;
  if (reasoningEffort || !args || call.signal !== spec.signal) return spec.agentOptions;
  if (args.provider || args.model || args.reasoning_effort) return spec.agentOptions;
  // DSH 0.2 has the service without a default route.
  const route = ctx.get('subagentModelSelection')?.defaultRoute?.();
  return route && route.provider === provider && route.model === model ? rest : spec.agentOptions;
}

export function apply(ctx, config = {}) {
  // Cordis already validated against `Config`; revalidating keeps direct
  // callers (tests, other hosts) on the same fail-loud path.
  const { rules } = validateConfig(config);
  const service = ctx.subagents;
  const startActivation = service.startActivation;
  const toolCall = new AsyncLocalStorage();
  ctx.on('tools/execute', (exec, next) => toolCall.run(exec, next));
  ctx.effect(() => {
    let active = true;
    const wrapped = async (spec) => {
      // Another wrapper may still hold (or later restore) this function after
      // disposal; a disposed router must then route nothing.
      if (!active || providerRejectsAgentOptions(service, spec)) return startActivation.call(service, spec);
      const decision = decide(rules, {
        label: spec.label,
        promptText: extractPromptText(spec.prompt),
        requested: requestedOptions(ctx, toolCall.getStore(), spec),
      });
      if (decision.action === 'passthrough') return startActivation.call(service, spec);
      return startActivation.call(service, { ...spec, agentOptions: decision.agentOptions });
    };
    service.startActivation = wrapped;
    return () => {
      active = false;
      // Only unwind our own layer. If another plugin wrapped on top of us,
      // restoring the original here would silently drop its wrapper.
      if (service.startActivation === wrapped) service.startActivation = startActivation;
    };
  }, 'dsh-agent-router');
}

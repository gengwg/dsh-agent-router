import assert from 'node:assert/strict';
import test from 'node:test';

import { apply } from '../src/index.js';

// DSH 0.2.2 activation spec: task options sit directly on the spec.
interface ActivationSpec {
  label: string;
  prompt: unknown;
  agentOptions?: Record<string, unknown>;
  [key: string]: unknown;
}

type ToolCall = { arguments: Record<string, unknown>; signal: AbortSignal };

function createContext(services: Record<string, unknown> = {}) {
  const calls: ActivationSpec[] = [];
  const original = async (spec: ActivationSpec) => {
    calls.push(spec);
    return 'activation-result';
  };
  let disposeEffect: (() => void) | undefined;
  let aroundTool = (_call: ToolCall, next: () => Promise<unknown>) => next();
  const ctx = {
    subagents: { startActivation: original },
    get: (name: string) => services[name],
    on(event: string, listener: typeof aroundTool) {
      assert.equal(event, 'tools/execute');
      aroundTool = listener;
    },
    effect(execute: () => () => void) {
      disposeEffect = execute();
      return disposeEffect;
    },
  };
  // As DSH's subagent tool does: start the child with the tool call's own signal.
  const delegate = (args: Record<string, unknown>, agentOptions: Record<string, unknown>) => {
    const { signal } = new AbortController();
    return aroundTool({ arguments: args, signal }, async () => {
      await new Promise(setImmediate);
      return ctx.subagents.startActivation({ label: 'x', prompt: 'investigate', agentOptions, signal });
    });
  };
  return { ctx, calls, original, delegate, dispose: () => disposeEffect?.() };
}

const rules = [
  {
    name: 'research',
    keywords: ['investigate'],
    route: { provider: 'anthropic', model: 'claude-sonnet-4', reasoningEffort: 'high' },
  },
];

test('rejects a malformed rule before wrapping activation', () => {
  const { ctx, original } = createContext();
  assert.throws(
    () => apply(ctx, { rules: [{ match: 'smoke', provider: 'p', model: 'm' }] }),
    /rules\.0\.match/,
  );
  assert.equal(ctx.subagents.startActivation, original);
});

test('passes an unmatched delegation through unchanged', async () => {
  const { ctx, calls } = createContext();
  apply(ctx, { rules });
  const spec: ActivationSpec = {
    label: 'implement',
    prompt: [{ type: 'text', text: 'Fix the failing test' }],
  };

  await ctx.subagents.startActivation(spec);
  assert.equal(calls[0], spec);
});

test('restores the original activation on disposal', () => {
  const { ctx, original, dispose } = createContext();
  apply(ctx, { rules });
  assert.notEqual(ctx.subagents.startActivation, original);

  dispose();
  assert.equal(ctx.subagents.startActivation, original);
});

test('disposal leaves a wrapper that someone else installed on top of ours', () => {
  const { ctx, original, dispose } = createContext();
  apply(ctx, { rules });
  const ours = ctx.subagents.startActivation;
  const theirs = async (spec: ActivationSpec) => ours(spec);
  ctx.subagents.startActivation = theirs;

  dispose();
  assert.equal(ctx.subagents.startActivation, theirs);
  assert.notEqual(ctx.subagents.startActivation, original);
});

test('wraps and restores a prototype method like the real SubagentRuntime', async () => {
  const calls: ActivationSpec[] = [];
  class Runtime {
    async startActivation(spec: ActivationSpec) {
      calls.push(spec);
      return 'activation-result';
    }
  }
  const service = new Runtime();
  const protoMethod = Runtime.prototype.startActivation;
  let disposeEffect: (() => void) | undefined;
  const ctx = {
    subagents: service,
    get() {},
    on() {},
    effect(execute: () => () => void) {
      disposeEffect = execute();
      return disposeEffect;
    },
  };
  apply(ctx, { rules });
  await service.startActivation({
    label: 'x',
    prompt: 'please investigate',
  });
  assert.equal(calls[0].agentOptions?.model, 'claude-sonnet-4');

  disposeEffect?.();
  assert.equal(service.startActivation, protoMethod);
});

test('passes through when the provider rejects agentOptions', async () => {
  const { ctx, calls } = createContext();
  const providers: Record<string, { capabilities: { agentOptions: boolean } }> = {
    acp: { capabilities: { agentOptions: false } },
    spawn: { capabilities: { agentOptions: true } },
  };
  (ctx.subagents as Record<string, unknown>).getProvider = (name: string) => providers[name];
  apply(ctx, { rules });
  const prompt = [{ type: 'text', text: 'Investigate this' }];

  const external: ActivationSpec = { label: 'a', provider: 'acp', prompt };
  await ctx.subagents.startActivation(external);
  assert.equal(calls[0], external);

  await ctx.subagents.startActivation({ label: 'b', provider: 'spawn', prompt });
  assert.equal(calls[1].agentOptions?.model, 'claude-sonnet-4');

  await ctx.subagents.startActivation({ label: 'c', provider: 'unknown', prompt });
  assert.equal(calls[2].agentOptions?.model, 'claude-sonnet-4');
});

test('routes a matched delegation through the original activation', async () => {
  const { ctx, calls } = createContext();
  apply(ctx, { rules });
  const spec: ActivationSpec = {
    label: 'library-check',
    provider: 'dsh',
    prompt: [{ type: 'text', text: 'Investigate current API behavior' }],
    agentOptions: { maxTokens: 2048 },
  };
  const originalSpec = structuredClone(spec);

  assert.equal(await ctx.subagents.startActivation(spec), 'activation-result');
  assert.deepEqual(spec, originalSpec);
  assert.equal(calls.length, 1);
  assert.notEqual(calls[0], spec);
  assert.deepEqual(calls[0].agentOptions, {
    maxTokens: 2048,
    provider: 'anthropic',
    model: 'claude-sonnet-4',
    reasoningEffort: 'high',
  });
});

test('a keyword only in the prompt routes', async () => {
  const { ctx, calls } = createContext();
  apply(ctx, { rules });
  await ctx.subagents.startActivation({ label: 'check', prompt: [{ type: 'text', text: 'investigate this' }] });
  assert.equal(calls[0].agentOptions?.model, 'claude-sonnet-4');
  assert.equal('request' in calls[0], false);
});

test('a disposed router passes through even when another wrapper still calls it', async () => {
  const { ctx, calls, dispose } = createContext();
  apply(ctx, { rules });
  const ours = ctx.subagents.startActivation;
  const theirs = async (spec: ActivationSpec) => ours(spec);
  ctx.subagents.startActivation = theirs;
  const spec = { label: 'x', prompt: 'investigate' };

  dispose();
  await ctx.subagents.startActivation(spec);
  assert.equal(calls[0], spec);

  // The other wrapper unwinds by restoring what it saw: our disposed router.
  ctx.subagents.startActivation = ours;
  await ctx.subagents.startActivation(spec);
  assert.equal(calls[1], spec);
});

test('passes through when a known provider omits the agentOptions capability', async () => {
  const { ctx, calls } = createContext();
  (ctx.subagents as Record<string, unknown>).getProvider = (name: string) =>
    name === 'bare' ? { capabilities: {} } : undefined;
  apply(ctx, { rules });
  const spec = { label: 'a', provider: 'bare', prompt: 'investigate' };
  await ctx.subagents.startActivation(spec);
  assert.equal(calls[0], spec);
});

const settingsDefault = { provider: 'deepseek', model: 'default-model' };
const withSettingsDefault = { subagentModelSelection: { defaultRoute: () => ({ ...settingsDefault }) } };

test('routes a delegation that only carries the Settings default model', async () => {
  const { ctx, calls, delegate } = createContext(withSettingsDefault);
  apply(ctx, { rules });
  await delegate({ provider: '', model: '' }, { ...settingsDefault, reasoningEffort: undefined, maxTokens: 2048 });
  assert.deepEqual(calls[0].agentOptions, {
    maxTokens: 2048,
    provider: 'anthropic',
    model: 'claude-sonnet-4',
    reasoningEffort: 'high',
  });
});

test('keeps a route the agent named, even the Settings default one', async () => {
  const { ctx, calls, delegate } = createContext(withSettingsDefault);
  apply(ctx, { rules });
  const chosen = { ...settingsDefault, reasoningEffort: undefined };
  await Promise.all([delegate(settingsDefault, chosen), delegate({}, chosen)]);
  assert.deepEqual(calls.map((spec) => spec.agentOptions?.model), ['default-model', 'claude-sonnet-4']);
});

test('keeps a preset route that is not the Settings default', async () => {
  const { ctx, calls, delegate } = createContext(withSettingsDefault);
  apply(ctx, { rules });
  await delegate({}, { provider: 'deepseek', model: 'tool-configured' });
  await delegate({}, { ...settingsDefault, reasoningEffort: 'low' });
  assert.deepEqual(calls.map((spec) => spec.agentOptions?.model), ['tool-configured', 'default-model']);
});

test('keeps a route set by a caller other than the subagent tool', async () => {
  const { ctx, calls, delegate } = createContext(withSettingsDefault);
  apply(ctx, { rules });
  const spec = { label: 'x', prompt: 'investigate', agentOptions: settingsDefault };
  await ctx.subagents.startActivation(spec);
  assert.equal(calls[0], spec);
  // A workflow runs inside its own tool call but starts children with another signal.
  ctx.subagents.startActivation = ((start) => (inner: ActivationSpec) =>
    start({ ...inner, signal: new AbortController().signal }))(ctx.subagents.startActivation);
  await delegate({ script: '...' }, settingsDefault);
  assert.equal(calls[1].agentOptions?.model, 'default-model');
});

test('works on a DSH whose model selection has no default', async () => {
  const { ctx, calls, delegate } = createContext({ subagentModelSelection: {} });
  apply(ctx, { rules });
  await delegate({}, settingsDefault);
  assert.equal(calls[0].agentOptions?.model, 'default-model');
});

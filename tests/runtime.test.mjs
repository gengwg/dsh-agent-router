import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import test from 'node:test'

const rules = [{ keywords: ['review'], route: { provider: 'test-provider', model: 'test-model' } }]

test('the package entry loads and routes in the JavaScript runtime', async () => {
  const { apply } = await import('dsh-agent-router')
  let restore
  const original = async spec => spec
  const ctx = {
    subagents: { startActivation: original },
    get() {},
    on() {},
    effect(disposer) {
      restore = disposer()
      return () => { restore = undefined }
    },
  }

  apply(ctx, { rules })
  const spec = { label: 'review', prompt: 'inspect this' }
  const routed = await ctx.subagents.startActivation(spec)

  assert.equal(routed.agentOptions.provider, 'test-provider')
  assert.equal(routed.agentOptions.model, 'test-model')
  assert.deepEqual(spec, { label: 'review', prompt: 'inspect this' })
  assert.equal(typeof restore, 'function')
  restore()
  assert.equal(ctx.subagents.startActivation, original)
})

// The real-loader tests need an installed DSH. Set DSH_NODE_MODULES to its
// node_modules directory; otherwise a global @deepseek-ai/dsh install is looked
// up (local resolution, `npm root -g`, then two conventional prefixes) and the
// tests are skipped when none is found (CI without DSH).
function findDshNodeModules() {
  if (process.env.DSH_NODE_MODULES) return process.env.DSH_NODE_MODULES
  const candidates = []
  try {
    const require = createRequire(import.meta.url)
    candidates.push(join(dirname(require.resolve('@deepseek-ai/dsh/package.json')), 'node_modules'))
  } catch {}
  try {
    const globalRoot = execFileSync('npm', ['root', '-g'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    candidates.push(join(globalRoot, '@deepseek-ai/dsh/node_modules'))
  } catch {}
  const home = process.env.HOME ?? ''
  candidates.push(
    join(home, '.local/lib/node_modules/@deepseek-ai/dsh/node_modules'),
    '/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules',
  )
  return candidates.find(existsSync)
}

const dshRoot = findDshNodeModules()
const skip = dshRoot ? false : 'DSH not installed (set DSH_NODE_MODULES)'

function satisfiesDshEngine(version, range) {
  const require = createRequire(import.meta.url)
  const { satisfies } = require(join(dshRoot, 'semver'))
  return satisfies(version, range, { includePrerelease: true })
}

test('the installed DSH version satisfies the package engine range', { skip }, () => {
  const require = createRequire(import.meta.url)
  const { version } = require(join(dshRoot, '..', 'package.json'))
  const { engines } = require('../package.json')
  assert.equal(satisfiesDshEngine(version, engines.dsh), true, `${version} does not satisfy ${engines.dsh}`)
})

test('the package engine range matches DSH prerelease boundaries', { skip }, () => {
  const require = createRequire(import.meta.url)
  const { engines } = require('../package.json')
  const cases = [
    ['0.2.2-rc.5', true],
    ['0.2.2', true],
    ['0.3.0-alpha.1', false],
    ['0.3.0-rc.0', false],
    ['0.3.0-rc.1', true],
    ['0.3.0', true],
    ['0.3.1-rc.1', true],
    ['0.3.1', true],
    ['0.4.0-alpha.0', false],
    ['0.4.0-rc.0', false],
    ['0.4.0-rc.1', true],
    ['0.4.0', true],
    ['0.4.1', true],
    ['0.5.0-alpha.0', false],
    ['0.5.0', false],
  ]
  for (const [version, expected] of cases) {
    assert.equal(satisfiesDshEngine(version, engines.dsh), expected, `${version} does not satisfy ${engines.dsh}`)
  }
})

async function realLoader() {
  const { Context } = await import(`${dshRoot}/@deepseek-ai/cordis/lib/index.js`)
  const { Loader } = await import(`${dshRoot}/@deepseek-ai/cordis-plugin-loader/lib/index.js`)
  const ctx = new Context()
  const loaderFiber = ctx.plugin(Loader, { baseUrl: new URL('../', import.meta.url).href })
  await loaderFiber.await()
  return { ctx, loaderFiber }
}

test('the DSH loader waits for subagents before activating the plugin', { skip }, async () => {
  const { ctx, loaderFiber } = await realLoader()

  await ctx.loader.create({ id: 'agent-router', name: 'dsh-agent-router', config: { rules } })

  const original = async spec => spec
  const subagents = { startActivation: original }
  assert.equal(subagents.startActivation, original)

  ctx.provide('subagents', subagents)
  const entry = ctx.loader.resolve('agent-router')
  await entry.fiber.await()

  const routed = await subagents.startActivation({ label: 'review', prompt: 'inspect this' })
  assert.equal(routed.agentOptions.provider, 'test-provider')
  assert.equal(routed.agentOptions.model, 'test-model')

  await entry.fiber.dispose()
  assert.equal(subagents.startActivation, original)
  await loaderFiber.dispose()
})

test('the DSH loader rejects a malformed rule instead of wrapping activation', { skip }, async () => {
  const { ctx, loaderFiber } = await realLoader()
  const original = async spec => spec
  const subagents = { startActivation: original }
  ctx.provide('subagents', subagents)

  await ctx.loader.create({
    id: 'agent-router',
    name: 'dsh-agent-router',
    config: { rules: [{ match: 'smoke', provider: 'p', model: 'm' }] },
  })
  const entry = ctx.loader.resolve('agent-router')
  await assert.rejects(entry.fiber.await(), /rules\.0\.match/)
  assert.equal(subagents.startActivation, original)

  await loaderFiber.dispose()
})

// DSH fills in the Settings default subagent model in the same fields as a route
// the agent chose. Runs the real tool pipeline and subagent tool.
test('the DSH Settings default model gives way to a rule, a route the agent names does not', { skip }, async (t) => {
  const load = name => import(`${dshRoot}/@deepseek-ai/${name}`)
  const { SubagentModelSelectionConfig } = await load('dsh-tool-subagent/lib/model-selection-settings.js')
  if (!SubagentModelSelectionConfig.prototype.defaultRoute) return t.skip('this DSH has no default subagent model')
  const { ctx, loaderFiber } = await realLoader()
  const register = () => () => {}
  ctx.provide('systemPrompt', { tools: register, section: register, context: register, getSectionOrder: () => 0, getContextOrder: () => 0 })
  const spawn = { name: 'spawn', continuable: true, capabilities: { agentOptions: true } }
  const started = []
  ctx.provide('subagents', {
    getProvider: () => spawn,
    resolveMaxDepth: () => undefined,
    startActivation: async (spec) => { started.push(spec.agentOptions?.model); return { name: 'agent-1' } },
  })
  const [fallback, other] = ['default-model', 'other-model'].map(model => ({ provider: 'p', model }))
  await ctx.plugin((await load('dsh-tools/lib/index.js')).default, {}).await()
  await ctx.plugin(await load('dsh-tool-registry-native/lib/index.js'), {}).await()
  await ctx.plugin(SubagentModelSelectionConfig, { enabled: true, allowedModels: [fallback, other], defaultModel: fallback }).await()
  await ctx.loader.create({ id: 'agent-router', name: 'dsh-agent-router', config: { rules } })
  await ctx.loader.resolve('agent-router').fiber.await()
  await ctx.plugin(await load('dsh-tool-subagent/lib/index.js'), { provider: 'spawn', modelSelection: true }).await()

  const agent = { options: {}, model: { current: () => ({}) }, session: { append() {} } }
  for (const route of [{}, { provider: '', model: '' }, fallback, other]) {
    const args = JSON.stringify({ description: 'review', prompt: 'inspect this', ...route })
    await ctx.tools.execute({ agent, calls: [{ type: 'tool-call', id: `call-${started.length}`, name: 'subagent', arguments: args }], signal: new AbortController().signal })
  }
  assert.deepEqual(started, ['test-model', 'test-model', 'default-model', 'other-model'])

  await loaderFiber.dispose()
})

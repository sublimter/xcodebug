import assert from "node:assert/strict";
import test from "node:test";

let moduleId = 0;
const marketplace = 'plugin:xcodebug:xcodebug';

const fixture = async () => {
  // A fresh module per test keeps its watcher and command state isolated.
  const mod = await import(`../claude/hooks/register.js?command-test=${++moduleId}`);
  const state = { fallback: 0, requests: [], tasks: [], shown: [], prompts: [], tools: [
    { name: 'mcp__xcodebug__xcodebug_command', mcp: true },
  ] };
  const $ = {
    command: {
      list: async () => [{ name: "xcodebug:xcodebug", source: "plugin", plugin: "xcodebug" }],
      register: async () => { throw new Error("must not replace the existing skill"); },
    },
    session: { cwd: async () => '/work' },
    tool: { list: async () => state.tools },
    prompt: {
      submit: async input => { state.prompts.push(input); return { text: input.text }; },
    },
    clock: { every: () => ({ cancel() {} }), after: (_ms, callback) => state.tasks.push(callback) },
    ui: { log: text => state.shown.push(text) },
    mcp: { call: async (server, tool, args) => {
      state.requests.push({ server, tool, args });
      return { isError: false, content: [{ type: "text", text: '{"action":"stop","text":"capture stopped"}' }] };
    } },
  };
  const next = async () => { state.fallback++; return {}; };
  await mod.registerNativeCommand($, { surface: "terminal", isInteractive: true });
  return { mod, $, state, next, drain: async () => { for (const callback of state.tasks.splice(0)) await callback(); } };
};

test('an older Marketplace server falls through even when the manual server has the native tool', async () => {
  const { mod, $, state, next, drain } = await fixture();
  const event = { command: 'xcodebug:xcodebug', args: 'launch' };
  await mod.runNativeCommand($, event, next, marketplace);
  await drain();
  assert.equal(state.fallback, 1);
  assert.deepEqual(state.requests, []);

  state.tools.push({ name: 'mcp__plugin_xcodebug_xcodebug__xcodebug_command', mcp: true });
  await mod.runNativeCommand($, { ...event, args: 'stop' }, next, marketplace);
  await drain();
  assert.equal(state.fallback, 1);
  assert.deepEqual(state.requests, [{ server: marketplace, tool: 'xcodebug_command', args: { args: 'stop', cwd: '/work' } }]);
});

test('neither Claude entry point intercepts the composer submit key', async () => {
  const entries = [await import('../claude/hooks/register.js'), await import('../claude/hooks/register-marketplace.js')];
  for (const entry of entries) {
    const handlers = [];
    entry.register((event, matcher, handler) => {
      if (event === 'ui.key' && matcher.component === 'Prompt') handlers.push(handler);
    });
    let draft = '/xcodebug stop';
    const $ = {
      session: { info: async () => { draft = 'new draft'; return { state: { status: 'busy' } }; } },
      prompt: { read: async () => ({ text: draft }), fill: async ({ text }) => { draft = text; return { isFilled: true }; } },
    };
    for (const handler of handlers) await handler($, { action: 'chat:submit' }, () => ({}));
    assert.equal(draft, '/xcodebug stop');
    assert.equal(handlers.length, 0);
  }
});

test("multiline failure evidence is readable without starting a model turn", async () => {
  const { mod, $, state, next, drain } = await fixture();
  $.mcp.call = async () => ({ isError: true, content: [{ type: "text", text: JSON.stringify({ action: "launch",
    text: "build failed:\n\nmissing dependency\nundefined symbol" }) }] });
  await mod.runNativeCommand($, { command: "xcodebug", args: "launch" }, next, "xcodebug");
  await drain();
  assert.deepEqual(state.shown, ["build failed:", "missing dependency", "undefined symbol"]);
  assert.deepEqual(state.prompts, []);
});

test("Claude reconnect status refreshes from its snapshot and stop clears the folded display", async () => {
  const { mod, $, state, next, drain } = await fixture();
  let tick, cancelled = 0, reads = 0;
  let snapshot = { file: "/fixture/ui.json", seq: 1, live: { status: "reconnecting · waiting for App logs" } };
  $.clock.every = (_ms, callback) => { tick = callback; return { cancel() { cancelled++; } }; };
  $.fs = { read: async () => JSON.stringify(snapshot) };
  $.ui.invalidate = () => {};
  $.ui.resolve = () => ({ Box: props => props, Text: props => props.children.join("") });
  $.mcp.call = async (_server, tool) => {
    if (tool === "xcodebug_ui") {
      reads++;
      return { content: [{ type: "text", text: JSON.stringify(snapshot) }] };
    }
    snapshot = { ...snapshot, seq: snapshot.seq + 1, live: {} };
    return { content: [{ type: "text", text: JSON.stringify({ action: "stop", text: "capture stopped" }) }] };
  };
  const band = { surface: "terminal", props: { isCollapsed: true } };
  const hint = { surface: "terminal", props: { tail: "Native hint" } };
  const render = () => mod.render($, band, () => "native band");
  const tail = () => mod.renderHint($, hint, event => event.props.tail);
  mod.watch($, "xcodebug");
  await tick();
  assert.deepEqual((await render()).children, ["reconnecting · waiting for App logs"]);
  assert.equal(tail(), "Native hint · reconnecting · waiting for App logs");
  snapshot = { ...snapshot, seq: 2, live: { status: "capturing · waiting for App logs" } };
  await tick();
  assert.equal(reads, 1, "a live snapshot must reuse the existing connection's file");
  assert.equal(tail(), "Native hint · capturing · waiting for App logs");
  snapshot = { ...snapshot, seq: 3, live: { status: "capturing", rows: ["[xcodebug] App log from fixture"] } };
  await tick();
  assert.deepEqual((await render()).children, ["[xcodebug] App log from fixture"]);
  assert.equal(tail(), "Native hint", "application evidence replaces progress rather than being mistaken for a diagnostic");
  snapshot = { ...snapshot, seq: 4, live: { status: "reconnecting" } };
  await tick();
  assert.deepEqual((await render()).children, ["reconnecting"]);
  await mod.runNativeCommand($, { command: "xcodebug", args: "stop" }, next, "xcodebug");
  await drain();
  await tick();
  assert.equal(cancelled, 1);
  assert.equal(await render(), "native band");
  assert.equal(tail(), "Native hint");
  assert.deepEqual(state.shown, ["capture stopped"]);
  assert.deepEqual(state.prompts, []);
});

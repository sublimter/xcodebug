import assert from "node:assert/strict";
import test from "node:test";

let moduleId = 0;
const key = { component: "Prompt", requestId: "site:prompt", key: "return", action: "chat:submit" };

const fixture = async () => {
  // A fresh module per test keeps its watcher and command state isolated.
  const mod = await import(`../claude/hooks/register.js?busy-test=${++moduleId}`);
  const state = { draft: "/xcodebug:xcodebug stop captureId=console-one keepApp=false", status: "busy", fillAllowed: true,
    fills: 0, fallback: 0, requests: [], tasks: [], shown: [], prompts: [] };
  const $ = {
    command: {
      list: async () => [{ name: "xcodebug:xcodebug", source: "plugin", plugin: "xcodebug" }],
      register: async () => { throw new Error("must not replace the existing skill"); },
    },
    session: { cwd: async () => "/work", info: async () => state.status ? { state: { status: state.status } } : {} },
    prompt: {
      read: async () => ({ text: state.draft, cursor: state.draft.length }),
      fill: async ({ text }) => { state.fills++; if (!state.fillAllowed) return { isFilled: false }; state.draft = text; return { isFilled: true }; },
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

test("busy Enter dispatches once, clears the submitted draft and preserves scoped arguments", async () => {
  const { mod, $, state, next, drain } = await fixture();
  await mod.runBusyCommand($, key, next, "plugin:xcodebug:xcodebug");
  assert.equal(state.draft, "");
  assert.equal(state.fallback, 0);
  assert.equal(state.requests.length, 0, "work belongs to the scheduled callback, not the key hook");
  await drain();
  assert.deepEqual(state.requests, [{ server: "plugin:xcodebug:xcodebug", tool: "xcodebug_command",
    args: { args: "stop captureId=console-one keepApp=false", cwd: "/work" } }]);
  assert.deepEqual(state.shown, ["capture stopped"]);
  assert.deepEqual(state.prompts, [], "stop must not interrupt the user's current model turn with another prompt");
});

test("ordinary text, lookalike names and idle or unknown state retain the existing submit handler", async () => {
  for (const scenario of [
    { draft: "ordinary conversation", status: "busy" },
    { draft: "/xcodebug-not-this stop", status: "busy" },
    { draft: "/xcodebug stop", status: "idle" },
    { draft: "/xcodebug stop", status: undefined },
  ]) {
    const { mod, $, state, next, drain } = await fixture();
    Object.assign(state, scenario);
    await mod.runBusyCommand($, key, next, "xcodebug");
    await drain();
    assert.equal(state.fallback, 1);
    assert.equal(state.fills, 0);
    assert.equal(state.draft, scenario.draft);
    assert.deepEqual(state.requests, []);
  }
});

test("deliberate queued submission is not converted into an immediate command", async () => {
  const { mod, $, state, next, drain } = await fixture();
  await mod.runBusyCommand($, { ...key, action: "chat:queueSubmit" }, next, "xcodebug");
  await drain();
  assert.equal(state.fallback, 1);
  assert.equal(state.fills, 0);
  assert.deepEqual(state.requests, []);
});

test("a refused prompt clear does not discard input or execute it twice", async () => {
  const { mod, $, state, next, drain } = await fixture();
  state.fillAllowed = false;
  const original = state.draft;
  await mod.runBusyCommand($, key, next, "xcodebug");
  await drain();
  assert.equal(state.fallback, 1);
  assert.equal(state.draft, original);
  assert.deepEqual(state.requests, []);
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

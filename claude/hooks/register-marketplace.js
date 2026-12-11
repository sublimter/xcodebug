import { registerNativeCommand, render, renderHint, runBusyCommand, runNativeCommand, trackTool, watch } from './register.js';

const SERVER = 'plugin:xcodebug:xcodebug';
const ACTION_TOOL = 'mcp__plugin_xcodebug_xcodebug__xcodebug';

export function register(on) {
  on('session.start', async ($, e, next) => {
    watch($, SERVER);
    await registerNativeCommand($, e);
    return next(e);
  });
  on('command.run', { command: 'xcodebug' }, ($, e, next) => runNativeCommand($, e, next, SERVER));
  on('command.run', { command: 'xcodebug:xcodebug' }, ($, e, next) => runNativeCommand($, e, next, SERVER));
  on('ui.key', { component: 'Prompt' }, ($, e, next) => runBusyCommand($, e, next, SERVER));
  on('tool.call', { tool: ACTION_TOOL }, ($, e, next) => trackTool($, e, next, SERVER));
  on('ui.render', { component: 'AbovePrompt' }, ($, e, next) => render($, e, next));
  on('ui.render', { component: 'PromptHint' }, ($, e, next) => renderHint($, e, next));
}

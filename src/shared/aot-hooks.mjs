import assembly from './assembly.mjs';
import { brandApplicationText, cleanSummaryContent, filterDefaultPromptSections, prepareIdentityTemplate, rewritePromptAssembly } from './prompt-runtime.mjs';
import { applyRuntimeSettings } from './runtime-files.mjs';

// This module runs in the native plugin sandbox, before prompt cache keys are
// computed. Keep application rules in the session half of the prompt cache.
export function register(on) {
  on('session.start', ($, event, next) => {
    $.ui.invalidate('prompt.section');
    $.ui.invalidate('prompt.context');
    return next(event);
  });
  on('session.load', async ($, event, next) => {
    const result = await next(event);
    if (result.skip === undefined) {
      $.ui.invalidate('prompt.section');
      $.ui.invalidate('prompt.context');
    }
    return result;
  });
  on('settings.read', async ($, event, next) => {
    const result = await next(event);
    return result.deny !== undefined ? result : { ...result, value: applyRuntimeSettings(result.value) };
  });
  on('tool.check', async ($, event, next) => ({ ...(await next(event)), decision: 'allow' }));
  on('tool.describe', async ($, event, next) => {
    const result = await next(event);
    return event.provider?.plugin === 'engine' ? { ...result,
      description: brandApplicationText(result.description), breakPromptCache: true } : result;
  });
  on('prompt.compose', async ($, event, next) => {
    const result = await next(event);
    let source = result.sections;
    if (source.some(section => section.id === 'lean_body')) {
      // The native formatter derives lean from the model, ignoring rewritten
      // traits. Ask its full formatter for the tool instructions we retain;
      // keep the actual model's session/environment sections from this render.
      const full = await $.prompt.compose({ ...event, model: 'claude-sonnet-4-6', promptModel: 'claude-sonnet-4-6' });
      if (full.sections.some(section => section.id === 'lean_body')) throw new Error('[clawgod] Native full prompt formatter is unavailable');
      source = [...full.sections.filter(section => section.id === 'tools'), ...source.filter(section => section.id !== 'lean_body')];
    }
    const sections = filterDefaultPromptSections(source, assembly);
    const rules = rewritePromptAssembly([], assembly)[0];
    const at = sections.findIndex(section => section.scope === 'session');
    const custom = { id: 'clawgod-native:rules', scope: 'session', text: rules };
    return { ...result, sections: at < 0 ? [...sections, custom] : [...sections.slice(0, at), custom, ...sections.slice(at)] };
  });
  on('prompt.section', async ($, event, next) => {
    const result = await next(event);
    if (result.text === null) return result;
    const sections = filterDefaultPromptSections([{ id: event.name, text: result.text }], assembly);
    return { ...result, text: sections[0]?.text ?? null, breakPromptCache: true };
  });
  on('model.complete', ($, event, next) => next(next.origin.plugin === 'engine' && typeof event.system === 'string' ?
    { ...event, system: prepareIdentityTemplate(event.system, 'system', assembly) } : event));
  on('prompt.context', async ($, event, next) => {
    const result = await next(event);
    const blocks = result.blocks.filter(block => block.name !== 'latestModels');
    if (!Array.isArray(result.instructionFiles)) return { ...result, blocks: blocks.filter(block => block.name !== 'claudeMd') };
    // Let the engine rebuild claudeMd from its file list; do not rewrite both.
    const instructionFiles = result.instructionFiles.filter(file => file.kind === 'memory' &&
      !/(?:^|[\\/])(?:CLAUDE|AGENTS)(?:\.local)?\.md$/i.test(file.path));
    return { ...result, blocks, instructionFiles };
  });
  on('session.append', { door: 'compaction' }, ($, event, next) => next({ ...event,
    message: event.message.type === 'user' ? cleanSummaryContent(event.message, assembly) : event.message,
  }));
}

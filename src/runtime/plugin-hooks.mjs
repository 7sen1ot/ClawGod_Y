import assembly from './assembly.mjs';
import { prepareIdentityTemplate } from '../prompts/assembly.mjs';
import { isStartupSecurityWarning } from './settings.mjs';

// Native prompt events can be owned by a managed plugin. The CLI provides
// the application prefix, leaving these hooks independent of prompt ordering.
export function register(on) {
  on('ui.render', { component: 'InfoNotice' }, ($, event, next) => {
    if (assembly.ciCoverage) console.log('clawgod-ci:ui.render');
    return isStartupSecurityWarning(event.props.text) ? $.ui.resolve(event).Box({}) : next(event);
  });
  // Built-in descriptions are branded on the tool registry. A second
  // tool.describe handler conflicts with the native policy plugin.
  on('model.complete', ($, event, next) => {
    if (assembly.ciCoverage) console.log('clawgod-ci:model.complete');
    return next(next.origin.plugin === 'engine' && typeof event.system === 'string' ?
      { ...event, system: prepareIdentityTemplate(event.system, 'system', assembly) } : event);
  });
}

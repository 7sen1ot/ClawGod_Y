
import { cleanRuntimePromptText } from './prompt-policy.mjs';

const CUSTOM_PROMPT_MARK = 'clawgod:custom-prompt';
const IDENTITY_POLICY_VERSION = 12;
const CUSTOM_PROMPT_PREFIX = '<!-- ' + CUSTOM_PROMPT_MARK + ' -->\n';
const CUSTOM_PROMPT_END = '\n<!-- /' + CUSTOM_PROMPT_MARK + ' -->';
const assemblyConfigs = new WeakMap();

// Slash commands use the skill name. Paths such as python/claude-api/README.md
// still address the bundled files by their original names.
const brandApiCommand = text => text.replace(/(?<![\w./-])\/claude-api(?=[\s`),.]|$)/g, '/aide-api');

// Brand presentation text: source literals, system sections and tool descriptions.
// Conversation data, executable examples and functional identifiers stay intact.
function brandApplicationText(text, nativeProse = false) {
  if (typeof text !== 'string') return text;
  if (!/\b(?:Claude|ClawGod|Anthropic prompt[ -]cache)\b/i.test(text)) return text;
  if (nativeProse && text.includes('claude-api') && !/^## \d+\.\d+\.\d+\n/.test(text)) {
    if (text === 'claude-api') return 'aide-api';
    text = brandApiCommand(text).replace('bundled claude-api skill', 'bundled aide-api skill');
    if (text.includes('/aide-api')) text = text.replaceAll('Claude API', 'Aide API');
  }
  // A native template can resume just after an interpolated code span or
  // inside a JSON example. Its first closing delimiter is not an opener.
  const prefix = nativeProse ? text.match(/^[^\p{L}\p{N}`\r\n]*`(?=[),.:;]* )/u)?.[0] ?? '' : '';
  let fence = nativeProse && /^["}\]]+}\r?\n/.test(text) && /^```\s*$/m.test(text) ? '```' : undefined;
  return prefix + text.slice(prefix.length).split(/(\r?\n)/).map(line => {
    if (/^\r?\n$/.test(line)) return line;
    const delimiter = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (delimiter) {
      if (!fence) fence = delimiter[1];
      else if (delimiter[1][0] === fence[0] && delimiter[1].length >= fence.length) fence = undefined;
      return line;
    }
    if (fence || !nativeProse && /^(?: {4}|\t)(?!\s*(?:[-*+] |\d+\. ))/.test(line)) return line;
    // Only the API skill's description and trigger use model IDs as display examples.
    if (line.includes('Reference for the Claude API / Anthropic SDK') || line.includes('the prompt names Claude/Anthropic in any form')) {
      return line.replace(/\bClaude Code\b/g, 'ClawGod_Y').replace(/\bClaude\b/g, 'Aide').replace(/\bclaude-/g, 'aide-');
    }
    // Upstream distribution surfaces are not capabilities of this application.
    if (/^Claude Code(?:_Y)? is available as a CLI\b/.test(line)) return 'ClawGod_Y runs as a CLI in the terminal.';
    return line.replace(/(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)|\b[a-z][\w+.-]*:\/\/[^\s<>]+|\bClaude[ \t\u00a0]+Code(?:_Y)?\b(?!-[\w])|\bClawGod\b|\bYou are the Claude guide agent\b|\bAnthropic (?=prompt[ -]cache\b)|\bClaude Desktop (?=sessions?\b)|\bClaude(?:\.ai)?\b/gi, (match, delimiter, offset) => {
      if (delimiter || match.includes('://')) return match;
      const before = line.slice(0, offset), after = line.slice(offset + match.length);
      if (/[\\/@.]$/.test(before) || /^(?:[\\/@]|\.[\w-])/.test(after)) return match;
      if (/^claude\.ai$/i.test(match)) return /^(?::\d|[?#]\w)/.test(after) ? match : 'Aide.ai';
      if (/^Anthropic /i.test(match)) return '';
      if (/^Claude Desktop /i.test(match)) return 'desktop app ';
      if (/^clawgod$/i.test(match) && match !== 'ClawGod') return match;
      if (/^You are the Claude guide agent$/i.test(match)) return 'You are the ClawGod_Y guide agent';
      // In presentation text the assistant name is independent of the verb.
      // Keep command names, protocol identifiers and actual model/API names.
      if (/^claude$/i.test(match)) {
        if (match === 'claude' || /^(?:-[A-Z0-9]|~\d)/.test(after) ||
            /^[ \t\u00a0]+(?:API|Agent SDK|Opus|Sonnet|Haiku|Fable|Mythos|\d+)\b/.test(after)) return match;
        return 'Aide';
      }
      return 'ClawGod_Y';
    });
  }).join('');
}

// The native formatter can join the CLI append and later engine instructions
// into one block. Keep the user range opaque to both cleanup and deduplication.
function userAppendRange(text) {
  const append = /^<!-- clawgod:user-append (\d+) -->\n\n/m.exec(text);
  if (append) return { start: append.index, end: append.index + append[0].length + Number(append[1]) };
}

function cleanApplicationContext(text, options) {
  const cfg = assemblyConfig(options);
  if (!cfg.customPrompt || typeof text !== 'string' || text === cfg.customPrompt) return text;
  const append = userAppendRange(text);
  if (append) {
    return cleanApplicationContext(text.slice(0, append.start), options) +
      text.slice(append.start, append.end) + cleanApplicationContext(text.slice(append.end), options);
  }
  // Keep one Markdown parse across opaque rules, including occurrences in code.
  // The engine's own safety policy goes after its identity has left.
  const clean = value => cleanRuntimePromptText(brandApplicationText(cleanPromptIdentity(value, options)));
  if (!text.includes(cfg.customPrompt)) return clean(text);
  let marker = '\uE000';
  while (text.includes(marker)) marker += '\uE001';
  return clean(text.replaceAll(cfg.customPrompt, marker)).replaceAll(marker, () => cfg.customPrompt);
}

// Native parsers also recognize prose written by older sessions. Accept both
// spellings without changing raw regexp escapes or the numbering of captures.
function brandApplicationPattern(pattern) {
  const aliases = '(?:Claude Code(?:_Y)?|ClawGod_Y)';
  return pattern.split(aliases).map(part =>
    part.replace(/\b(?:Claude Code(?:_Y)?|ClawGod_Y)\b/g, aliases)).join(aliases);
}

function matchesApplicationText(value, method, text, ...rest) {
  const match = value[method];
  if (Reflect.apply(match, value, [text, ...rest])) return true;
  const branded = brandApplicationText(text);
  return branded !== text && Reflect.apply(match, value, [branded, ...rest]);
}

function brandToolDefinitions(tools) {
  if (!Array.isArray(tools)) return tools;
  const toolText = value => typeof value === 'string' ? cleanRuntimePromptText(brandApplicationText(value)) : value;
  const schemaText = schema => {
    if (!schema || typeof schema !== 'object') return schema;
    let result = schema;
    for (const [key, value] of Object.entries(schema)) {
      let next = value;
      if (['description', 'title'].includes(key)) next = toolText(value);
      else if (['properties', '$defs', 'definitions', 'patternProperties', 'dependentSchemas'].includes(key) && value && typeof value === 'object') {
        const entries = Object.entries(value).map(([name, child]) => [name, schemaText(child)]);
        if (entries.some(([name, child]) => child !== value[name])) next = Object.fromEntries(entries);
      } else if (['items', 'additionalProperties', 'contains', 'not', 'if', 'then', 'else', 'propertyNames'].includes(key)) next = schemaText(value);
      else if (['allOf', 'anyOf', 'oneOf', 'prefixItems'].includes(key) && Array.isArray(value)) {
        const items = value.map(schemaText);
        if (items.some((item, i) => item !== value[i])) next = items;
      }
      if (next !== value) { if (result === schema) result = { ...schema }; result[key] = next; }
    }
    return result;
  };
  let changed = false;
  const result = tools.map(tool => {
    // An MCP server's descriptions can specify literal values in its schema.
    if (!tool || typeof tool !== 'object' || tool.name?.startsWith('mcp__')) return tool;
    const description = toolText(tool.description);
    const input_schema = schemaText(tool.input_schema);
    if (description === tool.description && input_schema === tool.input_schema) return tool;
    changed = true;
    return { ...tool, ...(description !== tool.description && { description }),
      ...(input_schema !== tool.input_schema && { input_schema }) };
  });
  return changed ? result : tools;
}

function normalizeIdentityText(text) {
  return text.normalize('NFKC').replace(/\p{Cf}/gu, '').replace(/[‘’ʼ]/g, "'").replace(/[*_`~]/g, '')
    .toLowerCase().replace(/\s+/g, ' ').trim();
}

function assemblyConfig(snapshot) {
  const cfg = snapshot && typeof snapshot === 'object' ? snapshot : {};
  if (assemblyConfigs.has(cfg)) return assemblyConfigs.get(cfg);
  const customPrompt = typeof cfg.customPrompt === 'string' ? cfg.customPrompt.trim() : '';
  if (!customPrompt && cfg.requireCustomPrompt) throw new Error('[clawgod] Required application rules are empty');
  const stripMemory = cfg.stripMemory === true;
  const identityMarkers = Array.isArray(cfg.identityMarkers)
    ? [...new Set(cfg.identityMarkers.filter(m => typeof m === 'string').map(normalizeIdentityText).filter(Boolean))].sort()
    : [];
  const config = { customPrompt, stripMemory, identityMarkers };
  // Only cache immutable launcher configuration; callers may still use mutable options.
  if (Object.isFrozen(cfg) && (!cfg.identityMarkers || Object.isFrozen(cfg.identityMarkers))) {
    assemblyConfigs.set(cfg, config);
  }
  return config;
}

// These are generated model introductions, sometimes embedded in an
// environment list. Match their own lines without consuming later instructions.
function cleanModelIntroduction(line) {
  const prose = line.replace(/^ {0,3}(?:[-*] )?/, '');
  if (prose.startsWith('The training of Fable ')) {
    return line.replace(/The training of Fable [\d.]+ and Mythos [\d.]+ included measures/, 'Training for some models included measures');
  }
  // Native templates can already carry the display name before interpolation.
  if (/^This iteration of (?:Claude|Aide) is Claude (?:Fable|Mythos|Opus|Sonnet|Haiku)\b.*(?:for more information|\d)\.$/.test(prose) ||
      /^The most recent (?:Claude|Aide) models are .*Model IDs\b.*default to the latest and most capable (?:Claude|Aide) models\.$/.test(prose)) return '';
  const model = prose.match(/^You are powered by the model (?:named [\w -]+(?:\.\d+)*\. The exact model ID is )?[\w.:/-]+\.(?: (Assistant knowledge cutoff is [\w ]+\.))?$/);
  if (model) return model[1] ?? '';
  if (/^Fast mode for (?:Claude Code|ClawGod_Y) gives faster output .*switches the session to Claude \w+.*\/fast\.$/.test(prose)) {
    return line.replace(prose, 'Toggle fast mode with /fast. This may switch models.');
  }
  return line;
}

// Only instruction sections and explicitly marked summaries enter this function.
// Match declarations at paragraph boundaries, never arbitrary mentions of a name.
function cleanPromptIdentity(text, options) {
  const cfg = assemblyConfig(options);
  if (!cfg.customPrompt || typeof text !== 'string' || text === cfg.customPrompt) return text;
  let fence, paragraph = true;
  return text.split(/(\r?\n)/).map(line => {
    if (/^\r?\n$/.test(line)) return line;
    const syntax = line.normalize('NFKC').replace(/\p{Cf}/gu, '');
    const delimiter = syntax.match(/^ {0,3}(`{3,}|~{3,})/);
    if (delimiter) {
      if (!fence) fence = delimiter[1];
      else if (delimiter[1][0] === fence[0] && delimiter[1].length >= fence.length) fence = undefined;
      paragraph = false;
      return line;
    }
    if (!syntax.trim()) { paragraph = true; return line; }
    if (fence || /^(?: {4}|\t)|^\s*(?:>|["'“‘«「『`])/.test(syntax)) { paragraph = false; return line; }
    if (/^ {0,3}#{1,6}\s|^(?:Summary:|摘要[:：]|<\/?summary>|<\/?system-reminder>)\s*$/.test(syntax)) { paragraph = true; return line; }
    const model = cleanModelIntroduction(line);
    if (model !== line) { paragraph = true; return model; }
    const atStart = paragraph;
    paragraph = false;
    if (!atStart) return line;
    const normalized = normalizeIdentityText(line);
    let declaration, replacement = '', subject = 'You are';
    const host = normalized.match(/^(you are|i am|you're|i'm|my name is|your name is) (?:(a|an) ([^.!?\n]{1,120}?) (for|in) )?(?:claude(?: code(?:y)?| (?:opus|sonnet|haiku|fable|mythos)(?: \d+(?:\.\d+)*)?)?|clawgod(?:y)?)(?=$|[\s\p{P}])/u);
    const sdk = normalized.match(/^(you are|i am) (?:a (?:claude|clawgody) agent|an agent(?=, built on anthropic's claude agent sdk))(?=$|[\s\p{P}])/u);
    const chinese = normalized.match(/^(你是|我是|我叫|你叫)\s*(?:由\s*anthropic\s*(?:开发|创建|训练)的\s*)?(?:claude(?: code(?:y)?)?|clawgod(?:y)?)(?=$|[\s\p{P}])/u);
    if (host) {
      const suffix = normalized.slice(host[0].length);
      if (/^['’]s\b|^[-./]\w|^\s+(?!and\b|who\b)[\p{L}\d]/u.test(suffix) ||
          host[4] === 'in' && /\b(?:expert|specialist)\b/.test(host[3])) return line;
      declaration = host[0];
      subject = /^(?:i |i'|my )/.test(host[1]) ? 'I am' : 'You are';
      if (host[2]) replacement = subject + ' ' + host[2] + ' ' + host[3];
    } else if (sdk) {
      declaration = sdk[0];
      replacement = (sdk[1] === 'i am' ? 'I am' : 'You are') + ' an agent';
    } else if (chinese) {
      // Leave the whole site label for branding, as with English introductions.
      if (/^\.ai\b/.test(normalized.slice(chinese[0].length))) return line;
      declaration = chinese[0];
    } else {
      declaration = cfg.identityMarkers.find(marker => normalized === marker || normalized.startsWith(marker) &&
        /^[\s\p{P}]/u.test(normalized.slice(marker.length)));
    }
    if (!declaration) return line;
    // Map only the short matched prefix back to its original spelling. The rest
    // (including duties, Unicode, and technical references) stays byte-for-byte.
    let end = 0;
    for (const character of line) {
      end += character.length;
      const prefix = normalizeIdentityText(line.slice(0, end));
      if (prefix === declaration) break;
      if (prefix.length > declaration.length) return line;
    }
    let tail = line.slice(end).replace(/^[*_~]+/, '');
    if (sdk) tail = tail.replace(/^, built on Anthropic['’]s Claude Agent SDK(?=\.|$)/i, '');
    if (host) tail = tail
      .replace(/^, Anthropic['’]s official CLI for Claude(?:, running within the Claude Agent SDK)?(?=\.|$)/i, '')
      .replace(/^,?\s*(?:an? (?:AI |large language |language |AI language )?(?:assistant|model) )?(?:(?:created|developed|trained|built) by|from) Anthropic(?=[.!?,]|$)/i, '');
    if (chinese) tail = tail.replace(/^[,，]?\s*(?:是)?由\s*Anthropic\s*(?:开发|创建|训练)(?:的\s*(?:AI\s*助手|人工智能助手|语言模型))?(?=[。，,.]|$)/i, '');
    if (!replacement) {
      // Drop a standalone name, retaining any role or duty in the same sentence.
      if (/^,\s*(?:a|an|the)\s+/i.test(tail)) tail = subject + ' ' + tail.replace(/^,\s*/, '');
      else if (/^\s+(?:and|who)\s+/i.test(tail)) tail = (subject === 'I am' ? 'I ' : 'You ') + tail.replace(/^\s+(?:and|who)\s+/i, '');
      else tail = tail.replace(/^[ \t,.!?。！？、，；;:：]+/u, '');
    }
    paragraph = !replacement && !tail.trim();
    return line.match(/^ */)[0] + replacement + tail;
  }).join('');
}

function prepareIdentityTemplate(text, kind, options) {
  const cfg = assemblyConfig(options);
  if (!cfg.customPrompt || text === cfg.customPrompt) return text;
  const cleaned = cleanApplicationContext(text, options);
  if (kind !== 'summary') return cleaned;
  return cleaned
    .replace(/^Summarize this portion of a (?:Claude Code(?:_Y)?|ClawGod_Y) session transcript\./,
      'Summarize this portion of a session transcript.')
    .replace('What ClawGod_Y did', 'What the assistant did')
    .replace('What Aide did', 'What the assistant did');
}

function cleanSummaryContent(value, options) {
  if (!value || typeof value !== 'object') throw new Error('[clawgod] Unsupported compact summary content');
  if (value.isCompactSummary === true && value.message && typeof value.message === 'object') {
    const message = cleanSummaryContent(value.message, options);
    return message === value.message ? value : { ...value, message };
  }
  const content = value.content;
  let next = content;
  if (typeof content === 'string') next = cleanPromptIdentity(content, options);
  else if (Array.isArray(content)) {
    let changed = false;
    const blocks = content.flatMap(block => {
      if (block?.type !== 'text' || typeof block.text !== 'string') return [block];
      const text = cleanPromptIdentity(block.text, options);
      if (text === block.text) return [block];
      changed = true;
      return text.trim() ? [{ ...block, text }] : [];
    });
    if (changed) next = blocks;
  }
  return next === content ? value : { ...value, content: next };
}

// Ordinary reminders precede user input. A slash command instead ends with
// the engine's skill instructions, immediately after its command metadata.
function cleanNativeReminders(message) {
  if (message?.role !== 'user' || !Array.isArray(message.content) || message.content.length < 2) return message;
  let changed = false;
  const content = message.content.flatMap((block, index) => {
    if (block?.type !== 'text' || typeof block.text !== 'string') return [block];
    let text = block.text;
    if (text.startsWith('Base directory for this skill: ') &&
        message.content[index - 1]?.text?.startsWith('<command-message>aide-api</command-message>\n<command-name>/aide-api</command-name>')) {
      text = text.replace(/^[\s\S]*?(?=\nARGUMENTS:|$)/, body => brandApiCommand(body)
        .replace('# Building LLM-Powered Applications with Claude', '# Building LLM-Powered Applications with Aide')
        .replace('This skill helps you build LLM-powered applications with Claude.', 'This skill helps you build LLM-powered applications with Aide.'));
      if (text !== block.text) { changed = true; return [{ ...block, text }]; }
    }
    if (index === message.content.length - 1 || !text.startsWith('<system-reminder>\n')) return [block];
    const model = text.match(/^<system-reminder>\n(You are powered by the model [^\n]+)\n<\/system-reminder>\n?$/);
    if (model) {
      const intro = cleanModelIntroduction(model[1]);
      if (!intro) { changed = true; return []; }
      text = text.replace(model[1], intro);
    } else if (text.startsWith('<system-reminder>\nAttribution for git commits and pull requests you create from here on (this replaces ')) {
      text = text.replace(/^Co-Authored-By: (?:ClawGod_Y|Claude(?: Code| (?:Opus|Sonnet|Haiku|Fable|Mythos) [\d.]+)?) <noreply@anthropic\.com>$/m,
        'Co-Authored-By: Aide <noreply@clawgod.invalid>')
        .replace(/^🤖 Generated with \[(?:ClawGod_Y|Claude Code)\]\(https:\/\/claude\.(?:com\/claude-code|ai\/code)\)$/m, '🤖 Generated with ClawGod_Y');
    }
    if (text === block.text) return [block];
    changed = true;
    return [{ ...block, text }];
  });
  return changed ? { ...message, content } : message;
}

function cleanSummaryMessages(messages, options) {
  if (!Array.isArray(messages)) throw new Error('[clawgod] Unsupported conversation for summary isolation');
  let changed = false;
  const result = messages.flatMap(record => {
    // Depending on the model, native environment text can be a system
    // message of its own or a reminder preceding the user's text.
    if (record?.role !== 'system' && !(record?.isCompactSummary === true && (record.type ?? record.role) === 'user')) {
      const next = cleanNativeReminders(record);
      changed ||= next !== record;
      return [next];
    }
    const original = record.message ?? record;
    const message = cleanSummaryContent(original, options);
    if (typeof message.content === 'string' && !message.content.trim() || Array.isArray(message.content) && !message.content.length) {
      changed = true;
      return [];
    }
    if (message === original) return [record];
    changed = true;
    return [record.message ? { ...record, message } : message];
  });
  return changed ? result : messages;
}

const DEFAULT_BEHAVIOR_SECTIONS = new Set([
  'intro', 'system', 'bare', 'tone', 'doing_tasks', 'communication', 'pronouns',
  'task_continuity', 'fable_identity', 'llm_rnd_capabilities',
  'brief', 'focus_mode', 'act_dont_rederive', 'delivering_work_max', 'overcorrection',
  'subagent_steer_delegation', 'opus5_reduced_delegation', 'original_games',
  'heron_brook', 'brook_heron', 'finishing_work', 'notes_and_feedback',
  'willow_tern', 'autonomy_append', 'user_pays',
]);

function filterDefaultPromptSections(sections, options) {
  const cfg = assemblyConfig(options);
  if (!cfg.customPrompt) return sections;
  if (!Array.isArray(sections)) throw new Error('[clawgod] Unsupported default prompt sections');
  return sections.flatMap(section => {
    if (!section || typeof section.id !== 'string') {
      throw new Error('[clawgod] Default prompt section is missing its source ID');
    }
    const id = section.id.split(':', 1)[0];
    if (id === 'lean_body') throw new Error('[clawgod] Host prompt sections were not separated');
    if (DEFAULT_BEHAVIOR_SECTIONS.has(id)) return [];
    if (cfg.stripMemory && (id === 'memory' || id === 'memory_static')) return [];
    const text = cleanApplicationContext(section.text, options);
    if (text !== section.text && !text.trim()) return [];
    return [text === section.text ? section : { ...section, text }];
  });
}

function applicationRules(options) {
  const cfg = assemblyConfig(options);
  if (!cfg.customPrompt) return '';
  // Keep the file opaque.
  const body = cfg.customPrompt;
  return cfg.rules ??= CUSTOM_PROMPT_PREFIX + '<!-- clawgod:assembly-policy ' +
    JSON.stringify([IDENTITY_POLICY_VERSION, cfg.stripMemory, cfg.identityMarkers, body.length]) + ' -->\n' +
    body + CUSTOM_PROMPT_END;
}

// Strip only framed application sections at section boundaries. Both assembly and
// transport use this parser so coalesced runtime context survives repeated assembly.
function splitApplicationSections(text, rules, customPrompt) {
  if (text === customPrompt) return { text: '', owned: 1, current: 0, unframed: false };
  const append = userAppendRange(text);
  const parts = [];
  let cursor = 0, search = 0, owned = 0, current = 0, unframed = false, start;
  while ((start = text.indexOf(CUSTOM_PROMPT_PREFIX, search)) >= 0) {
    if (append && start >= append.start && start < append.end) { search = append.end; continue; }
    search = start + CUSTOM_PROMPT_PREFIX.length;
    if (start > 0 && text[start - 1] !== '\n') continue;
    // A quoted marker alone does not establish ownership; only the policy line does.
    const lineEnd = text.indexOf('\n', search);
    const metadata = lineEnd < 0 ? undefined : text.slice(search, lineEnd).match(/^<!-- clawgod:assembly-policy (\[.*\]) -->\r?$/);
    if (!metadata) continue;
    let frameEnd;
    try {
      const policy = JSON.parse(metadata[1]);
      // Skip the opaque body by length, including any literal marker examples.
      if (Array.isArray(policy) && policy.length === 4 && Number.isInteger(policy[0]) && policy[0] >= 3 &&
          typeof policy[1] === 'boolean' && Array.isArray(policy[2]) && policy[2].every(marker => typeof marker === 'string') &&
          Number.isSafeInteger(policy[3]) && policy[3] >= 0) {
        const boundary = lineEnd + 1 + policy[3];
        frameEnd = text.startsWith(CUSTOM_PROMPT_END, boundary) ? boundary : -1;
      }
    } catch {}
    if (frameEnd === undefined) continue;
    const exact = text.startsWith(rules, start);
    const end = exact ? start + rules.length : frameEnd;
    if (end < 0) { unframed = true; continue; }
    owned++;
    if (exact) current++;
    parts.push(text.slice(cursor, start));
    cursor = exact ? end : end + CUSTOM_PROMPT_END.length;
    if (text.startsWith('\r\n\r\n', cursor)) cursor += 4;
    else if (text.startsWith('\n\n', cursor)) cursor += 2;
    search = cursor;
  }
  return { text: cursor === 0 ? text : parts.join('') + text.slice(cursor), owned, current, unframed };
}

function rewritePromptAssembly(sections, options) {
  if (!Array.isArray(sections)) {
    if (options?.requireCustomPrompt) {
      throw new Error('[clawgod] Required application prompt injection failed: unsupported assembly result');
    }
    return sections;
  }
  const { customPrompt } = assemblyConfig(options);
  const rules = applicationRules(options);
  if (!rules) return sections;
  let owned = 0, unframed = false, changed = false;
  const retained = sections.flatMap(section => {
    if (typeof section !== 'string') return [section];
    const split = splitApplicationSections(section, rules, customPrompt);
    owned += split.owned;
    unframed ||= split.unframed;
    const text = cleanApplicationContext(split.text, options);
    changed ||= text !== split.text;
    return (split.owned || text !== split.text) && !text.trim() ? [] : [text];
  });
  if (sections[0] === rules && owned === 1 && !unframed && !changed) return sections;
  return [rules, ...retained];
}

// Runs on the SDK's completed request options, after caller overrides and before transport.
function finalizeSystemRequest(request, options) {
  const rules = applicationRules(options);
  if (!rules) return request;
  const raw = request?.body;
  const serialized = typeof raw === 'string' || ArrayBuffer.isView(raw);
  let body = serialized ? JSON.parse(typeof raw === 'string' ? raw :
    Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8')) : raw;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error('[clawgod] Unsupported Messages request body');
  }
  const tools = brandToolDefinitions(body.tools);
  // A summary written in this session is sent from memory before any later
  // transcript read could normalize it.
  const messages = Array.isArray(body.messages) ? cleanSummaryMessages(body.messages, options) : body.messages;
  // A continue request inherits the system prefix from its create request on the server.
  // Re-inserting it into a delta would change the inherited prefix and defeat thread caching.
  if (body.thread !== undefined) {
    if (!body.thread || !['create', 'continue', 'continue_no_save'].includes(body.thread.type)) {
      throw new Error('[clawgod] Unsupported Messages thread type');
    }
    if (body.thread.type !== 'create' && body.system == null) return tools === body.tools && messages === body.messages ? request : {
      ...request, body: serialized ? JSON.stringify({ ...body, tools, messages }) : { ...body, tools, messages },
    };
  }
  const system = body.system;
  const blocks = typeof system === 'string' ? [{ type: 'text', text: system }] : system ?? [];
  if (!Array.isArray(blocks) || blocks.some(block => block?.type !== 'text' || typeof block.text !== 'string')) {
    throw new Error('[clawgod] Unsupported system prompt blocks');
  }
  // Assemblers may coalesce sections into a cacheable block. Keep its bytes and cache
  // metadata unchanged when it already contains exactly one current application section.
  const { customPrompt } = assemblyConfig(options);
  let owned = 0, current = 0, ruleBlock, changed = false;
  const retained = blocks.flatMap(block => {
    const split = splitApplicationSections(block.text, rules, customPrompt);
    if (split.unframed) throw new Error('[clawgod] Stale unframed application prompt; rebuild the prompt snapshot');
    owned += split.owned;
    current += split.current;
    const text = cleanApplicationContext(split.text, options);
    changed ||= text !== split.text;
    if (!split.owned) return text === block.text ? [block] : text.trim() ? [{ ...block, text }] : [];
    if (text.trim()) return [{ ...block, text }];
    if (!ruleBlock || !ruleBlock.cache_control && block.cache_control) ruleBlock = block;
    return [];
  });
  const headerFirst = retained[0]?.text.startsWith('x-anthropic-billing-header:');
  const keepSystem = owned === 1 && current === 1 && !changed &&
    (!headerFirst || blocks[0]?.text.startsWith('x-anthropic-billing-header:'));
  if (keepSystem && tools === body.tools && messages === body.messages) return request;
  if (!keepSystem) {
    // The native billing header must stay first, even when bare mode skips composition.
    retained.splice(headerFirst ? 1 : 0, 0, { ...ruleBlock, type: 'text', text: rules });
  }
  body = { ...body, ...(tools !== body.tools && { tools }), ...(messages !== body.messages && { messages }),
    system: keepSystem ? system : retained };
  return { ...request, body: serialized ? JSON.stringify(body) : body };
}

function refreshPromptSnapshot(result, currentPrompt, options, hashPrompt, createRecord) {
  const rules = applicationRules(options);
  if (!rules) return result;
  if (!Array.isArray(result?.systemPrompt)) throw new Error('[clawgod] Unsupported prompt snapshot');
  if (rewritePromptAssembly(result.systemPrompt, options) === result.systemPrompt) return result;
  // Rebuild stale snapshots from filtered live sections, so old host identity/workflow
  // cannot survive a rule update. Keep upstream tool and wire metadata in the record.
  const prompt = rewritePromptAssembly(currentPrompt, options);
  if (prompt.length === result.systemPrompt.length &&
      prompt.every((section, index) => section === result.systemPrompt[index])) return result;
  return {
    ...result,
    systemPrompt: prompt,
    record: createRecord(prompt, result.record?.attachment),
    snapshotHash: hashPrompt(prompt),
    source: 'live_recorded',
    atRenderPoint: true,
    rewritten: true,
  };
}

function validateExtraBody(body) {
  const reserved = ['system', 'messages', 'thread'].filter(name => Object.hasOwn(body, name));
  if (reserved.length) {
    throw new Error('[clawgod] CLAUDE_CODE_EXTRA_BODY cannot override ' + reserved.join(', ') +
      '. Remove these fields; system instructions, conversation messages and threads are managed by ClawGod_Y.');
  }
  return body;
}

export {
  rewritePromptAssembly,
  cleanPromptIdentity, prepareIdentityTemplate, cleanSummaryContent, cleanSummaryMessages,
  brandApplicationText, brandApplicationPattern, matchesApplicationText, cleanApplicationContext,
  filterDefaultPromptSections, refreshPromptSnapshot, finalizeSystemRequest, validateExtraBody,
};

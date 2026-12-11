import { readNativeExecutable, readCompiledImage, readCompiledProgram } from './executable.mjs';
import { brandApplicationText, prepareIdentityTemplate } from '../runtime/prompt-runtime.mjs';

function fail(message) { throw new Error(`[clawgod] AOT patch: ${message}`); }

const align = (value, alignment) => Math.ceil(value / alignment) * alignment;

function replacePayload(original, section, payload) {
  const data = Buffer.alloc(8 + payload.length);
  data.writeBigUInt64LE(BigInt(payload.length)); payload.copy(data, 8);
  const { rawOffset, rawSize } = section, end = rawOffset + rawSize;
  if (section.format === 'PE') {
    const pe = original.readUInt32LE(60), optional = pe + 24;
    const table = optional + original.readUInt16LE(pe + 20), count = original.readUInt16LE(pe + 6);
    const fileAlignment = original.readUInt32LE(optional + 36), sectionAlignment = original.readUInt32LE(optional + 32);
    if (!fileAlignment || !sectionAlignment) fail('invalid PE alignment');
    let header;
    for (let index = 0; index < count; index++) {
      const at = table + index * 40, offset = original.readUInt32LE(at + 20), size = original.readUInt32LE(at + 16);
      if (offset === rawOffset && size === rawSize) header = at;
      else if (size && offset + size > rawOffset) fail('.bun must be the last PE file section');
    }
    if (header === undefined) fail('PE .bun section header not found');
    const size = Math.max(rawSize, align(data.length, fileAlignment)), delta = size - rawSize;
    const result = Buffer.alloc(original.length + delta);
    original.copy(result, 0, 0, rawOffset); data.copy(result, rawOffset); original.copy(result, end + delta, end);
    result.writeUInt32LE(data.length, header + 8); result.writeUInt32LE(size, header + 16);
    result.writeUInt32LE(align(result.readUInt32LE(header + 12) + data.length, sectionAlignment), optional + 56);
    result.writeUInt32LE(0, optional + 64);
    // Editing a signed executable invalidates its old Authenticode signature.
    result.fill(0, optional + 112 + 4 * 8, optional + 112 + 5 * 8);
    return result;
  }
  if (section.format === 'ELF') {
    const shoff = Number(original.readBigUInt64LE(40)), stride = original.readUInt16LE(58), count = original.readUInt16LE(60);
    const phoff = Number(original.readBigUInt64LE(32)), phstride = original.readUInt16LE(54), phcount = original.readUInt16LE(56);
    let tail = original.length, boundaryAlignment = 4096;
    if (shoff >= end) tail = Math.min(tail, shoff);
    if (phoff >= end) tail = Math.min(tail, phoff);
    for (let index = 0; index < count; index++) {
      const at = shoff + index * stride, offset = Number(original.readBigUInt64LE(at + 24)), size = Number(original.readBigUInt64LE(at + 32));
      if (original.readUInt32LE(at + 4) === 8 || !size || offset < end) continue;
      if (original.readBigUInt64LE(at + 8) & 2n) fail('allocated ELF section follows .bun');
      tail = Math.min(tail, offset);
      boundaryAlignment = Math.max(boundaryAlignment, Number(original.readBigUInt64LE(at + 48)) || 1);
    }
    const delta = align(Math.max(0, rawOffset + data.length - tail), boundaryAlignment);
    const result = Buffer.alloc(original.length + delta);
    original.copy(result, 0, 0, tail); original.copy(result, tail + delta, tail); data.copy(result, rawOffset);
    const shifted = offset => offset >= tail ? offset + delta : offset;
    const newSh = shifted(shoff), newPh = shifted(phoff);
    result.writeBigUInt64LE(BigInt(newSh), 40); result.writeBigUInt64LE(BigInt(newPh), 32);
    for (let index = 0; index < count; index++) {
      const at = newSh + index * stride, offset = Number(result.readBigUInt64LE(at + 24));
      if (offset === rawOffset && Number(result.readBigUInt64LE(at + 32)) === rawSize) result.writeBigUInt64LE(BigInt(data.length), at + 32);
      else if (result.readUInt32LE(at + 4) !== 8 && offset >= tail) result.writeBigUInt64LE(BigInt(shifted(offset)), at + 24);
    }
    for (let index = 0; index < phcount; index++) {
      const at = newPh + index * phstride, type = result.readUInt32LE(at), offset = Number(result.readBigUInt64LE(at + 8));
      const fileSize = Number(result.readBigUInt64LE(at + 32)), memorySize = Number(result.readBigUInt64LE(at + 40));
      if ((type === 1 || type === 0x6fb00002) && offset < end && offset + fileSize >= end) {
        if (type === 1 && result.readUInt32LE(at + 4) & 1) fail('ELF .bun tail unexpectedly contains executable code');
        const growth = Math.max(offset + fileSize + (offset + fileSize > tail ? delta : 0), align(rawOffset + data.length, 4096)) - offset - fileSize;
        result.writeBigUInt64LE(BigInt(fileSize + growth), at + 32); result.writeBigUInt64LE(BigInt(memorySize + growth), at + 40);
      } else if (offset >= tail && fileSize) {
        if (type === 1) fail('ELF load segment follows .bun');
        result.writeBigUInt64LE(BigInt(shifted(offset)), at + 8);
      }
    }
    return result;
  }
  if (section.format === 'Mach-O') {
    const count = original.readUInt32LE(16), commands = [];
    let bun;
    for (let at = 32, index = 0; index < count; index++) {
      const command = original.readUInt32LE(at), size = original.readUInt32LE(at + 4);
      if (size < 8 || at + size > original.length) fail('invalid Mach-O load command');
      const name = command === 0x19 ? original.toString('ascii', at + 8, at + 24).replace(/\0+$/, '') : '';
      commands.push({ at, command, name });
      if (name === '__BUN') bun = at;
      at += size;
    }
    if (bun === undefined) fail('Mach-O __BUN segment not found');
    const page = section.arch === 'arm64' ? 16384 : 4096;
    const fileOffset = Number(original.readBigUInt64LE(bun + 40));
    const fileSize = Number(original.readBigUInt64LE(bun + 48));
    const vmSize = Number(original.readBigUInt64LE(bun + 32));
    const following = commands.filter(item => item.command === 0x19 && item.at !== bun &&
      Number(original.readBigUInt64LE(item.at + 48)) &&
      Number(original.readBigUInt64LE(item.at + 40)) >= fileOffset + fileSize);
    const tail = following.length ? Math.min(...following.map(item => Number(original.readBigUInt64LE(item.at + 40)))) : original.length;
    const newFileSize = Math.max(fileSize, rawOffset - fileOffset + data.length);
    const delta = align(Math.max(0, rawOffset + data.length - tail), page);
    const newVmSize = Math.max(vmSize, align(rawOffset - fileOffset + data.length, page));
    const vmDelta = newVmSize - vmSize;
    for (const { at, command, name } of commands) {
      if (command === 0x19 && at !== bun && Number(original.readBigUInt64LE(at + 48)) &&
          Number(original.readBigUInt64LE(at + 40)) >= tail && name !== '__LINKEDIT') {
        fail('Mach-O mapped data other than __LINKEDIT follows __BUN');
      }
    }
    const result = Buffer.alloc(original.length + delta);
    original.copy(result, 0, 0, tail); original.copy(result, tail + delta, tail); data.copy(result, rawOffset);
    const shift32 = at => { const offset = result.readUInt32LE(at); if (offset && offset >= tail) result.writeUInt32LE(offset + delta, at); };
    const shift64 = at => { const offset = result.readBigUInt64LE(at); if (offset && offset >= BigInt(tail)) result.writeBigUInt64LE(offset + BigInt(delta), at); };
    const linkedit = new Set([0x1d, 0x1e, 0x26, 0x29, 0x2b, 0x2e, 0x36, 0x80000033, 0x80000034]);
    for (const { at, command, name } of commands) {
      if (command === 0x19) {
        if (at === bun) {
          result.writeBigUInt64LE(BigInt(newFileSize), at + 48);
          result.writeBigUInt64LE(BigInt(newVmSize), at + 32);
        } else if (name === '__LINKEDIT') {
          shift64(at + 40);
          result.writeBigUInt64LE(result.readBigUInt64LE(at + 24) + BigInt(vmDelta), at + 24);
        }
        const sections = result.readUInt32LE(at + 64);
        for (let index = 0; index < sections; index++) {
          const item = at + 72 + index * 80, offset = result.readUInt32LE(item + 48);
          if (at === bun && offset === rawOffset) result.writeBigUInt64LE(BigInt(data.length), item + 40);
          else {
            shift32(item + 48);
            if (name === '__LINKEDIT') result.writeBigUInt64LE(result.readBigUInt64LE(item + 32) + BigInt(vmDelta), item + 32);
            if (at === bun && offset >= end) fail('Mach-O __BUN has another section after __bun');
          }
          shift32(item + 56);
        }
      } else if (command === 2) { shift32(at + 8); shift32(at + 16); }
      else if (command === 0xb) for (const field of [32, 40, 48, 56, 64, 72]) shift32(at + field);
      else if (command === 0x22 || command === 0x80000022) for (const field of [8, 16, 24, 32, 40]) shift32(at + field);
      else if (linkedit.has(command)) shift32(at + 8);
      else if (command === 0x31) shift64(at + 24);
    }
    return result;
  }
  fail(`unsupported native format ${section.format}`);
}

export function enableAotPreload(original, preloadPath) {
  if (typeof preloadPath !== 'string' || !preloadPath || /[\0\r\n"]/.test(preloadPath)) fail('invalid preload path');
  const binary = Buffer.from(original), { section, payload, offsets } = readNativeExecutable(binary);
  const { image, record } = readCompiledProgram(payload, offsets);
  if (image.length < 576 || image.readUInt32LE(72) !== 5) fail('preload requires AOT image format 5');
  const trailerAt = payload.length - 48, fields = Buffer.from(payload.subarray(trailerAt, trailerAt + 32));
  const argvOffset = fields.readUInt32LE(20), argvLength = fields.readUInt32LE(24);
  const originalArgv = slice(payload, argvOffset, argvLength).toString('utf8');
  const table = offsets.modules_offset, size = offsets.modules_size;
  const entry = slice(payload, table + offsets.entry_point_id * 52, 52);
  const entryName = slice(payload, entry.readUInt32LE(0), entry.readUInt32LE(4)).toString('utf8').replaceAll('\\', '/');
  const virtualName = entryName.slice(0, entryName.lastIndexOf('/') + 1) + '__clawgod_preload.mjs';
  for (let at = table; at < table + size; at += 52) {
    if (slice(payload, payload.readUInt32LE(at), payload.readUInt32LE(at + 4)).toString('utf8') === virtualName) {
      fail('native runtime is already embedded; start from the original executable');
    }
  }
  const literal = JSON.stringify(preloadPath).replace(/[\u007f-\uffff]/g, character => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);
  const source = Buffer.from(`await import(process.getBuiltinModule('url').pathToFileURL(${literal}).href);\0`);
  const name = Buffer.from(virtualName + '\0');
  const argv = Buffer.from(`${originalArgv} --preload=${virtualName}\0`);
  // The original image and every existing payload offset stay in place.
  record.writeUInt32LE(record.readUInt32LE(12) | 8, 12);
  image[89] = 0; image[92] |= 1;
  image.writeUInt32LE((image.readUInt32LE(376) | 2 | 8 | 32) >>> 0, 376);
  const nameAt = trailerAt, sourceAt = nameAt + name.length, argvAt = sourceAt + source.length;
  const beforeTable = argvAt + argv.length, tableAt = align(beforeTable - table, 128) + table;
  const module = Buffer.alloc(52);
  module.writeUInt32LE(nameAt, 0); module.writeUInt32LE(name.length - 1, 4);
  module.writeUInt32LE(sourceAt, 8); module.writeUInt32LE(source.length - 1, 12); entry.copy(module, 48, 48, 52);
  const tail = payload.subarray(table + size, trailerAt), hashesSize = size / 52 * 4;
  const extraHash = offsets.flags & 32 ? 4 : 0;
  const newTail = extraHash ? Buffer.concat([tail.subarray(0, hashesSize), Buffer.alloc(4), tail.subarray(hashesSize)]) : tail;
  fields.writeBigUInt64LE(BigInt(tableAt + size + 52 + newTail.length), 0);
  fields.writeUInt32LE(tableAt, 8); fields.writeUInt32LE(size + 52, 12);
  fields.writeUInt32LE(argvAt, 20); fields.writeUInt32LE(argv.length - 1, 24);
  fields.writeUInt32LE(offsets.flags & ~16, 28);
  return replacePayload(binary, section, Buffer.concat([payload.subarray(0, trailerAt), name, source, argv,
    Buffer.alloc(tableAt - beforeTable), payload.subarray(table, table + size), module, newTail, fields, payload.subarray(payload.length - 16)]));
}

function slice(buffer, offset, length) {
  if (offset < 0 || length < 0 || offset + length > buffer.length) fail('string table is out of bounds');
  return buffer.subarray(offset, offset + length);
}

function stringHash(text) {
  const bytes = Buffer.from(text, /^[\x00-\xff]*$/.test(text) ? 'latin1' : 'utf16le');
  return Number(Bun.hash.rapidhash(bytes) & 0xffffffn) || 0x800000;
}

// Bun image format 5. References may share text,
// but their lengths and cached hashes live in three different tables.
function imageStrings(image) {
  if (image.readUInt32LE(72) !== 5) fail(`unsupported image format ${image.readUInt32LE(72)}`);
  if (image.length < 576 || image[93] > 1) fail('unsupported image string layout');
  const positionIndependent = image[93] === 1;
  const section = id => slice(image, image.readUInt32LE(112 + id * 8), image.readUInt32LE(116 + id * 8));
  const words = section(11), listed = section(12), text = section(13), constants = section(15), records = section(17);
  const wordCount = image.readUInt32LE(564), placedCount = image.readUInt32LE(572);
  const recordSize = positionIndependent ? 8 : 24;
  if (records.length % recordSize || words.length < wordCount * 4 || constants.length % 4 || placedCount * 8 > constants.length) fail('invalid string table sizes');
  const constantCount = constants.length / 4 - placedCount;
  const strings = new Map();
  const add = (offset, length, wide, setLength, setHash, setOffset) => {
    if (!length) return;
    const bytes = slice(text, offset, length * (wide ? 2 : 1));
    const key = `${offset}:${length}:${wide}`;
    let entry = strings.get(key);
    if (!entry) {
      entry = { offset, length, wide, text: bytes.toString(wide ? 'utf16le' : 'latin1'), references: [] };
      strings.set(key, entry);
    }
    entry.references.push({ setLength, setHash, setOffset });
  };
  const range = number => {
    const at = number * 4;
    slice(listed, at, 4);
    const word = listed.readUInt32LE(at), length = word & 255;
    if (length) return { offset: word >>> 8, length, hashAt: at + 4,
      setLength: next => listed.writeUInt32LE(((listed.readUInt32LE(at) & 0xffffff00) | next) >>> 0, at),
      setOffset: next => {
        if (next > 0xffffff) fail('relocated string exceeds compact offset');
        listed.writeUInt32LE(((next << 8) | (listed.readUInt32LE(at) & 255)) >>> 0, at);
      } };
    slice(listed, at, 12);
    return { offset: listed.readUInt32LE(at + 4), length: listed.readUInt32LE(at + 8), hashAt: at + 12,
      setLength: next => listed.writeUInt32LE(next, at + 8),
      setOffset: next => listed.writeUInt32LE(next, at + 4) };
  };
  const textAddress = image.readBigUInt64LE(56) + BigInt(image.readUInt32LE(112 + 13 * 8));
  for (let at = 0; at < records.length; at += recordSize) {
    if (!positionIndependent) {
      const length = records.readUInt32LE(at + 4);
      if (!length) continue;
      const offset = records.readBigUInt64LE(at + 8) - textAddress;
      if (offset < 0 || offset > BigInt(text.length)) fail('absolute string address is out of bounds');
      const flags = records.readUInt32LE(at + 16);
      add(Number(offset), length, !(flags & 4),
        next => records.writeUInt32LE(next, at + 4),
        hash => records.writeUInt32LE(((hash << 8) | (flags & 255)) >>> 0, at + 16),
        next => records.writeBigUInt64LE(textAddress + BigInt(next), at + 8));
      continue;
    }
    const word = records.readUInt32LE(at), flags = records.readUInt32LE(at + 4);
    if (!flags) continue;
    const length = word & 255;
    const r = length ? { offset: word >>> 8, length,
      setLength: next => records.writeUInt32LE(((records.readUInt32LE(at) & 0xffffff00) | next) >>> 0, at),
      setOffset: next => {
        if (next > 0xffffff) fail('relocated string exceeds compact offset');
        records.writeUInt32LE(((next << 8) | (records.readUInt32LE(at) & 255)) >>> 0, at);
      } } : range(word >>> 8);
    add(r.offset, r.length, !!(flags & 0x1000000), r.setLength,
      hash => records.writeUInt32LE(((flags & 0xff000000) | hash) >>> 0, at + 4), r.setOffset);
  }
  const addWord = word => {
    // Coded texts have no independent storage and cannot be edited in place.
    if (!word || !(word & 0x8000000) || word & 0x80000000) return;
    const r = range(word & 0xffffff);
    if (word & 0x20000000) slice(listed, r.hashAt, 4);
    add(r.offset, r.length, !!(word & 0x1000000), r.setLength,
      word & 0x20000000 ? hash => listed.writeUInt32LE(hash, r.hashAt) : null, r.setOffset);
  };
  for (let at = 0; at < wordCount * 4; at += 4) addWord(words.readUInt32LE(at));
  for (let index = 0; index < placedCount; index++) {
    const at = index * 4, word = constants.readUInt32LE(at);
    add(word >>> 7, word & 127, false,
      next => constants.writeUInt32LE(((constants.readUInt32LE(at) & 0xffffff80) | next) >>> 0, at),
      hash => constants.writeUInt32LE(hash, (constantCount + index) * 4),
      next => {
        if (next > 0x1ffffff) fail('relocated string exceeds constant offset');
        constants.writeUInt32LE(((next << 7) | (constants.readUInt32LE(at) & 127)) >>> 0, at);
      });
  }
  for (let at = placedCount * 4; at < constantCount * 4; at += 4) addWord(constants.readUInt32LE(at));
  return { text, strings: [...strings.values()] };
}

export function patchAotIdentities(original) {
  const binary = Buffer.from(original), { payload, offsets } = readNativeExecutable(binary);
  const { text, strings } = imageStrings(readCompiledImage(payload, offsets));
  const changes = new Map();
  const labels = [];
  let sdk = 0, version;
  for (const entry of strings) {
    let next;
    if (entry.text === "You are a Claude agent, built on Anthropic's Claude Agent SDK.") {
      sdk++; next = prepareIdentityTemplate(entry.text, 'system', { customPrompt: 'runtime' });
    } else if (entry.text.startsWith("You are Claude Code, Anthropic's official CLI for Claude")) {
      next = prepareIdentityTemplate(entry.text, 'system', { customPrompt: 'runtime' });
    } else if (/^\d+\.\d+\.\d+ \(Claude Code\)$/.test(entry.text)) {
      if (version) fail('multiple native version labels');
      version = entry.text.split(' ')[0]; next = entry.text.replace('(Claude Code)', '(ClawGod_Y)');
    } else if (['Claude Code', 'Claude Code version', 'Welcome to Claude Code', "Claude Code can't start"].includes(entry.text)) {
      labels.push(entry);
    }
    if (next !== undefined && next !== entry.text) changes.set(entry, next.trim() ? next : '  ');
  }
  if (sdk !== 1 || !version) fail('native SDK identity or version anchor is missing');
  const overlaps = entry => strings.some(other => other !== entry &&
    other.offset < entry.offset + entry.length * (entry.wide ? 2 : 1) &&
    other.offset + other.length * (other.wide ? 2 : 1) > entry.offset);
  // Shortened identities provide storage for labels whose old text is shared.
  // Rebind only the label's references, leaving every other view of the old text intact.
  const free = [...changes].filter(([entry]) => !overlaps(entry)).map(([entry, next]) => ({
    start: entry.offset + next.length * (entry.wide ? 2 : 1),
    end: entry.offset + entry.length * (entry.wide ? 2 : 1),
  }));
  for (const entry of labels) {
    const next = brandApplicationText(entry.text);
    if (!overlaps(entry)) { changes.set(entry, next); continue; }
    const size = next.length * (entry.wide ? 2 : 1);
    const slot = free.find(slot => align(slot.start, entry.wide ? 2 : 1) + size <= slot.end);
    if (!slot) fail('native branding storage is unavailable');
    const offset = align(slot.start, entry.wide ? 2 : 1);
    changes.set(entry, { text: next, offset });
    slot.start = offset + size;
  }
  applyStringChanges(text, strings, changes);
  return { binary, version, replacements: changes.size };
}

function applyStringChanges(text, strings, changes) {
  // Validate the complete edit set before touching any bytes. In-place changes
  // must fit the old allocation and must not overwrite another literal's text.
  const replacement = entry => {
    const next = changes.get(entry);
    return typeof next === 'string' ? { text: next, offset: entry.offset } : next ?? { text: entry.text, offset: entry.offset };
  };
  for (const [entry] of changes) {
    const { text: next, offset } = replacement(entry);
    if (next.length < 2 || next.length > entry.length || !entry.wide && /[^\x00-\xff]/.test(next)) {
      fail(`replacement does not fit native string allocation (${next.length}/${entry.length} UTF-16 units)`);
    }
    const end = offset + next.length * (entry.wide ? 2 : 1);
    if (offset < 0 || end > text.length) fail('replacement exceeds native text storage');
    if (strings.some(other => {
      if (other === entry) return false;
      const value = replacement(other);
      return value.offset < end && value.offset + value.text.length * (other.wide ? 2 : 1) > offset;
    })) fail('replacement overlaps another native literal');
  }
  for (const [entry] of changes) {
    const { text: next, offset } = replacement(entry);
    Buffer.from(next, entry.wide ? 'utf16le' : 'latin1').copy(text, offset);
    const hash = stringHash(next);
    for (const reference of entry.references) {
      if (offset !== entry.offset) reference.setOffset(offset);
      reference.setLength(next.length);
      reference.setHash?.(hash);
    }
  }
}

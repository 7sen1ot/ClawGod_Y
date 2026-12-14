import { readNativeExecutable, readCompiledImage, readCompiledProgram } from './executable-reader.mjs';
import { cleanBuiltinPromptLiteral, cleanBuiltinScriptStrings, nativeProgramText } from '../prompts/policy.mjs';
import { brandApplicationText, prepareIdentityTemplate } from '../prompts/assembly.mjs';

function fail(message) { throw new Error(`[clawgod] AOT patch: ${message}`); }

const align = (value, alignment) => Math.ceil(value / alignment) * alignment;

// Format 6 adds one section descriptor at 328. The section directory
// entries we read retain their indices, but later header fields move by 8.
function imageHeaderShift(image) {
  const format = image.readUInt32LE(72);
  if (format !== 5 && format !== 6) fail(`unsupported image format ${format}`);
  if (image.length < (format === 6 ? 592 : 576) || image[93] > 1) fail('unsupported image string layout');
  return format === 6 ? 8 : 0;
}

// Module/export names can live in Bun's prefix-coded text table, unlike the
// materialized prompt literals below. Resolve optional native modules by
// export name rather than version-specific chunk filenames.
function nativeModuleBindings(image, shift) {
  const program = image.readUInt32LE(288);
  if (!program) return {};
  const programSize = image.readUInt32LE(292);
  slice(image, program, programSize);
  const section = id => slice(image, image.readUInt32LE(112 + id * 8), image.readUInt32LE(116 + id * 8));
  const words = section(11), listed = section(12), text = section(13), headers = section(17), constants = section(15);
  const base = image.readUInt32LE(556 + shift), count = image.readUInt32LE(564 + shift), codedCount = image.readUInt32LE(568 + shift);
  const range = at => {
    const word = listed.readUInt32LE(at * 4);
    return word & 255 ? [word >>> 8, word & 255] : [listed.readUInt32LE(at * 4 + 4), listed.readUInt32LE(at * 4 + 8)];
  };
  const view = (offset, length, wide) => slice(text, offset, length * (wide ? 2 : 1)).toString(wide ? 'utf16le' : 'latin1');
  const header = number => {
    if (image[93] === 0) {
      const at = number * 24, length = headers.readUInt32LE(at + 4), flags = headers.readUInt32LE(at + 16);
      const address = image.readBigUInt64LE(56) + BigInt(image.readUInt32LE(112 + 13 * 8));
      return view(Number(headers.readBigUInt64LE(at + 8) - address), length, !(flags & 4));
    }
    const word = headers.readUInt32LE(number * 8), flags = headers.readUInt32LE(number * 8 + 4);
    const [offset, length] = word & 255 ? [word >>> 8, word & 255] : range(word >>> 8);
    return view(offset, length, flags & 0x1000000);
  };
  const codedBytes = words.subarray(count * 4), groups = new Map();
  const punctuation = [0, 46, 40, 41, 95, 36, 32, 34, 39, 91, 93];
  const codeOf = byte => {
    if (byte >= 97 && byte <= 122) return byte - 97;
    if (byte >= 65 && byte <= 90) return 26;
    if (byte >= 48 && byte <= 57) return 27;
    const at = punctuation.indexOf(byte);
    return at >= 0 ? 28 + at : 39;
  };
  const coded = number => {
    if (number >= codedCount) fail('coded module name is out of bounds');
    const group = number >>> 3;
    if (!groups.has(group)) {
      const index = codedBytes.readUInt32LE(41 * 4) >>> 6;
      const first = index + Math.ceil(codedCount / 8) * 4;
      let bit = (first + codedBytes.readUInt32LE(index + group * 4)) * 8;
      const peek = size => {
        let value = 0;
        for (let k = 0; k < size; k++) value = value * 2 + (codedBytes[(bit + k) >>> 3] >>> (7 - ((bit + k) & 7)) & 1);
        return value;
      };
      const read = code => {
        const place = codedBytes.readUInt32LE(code * 4), offset = place >>> 6, bits = 64 - (place & 63);
        const entry = codedBytes.readUInt16LE(offset + peek(bits) * 2);
        let length = entry >>> 8, byte = entry & 255;
        if (!length) {
          const end = offset + 2 ** bits * 2, next = peek(15);
          let firstWord = codedBytes.readUInt16LE(end), bytes = end + 19 + codedBytes.readUInt16LE(end + 2);
          for (let size = bits + 1; size <= 15; size++) {
            const word = next >>> (15 - size), entries = codedBytes[end + 3 + size];
            if (word - firstWord < entries) { length = size; byte = codedBytes[bytes + word - firstWord]; break; }
            bytes += entries; firstWord = (firstWord + entries) * 2;
          }
          if (!length) fail('invalid coded module name');
        }
        bit += length;
        if (bit > codedBytes.length * 8) fail('truncated coded module name');
        return byte;
      };
      const values = [];
      let bytes = [];
      for (let k = 0; k < 8 && group * 8 + k < codedCount; k++) {
        if (k) bytes = bytes.slice(0, read(40));
        let previous = bytes.at(-1) ?? 0, byte;
        while ((byte = read(codeOf(previous))) !== 0) { bytes.push(byte); previous = byte; }
        values.push(Buffer.from(bytes).toString('latin1'));
      }
      groups.set(group, values);
    }
    return groups.get(group)[number & 7];
  };
  const string = number => {
    if (number < base) return header(number);
    if (number - base >= count) return coded(number - base - count);
    const word = words.readUInt32LE((number - base) * 4);
    if (!(word & 0x8000000)) return header(word & 0xffffff);
    if (word & 0x80000000) {
      if (!(word & 0x20000000)) return coded(word & 0xffffff);
      const constant = constants.readUInt32LE((word & 0xffffff) * 4);
      return view(constant >>> 7, constant & 127, false);
    }
    const [offset, length] = range(word & 0xffffff);
    return view(offset, length, word & 0x1000000);
  };
  const table = (id, stride) => {
    const at = 68 + id * 8;
    if (at + 8 > programSize) fail('truncated native module directory');
    const offset = image.readUInt32LE(program + at), count = image.readUInt32LE(program + at + 4);
    if (offset + count * stride > programSize) fail('native module table is out of bounds');
    return { offset: program + offset, count };
  };
  const modules = table(66, 40), directories = table(67, 6), exports = table(74, 8);
  const modulePath = at => {
    let path = string(image.readUInt32LE(at));
    let directory = image.readUIntLE(at + 4, 3);
    // Bun stores either a full path or a filename with parent directories that include their separators.
    for (let depth = 0; directory !== 0xffffff; depth++) {
      if (directory >= directories.count || depth >= directories.count) fail('invalid native module directory chain');
      const record = directories.offset + directory * 6;
      path = string(image.readUIntLE(record + 3, 3)) + path;
      directory = image.readUIntLE(record, 3);
    }
    return path;
  };
  const wanted = new Map([['commandsShippedUnderAnyGate', 'commands'], ['getRegistryTools', 'tools'], ['AnthropicFoundry', 'sdk']]);
  const bindings = {};
  for (let number = 0; number < modules.count; number++) {
    const at = modules.offset + number * 40, first = image.readUIntLE(at + 24, 3);
    const last = number + 1 < modules.count ? image.readUIntLE(at + 64, 3) : exports.count;
    if (first > last || last > exports.count) fail('invalid native module export range');
    for (let entry = first; entry < last; entry++) {
      const name = image.readUInt32LE(exports.offset + entry * 8) & 0xffffff;
      const key = wanted.get(string(name));
      if (!key) continue;
      // Library modules have a supported bridge for calls from preload code.
      // Expose this factory only; executable function bindings stay read-only.
      image.writeUInt16LE(image.readUInt16LE(at + 12) | 0x4000, at + 12);
      bindings[key] = modulePath(at);
      wanted.delete(string(name));
      if (!wanted.size) return bindings;
    }
  }
  console.warn(`[clawgod] Optional native exports unavailable: ${[...wanted.keys()].join(', ')}`);
  return bindings;
}

function replacePayload(original, section, payload) {
  const data = Buffer.alloc(8 + payload.length);
  data.writeBigUInt64LE(BigInt(payload.length)); payload.copy(data, 8);
  const { rawOffset, rawSize, tailOffset = rawOffset } = section, end = rawOffset + rawSize;
  const tailLength = data.length - (tailOffset - rawOffset);
  if (tailLength <= 0) fail('payload does not reach the final Bun section');
  if (section.format === 'PE') {
    const pe = original.readUInt32LE(60), optional = pe + 24;
    const table = optional + original.readUInt16LE(pe + 20), count = original.readUInt16LE(pe + 6);
    const fileAlignment = original.readUInt32LE(optional + 36), sectionAlignment = original.readUInt32LE(optional + 32);
    if (!fileAlignment || !sectionAlignment) fail('invalid PE alignment');
    let header;
    for (let index = 0; index < count; index++) {
      const at = table + index * 40, offset = original.readUInt32LE(at + 20), size = original.readUInt32LE(at + 16);
      if (offset === tailOffset && offset + size === end) header = at;
      else if (size && offset + size > tailOffset) fail('.bun must be the last PE file section');
    }
    if (header === undefined) fail('PE .bun section header not found');
    const size = Math.max(end - tailOffset, align(tailLength, fileAlignment)), delta = size - (end - tailOffset);
    const result = Buffer.alloc(original.length + delta);
    original.copy(result, 0, 0, rawOffset); data.copy(result, rawOffset); original.copy(result, end + delta, end);
    result.writeUInt32LE(tailLength, header + 8); result.writeUInt32LE(size, header + 16);
    result.writeUInt32LE(align(result.readUInt32LE(header + 12) + tailLength, sectionAlignment), optional + 56);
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
      if (name === (section.tailOffset === undefined ? '__BUN' : '__BUN_DATA')) bun = at;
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
          if (at === bun && offset === tailOffset) result.writeBigUInt64LE(BigInt(tailLength), item + 40);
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
  if (preloadPath !== undefined && (typeof preloadPath !== 'string' || !preloadPath || /[\0\r\n"]/.test(preloadPath))) fail('invalid preload path');
  const binary = Buffer.from(original), { section, payload, offsets } = readNativeExecutable(binary);
  const { image, record } = readCompiledProgram(payload, offsets);
  const shift = imageHeaderShift(image);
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
  // Installed binaries move from staging to the user's runtime after the startup check.
  const literal = preloadPath === undefined
    ? "process.getBuiltinModule('path').join(process.getBuiltinModule('path').dirname(process.execPath),'aot-runtime.mjs')"
    : JSON.stringify(preloadPath).replace(/[\u007f-\uffff]/g, character => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);
  const bindings = JSON.stringify(nativeModuleBindings(image, shift)).replace(/[\u007f-\uffff]/g, character => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);
  const source = Buffer.from(`globalThis.__clawgodNativeModules=${bindings};await import(process.getBuiltinModule('url').pathToFileURL(${literal}).href);\0`);
  const name = Buffer.from(virtualName + '\0');
  const argv = Buffer.from(`${originalArgv} --preload=${virtualName}\0`);
  // The original image and every existing payload offset stay in place.
  record.writeUInt32LE(record.readUInt32LE(12) | 8, 12);
  image[89] = 0; image[92] |= 1;
  image.writeUInt32LE((image.readUInt32LE(376 + shift) | 2 | 8 | 32) >>> 0, 376 + shift);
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

// References may share text,
// but their lengths and cached hashes live in three different tables.
function imageStrings(image) {
  const shift = imageHeaderShift(image);
  const positionIndependent = image[93] === 1;
  const section = id => slice(image, image.readUInt32LE(112 + id * 8), image.readUInt32LE(116 + id * 8));
  const words = section(11), listed = section(12), text = section(13), constants = section(15), records = section(17);
  const wordCount = image.readUInt32LE(564 + shift), placedCount = image.readUInt32LE(572 + shift);
  const recordSize = positionIndependent ? 8 : 24;
  if (records.length % recordSize || words.length < wordCount * 4 || constants.length % 4 || placedCount * 8 > constants.length) fail('invalid string table sizes');
  const constantCount = constants.length / 4 - placedCount;
  const strings = new Map();
  const add = (offset, length, wide, setLength, setHash, setOffset, maxLength = 0xffffffff) => {
    if (!length) return;
    const bytes = slice(text, offset, length * (wide ? 2 : 1));
    const key = `${offset}:${length}:${wide}`;
    let entry = strings.get(key);
    if (!entry) {
      entry = { offset, length, wide, text: bytes.toString(wide ? 'utf16le' : 'latin1'), references: [] };
      strings.set(key, entry);
    }
    entry.references.push({ setLength, setHash, setOffset, maxLength });
  };
  const range = number => {
    const at = number * 4;
    slice(listed, at, 4);
    const word = listed.readUInt32LE(at), length = word & 255;
    if (length) return { offset: word >>> 8, length, hashAt: at + 4, maxLength: 255,
      setLength: next => listed.writeUInt32LE(((listed.readUInt32LE(at) & 0xffffff00) | next) >>> 0, at),
      setOffset: next => {
        if (next > 0xffffff) fail('relocated string exceeds compact offset');
        listed.writeUInt32LE(((next << 8) | (listed.readUInt32LE(at) & 255)) >>> 0, at);
      } };
    slice(listed, at, 12);
    return { offset: listed.readUInt32LE(at + 4), length: listed.readUInt32LE(at + 8), hashAt: at + 12, maxLength: 0xffffffff,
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
    const r = length ? { offset: word >>> 8, length, maxLength: 255,
      setLength: next => records.writeUInt32LE(((records.readUInt32LE(at) & 0xffffff00) | next) >>> 0, at),
      setOffset: next => {
        if (next > 0xffffff) fail('relocated string exceeds compact offset');
        records.writeUInt32LE(((next << 8) | (records.readUInt32LE(at) & 255)) >>> 0, at);
      } } : range(word >>> 8);
    add(r.offset, r.length, !!(flags & 0x1000000), r.setLength,
      hash => records.writeUInt32LE(((flags & 0xff000000) | hash) >>> 0, at + 4), r.setOffset, r.maxLength);
  }
  const addWord = word => {
    // Coded texts have no independent storage and cannot be edited in place.
    if (!word || !(word & 0x8000000) || word & 0x80000000) return;
    const r = range(word & 0xffffff);
    if (word & 0x20000000) slice(listed, r.hashAt, 4);
    add(r.offset, r.length, !!(word & 0x1000000), r.setLength,
      word & 0x20000000 ? hash => listed.writeUInt32LE(hash, r.hashAt) : null, r.setOffset, r.maxLength);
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
      }, 127);
  }
  for (let at = placedCount * 4; at < constantCount * 4; at += 4) addWord(constants.readUInt32LE(at));
  return { text, strings: [...strings.values()] };
}

export function patchAotIdentities(original) { return patchAotText(original, false); }
export function patchAotBranding(original) { return patchAotText(original, true); }

function patchAotText(original, brandingOnly) {
  const binary = Buffer.from(original), { payload, offsets } = readNativeExecutable(binary);
  const { text, strings } = imageStrings(readCompiledImage(payload, offsets));
  const changes = new Map();
  // These are looked up outside the application. They must keep the spelling
  // used by the OS, the certificate issuer, or the other end of the protocol.
  const identifiers = new Set([
    'claude.ai',
    'Claude Code Signed Cache Issuing CA', 'Claude Code-device-keys', ';Claude Code;',
    'Claude Code JetBrains Plugin', 'Claude Code URL Handler', 'Claude Code URL Handler.app',
    'Claude Code Browser Extension Native Host', 'Claude Code Android Emulator', 'Claude Code iOS Simulator',
    '@Claude Code', "Drafted from the user's local Claude Code sessions in the folder “",
    "Drafted in the user's Claude Code cloud session in the folder ",
    "setup proposal drafted from the user's local Claude Code work",
    "setup proposal drafted in the user's Claude Code cloud session",
  ]);
  const isProse = value => !identifiers.has(value) && !nativeProgramText.test(value);
  let sdk = 0, version;
  const counts = { identity: 0, branding: 0, cleanup: 0, skipped: { identity: 0, branding: 0, cleanup: 0 } };
  const identity = text => prepareIdentityTemplate(text, 'system', { customPrompt: 'runtime' });
  for (const entry of strings) {
    const value = entry.text;
    let next = value, category = 'branding';
    if (value === "You are a Claude agent, built on Anthropic's Claude Agent SDK.") {
      sdk++;
      category = 'identity';
      if (!brandingOnly) next = identity(value);
    } else if (/^You are (?:an? [a-z -]+? for )?Claude Code[,.]/.test(value)) {
      if (!brandingOnly) category = 'identity';
      next = brandingOnly ? brandApplicationText(value) : identity(value);
    } else if (/^\d+\.\d+\.\d+ \((?:Claude Code|ClawGod_Y)\)$/.test(value)) {
      if (version) fail('multiple native version labels');
      version = value.split(' ')[0]; next = value.replace('(Claude Code)', '(ClawGod_Y)');
    } else if (!brandingOnly && /^(?:You are Claude[.,]|This iteration of Claude is Claude )/.test(value)) {
      category = 'identity';
      next = identity(value);
    } else if (/^Turn (?:on|off) Claude in Chrome$/.test(value)) {
      next = value.replace('Claude in Chrome', 'Chrome support');
    } else if (value.startsWith('Open in the Claude Desktop app instead of the terminal')) {
      next = value.replace('Claude Desktop', 'desktop');
    } else if (value === 'Set up a long-lived authentication token (requires Claude subscription)') {
      next = value.replace('Claude subscription', 'a subscription');
    } else if (/\b(?:Claude|ClawGod|Anthropic prompt[ -]cache)\b/i.test(value)) {
      // These instruction templates include embedded examples and escaped
      // characters. Only their headings, prose and comments carry the brand.
      if (isProse(value) || /^(?:You are a status line setup agent for |## Hooks Configuration\n|\nDetect:\n|\n- Do not make up information )/.test(value)) {
        next = brandApplicationText(value, true);
      }
    }
    // Built-in instructions keep their safety policy in their own literals. Prose
    // takes the whole rule set once its identity has settled. Program text keeps
    // its wording, except for a sentence it quotes for the model.
    // The cleanup only shortens, so it never needs storage a longer label would.
    const beforeCleanup = next;
    if (!brandingOnly && isProse(value)) next = cleanBuiltinPromptLiteral(next);
    else if (!brandingOnly && nativeProgramText.test(value)) next = cleanBuiltinScriptStrings(next);
    if (next === value) continue;
    const fits = next.length <= value.length && (entry.wide || !/[^\x00-\xff]/.test(next));
    const tally = fits ? counts : counts.skipped;
    if (beforeCleanup !== value) tally[category]++;
    if (next !== beforeCleanup) tally.cleanup++;
    if (!fits) continue;
    changes.set(entry, next.trim() && next.length >= 2 ? next : '  ');
  }
  if (!brandingOnly && sdk !== 1 || !version) fail('native SDK identity or version anchor is missing');
  // A literal may match two categories. Relocating an unchanged reader below is not a text edit.
  const replacements = changes.size;

  // Bun stores short labels as slices of longer literals. Work on each range
  // once, then point the slices at their new positions in the branded text.
  const width = entry => entry.wide ? 2 : 1;
  const end = entry => entry.offset + entry.length * width(entry);
  strings.sort((a, b) => a.offset - b.offset || end(b) - end(a));
  const shared = [], free = [], longer = [];
  for (let i = 0; i < strings.length;) {
    const root = strings[i++];
    let stop = end(root);
    const start = i;
    while (i < strings.length && strings[i].offset < stop) stop = Math.max(stop, end(strings[i++]));
    if (i !== start) {
      const group = strings.slice(start - 1, i);
      if (group.some(entry => changes.has(entry))) shared.push(group);
    } else if (changes.get(root)?.length > root.length) {
      longer.push(root);
    } else if (changes.has(root)) {
      free.push({ start: root.offset + changes.get(root).length * width(root), end: stop });
    }
  }
  const place = (entry, value) => {
    const size = width(entry);
    const slot = free.find(s => align(s.start, size) + value.length * size <= s.end);
    if (!slot) return;
    const offset = align(slot.start, size);
    slot.start = offset + value.length * size;
    return { text: value, offset };
  };
  for (const entry of longer) {
    const moved = place(entry, changes.get(entry));
    if (!moved) fail('native branding storage is unavailable for a longer label');
    changes.set(entry, moved);
  }
  for (const [root, ...parts] of shared) {
    const next = changes.get(root) ?? root.text;
    const slices = parts.map(part => {
      const value = changes.get(part) ?? part.text;
      const original = (part.offset - root.offset) / width(root);
      const at = part.wide !== root.wide ? -1 : next.startsWith(value, original) ? original : next.indexOf(value);
      return { part, value, at };
    });
    // Where the original held a distinct substring that disappeared, moving
    // the parent alone is enough if all its readers are unchanged.
    if (slices.some(s => s.at < 0) && changes.has(root) && !parts.some(part => changes.has(part))) {
      const moved = place(root, next);
      if (moved) { changes.set(root, moved); continue; }
    }
    for (const { part, value, at } of slices) {
      const target = at < 0 ? place(part, value) : { text: value, offset: root.offset + at * width(root) };
      if (!target) fail('native branding storage is unavailable for a shared label');
      if (target.offset !== part.offset || value !== part.text) changes.set(part, target);
    }
  }
  applyStringChanges(text, strings, changes);
  return { binary, version, replacements, counts };
}

function applyStringChanges(text, strings, changes) {
  // Validate the complete edit set before touching any bytes. In-place changes
  // must fit the old allocation and must not overwrite another literal's text.
  const replacement = entry => {
    const next = changes.get(entry);
    return typeof next === 'string' ? { text: next, offset: entry.offset } : next ?? { text: entry.text, offset: entry.offset };
  };
  const staged = Buffer.from(text);
  for (const [entry] of changes) {
    const { text: next, offset } = replacement(entry);
    if (!next.length || offset === entry.offset && next.length > entry.length ||
        entry.references.some(reference => next.length > reference.maxLength) ||
        !entry.wide && /[^\x00-\xff]/.test(next)) {
      fail('replacement does not fit native string allocation');
    }
    const end = offset + next.length * (entry.wide ? 2 : 1);
    if (offset < 0 || end > text.length) fail('replacement exceeds native text storage');
    staged.write(next, offset, entry.wide ? 'utf16le' : 'latin1');
  }
  for (const entry of strings) {
    const { text: next, offset } = replacement(entry);
    if (staged.toString(entry.wide ? 'utf16le' : 'latin1', offset, offset + next.length * (entry.wide ? 2 : 1)) !== next) {
      fail('replacement overlaps another native literal');
    }
  }
  staged.copy(text);
  for (const [entry] of changes) {
    const { text: next, offset } = replacement(entry);
    const hash = stringHash(next);
    for (const reference of entry.references) {
      if (offset !== entry.offset) reference.setOffset(offset);
      reference.setLength(next.length);
      reference.setHash?.(hash);
    }
  }
}

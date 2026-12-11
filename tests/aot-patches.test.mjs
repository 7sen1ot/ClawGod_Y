import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { patchAotIdentities, enableAotPreload } from '../src/native/aot-patches.mjs';
import { readNativeExecutable, readCompiledImage } from '../src/native/executable.mjs';

function fixture(positionIndependent = true) {
  const image = Buffer.alloc(8192);
  image.write('BUNAOT01'); image.writeBigUInt64LE(BigInt(image.length), 32);
  image.writeUInt32LE(5, 72); image[93] = Number(positionIndependent);
  const setSection = (id, offset, size) => {
    image.writeUInt32LE(offset, 112 + id * 8); image.writeUInt32LE(size, 116 + id * 8);
  };
  setSection(11, 576, 4); setSection(12, 592, 16); setSection(13, 1024, 7168);
  setSection(15, 608, 12); setSection(17, 624, positionIndependent ? 8 : 24);
  image.writeUInt32LE(1, 564); image.writeUInt32LE(1, 572);
  const prompt = '# Executing actions with care\n' + 'Original application rules. '.repeat(80);
  Buffer.from(prompt, 'utf16le').copy(image, 1024);
  const hash = text => Number(Bun.hash.rapidhash(text) & 0xffffffn) || 0x800000;
  image.writeUInt32LE(0x39000000, 576); // listed UTF-16 literal, with cached hash
  image.writeUInt32LE(0, 592); image.writeUInt32LE(0, 596);
  image.writeUInt32LE(prompt.length, 600); image.writeUInt32LE(hash(prompt), 604);
  image.writeUInt32LE(0x39000000, 612); // the same literal through the constants table
  const version = '2.1.341 (Claude Code)', versionOffset = 5000;
  image.write(version, 1024 + versionOffset, 'latin1');
  image.writeUInt32LE(versionOffset * 128 + version.length, 608);
  image.writeUInt32LE(hash(version), 616);
  const identity = "You are a Claude agent, built on Anthropic's Claude Agent SDK.", identityOffset = 5100;
  image.write(identity, 1024 + identityOffset, 'latin1');
  if (positionIndependent) {
    image.writeUInt32LE(identityOffset * 256 + identity.length, 624);
    image.writeUInt32LE((0x10000000 | hash(identity)) >>> 0, 628);
  } else {
    image.writeBigUInt64LE(0x10000000n, 56);
    image.writeUInt32LE(1, 624); image.writeUInt32LE(identity.length, 628);
    image.writeBigUInt64LE(0x10000000n + BigInt(1024 + identityOffset), 632);
    image.writeUInt32LE(((hash(identity) << 8) | 0x8c) >>> 0, 640);
  }

  // Exercise every optional record preceding HAS_COMPILED_PROGRAM.
  const flags = (1 << 14) | 16 | 32 | 64 | 128 | 256 | 512 | 2048 | 4096;
  const moduleName = Buffer.from('/$bunfs/root/cli\0'), argv = Buffer.from('--zero-fill-buffers --no-env-options\0');
  const table = image.length + moduleName.length, record = table + 52 + 4 + 4 + 8 + 4 + 8 + 12 + 8;
  const trailer = Buffer.from('\n---- Bun! ----\n');
  const offsetsAt = record + 16 + argv.length, payload = Buffer.alloc(offsetsAt + 32 + trailer.length);
  image.copy(payload); moduleName.copy(payload, image.length); argv.copy(payload, record + 16);
  payload.writeUInt32LE(image.length, table); payload.writeUInt32LE(moduleName.length - 1, table + 4);
  payload[table + 49] = 1;
  payload.writeUInt32LE(0, record); payload.writeUInt32LE(image.length, record + 4);
  payload.writeUInt32LE(table, offsetsAt + 8); payload.writeUInt32LE(52, offsetsAt + 12);
  payload.writeUInt32LE(record + 16, offsetsAt + 20); payload.writeUInt32LE(argv.length - 1, offsetsAt + 24);
  payload.writeUInt32LE(flags, offsetsAt + 28); trailer.copy(payload, offsetsAt + 32);
  const header = Buffer.alloc(138);
  header.write('MZ'); header.writeUInt32LE(64, 60); header.write('PE\0\0', 64);
  header.writeUInt16LE(0x8664, 68); header.writeUInt16LE(1, 70); header.writeUInt16LE(2, 84);
  header.writeUInt16LE(0x20b, 88); header.write('.bun', 90);
  header.writeUInt32LE(payload.length + 8, 106); header.writeUInt32LE(130, 110);
  header.writeBigUInt64LE(BigInt(payload.length), 130);
  return Buffer.concat([header, payload]);
}

test('AOT updates native identity and version lengths and cached hashes without using a prompt string slot', () => {
  for (const positionIndependent of [true, false]) {
    const original = fixture(positionIndependent), before = Buffer.from(original);
    const result = patchAotIdentities(original);
    assert.deepEqual(original, before, 'the downloaded executable stays intact');
    assert.equal(result.binary.length, original.length);
    const { payload, offsets } = readNativeExecutable(result.binary);
    const image = readCompiledImage(payload, offsets);
    const prompt = image.toString('utf16le', 1024, 1024 + image.readUInt32LE(600) * 2);
    assert.ok(prompt.includes('Original application rules'));
    assert.equal(image.toString('latin1', 1024 + 5000, 1024 + 5000 + (image.readUInt32LE(608) & 127)), '2.1.341 (ClawGod_Y)');
    const identity = "You are an agent, built on Anthropic's Claude Agent SDK.";
    assert.equal(positionIndependent ? image.readUInt32LE(624) & 255 : image.readUInt32LE(628), identity.length);
    assert.equal(image.toString('latin1', 1024 + 5100, 1024 + 5100 + identity.length), identity);
    const hash = Number(Bun.hash.rapidhash(Buffer.from(identity, 'latin1')) & 0xffffffn);
    assert.equal(positionIndependent ? image.readUInt32LE(628) & 0xffffff : image.readUInt32LE(640) >>> 8, hash);
  }
});

test('AOT preload preserves native image offsets and startup flags while appending a real module', () => {
  const { payload } = readNativeExecutable(fixture());
  const header = Buffer.alloc(520), pe = 64, optional = pe + 24, section = optional + 240;
  header.write('MZ'); header.writeUInt32LE(pe, 60); header.write('PE\0\0', pe);
  header.writeUInt16LE(0x8664, pe + 4); header.writeUInt16LE(1, pe + 6); header.writeUInt16LE(240, pe + 20);
  header.writeUInt16LE(0x20b, optional); header.writeUInt32LE(4096, optional + 32); header.writeUInt32LE(512, optional + 36);
  header.write('.bun', section); header.writeUInt32LE(payload.length + 8, section + 8); header.writeUInt32LE(4096, section + 12);
  header.writeUInt32LE(payload.length + 8, section + 16); header.writeUInt32LE(512, section + 20);
  header.writeBigUInt64LE(BigInt(payload.length), 512);
  const binary = Buffer.concat([header, payload]), before = Buffer.from(binary);
  const patched = enableAotPreload(binary, 'C:\\profile space\\中文\\aot-runtime.mjs');
  assert.deepEqual(binary, before);
  const original = readNativeExecutable(binary), next = readNativeExecutable(patched);
  assert.equal(next.offsets.modules_size, original.offsets.modules_size + 52);
  assert.equal(next.offsets.flags, original.offsets.flags & ~16);
  assert.deepEqual(next.payload.subarray(next.offsets.modules_offset, next.offsets.modules_offset + 52),
    original.payload.subarray(original.offsets.modules_offset, original.offsets.modules_offset + 52));
  const fields = next.payload.subarray(next.payload.length - 48, next.payload.length - 16);
  const argv = next.payload.toString('utf8', fields.readUInt32LE(20), fields.readUInt32LE(20) + fields.readUInt32LE(24));
  assert.equal(argv, '--zero-fill-buffers --no-env-options --preload=/$bunfs/root/__clawgod_preload.mjs');
  const at = next.offsets.modules_offset + 52;
  const source = next.payload.toString('ascii', next.payload.readUInt32LE(at + 8), next.payload.readUInt32LE(at + 8) + next.payload.readUInt32LE(at + 12));
  assert.ok(source.includes('profile space'));
  assert.ok(source.includes('\\u4e2d\\u6587'));
  assert.match(source, /pathToFileURL/);
  const image = readCompiledImage(next.payload, next.offsets);
  assert.equal(image[89], 0); assert.equal(image[92] & 1, 1);
  assert.deepEqual(image.subarray(576), readCompiledImage(original.payload, original.offsets).subarray(576));
  assert.throws(() => enableAotPreload(patched, 'C:\\runtime.mjs'), /already embedded/);
});

test('AOT rejects unsupported formats, missing identity anchors and overlapping literals', () => {
  const corrupt = change => {
    const binary = fixture(), { payload, offsets } = readNativeExecutable(binary);
    change(readCompiledImage(payload, offsets));
    return binary;
  };
  assert.throws(() => patchAotIdentities(corrupt(image => image.writeUInt32LE(6, 72))), /unsupported image format 6/);
  assert.throws(() => patchAotIdentities(corrupt(image => image[93] = 2)), /unsupported image string layout/);
  assert.throws(() => patchAotIdentities(corrupt(image => image.writeUInt32LE(64 * 128 + 20, 608))), /version anchor/);
  assert.throws(() => patchAotIdentities(corrupt(image => image[1024 + 5100] = 88)), /SDK identity/);
  assert.throws(() => patchAotIdentities(corrupt(image => {
    image.writeUInt32LE(16, 116 + 17 * 8);
    image.writeUInt32LE(5101 * 256 + 10, 632); image.writeUInt32LE(0x10000000, 636);
  })), /overlaps/);
  assert.throws(() => patchAotIdentities(corrupt(image => image.writeUInt32LE(0xffffffff, 112 + 13 * 8))), /out of bounds/);
});

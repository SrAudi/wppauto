'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { remuxWebmToOgg, isOggBuffer, isWebmBuffer, getOpusPacketSamples } = require('../../src/utils/webm-to-ogg');

/**
 * Monta um buffer EBML/WebM mínimo válido com trilha A_OPUS contendo os pacotes fornecidos.
 */
function encodeEbmlVintLength(len) {
  if (len < 0x7f) return Buffer.from([0x80 | len]);
  if (len < 0x3fff) return Buffer.from([0x40 | (len >> 8), len & 0xff]);
  return Buffer.from([0x20 | (len >> 16), (len >> 8) & 0xff, len & 0xff]);
}

function ebmlElement(idBytes, payload) {
  const id = Buffer.from(idBytes);
  const data = Buffer.isBuffer(payload) ? payload : Buffer.concat(payload);
  return Buffer.concat([id, encodeEbmlVintLength(data.length), data]);
}

function buildMinimalWebmOpus(opusPackets, { channels = 1, preSkip = 312 } = {}) {
  const ebmlHeader = ebmlElement([0x1a, 0x45, 0xdf, 0xa3], [
    ebmlElement([0x42, 0x82], Buffer.from('webm', 'ascii')),
  ]);

  const opusHead = Buffer.alloc(19);
  opusHead.write('OpusHead', 0, 'ascii');
  opusHead[8] = 1; // version
  opusHead[9] = channels;
  opusHead.writeUInt16LE(preSkip, 10);
  opusHead.writeUInt32LE(48000, 12);
  opusHead.writeInt16LE(0, 16);
  opusHead[18] = 0;

  const trackEntry = ebmlElement([0xae], [
    ebmlElement([0xd7], Buffer.from([1])), // TrackNumber = 1
    ebmlElement([0x83], Buffer.from([2])), // TrackType = audio
    ebmlElement([0x86], Buffer.from('A_OPUS', 'ascii')), // CodecID
    ebmlElement([0x63, 0xa2], opusHead), // CodecPrivate
  ]);
  const tracks = ebmlElement([0x16, 0x54, 0xae, 0x6b], [trackEntry]);

  const blocks = opusPackets.map((pkt, idx) => {
    const header = Buffer.alloc(4);
    header[0] = 0x81; // track 1 as VINT
    header.writeInt16BE(idx * 20, 1); // relative timecode ms
    header[3] = 0x80; // keyframe, no lacing
    return ebmlElement([0xa3], Buffer.concat([header, pkt]));
  });

  const cluster = ebmlElement([0x1f, 0x43, 0xb6, 0x75], [
    ebmlElement([0xe7], Buffer.from([0])), // Timecode 0
    ...blocks,
  ]);

  const segment = ebmlElement([0x18, 0x53, 0x80, 0x67], [tracks, cluster]);
  return Buffer.concat([ebmlHeader, segment]);
}

/** Calcula Ogg CRC-32 (RFC 3533, polinômio 0x04C11DB7, MSB-first, init 0, sem XOR final). */
function computeOggCrc(pageBuf) {
  const copy = Buffer.from(pageBuf);
  copy.writeUInt32LE(0, 22);
  let crc = 0;
  for (let i = 0; i < copy.length; i += 1) {
    crc ^= (copy[i] << 24);
    for (let b = 0; b < 8; b += 1) {
      crc = (crc & 0x80000000) ? ((crc << 1) ^ 0x04c11db7) : (crc << 1);
    }
  }
  return crc >>> 0;
}

function parseOggPages(buf) {
  const pages = [];
  let off = 0;
  while (off < buf.length) {
    assert.equal(buf.subarray(off, off + 4).toString('ascii'), 'OggS');
    const version = buf[off + 4];
    const headerType = buf[off + 5];
    const granuleLow = buf.readUInt32LE(off + 6);
    const granuleHigh = buf.readUInt32LE(off + 10);
    const granule = granuleLow + granuleHigh * 0x100000000;
    const serial = buf.readUInt32LE(off + 14);
    const seq = buf.readUInt32LE(off + 18);
    const storedCrc = buf.readUInt32LE(off + 22);
    const numSegs = buf[off + 26];
    let bodyLen = 0;
    for (let i = 0; i < numSegs; i += 1) bodyLen += buf[off + 27 + i];
    const totalLen = 27 + numSegs + bodyLen;
    const pageSlice = buf.subarray(off, off + totalLen);
    const computedCrc = computeOggCrc(pageSlice);
    const body = pageSlice.subarray(27 + numSegs);
    pages.push({ version, headerType, granule, serial, seq, storedCrc, computedCrc, body });
    off += totalLen;
  }
  return pages;
}

test('getOpusPacketSamples decodifica duração de frames Opus de 20ms (960 samples a 48kHz)', () => {
  // TOC byte 0x78 => config 15 (CELT/Hybrid 20ms => 960), stereo=0, code=0 (1 frame)
  // TOC byte 0xFC => config 31 (CELT FB 20ms => 960), stereo=1, code=0 (1 frame)
  assert.equal(getOpusPacketSamples(Buffer.from([0x78, 0x01, 0x02])), 960);
  assert.equal(getOpusPacketSamples(Buffer.from([0xfc, 0xaa, 0xbb])), 960);
  // code=1 (2 frames iguais de 20ms = 1920)
  assert.equal(getOpusPacketSamples(Buffer.from([0x79, 0x01, 0x02])), 1920);
});

test('remuxWebmToOgg converte WebM/Opus em OGG/Opus RFC 7845 válido com CRCs e duração corretos', () => {
  // 50 pacotes Opus de 20ms cada = 1.0 segundo
  const packets = Array.from({ length: 50 }, (_, i) => Buffer.from([0x78, i & 0xff, 0x42, 0x99]));
  const webm = buildMinimalWebmOpus(packets, { channels: 1, preSkip: 312 });

  assert.equal(isWebmBuffer(webm), true);
  assert.equal(isOggBuffer(webm), false);

  const result = remuxWebmToOgg(webm);
  assert.equal(result.ok, true);
  assert.equal(isOggBuffer(result.buffer), true);
  assert.equal(Math.round(result.durationSeconds), 1);

  const pages = parseOggPages(result.buffer);
  assert.ok(pages.length >= 3, 'Deve conter OpusHead, OpusTags e ao menos 1 página de áudio');

  // Todas as páginas devem ter CRC-32 Ogg válido e número sequencial contínuo
  pages.forEach((p, idx) => {
    assert.equal(p.version, 0);
    assert.equal(p.seq, idx);
    assert.equal(p.storedCrc, p.computedCrc, `CRC inválido na página ${idx}`);
  });

  // Página 0: BOS + OpusHead
  assert.equal(pages[0].headerType & 0x02, 0x02);
  assert.equal(pages[0].body.subarray(0, 8).toString('ascii'), 'OpusHead');
  assert.equal(pages[0].body[9], 1); // channels

  // Página 1: OpusTags
  assert.equal(pages[1].body.subarray(0, 8).toString('ascii'), 'OpusTags');

  // Última página: EOS + granule >= 50 * 960
  const last = pages[pages.length - 1];
  assert.equal(last.headerType & 0x04, 0x04);
  assert.equal(last.granule, 50 * 960 + 312);
});

test('remuxWebmToOgg suporta Segment e Cluster com tamanho indefinido (padrão MediaRecorder do Edge/Chrome)', () => {
  const ebmlHeader = ebmlElement([0x1a, 0x45, 0xdf, 0xa3], [
    ebmlElement([0x42, 0x82], Buffer.from('webm', 'ascii')),
  ]);
  const trackEntry = ebmlElement([0xae], [
    ebmlElement([0xd7], Buffer.from([1])),
    ebmlElement([0x83], Buffer.from([2])),
    ebmlElement([0x86], Buffer.from('A_OPUS', 'ascii')),
  ]);
  const tracks = ebmlElement([0x16, 0x54, 0xae, 0x6b], [trackEntry]);

  const makeSimpleBlock = (idx) => {
    const header = Buffer.from([0x81, 0x00, idx * 20, 0x80]);
    const opusPkt = Buffer.from([0x78, idx + 1, 0x55]);
    return ebmlElement([0xa3], Buffer.concat([header, opusPkt]));
  };

  // Segment e Clusters com tamanho indefinido (0x01ffffffffffffff e 0xff)
  const unknownSize8 = Buffer.from([0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
  const cluster1 = Buffer.concat([
    Buffer.from([0x1f, 0x43, 0xb6, 0x75, 0xff]),
    ebmlElement([0xe7], Buffer.from([0])),
    makeSimpleBlock(0),
    makeSimpleBlock(1),
  ]);
  const cluster2 = Buffer.concat([
    Buffer.from([0x1f, 0x43, 0xb6, 0x75, 0xff]),
    ebmlElement([0xe7], Buffer.from([40])),
    makeSimpleBlock(2),
  ]);

  const streamedWebm = Buffer.concat([
    ebmlHeader,
    Buffer.from([0x18, 0x53, 0x80, 0x67]),
    unknownSize8,
    tracks,
    cluster1,
    cluster2,
  ]);

  const res = remuxWebmToOgg(streamedWebm);
  assert.equal(res.ok, true);
  assert.equal(res.packetCount, 3);
  const pages = parseOggPages(res.buffer);
  pages.forEach((p) => assert.equal(p.storedCrc, p.computedCrc));
  assert.equal(pages.at(-1).headerType & 0x04, 0x04);
});

test('remuxWebmToOgg faz passthrough para buffer que já é OGG e rejeita buffer inválido', () => {
  const fakeOgg = Buffer.from('OggS\x00\x02rest-of-ogg', 'binary');
  const pass = remuxWebmToOgg(fakeOgg);
  assert.equal(pass.ok, true);
  assert.equal(pass.passthrough, true);
  assert.deepEqual(pass.buffer, fakeOgg);

  const invalid = remuxWebmToOgg(Buffer.from('not-a-media-file'));
  assert.equal(invalid.ok, false);
});

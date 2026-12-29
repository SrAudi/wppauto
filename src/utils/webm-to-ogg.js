'use strict';

/**
 * utils/webm-to-ogg.js — Remux puro em JavaScript de WebM/Opus (MediaRecorder do Edge/Chrome)
 * para OGG/Opus RFC 7845 (formato nativo de mensagem de voz PTT do WhatsApp).
 *
 * Não requer ffmpeg nem binários externos: extrai os pacotes Opus intactos do contêiner
 * Matroska/WebM (incluindo Segment/Cluster de tamanho indefinido) e reempacota em páginas OggS
 * com cabeçalhos OpusHead + OpusTags, granule positions exatos a 48kHz e CRC-32 Ogg.
 */

const crypto = require('crypto');

const OGG_CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let r = i << 24;
    for (let j = 0; j < 8; j += 1) {
      r = (r & 0x80000000) ? ((r << 1) ^ 0x04c11db7) : (r << 1);
    }
    table[i] = r >>> 0;
  }
  return table;
})();

const SEGMENT_CHILD_IDS = new Set([
  0x114d9b74, // SeekHead
  0x1549a966, // Info
  0x1654ae6b, // Tracks
  0x1f43b675, // Cluster
  0x1c53bb6b, // Cues
  0x1941a469, // Attachments
  0x1043a770, // Chapters
  0x1254c367, // Tags
]);

function isOggBuffer(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 4 &&
    buf[0] === 0x4f && buf[1] === 0x67 && buf[2] === 0x67 && buf[3] === 0x53; // "OggS"
}

function isWebmBuffer(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 4 &&
    buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3; // EBML header
}

function readElementId(buf, offset) {
  if (offset >= buf.length) return null;
  const first = buf[offset];
  if (first === 0) return null;
  let len = 1;
  let mask = 0x80;
  while (len <= 4 && (first & mask) === 0) {
    mask >>= 1;
    len += 1;
  }
  if (len > 4 || offset + len > buf.length) return null;
  let id = 0;
  for (let i = 0; i < len; i += 1) {
    id = (id * 256) + buf[offset + i];
  }
  return { id, length: len };
}

function readVint(buf, offset) {
  if (offset >= buf.length) return null;
  const first = buf[offset];
  if (first === 0) return null;
  let len = 1;
  let mask = 0x80;
  while (len <= 8 && (first & mask) === 0) {
    mask >>= 1;
    len += 1;
  }
  if (len > 8 || offset + len > buf.length) return null;

  let value = first & (mask - 1);
  let allOnes = (value === (mask - 1));
  for (let i = 1; i < len; i += 1) {
    const b = buf[offset + i];
    if (b !== 0xff) allOnes = false;
    value = value * 256 + b;
  }
  return { value: allOnes ? null : value, length: len, unknown: allOnes };
}

function readUint(buf, start, end) {
  let val = 0;
  for (let i = start; i < end; i += 1) {
    val = val * 256 + buf[i];
  }
  return val;
}

function readFloat(buf, start, end) {
  const len = end - start;
  if (len === 4) return buf.readFloatBE(start);
  if (len === 8) return buf.readDoubleBE(start);
  return 0;
}

function parseTrackEntry(buf, start, end) {
  const track = {
    number: null,
    type: null,
    codecId: '',
    codecPrivate: null,
    codecDelayNs: 0,
    channels: 1,
    sampleRate: 48000,
  };
  let pos = start;
  while (pos < end) {
    const idInfo = readElementId(buf, pos);
    if (!idInfo) break;
    const sizeInfo = readVint(buf, pos + idInfo.length);
    if (!sizeInfo) break;
    const dataStart = pos + idInfo.length + sizeInfo.length;
    const dataEnd = sizeInfo.unknown ? end : Math.min(end, dataStart + sizeInfo.value);

    if (idInfo.id === 0xd7) {
      track.number = readUint(buf, dataStart, dataEnd);
    } else if (idInfo.id === 0x83) {
      track.type = readUint(buf, dataStart, dataEnd);
    } else if (idInfo.id === 0x86) {
      track.codecId = buf.subarray(dataStart, dataEnd).toString('ascii').replace(/\0+$/, '');
    } else if (idInfo.id === 0x63a2) {
      track.codecPrivate = Buffer.from(buf.subarray(dataStart, dataEnd));
    } else if (idInfo.id === 0x56aa) {
      track.codecDelayNs = readUint(buf, dataStart, dataEnd);
    } else if (idInfo.id === 0xe1) {
      // Audio sub-element
      let aPos = dataStart;
      while (aPos < dataEnd) {
        const aId = readElementId(buf, aPos);
        if (!aId) break;
        const aSize = readVint(buf, aPos + aId.length);
        if (!aSize) break;
        const aStart = aPos + aId.length + aSize.length;
        const aEnd = aSize.unknown ? dataEnd : Math.min(dataEnd, aStart + aSize.value);
        if (aId.id === 0x9f) track.channels = readUint(buf, aStart, aEnd) || 1;
        else if (aId.id === 0xb5) track.sampleRate = Math.round(readFloat(buf, aStart, aEnd)) || 48000;
        if (aEnd <= aPos) break;
        aPos = aEnd;
      }
    }

    if (dataEnd <= pos) break;
    pos = dataEnd;
  }
  return track;
}

function parseTracks(buf, start, end) {
  const tracks = [];
  let pos = start;
  while (pos < end) {
    const idInfo = readElementId(buf, pos);
    if (!idInfo) break;
    const sizeInfo = readVint(buf, pos + idInfo.length);
    if (!sizeInfo) break;
    const dataStart = pos + idInfo.length + sizeInfo.length;
    const dataEnd = sizeInfo.unknown ? end : Math.min(end, dataStart + sizeInfo.value);
    if (idInfo.id === 0xae) {
      tracks.push(parseTrackEntry(buf, dataStart, dataEnd));
    }
    if (dataEnd <= pos) break;
    pos = dataEnd;
  }
  return tracks;
}

function extractPacketsFromBlock(buf, start, end, expectedTrackNumber, outPackets) {
  const trackVint = readVint(buf, start);
  if (!trackVint || trackVint.unknown) return;
  if (expectedTrackNumber != null && trackVint.value !== expectedTrackNumber) return;

  let pos = start + trackVint.length;
  if (pos + 3 > end) return;
  // 2 bytes relative timecode + 1 byte flags
  const flags = buf[pos + 2];
  pos += 3;

  const lacing = (flags >> 1) & 0x03;
  if (lacing === 0) {
    if (pos < end) outPackets.push(buf.subarray(pos, end));
    return;
  }

  if (pos >= end) return;
  const numFrames = buf[pos] + 1;
  pos += 1;

  if (lacing === 2) {
    // Fixed-size lacing
    const remaining = end - pos;
    const frameSize = Math.floor(remaining / numFrames);
    if (frameSize <= 0) return;
    for (let i = 0; i < numFrames; i += 1) {
      const fStart = pos + i * frameSize;
      const fEnd = Math.min(end, fStart + frameSize);
      if (fStart < fEnd) outPackets.push(buf.subarray(fStart, fEnd));
    }
    return;
  }

  const sizes = [];
  if (lacing === 1) {
    // Xiph lacing
    for (let i = 0; i < numFrames - 1 && pos < end; i += 1) {
      let sz = 0;
      while (pos < end) {
        const b = buf[pos];
        pos += 1;
        sz += b;
        if (b < 255) break;
      }
      sizes.push(sz);
    }
  } else if (lacing === 3) {
    // EBML lacing
    const first = readVint(buf, pos);
    if (!first || first.unknown) return;
    pos += first.length;
    let prev = first.value;
    sizes.push(prev);
    for (let i = 1; i < numFrames - 1 && pos < end; i += 1) {
      const deltaVint = readVint(buf, pos);
      if (!deltaVint || deltaVint.unknown) return;
      pos += deltaVint.length;
      const bias = Math.pow(2, 7 * deltaVint.length - 1) - 1;
      prev += (deltaVint.value - bias);
      if (prev < 0) return;
      sizes.push(prev);
    }
  }

  let cursor = pos;
  for (let i = 0; i < sizes.length; i += 1) {
    const fEnd = Math.min(end, cursor + sizes[i]);
    if (cursor < fEnd) outPackets.push(buf.subarray(cursor, fEnd));
    cursor = fEnd;
  }
  if (cursor < end) {
    outPackets.push(buf.subarray(cursor, end));
  }
}

function parseCluster(buf, start, end, opusTrackNumber, outPackets) {
  let pos = start;
  while (pos < end) {
    const idInfo = readElementId(buf, pos);
    if (!idInfo) break;
    // Se o Cluster tinha tamanho indefinido e encontramos o próximo elemento de nível Segment, encerramos o Cluster
    if (SEGMENT_CHILD_IDS.has(idInfo.id)) {
      return pos;
    }
    const sizeInfo = readVint(buf, pos + idInfo.length);
    if (!sizeInfo) break;
    const dataStart = pos + idInfo.length + sizeInfo.length;
    const dataEnd = sizeInfo.unknown ? end : Math.min(end, dataStart + sizeInfo.value);

    if (idInfo.id === 0xa3) {
      // SimpleBlock
      extractPacketsFromBlock(buf, dataStart, dataEnd, opusTrackNumber, outPackets);
    } else if (idInfo.id === 0xa0) {
      // BlockGroup -> localizar Block (0xA1)
      let bgPos = dataStart;
      while (bgPos < dataEnd) {
        const bgId = readElementId(buf, bgPos);
        if (!bgId) break;
        const bgSize = readVint(buf, bgPos + bgId.length);
        if (!bgSize) break;
        const bgStart = bgPos + bgId.length + bgSize.length;
        const bgEnd = bgSize.unknown ? dataEnd : Math.min(dataEnd, bgStart + bgSize.value);
        if (bgId.id === 0xa1) {
          extractPacketsFromBlock(buf, bgStart, bgEnd, opusTrackNumber, outPackets);
        }
        if (bgEnd <= bgPos) break;
        bgPos = bgEnd;
      }
    }

    if (dataEnd <= pos) break;
    pos = dataEnd;
  }
  return pos;
}

/**
 * Decodifica o número de amostras a 48kHz contidas em um pacote Opus (RFC 6716 §3.1).
 */
function getOpusPacketSamples(pkt) {
  if (!pkt || pkt.length < 1) return 960;
  const toc = pkt[0];
  const config = toc >> 3;
  let frameSamples;
  if (config < 12) {
    // SILK-only: 10, 20, 40, 60 ms
    frameSamples = [480, 960, 1920, 2880][config & 0x03];
  } else if (config < 16) {
    // Hybrid: 10, 20 ms
    frameSamples = [480, 960][config & 0x01];
  } else {
    // CELT-only: 2.5, 5, 10, 20 ms
    frameSamples = [120, 240, 480, 960][config & 0x03];
  }

  const code = toc & 0x03;
  let frameCount = 1;
  if (code === 1 || code === 2) {
    frameCount = 2;
  } else if (code === 3 && pkt.length >= 2) {
    frameCount = Math.max(1, pkt[1] & 0x3f);
  }
  return frameSamples * frameCount;
}

function buildOpusHead(track) {
  if (
    track &&
    Buffer.isBuffer(track.codecPrivate) &&
    track.codecPrivate.length >= 19 &&
    track.codecPrivate.subarray(0, 8).toString('ascii') === 'OpusHead'
  ) {
    return Buffer.from(track.codecPrivate);
  }
  const channels = Math.max(1, Math.min(2, (track && track.channels) || 1));
  const preSkip = track && track.codecDelayNs > 0
    ? Math.round((track.codecDelayNs * 48000) / 1e9)
    : 312;
  const sampleRate = (track && track.sampleRate) || 48000;

  const head = Buffer.alloc(19);
  head.write('OpusHead', 0, 'ascii');
  head[8] = 1; // versão RFC 7845
  head[9] = channels;
  head.writeUInt16LE(preSkip & 0xffff, 10);
  head.writeUInt32LE(sampleRate >>> 0, 12);
  head.writeInt16LE(0, 16); // output gain
  head[18] = 0; // channel mapping family
  return head;
}

function buildOpusTags(vendor = 'WPPHelpdesk') {
  const vendorBuf = Buffer.from(vendor, 'utf8');
  const buf = Buffer.alloc(8 + 4 + vendorBuf.length + 4);
  buf.write('OpusTags', 0, 'ascii');
  buf.writeUInt32LE(vendorBuf.length, 8);
  vendorBuf.copy(buf, 12);
  buf.writeUInt32LE(0, 12 + vendorBuf.length); // 0 user comments
  return buf;
}

function computeOggCrc(page) {
  let crc = 0;
  for (let i = 0; i < page.length; i += 1) {
    crc = ((crc << 8) ^ OGG_CRC_TABLE[((crc >>> 24) ^ page[i]) & 0xff]) >>> 0;
  }
  return crc >>> 0;
}

function createOggPage({ headerType, granulePosition, serial, sequenceNumber, segments, body }) {
  const page = Buffer.alloc(27 + segments.length + body.length);
  page.write('OggS', 0, 'ascii');
  page[4] = 0; // stream_structure_version
  page[5] = headerType & 0xff;
  const granuleBig = BigInt(granulePosition);
  page.writeBigUInt64LE(granuleBig, 6);
  page.writeUInt32LE(serial >>> 0, 14);
  page.writeUInt32LE(sequenceNumber >>> 0, 18);
  page.writeUInt32LE(0, 22); // CRC zerado antes do cálculo
  page[26] = segments.length;
  for (let i = 0; i < segments.length; i += 1) {
    page[27 + i] = segments[i];
  }
  body.copy(page, 27 + segments.length);
  const crc = computeOggCrc(page);
  page.writeUInt32LE(crc, 22);
  return page;
}

function remuxWebmToOgg(inputBuf) {
  if (!Buffer.isBuffer(inputBuf) || inputBuf.length < 16) {
    return { ok: false, reason: 'buffer_invalido' };
  }
  if (isOggBuffer(inputBuf)) {
    return { ok: true, passthrough: true, buffer: inputBuf, durationSeconds: null };
  }
  if (!isWebmBuffer(inputBuf)) {
    return { ok: false, reason: 'nao_e_webm' };
  }

  let opusTrack = null;
  const packets = [];

  let pos = 0;
  while (pos < inputBuf.length) {
    const idInfo = readElementId(inputBuf, pos);
    if (!idInfo) break;
    const sizeInfo = readVint(inputBuf, pos + idInfo.length);
    if (!sizeInfo) break;
    const dataStart = pos + idInfo.length + sizeInfo.length;
    const dataEnd = sizeInfo.unknown ? inputBuf.length : Math.min(inputBuf.length, dataStart + sizeInfo.value);

    if (idInfo.id === 0x18538067) {
      // Segment
      let segPos = dataStart;
      while (segPos < dataEnd) {
        const sId = readElementId(inputBuf, segPos);
        if (!sId) break;
        const sSize = readVint(inputBuf, segPos + sId.length);
        if (!sSize) break;
        const sStart = segPos + sId.length + sSize.length;
        const sEnd = sSize.unknown ? dataEnd : Math.min(dataEnd, sStart + sSize.value);

        if (sId.id === 0x1654ae6b) {
          const tracks = parseTracks(inputBuf, sStart, sEnd);
          const found = tracks.find((t) => t.codecId === 'A_OPUS');
          if (found) opusTrack = found;
          segPos = sEnd;
        } else if (sId.id === 0x1f43b675) {
          const nextPos = parseCluster(inputBuf, sStart, sEnd, opusTrack ? opusTrack.number : null, packets);
          segPos = sSize.unknown ? nextPos : sEnd;
        } else {
          if (sSize.unknown) break;
          segPos = sEnd;
        }
        if (segPos <= sStart && sSize.unknown) break;
      }
      pos = dataEnd;
    } else {
      if (sizeInfo.unknown) break;
      pos = dataEnd;
    }
    if (pos <= dataStart && sizeInfo.unknown) break;
  }

  if (!opusTrack || packets.length === 0) {
    return { ok: false, reason: 'sem_pacotes_opus' };
  }

  const opusHead = buildOpusHead(opusTrack);
  const preSkip = opusHead.readUInt16LE(10);
  const opusTags = buildOpusTags();
  const serial = crypto.randomBytes(4).readUInt32LE(0);

  const pages = [];
  let seq = 0;

  const packSingleHeaderPage = (payload, headerType) => {
    const segs = [];
    let rem = payload.length;
    while (rem >= 255) {
      segs.push(255);
      rem -= 255;
    }
    segs.push(rem);
    pages.push(createOggPage({
      headerType,
      granulePosition: 0,
      serial,
      sequenceNumber: seq,
      segments: segs,
      body: payload,
    }));
    seq += 1;
  };

  // Página 0: BOS + OpusHead
  packSingleHeaderPage(opusHead, 0x02);
  // Página 1: OpusTags
  packSingleHeaderPage(opusTags, 0x00);

  // Páginas de áudio
  let totalSamples = 0;
  let currentSegs = [];
  let currentChunks = [];
  let currentPacketsInPage = 0;
  let currentGranule = preSkip;
  let continuedPacket = false;

  const flushAudioPage = (isEos) => {
    if (currentSegs.length === 0) return;
    let headerType = 0x00;
    if (continuedPacket) headerType |= 0x01;
    if (isEos) headerType |= 0x04;
    pages.push(createOggPage({
      headerType,
      granulePosition: currentGranule,
      serial,
      sequenceNumber: seq,
      segments: currentSegs,
      body: Buffer.concat(currentChunks),
    }));
    seq += 1;
    currentSegs = [];
    currentChunks = [];
    currentPacketsInPage = 0;
    continuedPacket = false;
  };

  for (let i = 0; i < packets.length; i += 1) {
    const pkt = packets[i];
    const pktSamples = getOpusPacketSamples(pkt);
    const pktSegs = [];
    let rem = pkt.length;
    while (rem >= 255) {
      pktSegs.push(255);
      rem -= 255;
    }
    pktSegs.push(rem);

    // Se o pacote não cabe na página atual (máx 255 segmentos ou 50 pacotes ~ 1s), fecha a página atual antes
    if (currentSegs.length > 0 && (currentSegs.length + pktSegs.length > 255 || currentPacketsInPage >= 50)) {
      flushAudioPage(false);
    }

    // Caso raro: um único pacote excede 255 segmentos (~65KB)
    if (pktSegs.length > 255) {
      let segOffset = 0;
      let byteOffset = 0;
      while (segOffset < pktSegs.length) {
        const take = Math.min(255, pktSegs.length - segOffset);
        const sliceSegs = pktSegs.slice(segOffset, segOffset + take);
        const sliceBytes = sliceSegs.reduce((a, b) => a + b, 0);
        const isLastPart = segOffset + take >= pktSegs.length;
        const isFinalEos = isLastPart && i === packets.length - 1;
        if (isLastPart) {
          totalSamples += pktSamples;
          currentGranule = preSkip + totalSamples;
        }
        pages.push(createOggPage({
          headerType: (segOffset > 0 ? 0x01 : 0x00) | (isFinalEos ? 0x04 : 0x00),
          granulePosition: isLastPart ? currentGranule : BigInt('0xffffffffffffffff'),
          serial,
          sequenceNumber: seq,
          segments: sliceSegs,
          body: pkt.subarray(byteOffset, byteOffset + sliceBytes),
        }));
        seq += 1;
        segOffset += take;
        byteOffset += sliceBytes;
      }
      continue;
    }

    totalSamples += pktSamples;
    currentGranule = preSkip + totalSamples;
    currentSegs.push(...pktSegs);
    currentChunks.push(pkt);
    currentPacketsInPage += 1;
  }

  flushAudioPage(true);

  return {
    ok: true,
    passthrough: false,
    buffer: Buffer.concat(pages),
    durationSeconds: Number((totalSamples / 48000).toFixed(2)),
    packetCount: packets.length,
  };
}

module.exports = {
  remuxWebmToOgg,
  isOggBuffer,
  isWebmBuffer,
  getOpusPacketSamples,
};

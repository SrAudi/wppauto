'use strict';

/**
 * utils/audio-encoder.js — Processamento e codificação de áudio TTS do Gemini
 * para o formato nativo de nota de voz (PTT) do WhatsApp (OGG/Opus) com extração
 * real de duração e waveform de 64 barras.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const DEFAULT_UPLOADS_DIR = path.join(__dirname, '..', '..', 'data', 'uploads');

let cachedFfmpegPath;
function resolveFfmpegBin(overrideBin = null) {
  if (overrideBin) return overrideBin;
  if (cachedFfmpegPath !== undefined) return cachedFfmpegPath;
  try {
    const bin = require('ffmpeg-static');
    cachedFfmpegPath = (typeof bin === 'string' && bin && fs.existsSync(bin)) ? bin : null;
  } catch (e) {
    cachedFfmpegPath = null;
  }
  return cachedFfmpegPath;
}

/**
 * Envolve PCM linear 16-bit little-endian (ex.: audio/L16;codec=pcm;rate=24000)
 * em um container RIFF/WAV padrão de 44 bytes.
 */
function wrapPcmToWav(pcmBuffer, { sampleRate = 24000, channels = 1, bitsPerSample = 16 } = {}) {
  const pcm = Buffer.isBuffer(pcmBuffer) ? pcmBuffer : Buffer.from(pcmBuffer || []);
  const sr = Math.max(8000, Math.floor(Number(sampleRate) || 24000));
  const ch = Math.max(1, Math.min(2, Math.floor(Number(channels) || 1)));
  const bps = bitsPerSample === 8 ? 8 : 16;
  const byteRate = sr * ch * (bps / 8);
  const blockAlign = ch * (bps / 8);
  const dataSize = pcm.length;

  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + dataSize, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16); // Subchunk1Size (PCM)
  header.writeUInt16LE(1, 20);  // AudioFormat = 1 (PCM)
  header.writeUInt16LE(ch, 22);
  header.writeUInt32LE(sr, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bps, 34);
  header.write('data', 36);
  header.writeUInt32LE(dataSize, 40);

  return Buffer.concat([header, pcm]);
}

/**
 * Extrai taxa de amostragem de mime types como "audio/L16;codec=pcm;rate=24000".
 */
function parsePcmRateFromMime(mimeType) {
  const m = String(mimeType || '').match(/rate=(\d+)/i);
  if (m) {
    const rate = Number(m[1]);
    if (Number.isFinite(rate) && rate >= 8000 && rate <= 96000) return rate;
  }
  return 24000;
}

/**
 * Lê cabeçalho RIFF/WAV (tolerando chunks intermediários como LIST/JUNK).
 */
function parseWavInfo(wavBuffer) {
  const buf = Buffer.isBuffer(wavBuffer) ? wavBuffer : Buffer.from(wavBuffer || []);
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    return null;
  }
  let offset = 12;
  let sampleRate = 24000;
  let channels = 1;
  let bitsPerSample = 16;
  let dataOffset = -1;
  let dataLength = 0;

  while (offset + 8 <= buf.length) {
    const chunkId = buf.toString('ascii', offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    const payloadStart = offset + 8;
    if (chunkId === 'fmt ' && payloadStart + 16 <= buf.length) {
      channels = buf.readUInt16LE(payloadStart + 2) || 1;
      sampleRate = buf.readUInt32LE(payloadStart + 4) || 24000;
      bitsPerSample = buf.readUInt16LE(payloadStart + 14) || 16;
    } else if (chunkId === 'data') {
      dataOffset = payloadStart;
      dataLength = Math.min(chunkSize, Math.max(0, buf.length - payloadStart));
      break;
    }
    const padded = chunkSize + (chunkSize % 2);
    offset = payloadStart + padded;
  }

  if (dataOffset < 0) {
    dataOffset = 44;
    dataLength = Math.max(0, buf.length - 44);
  }

  return { sampleRate, channels, bitsPerSample, dataOffset, dataLength };
}

/**
 * Calcula duração real (segundos inteiros >= 1) e waveform real de 64 barras (0..100)
 * a partir de um buffer WAV PCM 16-bit.
 */
function extractWavMetrics(wavBuffer, bars = 64) {
  const info = parseWavInfo(wavBuffer);
  if (!info || info.dataLength <= 0) {
    return {
      durationSeconds: 1,
      waveform: new Array(bars).fill(20),
    };
  }

  const bytesPerSample = Math.max(1, Math.floor(info.bitsPerSample / 8));
  const frameSize = bytesPerSample * Math.max(1, info.channels);
  const totalFrames = Math.floor(info.dataLength / frameSize);
  const rawSeconds = info.sampleRate > 0 ? totalFrames / info.sampleRate : 1;
  const durationSeconds = Math.max(1, Math.round(rawSeconds));

  const barCount = Math.max(8, Math.min(64, Math.floor(Number(bars) || 64)));
  const framesPerBar = Math.max(1, Math.floor(totalFrames / barCount));
  const rmsValues = new Array(barCount).fill(0);
  let maxRms = 0;

  for (let b = 0; b < barCount; b += 1) {
    const startFrame = b * framesPerBar;
    const endFrame = b === barCount - 1 ? totalFrames : Math.min(totalFrames, startFrame + framesPerBar);
    const step = Math.max(1, Math.floor((endFrame - startFrame) / 120));
    let sumSq = 0;
    let count = 0;
    for (let f = startFrame; f < endFrame; f += step) {
      const bytePos = info.dataOffset + f * frameSize;
      if (bytesPerSample === 2 && bytePos + 2 <= wavBuffer.length) {
        const sample = wavBuffer.readInt16LE(bytePos) / 32768;
        sumSq += sample * sample;
        count += 1;
      } else if (bytesPerSample === 1 && bytePos + 1 <= wavBuffer.length) {
        const sample = (wavBuffer.readUInt8(bytePos) - 128) / 128;
        sumSq += sample * sample;
        count += 1;
      }
    }
    const rms = count > 0 ? Math.sqrt(sumSq / count) : 0;
    rmsValues[b] = rms;
    if (rms > maxRms) maxRms = rms;
  }

  const waveform = rmsValues.map((rms) => {
    if (maxRms <= 0.0001) return 15;
    const norm = Math.pow(rms / maxRms, 0.7);
    return Math.max(8, Math.min(100, Math.round(norm * 92 + 8)));
  });

  return { durationSeconds, waveform };
}

/**
 * Transcodifica buffer WAV para OGG/Opus (ideal para WhatsApp PTT em Android e iOS).
 * Retorna { buffer, ext, mime, transcoded }.
 */
async function encodeWavToOggOpus(wavBuffer, { ffmpegBin = null, timeoutMs = 20000 } = {}) {
  const bin = resolveFfmpegBin(ffmpegBin);
  if (!bin) {
    return { buffer: wavBuffer, ext: '.wav', mime: 'audio/wav', transcoded: false };
  }

  const tmpDir = os.tmpdir();
  const id = crypto.randomBytes(8).toString('hex');
  const inPath = path.join(tmpDir, `agi-tts-in-${id}.wav`);
  const outPath = path.join(tmpDir, `agi-tts-out-${id}.ogg`);

  try {
    fs.writeFileSync(inPath, wavBuffer);
    await new Promise((resolve, reject) => {
      execFile(
        bin,
        [
          '-y',
          '-loglevel', 'error',
          '-i', inPath,
          '-c:a', 'libopus',
          '-b:a', '32k',
          '-ar', '24000',
          '-ac', '1',
          '-application', 'voip',
          outPath,
        ],
        { timeout: timeoutMs, windowsHide: true },
        (err) => {
          if (err) return reject(err);
          return resolve();
        }
      );
    });

    if (!fs.existsSync(outPath)) {
      return { buffer: wavBuffer, ext: '.wav', mime: 'audio/wav', transcoded: false };
    }
    const oggBuf = fs.readFileSync(outPath);
    if (!oggBuf || oggBuf.length < 32) {
      return { buffer: wavBuffer, ext: '.wav', mime: 'audio/wav', transcoded: false };
    }
    return { buffer: oggBuf, ext: '.ogg', mime: 'audio/ogg; codecs=opus', transcoded: true };
  } catch (err) {
    console.warn('[audio-encoder] Falha ao converter WAV -> OGG/Opus (usando WAV fallback):', err && err.message);
    return { buffer: wavBuffer, ext: '.wav', mime: 'audio/wav', transcoded: false };
  } finally {
    try { if (fs.existsSync(inPath)) fs.unlinkSync(inPath); } catch (e) { /* ignora */ }
    try { if (fs.existsSync(outPath)) fs.unlinkSync(outPath); } catch (e) { /* ignora */ }
  }
}

/**
 * Recebe o áudio bruto retornado pela API Gemini TTS (WAV ou PCM L16),
 * extrai duração + waveform reais, transcodifica para OGG/Opus e grava em data/uploads/.
 */
async function saveGeneratedAudio({
  audioBuffer,
  mimeType = 'audio/wav',
  uploadsDir = DEFAULT_UPLOADS_DIR,
  ffmpegBin = null,
  prefix = 'ai-tts',
} = {}) {
  const rawBuf = Buffer.isBuffer(audioBuffer) ? audioBuffer : Buffer.from(audioBuffer || []);
  if (!rawBuf.length) {
    throw new Error('Buffer de áudio vazio retornado pelo Gemini TTS.');
  }

  const lowerMime = String(mimeType || '').toLowerCase();
  const isAlreadyWav = rawBuf.length >= 12 && rawBuf.toString('ascii', 0, 4) === 'RIFF';
  const wavBuf = isAlreadyWav
    ? rawBuf
    : wrapPcmToWav(rawBuf, { sampleRate: parsePcmRateFromMime(lowerMime), channels: 1, bitsPerSample: 16 });

  const { durationSeconds, waveform } = extractWavMetrics(wavBuf, 64);
  const encoded = await encodeWavToOggOpus(wavBuf, { ffmpegBin });

  fs.mkdirSync(uploadsDir, { recursive: true });
  const safePrefix = String(prefix || 'ai-tts').replace(/[^a-z0-9_-]/gi, '') || 'ai-tts';
  const fileName = `${safePrefix}-${crypto.randomUUID()}${encoded.ext}`;
  const fullPath = path.join(uploadsDir, fileName);
  fs.writeFileSync(fullPath, encoded.buffer);

  return {
    media_path: `/api/uploads/${fileName}`,
    media_name: fileName,
    media_mime: encoded.mime,
    audio_duration: durationSeconds,
    audio_waveform: waveform,
    size_bytes: encoded.buffer.length,
    transcoded_opus: encoded.transcoded,
  };
}

module.exports = {
  DEFAULT_UPLOADS_DIR,
  resolveFfmpegBin,
  wrapPcmToWav,
  parsePcmRateFromMime,
  parseWavInfo,
  extractWavMetrics,
  encodeWavToOggOpus,
  saveGeneratedAudio,
};

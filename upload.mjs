import { promisify } from 'node:util';
import { gzip } from 'node:zlib';

const compress = promisify(gzip);
const MiB = 1024 * 1024;
const edge = 768;
const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');
const jpegSignature = Buffer.from('ffd8ff', 'hex');

export async function gzipIfUseful(bytes, log) {
  if (bytes.length < 16 * 1024) return bytes;
  try {
    return await compress(bytes, { level: 3, maxOutputLength: Math.floor(bytes.length * 0.9) });
  } catch (error) {
    if (error.code !== 'ERR_BUFFER_TOO_LARGE') log({ event: 'upload_gzip_failed' });
    return bytes;
  }
}

export async function loadPreviewCodec(log) {
  try {
    const { default: sharp } = await import('sharp');
    sharp.cache(false);
    return sharp;
  } catch {
    log({ event: 'history_previews_unavailable', message: 'Install the optional sharp codec or disable previews.' });
    return null;
  }
}

// Protect the newest image-bearing user turn, even across text-only follow-ups.
export function historicalToolImages(input) {
  const parts = [];
  const pending = new Map();
  let turnStart;
  let protectedStart = 0;
  for (const item of input) {
    if (item?.role === 'user' && (item.type === undefined || item.type === 'message') &&
        (typeof item.content === 'string' || Array.isArray(item.content))) {
      pending.clear();
      turnStart = parts.length;
      continue;
    }
    if (turnStart === undefined || typeof item?.call_id !== 'string' || !item.call_id) continue;
    if (item.type === 'function_call' || item.type === 'custom_tool_call') {
      pending.set(item.call_id, `${item.type}_output`);
    } else if (pending.has(item.call_id) && pending.get(item.call_id) === item.type) {
      pending.delete(item.call_id);
      if (!Array.isArray(item.output)) continue;
      for (const part of item.output) {
        if (part?.type !== 'input_image') continue;
        protectedStart = turnStart;
        parts.push(part);
      }
    }
  }
  return parts.slice(0, protectedStart);
}

function decodeImage(encoded, format) {
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.toString('base64') !== encoded) return null;
  if (format === 'png') {
    if (!bytes.subarray(0, 8).equals(pngSignature) || bytes.includes('acTL')) return null;
  } else if (!bytes.subarray(0, 3).equals(jpegSignature) || bytes.includes('MPF\0')) {
    return null;
  }
  return bytes;
}

export async function previewToolHistory(input, sharp, signal, log) {
  let changed = 0;
  let failed = 0;
  let saved = 0;
  let remainingBytes = 48 * MiB;
  let remainingPixels = 96_000_000;
  // Oldest first, serially: appending turns never displaces a previous conversion.
  for (const part of historicalToolImages(input)) {
    signal.throwIfAborted();
    if (![undefined, 'auto', 'low'].includes(part.detail) || typeof part.image_url !== 'string') continue;
    const match = /^data:image\/(png|jpeg);base64,/.exec(part.image_url);
    if (!match) continue;
    const encoded = part.image_url.slice(match[0].length);
    if (encoded.length < 256 * 1024 || encoded.length > 4 * Math.ceil(8 * MiB / 3) || encoded.length % 4) continue;
    const size = encoded.length / 4 * 3 - (encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0);
    if (size > 8 * MiB || size < 192 * 1024) continue;
    if (size > remainingBytes) break;
    remainingBytes -= size;
    const bytes = decodeImage(encoded, match[1]);
    if (!bytes) continue;
    try {
      const image = sharp(bytes, { limitInputPixels: 16_000_000, failOn: 'warning' });
      const meta = await image.metadata();
      if (meta.format !== match[1] || (meta.pages ?? 1) !== 1 || Math.max(meta.width, meta.height) <= edge) continue;
      const pixels = meta.width * meta.height;
      if (pixels > remainingPixels) break;
      remainingPixels -= pixels;
      const scaled = image.autoOrient().resize(edge, edge, { fit: 'inside', withoutEnlargement: true });
      const preview = meta.hasAlpha ? scaled.png() : scaled.jpeg({ quality: 82, chromaSubsampling: '4:4:4' });
      const data = await preview.timeout({ seconds: 3 }).toBuffer();
      if (data.length > size * 0.8) continue;
      const url = `data:image/${meta.hasAlpha ? 'png' : 'jpeg'};base64,${data.toString('base64')}`;
      saved += part.image_url.length - url.length;
      part.image_url = url;
      changed++;
    } catch {
      failed++;
    }
  }
  if (changed || failed) log({ event: 'history_previews', changed, failed, saved_url_bytes: saved });
  return changed > 0;
}

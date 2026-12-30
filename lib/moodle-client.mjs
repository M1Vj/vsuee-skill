import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { createWriteStream } from 'node:fs';
import { isNativeError } from 'node:util/types';
import { isIcsDate, collectNativeCalendar, readIcsTzid, readIcsWallTime, formatIcsWallTime } from './calendar-timezone.mjs';

export function expandHome(filePath) {
  if (!filePath || typeof filePath !== 'string') return filePath;
  const cleaned = filePath.trim().replace(/^['"]|['"]$/g, '');
  if (cleaned === '~') return os.homedir();
  if (cleaned.startsWith('~/') || cleaned.startsWith('~\\')) {
    return path.join(os.homedir(), cleaned.slice(2));
  }
  return cleaned;
}

// Win32 resolves device names before the first extension, including COM¹
// and space-padded stems. Finder owns the metadata names below.
const RESERVED_SEGMENT = /^(?:(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9]) *(?:\.|$)|\.(?:ds_store|localized)$)/i;

const downloadReservations = new Map();

async function withDownloadReservation(key, work) {
  const previous = downloadReservations.get(key) || Promise.resolve();
  let release;
  const current = new Promise(resolve => { release = resolve; });
  downloadReservations.set(key, current);
  await previous;
  try {
    return await work();
  } finally {
    release();
    if (downloadReservations.get(key) === current) downloadReservations.delete(key);
  }
}

export function sanitizePathSegment(name, fallback = 'item') {
  const clean = value => {
    const segment = String(value ?? '')
      .normalize('NFKC')
      .replace(/[\x00-\x1f\x7f]/g, '')
      .replace(/[/\\:*?"<>|]/g, '_')
      .trim()
      .replace(/[.\s]+$/g, '');
    return RESERVED_SEGMENT.test(segment) ? '_' + segment : segment;
  };
  return clean(name) || clean(fallback) || 'item';
}

// Publish unique image downloads without replacing a concurrent writer. Compare
// portable aliases even on Linux, where both spellings could otherwise exist.
async function publishUniqueDownload(tempPath, targetPath, skipExisting) {
  const dir = path.dirname(targetPath);
  const { name, ext } = path.parse(targetPath);
  const key = value => value.normalize('NFKC').replace(/[. ]+$/g, '').toLowerCase();
  const reservationKey = key(path.resolve(dir));
  return withDownloadReservation(reservationKey, async () => {
    const names = new Set(await fs.readdir(dir));
    const occupied = new Set([...names].map(key));
    for (let index = 0; index <= 10000; index++) {
      const candidate = index ? name + ' (' + index + ')' + ext : name + ext;
      const output = resolveContainedPath(dir, candidate);
      if (occupied.has(key(candidate))) {
        if (skipExisting && names.has(candidate) && (await fs.lstat(output)).isFile()
          && await sameDownloadBytes(tempPath, output)) {
          await fs.unlink(tempPath);
          return { savedPath: output, skipped: true };
        }
        continue;
      }
      try {
        await fs.link(tempPath, output);
      } catch (err) {
        if (err.code === 'EEXIST') continue;
        throw err;
      }
      await fs.unlink(tempPath);
      return { savedPath: output, skipped: false };
    }
    throw new Error('Unable to allocate a unique download filename.');
  });
}

async function sameDownloadBytes(first, second) {
  if ((await fs.stat(first)).size !== (await fs.stat(second)).size) return false;
  const digest = async file => {
    const hash = crypto.createHash('sha256');
    for await (const chunk of fsSync.createReadStream(file)) hash.update(chunk);
    return hash.digest('hex');
  };
  return await digest(first) === await digest(second);
}

export function resolveContainedPath(baseDir, ...segments) {
  const resolvedBase = path.resolve(expandHome(baseDir));
  const resolvedTarget = path.resolve(resolvedBase, ...segments);
  const rel = path.relative(resolvedBase, resolvedTarget);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`Refusing path outside target directory "${resolvedBase}": ${resolvedTarget}`);
  }
  return resolvedTarget;
}

function safeDecodeURIComponent(value) {
  if (typeof value !== 'string') return '';
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function decodeHtmlEntities(value) {
  if (typeof value !== 'string' || !value.includes('&')) return value ?? '';
  return value.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (match, entity) => {
    const lower = entity.toLowerCase();
    if (lower === 'amp') return '&';
    if (lower === 'lt') return '<';
    if (lower === 'gt') return '>';
    if (lower === 'quot') return '"';
    if (lower === 'apos') return "'";
    if (lower === 'nbsp') return ' ';
    if (lower.startsWith('#x')) {
      const code = Number.parseInt(lower.slice(2), 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    if (lower.startsWith('#')) {
      const code = Number.parseInt(lower.slice(1), 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return match;
  });
}

function unescapeIcsText(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/\\([\\;,nN])/g, (_, ch) => (ch.toLowerCase() === 'n' ? '\n' : ch));
}

function sanitizeIcsLineValue(value) {
  if (value == null) return '';
  return String(value).replace(/[\r\n\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+/g, '');
}

function stripDivById(html, targetId) {
  const escapedId = targetId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const openPattern = new RegExp(`<div\\b[^>]*\\bid=["']${escapedId}["'][^>]*>`, 'i');
  const tagPattern = /<\/?div\b[^>]*>/gi;
  let result = html;
  while (true) {
    const startMatch = openPattern.exec(result);
    if (!startMatch) break;
    const startIdx = startMatch.index;
    const openEnd = startIdx + startMatch[0].length;
    if (/\/\s*>$/.test(startMatch[0])) {
      result = result.slice(0, startIdx) + result.slice(openEnd);
      continue;
    }
    tagPattern.lastIndex = openEnd;
    let depth = 1;
    let endIdx = result.length;
    let tagMatch;
    while ((tagMatch = tagPattern.exec(result)) !== null) {
      const tag = tagMatch[0];
      if (/^<\/div/i.test(tag)) {
        depth -= 1;
        if (depth === 0) {
          endIdx = tagMatch.index + tag.length;
          break;
        }
      } else if (!/\/\s*>$/.test(tag)) {
        depth += 1;
      }
    }
    result = result.slice(0, startIdx) + result.slice(endIdx);
  }
  return result;
}

function extractMoodleHtmlError(html) {
  if (typeof html !== 'string' || !html) return null;
  // Strip non-rendered blocks and button chrome so hidden templates or close icons (&times;) never false-positive.
  let cleanedHtml = html
    .replace(/<(script|style|template)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<button\b[^>]*>[\s\S]*?<\/button>/gi, '')
    // Ignore echoed submission status table so user/instructor content cannot trigger false rejections.
    .replace(/<table\b[^>]*class=["'][^"']*\bgeneraltable\b[^"']*["'][^>]*>[\s\S]*?<\/table>/gi, '');
  // Ignore instructor prompt (#intro) using balanced <div> matching so nested divs inside #intro are fully stripped.
  cleanedHtml = stripDivById(cleanedHtml, 'intro');

  const isHiddenTag = (openTag) =>
    /(?:\s|^)hidden(?:\s*=\s*(?:["'][^"']*["']|[^\s>]+))?(?=[\s>/])/i.test(openTag) ||
    /\bclass\s*=\s*(?:"(?:[^"]*\s)?(?:d-none|hidden)(?:\s[^"]*)?"|'(?:[^']*\s)?(?:d-none|hidden)(?:\s[^']*)?')/i.test(openTag) ||
    /display\s*:\s*none/i.test(openTag) ||
    /aria-hidden\s*=\s*["']true["']/i.test(openTag);

  const patterns = [
    /(<div\b[^>]*class=["'][^"']*\b(?:alert-danger|notifyproblem|errorbox|invalid-feedback|form-control-feedback)\b[^"']*["'][^>]*>)([\s\S]*?)<\/div>/gi,
    /(<div\b[^>]*data-rel=["']fatalerror["'][^>]*>)([\s\S]*?)<\/div>/gi,
    /(<p\b[^>]*class=["'][^"']*\berrormessage\b[^"']*["'][^>]*>)([\s\S]*?)<\/p>/gi,
    /(<span\b[^>]*class=["'][^"']*\berror\b[^"']*["'][^>]*>)([\s\S]*?)<\/span>/gi,
  ];
  for (const pattern of patterns) {
    let m;
    while ((m = pattern.exec(cleanedHtml)) !== null) {
      if (isHiddenTag(m[1])) continue;
      const text = decodeHtmlEntities(m[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
      if (text) return text;
    }
  }
  if (/data-errorcode=["']invalidsesskey["']|class=["'][^"']*\berrorcode\b[^"']*["'][^>]*>[^<]*invalidsesskey/i.test(cleanedHtml)) {
    return 'Invalid Moodle session key (invalidsesskey).';
  }
  return null;
}

export function parseContentDispositionFilename(disposition) {
  if (!disposition || typeof disposition !== 'string') return '';
  const extMatch = disposition.match(/(?:^|[;\s])filename\*\s*=\s*(?:"([^"]+)"|'([^']+)'|([^;\r\n]+))/i);
  if (extMatch) {
    const rawExt = (extMatch[1] ?? extMatch[2] ?? extMatch[3] ?? '').trim();
    const valuePart = rawExt.replace(/^[^']*'[^']*'/, '');
    if (valuePart) {
      return safeDecodeURIComponent(valuePart);
    }
  }
  const plainMatch = disposition.match(/(?:^|[;\s])filename\s*=\s*(?:"([^"]+)"|'([^']+)'|([^;\r\n]+))/i);
  if (plainMatch) {
    const rawPlain = (plainMatch[1] ?? plainMatch[2] ?? plainMatch[3] ?? '').trim();
    if (rawPlain) {
      return safeDecodeURIComponent(rawPlain);
    }
  }
  return '';
}

const BASE_URL = 'https://elearning.vsu.edu.ph';
const CONFIG_DIR = path.join(os.homedir(), '.config', 'vsuee');
const SESSION_FILE = path.join(CONFIG_DIR, 'session.json');

const DEFAULT_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
  'Accept-Language': 'en-US,en;q=0.9',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  'Connection': 'keep-alive',
};

export function getExtensionFromMimeType(contentType) {
  if (!contentType) return '';
  const ct = contentType.toLowerCase().split(';')[0].trim();
  const map = {
    'image/jpeg': '.jpg',
    'image/jpg': '.jpg',
    'image/png': '.png',
    'image/gif': '.gif',
    'image/webp': '.webp',
    'image/svg+xml': '.svg',
    'image/bmp': '.bmp',
    'image/x-icon': '.ico',
    'application/pdf': '.pdf',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
    'application/vnd.ms-powerpoint': '.ppt',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
    'application/msword': '.doc',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
    'application/vnd.ms-excel': '.xls',
    'application/zip': '.zip',
    'application/x-zip-compressed': '.zip',
    'application/x-rar-compressed': '.rar',
    'application/x-7z-compressed': '.7z',
    'video/mp4': '.mp4',
    'video/webm': '.webm',
    'video/quicktime': '.mov',
    'video/x-msvideo': '.avi',
    'audio/mpeg': '.mp3',
    'audio/wav': '.wav',
    'audio/ogg': '.ogg',
    'audio/mp4': '.m4a',
    'text/plain': '.txt',
    'text/markdown': '.md',
    'text/csv': '.csv',
    'application/json': '.json',
  };
  return map[ct] || '';
}

export function getMimeType(filename) {
  if (!filename || typeof filename !== 'string') return 'application/octet-stream';
  const ext = path.extname(filename).toLowerCase();
  const map = {
    '.pdf': 'application/pdf',
    '.doc': 'application/msword',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.ppt': 'application/vnd.ms-powerpoint',
    '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    '.xls': 'application/vnd.ms-excel',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.zip': 'application/zip',
    '.rar': 'application/x-rar-compressed',
    '.7z': 'application/x-7z-compressed',
    '.txt': 'text/plain',
    '.csv': 'text/csv',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.svg': 'image/svg+xml',
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
    '.mp3': 'audio/mpeg',
  };
  return map[ext] || 'application/octet-stream';
}

export function matchesType(fileType, filter) {
  if (!filter) return true;
  const f = filter.toLowerCase().replace(/^\./, '').trim();
  if (!fileType) return false;
  const ft = fileType.toLowerCase().replace(/^\./, '').trim();
  if (ft === f) return true;
  if ((f === 'ppt' || f === 'powerpoint') && (ft === 'pptx' || ft === 'ppt')) return true;
  if ((f === 'pptx') && (ft === 'ppt' || ft === 'pptx')) return true;
  if ((f === 'doc' || f === 'word') && (ft === 'docx' || ft === 'doc')) return true;
  if ((f === 'docx') && (ft === 'doc' || ft === 'docx')) return true;
  if ((f === 'xls' || f === 'excel') && (ft === 'xlsx' || ft === 'xls')) return true;
  if ((f === 'xlsx') && (ft === 'xls' || ft === 'xlsx')) return true;
  if (f === 'video' && ['mp4', 'mkv', 'avi', 'mov', 'webm', 'flv'].includes(ft)) return true;
  if (f === 'audio' && ['mp3', 'wav', 'ogg', 'm4a', 'aac', 'flac'].includes(ft)) return true;
  if (f === 'image' && ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp'].includes(ft)) return true;
  return false;
}

/**
 * Run async operations with bounded concurrency pool and optional progress tracking
 */
export async function asyncPool(concurrency, items, iteratorFn, options = {}) {
  const poolLimit = Math.max(1, Math.min(32, parseInt(concurrency, 10) || 4));
  const results = new Array(items.length);
  const executing = new Set();
  let completed = 0;

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const p = (async () => {
      if (options.onStart) {
        try {
          options.onStart({
            total: items.length,
            completed,
            item,
            index: i,
            activeCount: executing.size + 1,
          });
        } catch {}
      }
      try {
        const res = await iteratorFn(item, i, items);
        completed++;
        if (options.onProgress) {
          try {
            options.onProgress({
              total: items.length,
              completed,
              item,
              index: i,
              activeCount: Math.max(0, executing.size - 1),
              result: res,
              error: null,
            });
          } catch {}
        }
        return { status: 'fulfilled', value: res, index: i };
      } catch (err) {
        completed++;
        if (options.onProgress) {
          try {
            options.onProgress({
              total: items.length,
              completed,
              item,
              index: i,
              activeCount: Math.max(0, executing.size - 1),
              result: null,
              error: err,
            });
          } catch {}
        }
        if (options.stopOnError) throw err;
        return { status: 'rejected', reason: err, index: i };
      }
    })();

    results[i] = p;
    executing.add(p);
    const clean = () => executing.delete(p);
    p.then(clean, clean);

    if (executing.size >= poolLimit) {
      await Promise.race(executing);
    }
  }

  return Promise.all(results);
}

const CALENDAR_MONTH_NAMES = [
  'january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december',
];

// Calendar exports accept validated ISO days and English Moodle month names.
// Preserve explicit offsets; an unzoned source retains the host-local interpretation.
export function parseCalendarAssignmentDate(value) {
  if (typeof value !== 'string') return null;
  const input = value.trim();
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?=$|[T\s])/i.exec(input);
  let civil = iso?.slice(1).join('');
  let suffix = iso && input.slice(iso[0].length);
  const dayFirst = /^(?:[a-z]+\.?(?:\s*,\s*|\s+))?(\d{1,2})\s+([a-z]+)\.?(?:(?:\s*,\s*|\s+)(\d{4}))?(?=$|\s*,|\s+\d{1,2}:|\s+(?:GMT|UTC)\b)/i.exec(input);
  const monthFirst = /^(?:[a-z]+\.?(?:\s*,\s*|\s+))?([a-z]+)\.?\s+(\d{1,2})(?:(?:\s*,\s*|\s+)(\d{4}))?(?=$|\s*,|\s+\d{1,2}:|\s+(?:GMT|UTC)\b)/i.exec(input);
  for (const [match, dayIndex, monthIndex] of [[dayFirst, 1, 2], [monthFirst, 2, 1]]) {
    if (!match) continue;
    const name = match[monthIndex].toLowerCase();
    const month = CALENDAR_MONTH_NAMES.findIndex((item, index) =>
      name === item || name === item.slice(0, 3) || (index === 8 && name === 'sept')) + 1;
    if (!month) continue;
    const year = match[3] || String(new Date().getFullYear());
    civil = year + String(month).padStart(2, '0') + match[dayIndex].padStart(2, '0');
    suffix = input.slice(match[0].length);
    if (/^\s*,/.test(suffix)) suffix = suffix.replace(/^\s*,\s*/, ' ');
    break;
  }
  if (!isIcsDate(civil)) return null;
  const clock = /^(?:[T\s]+(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?\s*(am|pm)?)?\s*(?:(GMT|UTC|Z)?(?:([+-])([01]\d|2[0-3]):?([0-5]\d))?)?$/i.exec(suffix);
  if (!clock || (iso && suffix && (!clock[1] || clock[5]))) return null;
  const [, h, m, sec, fraction, meridiem, zone, sign, offsetHour, offsetMinute] = clock;
  if (zone?.toLowerCase() === 'z' && sign) return null;
  let hour = Number(h ?? 0);
  const minute = Number(m ?? 0), second = Number(sec ?? 0);
  if (meridiem) {
    if (hour < 1 || hour > 12) return null;
    hour = hour % 12 + (meridiem.toLowerCase() === 'pm' ? 12 : 0);
  }
  if (hour > 23 || minute > 59 || second > 59) return null;
  const day = civil.slice(0, 4) + '-' + civil.slice(4, 6) + '-' + civil.slice(6);
  const time = String(hour).padStart(2, '0') + ':' + (m ?? '00') + ':' + (sec ?? '00');
  const wall = day + 'T' + time + '.' + (fraction ?? '').padEnd(3, '0').slice(0, 3);
  if (sign || zone) return new Date(wall + (sign ? sign + offsetHour + ':' + offsetMinute : 'Z'));

  // Date silently shifts nonexistent spring times and chooses the first fall
  // occurrence. Reject both kinds of ambiguity unless Moodle gave an offset.
  const local = new Date(wall);
  const matches = date => date.getFullYear() === Number(civil.slice(0, 4))
    && date.getMonth() + 1 === Number(civil.slice(4, 6)) && date.getDate() === Number(civil.slice(6))
    && date.getHours() === hour && date.getMinutes() === minute && date.getSeconds() === second;
  if (!matches(local)) return null;
  const tomorrow = new Date(local.getTime() + 86400000);
  const shift = tomorrow.getTimezoneOffset() - local.getTimezoneOffset();
  if (shift > 0 && matches(new Date(local.getTime() + shift * 60000))) return null;
  return local;
}

function isoFromMoodleEpochSeconds(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+$/.test(value))) return null;
  const seconds = Number(value);
  if (!Number.isSafeInteger(seconds) || seconds <= 0) return null;
  const date = new Date(seconds * 1000);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

/**
 * Format a Date to RFC 5545 iCalendar UTC date-time string (YYYYMMDDTHHMMSSZ)
 */
export function formatIcsDate(date) {
  if (typeof date === 'string') {
    const trimmed = date.trim();
    if (/^\d{8}T\d{6}Z?$/.test(trimmed)) {
      return trimmed.endsWith('Z') ? trimmed : `${trimmed}Z`;
    }
  }
  let d;
  if (date instanceof Date) {
    d = date;
  } else if (typeof date === 'number') {
    d = new Date(date < 10000000000 ? date * 1000 : date);
  } else if (typeof date === 'string' && /^\d{10}$/.test(date.trim())) {
    d = new Date(parseInt(date.trim(), 10) * 1000);
  } else {
    let testD = new Date(date);
    if (!isNaN(testD.getTime()) && testD.getFullYear() < 2020 && !/\b(19|20)\d{2}\b/.test(String(date))) {
      const currentYear = new Date().getFullYear();
      const str = String(date);
      const withYear = str.replace(/(\d{1,2}\s+[A-Za-z]+)/, `$1 ${currentYear}`);
      const retryD = new Date(withYear);
      if (!isNaN(retryD.getTime())) {
        testD = retryD;
      }
    }
    d = testD;
  }
  if (isNaN(d.getTime())) return formatIcsDate(new Date());
  const pad = (n) => String(n).padStart(2, '0');
  return (
    d.getUTCFullYear() +
    pad(d.getUTCMonth() + 1) +
    pad(d.getUTCDate()) +
    'T' +
    pad(d.getUTCHours()) +
    pad(d.getUTCMinutes()) +
    pad(d.getUTCSeconds()) +
    'Z'
  );
}

/**
 * Escape text characters per RFC 5545 specifications
 */
export function escapeIcsText(str) {
  if (!str) return '';
  return String(str)
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r\n|\r|\n/g, '\\n');
}

/**
 * Fold long lines according to RFC 5545 (strictly limit <= 75 octets per line without splitting UTF-8 characters)
 */
export function foldIcsLine(line) {
  if (!line) return '';
  const buf = Buffer.from(line, 'utf8');
  if (buf.length <= 75) return line;

  const chunks = [];
  let currentLine = '';
  let currentByteLen = 0;
  let isContinuation = false;

  for (const char of line) {
    const charBytes = Buffer.byteLength(char, 'utf8');
    const maxLen = isContinuation ? 74 : 75;

    if (currentByteLen + charBytes > maxLen) {
      chunks.push(isContinuation ? ' ' + currentLine : currentLine);
      currentLine = char;
      currentByteLen = charBytes;
      isContinuation = true;
    } else {
      currentLine += char;
      currentByteLen += charBytes;
    }
  }

  if (currentLine) {
    chunks.push(isContinuation ? ' ' + currentLine : currentLine);
  }

  return chunks.join('\r\n');
}

// RFC 5545 durations use weeks, or days and optional ordered hour/minute/second units.
const ICS_DURATION_TIME = '(?:\\d+H(?:\\d+M(?:\\d+S)?)?|\\d+M(?:\\d+S)?|\\d+S)';
const ICS_EVENT_DURATION = new RegExp(`^\\+?P(?:\\d+W|\\d+D(?:T${ICS_DURATION_TIME})?|T${ICS_DURATION_TIME})$`, 'i');

function isPositiveIcsDuration(value) {
  return typeof value === 'string' && /[1-9]/.test(value) && ICS_EVENT_DURATION.exec(value)?.[0] === value;
}

function isPositiveIcsDayDuration(value) {
  return isPositiveIcsDuration(value) && /^\+?P\d+[DW]$/i.test(value);
}

function isValidIcsDateEvent(start, end, duration) {
  if (!isIcsDate(start)) return false;
  if (end != null) return isIcsDate(end) && end > start;
  return duration == null || isPositiveIcsDayDuration(duration);
}


const NATIVE_WALL_CLOCK = Symbol('native calendar wall clock');
const NATIVE_TIMEZONES = Symbol('native calendar timezones');

/**
 * Generate standard RFC 5545 iCalendar (.ics) string from event objects
 */
export function generateIcsCalendar(events, options = {}) {
  const calName = options.calendarName || 'VSU eLearning Schedule';
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//VSUEE Moodle Client//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${escapeIcsText(calName)}`,
    'X-WR-TIMEZONE:Asia/Manila',
  ];

  const referencedZones = new Set();
  for (const ev of events) {
    const times = ev[NATIVE_WALL_CLOCK];
    if (times?.start.id) referencedZones.add(times.start.id);
    if (times?.end?.id) referencedZones.add(times.end.id);
  }
  for (const id of referencedZones) lines.push(...options[NATIVE_TIMEZONES].get(id));

  for (const ev of events) {
    const wallClock = ev[NATIVE_WALL_CLOCK];
    const dateOnly = ev.nativeDate === true;
    if (dateOnly && !isValidIcsDateEvent(ev.dtstart, ev.dtend, ev.nativeDuration)) continue;
    const uid = ev.uid || `vsuee-${ev.id || crypto.randomUUID()}@elearning.vsu.edu.ph`;
    const dtstamp = formatIcsDate(ev.dtstamp || new Date());
    const dtstart = wallClock?.start.val ?? (dateOnly ? ev.dtstart : formatIcsDate(ev.dtstart || ev.timestart || new Date()));
    // Reuse the normalized start: Date does not understand Unix seconds or
    // compact RFC 5545 strings, even though formatIcsDate accepts both.
    const startIso = dtstart.replace(
      /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/,
      '$1-$2-$3T$4:$5:$6Z'
    );
    let dtend = null;
    if (dateOnly) {
      dtend = ev.dtend ?? null;
    } else if (!wallClock && !ev.omitEnd) {
      dtend = formatIcsDate(ev.dtend || ev.timeend || new Date(new Date(startIso).getTime() + 3600000));
    }

    const summary = escapeIcsText(ev.summary || ev.name || 'VSUEE Event');
    lines.push('BEGIN:VEVENT');
    lines.push(`UID:${sanitizeIcsLineValue(uid)}`);
    lines.push(`DTSTAMP:${dtstamp}`);
    const valueType = dateOnly ? ';VALUE=DATE' : '';
    lines.push(wallClock ? formatIcsWallTime('DTSTART', wallClock.start) : `DTSTART${valueType}:${dtstart}`);
    if (wallClock?.end) lines.push(formatIcsWallTime('DTEND', wallClock.end));
    else if (dtend) lines.push(`DTEND${valueType}:${dtend}`);
    else if (dateOnly ? isPositiveIcsDayDuration(ev.nativeDuration) : isPositiveIcsDuration(ev.nativeDuration)) {
      lines.push(`DURATION:${ev.nativeDuration.toUpperCase()}`);
    }
    lines.push(`SUMMARY:${summary}`);
    if (ev.description) {
      lines.push(`DESCRIPTION:${escapeIcsText(ev.description)}`);
    }
    if (ev.location || ev.coursename) {
      lines.push(`LOCATION:${escapeIcsText(ev.location || ev.coursename || 'VSU eLearning')}`);
    }
    if (ev.url || ev.actionurl) {
      lines.push(`URL:${sanitizeIcsLineValue(ev.url || ev.actionurl)}`);
    }
    if (ev.categories || ev.coursename) {
      lines.push(`CATEGORIES:${escapeIcsText(ev.categories || ev.coursename)}`);
    }
    lines.push('STATUS:CONFIRMED');

    // Add standard RFC 5545 VALARM reminders (24h and 2h before due date)
    if (options.includeAlarms !== false) {
      lines.push('BEGIN:VALARM');
      lines.push('ACTION:DISPLAY');
      lines.push(`DESCRIPTION:Reminder: ${summary}`);
      lines.push('TRIGGER:-PT24H');
      lines.push('END:VALARM');
      lines.push('BEGIN:VALARM');
      lines.push('ACTION:DISPLAY');
      lines.push(`DESCRIPTION:Reminder: ${summary}`);
      lines.push('TRIGGER:-PT2H');
      lines.push('END:VALARM');
    }

    lines.push('END:VEVENT');
  }

  lines.push('END:VCALENDAR');
  return lines.map(foldIcsLine).join('\r\n') + '\r\n';
}

/**
 * Terminal visual progress indicator for batch parallel downloads
 */
export class ProgressIndicator {
  constructor(total, options = {}) {
    this.total = Math.max(0, parseInt(total, 10) || 0);
    this.completed = 0;
    this.successful = 0;
    this.skipped = 0;
    this.failed = 0;
    this.activeWorkers = 0;
    this.label = options.label || 'Downloading';
    this.isTty = Boolean(process.stdout && process.stdout.isTTY && !options.quiet && !options.json);
    this.quiet = Boolean(options.quiet);
    this.json = Boolean(options.json);
    this.stream = options.stream || process.stdout;
    this.startTime = Date.now();
    this.lastRenderTime = 0;
    this.lastReportedPct = -1;
  }

  onStart({ item, activeCount }) {
    this.activeWorkers = activeCount || 1;
    const name = item ? (item.name || item.module || (item.act && item.act.name) || 'file') : '';
    this.render(name);
  }

  onProgress({ completed, item, result, error, activeCount }) {
    this.completed = completed;
    this.activeWorkers = activeCount || 0;
    if (error) this.failed++;
    else if (result && result.skipped) this.skipped++;
    else this.successful++;
    const name = item ? (item.name || item.module || (item.act && item.act.name) || 'file') : '';
    this.render(name);
  }

  render(activeName = '') {
    if (this.quiet || this.json) return;
    const now = Date.now();
    if (this.isTty) {
      if (now - this.lastRenderTime < 35 && this.completed < this.total) return;
      this.lastRenderTime = now;
      const pct = this.total > 0 ? (this.completed / this.total) : 1;
      const barWidth = 20;
      const filled = Math.min(barWidth, Math.max(0, Math.round(barWidth * pct)));
      const bar = '█'.repeat(filled) + '░'.repeat(barWidth - filled);
      const pctStr = `${Math.round(pct * 100)}%`.padStart(4);
      let shortName = String(activeName).trim();
      if (shortName.length > 28) shortName = shortName.slice(0, 25) + '...';
      const line = `\r[${bar}] ${pctStr} (${this.completed}/${this.total}) • ${shortName} [${this.activeWorkers} active]`;
      this.stream.write(line.padEnd(80));
    } else {
      if (this.total === 0) return;
      const pct = Math.floor((this.completed / this.total) * 100);
      const isMilestone = pct === 0 || pct === 25 || pct === 50 || pct === 75 || pct === 100;
      if ((isMilestone && pct !== this.lastReportedPct) || this.completed === this.total || this.completed === 1) {
        this.lastReportedPct = pct;
        console.log(`[${this.label}] Progress: ${this.completed}/${this.total} (${pct}%)`);
      }
    }
  }

  finish() {
    if (this.quiet || this.json) return;
    if (this.isTty) {
      this.stream.write('\r' + ' '.repeat(80) + '\r');
    }
  }
}

// Kept for legacy v1 payloads and callers of the original helper.
export function getMachineKey() {
  let username = 'user';
  try {
    username = os.userInfo().username || process.env.USER || process.env.USERNAME || 'user';
  } catch {
    username = process.env.USER || process.env.USERNAME || 'user';
  }
  const machineId = `${os.hostname()}-${username}-vsuee-key-v1`;
  return crypto.createHash('sha256').update(machineId).digest();
}

const CREDENTIAL_V2_PREFIX = 'v2:';
const CREDENTIAL_KEY_BYTES = 32;

function getLocalCredentialKey(configDir, create) {
  const keyFile = path.join(configDir, 'machine.key');
  let secret;
  try {
    secret = fsSync.readFileSync(keyFile);
  } catch (err) {
    if (!create || err.code !== 'ENOENT') throw err;

    fsSync.mkdirSync(configDir, { recursive: true, mode: 0o700 });
    secret = crypto.randomBytes(CREDENTIAL_KEY_BYTES);
    const candidate = `${keyFile}.${crypto.randomBytes(16).toString('hex')}.tmp`;
    const fd = fsSync.openSync(candidate, 'wx', 0o600);
    try {
      try {
        fsSync.writeFileSync(fd, secret);
      } finally {
        fsSync.closeSync(fd);
      }
      // Publish the complete key without overwriting another process's key.
      try {
        fsSync.linkSync(candidate, keyFile);
      } catch (linkError) {
        if (linkError.code !== 'EEXIST') throw linkError;
        secret = fsSync.readFileSync(keyFile);
      }
    } finally {
      fsSync.unlinkSync(candidate);
    }
  }
  if (secret.length !== CREDENTIAL_KEY_BYTES) {
    throw new Error('Invalid local credential key length.');
  }
  return crypto.hkdfSync('sha256', secret, '', 'vsuee-key-v2', CREDENTIAL_KEY_BYTES);
}

export function encryptCredential(text, configDir = CONFIG_DIR) {
  if (!text || typeof text !== 'string') return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getLocalCredentialKey(configDir, true), iv);
  let encrypted = cipher.update(text, 'utf8', 'hex');
  encrypted += cipher.final('hex');
  const authTag = cipher.getAuthTag().toString('hex');
  return `${CREDENTIAL_V2_PREFIX}${iv.toString('hex')}:${authTag}:${encrypted}`;
}

export function decryptCredential(ciphertext, configDir = CONFIG_DIR) {
  if (!ciphertext || typeof ciphertext !== 'string') return null;
  const isV2 = ciphertext.startsWith(CREDENTIAL_V2_PREFIX);
  const payload = isV2 ? ciphertext.slice(CREDENTIAL_V2_PREFIX.length) : ciphertext;
  const parts = /^([0-9a-f]{24}):([0-9a-f]{32}):([0-9a-f]+)$/i.exec(payload);
  if (!parts || parts[3].length % 2 !== 0) return null;
  const [, ivHex, authTagHex, encHex] = parts;
  try {
    const key = isV2 ? getLocalCredentialKey(configDir, false) : getMachineKey();
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'), {
      authTagLength: 16,
    });
    decipher.setAuthTag(Buffer.from(authTagHex, 'hex'));
    let decrypted = decipher.update(encHex, 'hex', 'utf8');
    decrypted += decipher.final('utf8');
    return decrypted;
  } catch {
    return null;
  }
}

// Strict collection reads must not mistake an expired-session page for an empty result.
// A missing download link alone does not prove an empty Moodle folder.
function matchesEmptyFolderView(html, requestedUrl, responseUrl, baseUrl) {
  try {
    const base = new URL(baseUrl);
    const requested = new URL(requestedUrl, base);
    if (!responseUrl) return false;
    const effective = new URL(responseUrl, base);
    const viewPath = `${base.pathname.replace(/\/+$/, '')}/mod/folder/view.php`;
    const requestedIds = requested.searchParams.getAll('id');
    const effectiveIds = effective.searchParams.getAll('id');
    if (requested.origin !== base.origin || effective.origin !== base.origin
      || requested.pathname !== viewPath || effective.pathname !== viewPath
      || requestedIds.length !== 1 || effectiveIds.length !== 1
      || !/^\d+$/.test(requestedIds[0]) || requestedIds[0] !== effectiveIds[0]) {
      return false;
    }
  } catch {
    return false;
  }

  const attribute = (attrs, expectedName) => {
    const attributePattern = /\s+([^\s=<>/"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>]+)))?/g;
    let value;
    for (const [, name, doubleQuoted, singleQuoted, simpleValue] of attrs.matchAll(attributePattern)) {
      if (name.toLowerCase() !== expectedName) continue;
      if (value !== undefined) return null;
      value = doubleQuoted ?? singleQuoted ?? simpleValue ?? '';
    }
    return value ?? null;
  };
  const classList = attrs => (attribute(attrs, 'class') ?? '').split(/\s+/);
  const renderedMarkup = html.replace(/<!--[\s\S]*?(?:-->|$)|<(script|style|textarea|title|xmp|iframe|noembed|noframes|noscript)\b(?:[^<>"']|"[^"]*"|'[^']*')*>[\s\S]*?(?:<\/\1\s*>|$)/gi, '');
  // Inert templates can nest. Scan whole tags so quoted attribute text is
  // not mistaken for a template delimiter; reject unbalanced markup.
  const tagPattern = /<(\/?)([a-z][a-z0-9:-]*)\b((?:[^<>"']|"[^"]*"|'[^']*')*)>/gi;
  const renderedParts = [];
  let depth = 0;
  let cursor = 0;
  for (const tag of renderedMarkup.matchAll(tagPattern)) {
    if (tag[2].toLowerCase() !== 'template') continue;
    if (depth === 0) renderedParts.push(renderedMarkup.slice(cursor, tag.index));
    if (tag[1]) {
      if (depth === 0) return false;
      depth--;
    } else {
      depth++;
    }
    cursor = tag.index + tag[0].length;
  }
  if (depth !== 0) return false;
  renderedParts.push(renderedMarkup.slice(cursor));
  const visibleMarkup = renderedParts.join('');
  const folderTrees = [...visibleMarkup.matchAll(tagPattern)]
    .filter(([, closing, name, attrs]) =>
      !closing && name.toLowerCase() === 'div' && classList(attrs).includes('foldertree'));
  if (folderTrees.length !== 1) return false;

  // Moodle mod_folder renders one root row with an icon and name. The
  // exact shape excludes nested lists, file anchors and additional rows.
  const treeBody = visibleMarkup.slice(folderTrees[0].index + folderTrees[0][0].length);
  const m = /^\s*<div\b([^>]*)>\s*<ul>\s*<li>\s*<div\b([^>]*)>\s*<span\b([^>]*)>\s*<img\b[^<>]+>\s*<\/span>\s*<span\b([^>]*)>\s*([^<>]+?)\s*<\/span>\s*<\/div>\s*<\/li>\s*<\/ul>\s*<\/div>\s*<\/div>/i.exec(treeBody);
  if (!m) return false;
  const [, manager, row, icon, name, label] = m;
  return classList(manager).includes('filemanager')
    && /^folder_tree\w+$/i.test(attribute(manager, 'id') ?? '')
    && classList(row).includes('fp-filename-icon')
    && classList(icon).includes('fp-icon')
    && classList(name).includes('fp-filename')
    && decodeHtmlEntities(label).trim().length > 0;
}

function isStablePositiveId(value) {
  return (typeof value === 'string' || typeof value === 'number')
    && /^[1-9]\d*$/.test(String(value)) && Number.isSafeInteger(Number(value));
}

function normalizeCourseCard(course, baseUrl) {
  if (!course || typeof course !== 'object' || Array.isArray(course) || !isStablePositiveId(course.id)) return null;
  const fullname = typeof course.fullname === 'string'
    ? decodeHtmlEntities(course.fullname).replace(/\s+/g, ' ').trim()
    : '';
  if (!fullname) return null;
  const id = Number(course.id);
  return {
    id,
    fullname,
    shortname: typeof course.shortname === 'string' ? decodeHtmlEntities(course.shortname).trim() : '',
    category: typeof course.coursecategory === 'string' ? course.coursecategory : '',
    progress: Number.isFinite(course.progress) ? course.progress : null,
    hasprogress: Boolean(course.hasprogress),
    hidden: Boolean(course.hidden),
    isFavourite: Boolean(course.isfavourite),
    startdate: isoFromMoodleEpochSeconds(course.startdate),
    enddate: isoFromMoodleEpochSeconds(course.enddate),
    viewurl: baseUrl + '/course/view.php?id=' + id,
  };
}

function normalizeAjaxCourseCatalog(courses, baseUrl, options) {
  const entries = new Map();
  const ambiguous = new Set();
  let malformed = false;
  for (const course of courses) {
    const normalized = normalizeCourseCard(course, baseUrl);
    if (!normalized) {
      malformed = true;
      options.onIncomplete?.();
      continue;
    }
    if (entries.has(normalized.id)) {
      ambiguous.add(normalized.id);
      malformed = true;
      options.onIncomplete?.();
      continue;
    }
    entries.set(normalized.id, normalized);
  }
  return {
    malformed,
    courses: [...entries.values()].filter(course => !ambiguous.has(course.id)
      && (!course.hidden || options.all || options.includeHidden)),
  };
}

const assignmentDataRow = /^<!--vsuee-verified-assignment-table-([01])-->/;
const hiddenAssignmentContent = '<!--vsuee-assignment-content-hidden-->';
const unreadableAssignmentContent = '<!--vsuee-assignment-content-unreadable-->';
const assignmentTagPattern = /<(\/?)([a-z][a-z0-9:-]*)\b((?:[^<>"']|"[^"]*"|'[^']*')*)>/gi;

function assignmentAttribute(attrs, key) {
  const values = [...attrs.matchAll(/\s+([^\s=<>/"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>]+)))?/g)]
    .filter(([, name]) => name.toLowerCase() === key);
  // An HTML boolean attribute is active even when empty or set to "false".
  if (key === 'hidden') return values.length > 0;
  if (key === 'aria-hidden') {
    return values.some(([, , quoted, singleQuoted, unquoted]) =>
      decodeHtmlEntities(quoted ?? singleQuoted ?? unquoted ?? '').trim().toLowerCase() === 'true');
  }
  return values.length === 1 ? values[0][2] ?? values[0][3] ?? values[0][4] ?? '' : '';
}

function hasNontextAssignmentLabel(attrs) {
  return decodeHtmlEntities(assignmentAttribute(attrs, 'role')).trim().toLowerCase() === 'img'
    || ['aria-label', 'aria-labelledby', 'title'].some(key => assignmentAttribute(attrs, key).trim());
}

// Deliberately not a browser visibility check: drop known inert regions and
// explicitly hidden elements before looking for either rows or an empty notice.
function visibleAssignmentMarkup(html) {
  const tokens = new RegExp('<!--[\\s\\S]*?(?:-->|$)|' + assignmentTagPattern.source, 'gi');
  const visible = [];
  let cursor = 0;
  let scanned = 0;
  let hiddenTag = '';
  let hiddenTableDepth = 0;
  let depth = 0;
  let templates = 0;
  let inVisibleRow = false;
  let inVisibleCell = false;
  let tag;
  const malformed = /<(?:\/?[a-z]|!--)/i;
  while ((tag = tokens.exec(html)) !== null) {
    if (malformed.test(html.slice(scanned, tag.index))) return null;
    const [whole, closing, rawName, attrs] = tag;
    const name = rawName?.toLowerCase();
    const foreignSelfClosing = !closing && /^(?:svg|math)$/.test(name) && /\/\s*$/.test(attrs);
    let end = tokens.lastIndex;
    const raw = !closing && /^(?:script|style|textarea|title|xmp|iframe|noembed|noframes|noscript)$/.test(name);
    if (!name && !whole.endsWith('-->')) return null;
    if (raw) {
      const close = new RegExp(String.raw`<\/${name}\s*>`, 'gi');
      close.lastIndex = end;
      if (!close.exec(html)) return null;
      end = tokens.lastIndex = close.lastIndex;
    }
    scanned = end;
    if (!name || raw) {
      if (!hiddenTag && !templates) {
        let placeholder = '<!>';
        if (inVisibleCell && raw && /^(?:textarea|iframe|xmp|noembed|noframes)$/.test(name)) {
          const withheld = assignmentAttribute(attrs, 'hidden') || assignmentAttribute(attrs, 'aria-hidden');
          placeholder = withheld ? hiddenAssignmentContent : unreadableAssignmentContent;
        }
        visible.push(html.slice(cursor, tag.index), placeholder);
        cursor = end;
      }
      continue;
    }
    if (name === 'template') {
      if (closing) {
        if (templates === 0) return null;
        if (--templates === 0 && !hiddenTag) cursor = end;
      } else {
        if (templates++ === 0 && !hiddenTag) visible.push(html.slice(cursor, tag.index), '<!>');
      }
      continue;
    }
    if (templates) continue;
    if (hiddenTag) {
      // An inner table's rows/cells can never close a hidden outer row or cell.
      if (hiddenTableDepth > 0 || (!closing && name === 'table')) {
        if (name === 'table') hiddenTableDepth += closing ? -1 : 1;
        continue;
      }
      const endsCell = /^(?:td|th)$/.test(hiddenTag) && ((!closing && /^(?:td|th|tr)$/.test(name))
        || (closing && /^(?:tr|tbody|thead|tfoot|table)$/.test(name)));
      const endsRow = hiddenTag === 'tr' && ((!closing && name === 'tr')
        || (closing && /^(?:tbody|thead|tfoot|table)$/.test(name)));
      const endsSection = /^(?:thead|tbody|tfoot)$/.test(hiddenTag)
        && ((!closing && /^(?:thead|tbody|tfoot)$/.test(name)) || (closing && name === 'table'));
      if (depth === 1 && (endsCell || endsRow || endsSection)) {
        hiddenTag = '';
        cursor = tag.index;
      }
    }
    if (hiddenTag) {
      if (name === hiddenTag && !foreignSelfClosing && (depth += closing ? -1 : 1) === 0) {
        hiddenTag = '';
        cursor = end;
      }
      continue;
    }
    visible.push(html.slice(cursor, tag.index));
    cursor = end;
    const inlineStyle = closing ? '' : decodeHtmlEntities(assignmentAttribute(attrs, 'style'));
    // Explicit hiding directives only; external styles and computed CSS are not evaluated.
    const inlineHidden = /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse))\s*(?:!\s*important\s*)?(?:;|$)/i.test(inlineStyle.replace(/\/\*[\s\S]*?\*\//g, ''));
    const explicitlyHidden = inlineHidden || assignmentAttribute(attrs, 'hidden') || assignmentAttribute(attrs, 'aria-hidden');
    if (!closing && inVisibleCell && /^(?:select|object|video|audio|canvas|math|svg|meter|progress)$/.test(name)) {
      // A control's options or replaced element's fallback are not visible date text.
      visible.push(explicitlyHidden ? hiddenAssignmentContent : unreadableAssignmentContent);
      if (foreignSelfClosing) continue;
      hiddenTag = name;
      depth = 1;
      continue;
    }
    if (closing || !explicitlyHidden) {
      if (name === 'tr') {
        inVisibleRow = !closing;
        inVisibleCell = false;
      }
      if (name === 'td') inVisibleCell = inVisibleRow && !closing;
      // Legacy row matching must not see example tags inside quoted attributes.
      visible.push(whole.replace(/"[^"]*"|'[^']*'/g, value => value.replace(/</g, '&lt;').replace(/>/g, '&gt;')));
    } else {
      // Preserve physical column alignment without exporting a hidden value.
      if (name === 'td' && inVisibleRow) {
        const merged = ['colspan', 'rowspan'].some(key => {
          const span = assignmentAttribute(attrs, key);
          return span !== '' && span !== '1';
        });
        visible.push(merged ? '<td colspan="2">Unavailable</td>' : '<td>Unavailable</td>');
      } else {
        visible.push(inVisibleCell ? hiddenAssignmentContent : '<!>');
      }
      if (foreignSelfClosing || /^(?:area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/.test(name)) continue;
      hiddenTag = name;
      depth = 1;
    }
  }
  if (templates || hiddenTag || malformed.test(html.slice(scanned))) return null;
  visible.push(html.slice(cursor));
  return visible.join('');
}

// Recognize the stock English header-only index table, not a generic table.
function matchesEmptyAssignmentTable(tableContent) {
  const shape = /^\s*<thead\s*>\s*<tr\s*>((?:\s*<th\b(?:[^<>"']|"[^"]*"|'[^']*')*>[^<]+<\/th\s*>){4,5})\s*<\/tr\s*>\s*<\/thead\s*>\s*<tbody\b((?:[^<>"']|"[^"]*"|'[^']*')*)>\s*<tr\s*>\s*<td\b((?:[^<>"']|"[^"]*"|'[^']*')*)>\s*<\/td\s*>\s*<\/tr\s*>\s*<\/tbody\s*>\s*<\/table\s*>/i;
  const table = shape.exec(tableContent);
  if (!table || assignmentAttribute(table[2], 'class').trim() !== 'empty') return false;

  const headings = [];
  for (const [, attrs, title] of table[1].matchAll(/<th\b((?:[^<>"']|"[^"]*"|'[^']*')*)>([^<]+)<\/th\s*>/gi)) {
    if (assignmentAttribute(attrs, 'colspan') || assignmentAttribute(attrs, 'rowspan')) return false;
    headings.push(decodeHtmlEntities(title).trim());
  }
  return headings.every(Boolean)
    && assignmentAttribute(table[3], 'colspan') === String(headings.length)
    && !assignmentAttribute(table[3], 'rowspan')
    && headings.slice(-4).join('\n') === 'Assignments\nDue date\nSubmission\nGrade';
}

const nestedAssignmentTable = '<!--vsuee-unsupported-nested-table-->';
const assignmentLinkShape = /(?:^|[\s"'=])(?:(?:https?:\/\/[^/"'\s]+)?(?:\/[^"'?#\s]+)?\/mod\/assign\/)?view\.php[?#]/i;

function maskNestedAssignmentTables(markup, onIncomplete) {
  const tags = /<(\/?)(table)(?=\s|>)(?:[^<>"']|"[^"]*"|'[^']*')*>/gi;
  const parts = [];
  let depth = 0;
  let cursor = 0;
  let nestedStart = 0;
  let tag;
  while ((tag = tags.exec(markup)) !== null) {
    if (!tag[1]) {
      if (depth++ === 1) {
        parts.push(markup.slice(cursor, tag.index), nestedAssignmentTable);
        nestedStart = tag.index;
      }
    } else if (depth > 0 && --depth === 1) {
      if (assignmentLinkShape.test(markup.slice(nestedStart, tags.lastIndex))) onIncomplete?.();
      cursor = tags.lastIndex;
    }
  }
  if (depth > 1) {
    if (assignmentLinkShape.test(markup.slice(nestedStart))) onIncomplete?.();
    return parts.join('');
  }
  parts.push(markup.slice(cursor));
  return parts.join('');
}

// A populated table with explicit headings must match the supported column
// order. Only that table is skipped; verified sibling tables remain readable.
function filterAssignmentTables(markup, onIncomplete) {
  return maskNestedAssignmentTables(markup, onIncomplete).replace(/<table(?=\s|>)[^>]*>([\s\S]*?)<\/table\s*>/gi, (table, interior) => {
    const headers = [...interior.matchAll(/<thead(?=\s|>)[^>]*>([\s\S]*?)<\/thead\s*>/gi)];
    if (headers.length === 1) {
      const row = /^\s*<tr(?=\s|>)[^>]*>((?:\s|<!>|<th(?=\s|>)[^>]*>[\s\S]*?<\/th\s*>)+)<\/tr\s*>\s*$/i.exec(headers[0][1]);
      const cells = /<th(?=\s|>)([^>]*)>((?:(?!<\/?(?:thead|tbody|tfoot|tr|td|th|table)(?=\s|>))[\s\S])*)<\/th\s*>/gi;
      const headings = row ? [...row[1].matchAll(cells)] : [];
      const rest = row?.[1].replace(cells, '').replace(/<!>|\s/g, '') ?? '';

      const labels = headings.map(([, , label]) => decodeHtmlEntities(label.replace(/<[^>]+>/g, '')).trim());
      if (!rest && (labels.length === 4 || (labels.length === 5 && labels[0]))
        && labels.slice(-4).join('\n') === 'Assignments\nDue date\nSubmission\nGrade'
        && headings.every(([, attrs]) => ['rowspan', 'colspan'].every(key => {
          const span = assignmentAttribute(attrs, key);
          return span === '' || span === '1';
        }))) {
        if (matchesEmptyAssignmentTable(interior + '</table>')) return table;
        const headerEnd = table.indexOf(headers[0][0]) + headers[0][0].length;
        const marker = '<!--vsuee-verified-assignment-table-' + (labels.length - 4) + '-->';
        const body = table.slice(headerEnd);
        let ambiguous = false;
        let cursor = 0;
        let foundRow = false;
        const marked = body.replace(
          /(<tr(?=\s|>)[^>]*>)([\s\S]*?)(<\/tr\s*>|(?=<\/?(?:tr|tbody|thead|tfoot|table)(?=\s|>)|$))/gi,
          (row, start, cells, end, offset) => {
            if (assignmentLinkShape.test(body.slice(cursor, offset))) onIncomplete?.();
            cursor = offset + row.length;
            foundRow = true;
            const bodyHeading = /<th(?=\s|>)/i.test(cells)
              || [...cells.matchAll(/<td(?=\s|>)((?:[^<>"']|"[^"]*"|'[^']*')*)>/gi)].some(([, attrs]) =>
                decodeHtmlEntities(assignmentAttribute(attrs, 'role')).trim().toLowerCase() === 'columnheader');
            if (bodyHeading && !assignmentLinkShape.test(cells)) {
              // An additional body heading can change the inferred columns.
              // Its earlier siblings and other independently headed tables remain usable.
              ambiguous = true;
              onIncomplete?.();
            }
            return ambiguous ? row : start + marker + cells + end;
          });
        // A heading alone is not evidence of an empty index. Section divider
        // cells are harmless gaps, unlike links outside a verified row.
        if (!foundRow || assignmentLinkShape.test(body.slice(cursor))) onIncomplete?.();
        return table.slice(0, headerEnd) + marked;
      }
    }
    if (assignmentLinkShape.test(interior) || /<t[dh](?=\s|>)[^>]*>\s*Assignments\s*<\/t[dh]\s*>/i.test(interior)) onIncomplete?.();
    return '<!>';
  });
}

function matchesRequestedCourseRoute(requestedUrl, responseUrl) {
  try {
    const requested = new URL(requestedUrl);
    const effective = new URL(responseUrl);
    const ids = requested.searchParams.getAll('id');
    const receivedIds = effective.searchParams.getAll('id');
    if (effective.origin !== requested.origin || effective.pathname !== requested.pathname
      || ids.length !== 1 || !isStablePositiveId(ids[0]) || receivedIds.length !== 1 || ids[0] !== receivedIds[0]
      || (requested.pathname.endsWith('/course/view.php')
        && (effective.searchParams.has('name') || effective.searchParams.has('idnumber')))) {
      return false;
    }
  } catch {
    return false;
  }
  return true;
}

// Moodle's course-N body class is corroborating evidence when present.
// A conflicting course marker is never associated with the requested course.
function matchesCourseBodyIdentity(markup, courseId, page) {
  const bodies = [...markup.matchAll(/<body(?=\s|>)((?:[^<>"']|"[^"]*"|'[^']*')*)>/gi)];
  if (bodies.length > 1) return false;
  if (!bodies.length) return true;
  const attrs = bodies[0][1];
  const pageId = decodeHtmlEntities(assignmentAttribute(attrs, 'id'));
  if (pageId && !page.test(pageId)) return false;
  const classes = decodeHtmlEntities(assignmentAttribute(attrs, 'class')).split(/\s+/);
  return !classes.includes('notloggedin')
    && classes.filter(value => /^course-\d+$/.test(value)).every(value => value === `course-${courseId}`);
}

// A 200 response with no parsed rows is not itself proof of an empty index.
function matchesEmptyAssignmentIndex(markup) {
  const emptyNotice = /^\s*([^<]+?)(?:<button\b((?:[^<>"']|"[^"]*"|'[^']*')*)>(?:[^<]|<!>|<\/?span\b(?:[^<>"']|"[^"]*"|'[^']*')*>)*<\/button>\s*)?<\/div\s*>/i;
  let inIndexBody = false;
  let matchingTables = 0;
  for (const tag of markup.matchAll(assignmentTagPattern)) {
    const [whole, closing, rawName, attrs] = tag;
    const name = rawName.toLowerCase();
    if (name === 'body') {
      inIndexBody = !closing && assignmentAttribute(attrs, 'id') === 'page-mod-assign-index';
    }
    if (!inIndexBody || closing || (name !== 'div' && name !== 'table')) continue;
    const classes = assignmentAttribute(attrs, 'class').split(/\s+/);
    if (name === 'table' && classes.includes('generaltable')
      && matchesEmptyAssignmentTable(markup.slice(tag.index + whole.length))) matchingTables++;
    if (name !== 'div' || !classes.includes('alert-danger')) continue;
    const notice = emptyNotice.exec(markup.slice(tag.index + whole.length));
    if (notice?.[1].trim() === 'There are no Assignments in this course'
      && (notice[2] === undefined || assignmentAttribute(notice[2], 'data-dismiss') === 'alert'
        || assignmentAttribute(notice[2], 'data-bs-dismiss') === 'alert')) return true;
  }
  return matchingTables === 1;
}

const CALENDAR_READ_FAILURE = Symbol('calendar read failure');

function assertCalendarListingHtml(html) {
  assertAuthenticatedHtml(html);
  const login = /\bname\s*=\s*(?:["']logintoken["']|logintoken(?=[\s>]))/i.test(html);
  const moodleError = /<[^>]+\b(?:data-rel\s*=\s*(?:["']fatalerror["']|fatalerror(?=[\s>]))|data-errorcode\s*=\s*(?:["']invalidsesskey["']|invalidsesskey(?=[\s>])))[^>]*>/i.test(html);
  if (login || moodleError || !/<(?:!doctype\s+html|[a-z][a-z0-9-]*)(?=[\s/>])/i.test(html)) {
    throw new Error('Calendar source did not return a readable page.');
  }
}

function assertAuthenticatedHtml(html) {
  if ((html.includes('login/index.php') && html.includes('You are not logged in')) ||
      html.includes('name="logintoken"')) {
    throw new Error('Session expired while fetching snapshot data.');
  }
}

const folderChildOutput = Symbol('folderChildOutput');
const courseFileCounts = Symbol('courseFileCounts');

// Let the destination filesystem decide whether two spellings refer to one file.
// Lowercasing paths would discard distinct files on case-sensitive volumes.
async function folderFileId(file) {
  const { dev, ino } = await fs.lstat(file, { bigint: true });
  return `${dev}:${ino}`;
}

class FolderOutputNameCollision extends Error {
  constructor(committedFileCount, cause) {
    const followUp = cause ? ' A later file also failed to download.' : '';
    super(`Two folder files share an output name. Kept the first file; ${committedFileCount} new file(s) saved.${followUp} Open the folder in Moodle and save the conflicting files under different names.`, { cause });
    this.code = 'FOLDER_OUTPUT_NAME_COLLISION';
    this.committedFileCount = committedFileCount;
  }

  courseSummaryMessage() {
    const followUp = this.cause ? ' A later file also failed to download.' : '';
    return `Two folder files share an output name. Kept the first file.${followUp} Open the folder in Moodle and save the conflicting files under different names.`;
  }
}

class DownloadHttpError extends Error {
  constructor(message, status, requestUrl, options) {
    super(message, options);
    this.status = status;
    this.requestUrl = requestUrl;
  }
}

export class MoodleClient {
  #requestSignal;
  #autoLoginPromise = null;

  constructor(options = {}) {
    this.baseUrl = options.baseUrl || BASE_URL;
    this.sessionCookie = null;
    this.sesskey = null;
    this.user = null;
    this.auth = null;
    this.autoRelogin = true;
    this.sessionFile = options.sessionFile || SESSION_FILE;
    this.#requestSignal = options.signal;
  }

  #request(url, options = {}) {
    if (this.#requestSignal && options.signal === undefined) {
      return fetch(url, { ...options, signal: this.#requestSignal });
    }
    return fetch(url, options);
  }

  async init() {
    await this.ensureConfigDir();
    await this.loadSession();
  }

  get #configDir() {
    return path.dirname(this.sessionFile);
  }

  async ensureConfigDir() {
    await fs.mkdir(this.#configDir, { recursive: true, mode: 0o700 });
  }

  async loadSession() {
    try {
      if (fsSync.existsSync(this.sessionFile)) {
        const raw = await fs.readFile(this.sessionFile, 'utf8');
        const data = JSON.parse(raw);
        this.sessionCookie = data.sessionCookie || null;
        this.sesskey = data.sesskey || null;
        this.user = data.user || null;
        this.auth = data.auth || null;
        this.autoRelogin = data.autoRelogin ?? true;
      }
    } catch {
      this.sessionCookie = null;
      this.sesskey = null;
      this.user = null;
      this.auth = null;
      this.autoRelogin = true;
    }
  }

  async saveSession() {
    await this.ensureConfigDir();
    const previousAuth = this.auth;
    let auth = previousAuth;
    if (typeof auth?.secret === 'string' && !auth.secret.startsWith(CREDENTIAL_V2_PREFIX)) {
      const password = decryptCredential(auth.secret, this.#configDir);
      if (password) auth = { ...auth, secret: encryptCredential(password, this.#configDir) };
    }
    const data = {
      sessionCookie: this.sessionCookie,
      sesskey: this.sesskey,
      user: this.user,
      auth,
      autoRelogin: this.autoRelogin,
      updatedAt: new Date().toISOString(),
    };
    const serialized = JSON.stringify(data, null, 2);
    const tmpPath = path.join(
      this.#configDir,
      `.${path.basename(this.sessionFile)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
    );
    try {
      await fs.writeFile(tmpPath, serialized, { flag: 'wx', mode: 0o600 });
      try {
        await fs.chmod(tmpPath, 0o600);
      } catch {}
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await fs.rename(tmpPath, this.sessionFile);
          break;
        } catch (renameErr) {
          if (attempt < 2 && (renameErr?.code === 'EPERM' || renameErr?.code === 'EACCES')) {
            await new Promise(r => setTimeout(r, 10 * (attempt + 1)));
            continue;
          }
          throw renameErr;
        }
      }
    } catch (err) {
      await fs.unlink(tmpPath).catch(() => {});
      throw err;
    }
    if (this.auth === previousAuth) this.auth = auth;
  }

  async saveCredentials(username, password) {
    if (!username || !password) {
      throw new Error('Username and password are required.');
    }
    this.auth = {
      username: username.trim(),
      secret: encryptCredential(password, this.#configDir),
    };
    this.autoRelogin = true;
    await this.saveSession();
  }

  async clearSession() {
    this.sessionCookie = null;
    this.sesskey = null;
    this.user = null;
    this.auth = null;
    try {
      await fs.unlink(this.sessionFile);
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        throw new Error('Could not remove the saved VSUEE session file.', { cause: err });
      }
    }
  }

  canAutoRelogin() {
    return Boolean(this.autoRelogin && this.auth && this.auth.username && this.auth.secret);
  }

  async autoLogin() {
    if (!this.canAutoRelogin()) {
      return { success: false, reason: 'No saved credentials for auto-relogin' };
    }
    if (this.#autoLoginPromise) {
      return this.#autoLoginPromise;
    }
    const run = (async () => {
      try {
        const pass = decryptCredential(this.auth.secret, this.#configDir);
        if (!pass) {
          return { success: false, reason: 'Could not decrypt password on this machine' };
        }
        return await this.login(this.auth.username, pass, { isAuto: true, saveCredentials: false });
      } catch (err) {
        return { success: false, reason: err.message };
      }
    })();
    this.#autoLoginPromise = run;
    try {
      return await run;
    } finally {
      if (this.#autoLoginPromise === run) {
        this.#autoLoginPromise = null;
      }
    }
  }

  async ensureAuthenticated() {
    const status = await this.checkStatus({ allowAutoRelogin: true });
    return status.authenticated;
  }

  isSameOriginUrl(url) {
    if (!url || typeof url !== 'string') return false;
    try {
      const base = new URL(this.baseUrl);
      const parsed = new URL(url, base);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
      return parsed.origin === base.origin;
    } catch {
      return false;
    }
  }

  #stripMoodleSessionCookie(cookieHeader) {
    if (!cookieHeader || typeof cookieHeader !== 'string') return '';
    return cookieHeader
      .split(';')
      .map(part => part.trim())
      .filter(part => part && !/^MoodleSession=/i.test(part))
      .join('; ');
  }

  #buildRequestHeaders(custom = {}, includeAuth = true) {
    if (includeAuth) {
      return this.getHeaders(custom);
    }
    const headers = { ...DEFAULT_HEADERS };
    const entries = custom instanceof Headers
      ? Array.from(custom.entries())
      : Object.entries(custom || {});
    for (const [key, value] of entries) {
      if (key.toLowerCase() === 'cookie') {
        const sanitizedCookie = this.#stripMoodleSessionCookie(String(value ?? ''));
        if (sanitizedCookie) {
          headers[key] = sanitizedCookie;
        }
        continue;
      }
      headers[key] = value;
    }
    return headers;
  }

  getHeaders(custom = {}) {
    const headers = { ...DEFAULT_HEADERS, ...custom };
    if (this.sessionCookie) {
      headers['Cookie'] = `MoodleSession=${this.sessionCookie}`;
    }
    return headers;
  }

  extractCookieFromResponse(res) {
    if (!res || !res.headers) return null;
    let cookies = [];
    let fromGetSetCookie = false;
    if (typeof res.headers.getSetCookie === 'function') {
      cookies = res.headers.getSetCookie();
      fromGetSetCookie = true;
    } else {
      const h = res.headers.get('set-cookie');
      if (h) cookies = [h];
    }

    const isDeletedCookie = (value, attrs = '') => {
      const trimmed = String(value ?? '').trim();
      if (!trimmed || trimmed.toLowerCase() === 'deleted') return true;
      const maxAgeMatch = attrs.match(/;\s*max-age\s*=\s*(-?\d+)(?:\s*(?:;|$))/i);
      if (maxAgeMatch) {
        return Number.parseInt(maxAgeMatch[1], 10) <= 0;
      }
      const expiresMatch = attrs.match(/;\s*expires\s*=\s*([^;]+)/i);
      if (expiresMatch) {
        const expMs = Date.parse(expiresMatch[1].trim());
        if (Number.isFinite(expMs) && expMs <= Date.now()) return true;
      }
      return false;
    };

    let matchedValue = null;
    for (const c of cookies) {
      if (typeof c !== 'string') continue;
      if (fromGetSetCookie) {
        const m = c.match(/^\s*MoodleSession=([^;\r\n]*)(.*)$/);
        if (m) {
          matchedValue = isDeletedCookie(m[1], m[2]) ? null : m[1].trim();
        }
      } else {
        const pattern = /(?:^|,\s*)MoodleSession=([^;,\r\n]*)([^,\r\n]*(?:,\s*\d{1,2}[\s-]+[A-Za-z]{3}[\s-]+\d{4}[^,\r\n]*)?)/g;
        let m;
        while ((m = pattern.exec(c)) !== null) {
          matchedValue = isDeletedCookie(m[1], m[2]) ? null : m[1].trim();
        }
      }
    }
    return matchedValue;
  }

  extractSesskey(html) {
    if (!html) return null;
    const match = html.match(/"sesskey":"([a-zA-Z0-9]+)"/) ||
                  html.match(/sesskey=([a-zA-Z0-9]+)/) ||
                  html.match(/name="sesskey" value="([a-zA-Z0-9]+)"/);
    return match ? match[1] : null;
  }

  extractUserInfo(html) {
    if (!html) return null;
    const nameMatch = html.match(/class="usertext[^"]*">([^<]+)<\/span>/) ||
                      html.match(/class="user-name">([^<]+)<\//) ||
                      html.match(/title="View profile">([^<]+)<\/a>/) ||
                      html.match(/<span class="userbutton">[\s\S]*?<span class="avatars">[\s\S]*?<span class="usertext mr-1">([^<]+)<\/span>/);
    const idMatch = html.match(/\/user\/profile\.php\?id=(\d+)/) ||
                    html.match(/data-userid="(\d+)"/) ||
                    html.match(/"userid":\s*(\d+)/);
    
    return {
      fullname: nameMatch ? nameMatch[1].trim() : null,
      id: idMatch ? idMatch[1] : null,
    };
  }

  /**
   * Log in using username and password with Moodle testsession & redirect handling
   */
  async login(username, password, options = {}) {
    const loginUrl = `${this.baseUrl}/login/index.php`;

    // 1. Fetch initial login page to get logintoken & initial MoodleSession
    const initialRes = await this.#request(loginUrl, {
      headers: DEFAULT_HEADERS,
      redirect: 'manual',
    });

    let currentCookie = this.extractCookieFromResponse(initialRes);
    const loginHtml = await initialRes.text();

    const tokenMatch = loginHtml.match(/name="logintoken" value="([a-zA-Z0-9]+)"/);
    if (!tokenMatch) {
      throw new Error('Could not extract logintoken from VSU eLearning login page.');
    }
    const logintoken = tokenMatch[1];

    // 2. Submit credentials
    const params = new URLSearchParams();
    params.append('anchor', '');
    params.append('logintoken', logintoken);
    params.append('username', username.trim());
    params.append('password', password);
    params.append('rememberusername', '1');

    const postHeaders = {
      ...DEFAULT_HEADERS,
      'Content-Type': 'application/x-www-form-urlencoded',
      'Origin': this.baseUrl,
      'Referer': loginUrl,
    };
    if (currentCookie) {
      postHeaders['Cookie'] = `MoodleSession=${currentCookie}`;
    }

    let currentRes = await this.#request(loginUrl, {
      method: 'POST',
      headers: postHeaders,
      body: params.toString(),
      redirect: 'manual',
    });

    // 3. Follow redirects (handling testsession and dashboard transition)
    let redirectCount = 0;
    while ((currentRes.status === 303 || currentRes.status === 302) && redirectCount < 5) {
      redirectCount++;
      const newCookie = this.extractCookieFromResponse(currentRes);
      if (newCookie) {
        currentCookie = newCookie;
      }

      const location = currentRes.headers.get('location') || '';
      if (!location) {
        throw new Error('Login redirect missing Location header.');
      }
      let nextUrl;
      try {
        nextUrl = new URL(location, this.baseUrl).toString();
      } catch {
        throw new Error(`Invalid login redirect URL: ${location}`);
      }
      if (!this.isSameOriginUrl(nextUrl)) {
        throw new Error(`Refusing cross-origin redirect during login to ${nextUrl}`);
      }

      const redirectHeaders = { ...DEFAULT_HEADERS };
      if (currentCookie) {
        redirectHeaders.Cookie = `MoodleSession=${currentCookie}`;
      }
      currentRes = await this.#request(nextUrl, {
        headers: redirectHeaders,
        redirect: 'manual',
      });
    }

    // Capture final cookie
    const finalCookie = this.extractCookieFromResponse(currentRes) || currentCookie;
    const body = await currentRes.text();

    // Check if we arrived at a successful page
    if (body.includes('class="usertext') || body.includes('/user/profile.php') || body.includes('id="page-my-index"')) {
      this.sessionCookie = finalCookie;
      this.sesskey = this.extractSesskey(body);
      this.user = this.extractUserInfo(body);

      if (options.saveCredentials !== false) {
        this.auth = {
          username: username.trim(),
          secret: encryptCredential(password, this.#configDir),
        };
        this.autoRelogin = true;
      }

      await this.saveSession();

      return {
        success: true,
        user: this.user,
        sesskey: this.sesskey,
      };
    }

    // If redirected back to login or error shown
    const errMatch = body.match(/class="alert alert-danger"[^>]*>([\s\S]*?)<\/div>/) ||
                     body.match(/class="loginerrors">([\s\S]*?)<\/div>/);
    const errMsg = errMatch ? errMatch[1].replace(/<[^>]+>/g, '').trim() : 'Invalid login credentials or account issue.';
    throw new Error(`Login failed: ${errMsg}`);
  }

  /**
   * Centralized HTTP fetch wrapper that maintains cookies and automatically re-authenticates
   */
  async fetchWithAuth(url, options = {}, allowRelogin = true) {
    const sameOrigin = this.isSameOriginUrl(url);
    const customHeaders = options.headers || {};
    const headers = this.#buildRequestHeaders(customHeaders, sameOrigin);
    const fetchOptions = { ...options, headers };

    const res = await this.#request(url, fetchOptions);
    const responseSameOrigin = sameOrigin && (!res?.url || this.isSameOriginUrl(res.url));

    // Auto-update cookie jar only on same-origin responses that set MoodleSession
    if (responseSameOrigin) {
      const newCookie = this.extractCookieFromResponse(res);
      if (newCookie && newCookie !== this.sessionCookie) {
        this.sessionCookie = newCookie;
        await this.saveSession().catch(() => {});
      }
    }

    // Check for session expiry redirect (302/303 to same-origin login)
    if (sameOrigin && (res.status === 302 || res.status === 303) && allowRelogin) {
      const location = (res.headers && typeof res.headers.get === 'function') ? (res.headers.get('location') || '') : '';
      if (location.includes('/login/') && this.isSameOriginUrl(location)) {
        if (this.canAutoRelogin()) {
          const relog = await this.autoLogin();
          if (relog.success) {
            return this.fetchWithAuth(url, options, false);
          }
        }
      }
    }

    // Check for 200 same-origin response containing login form or "You are not logged in" HTML
    if (responseSameOrigin && res.status === 200 && allowRelogin && typeof res.clone === 'function') {
      const contentType = (res.headers && typeof res.headers.get === 'function') ? (res.headers.get('content-type') || '') : '';
      if (contentType.includes('text/html')) {
        try {
          const clone = res.clone();
          const text = await clone.text();
          const isLoggedOut = (text.includes('login/index.php') && text.includes('You are not logged in')) ||
                              (text.includes('name="logintoken"') && text.includes('/login/index.php'));
          if (isLoggedOut && this.canAutoRelogin()) {
            const relog = await this.autoLogin();
            if (relog.success) {
              return this.fetchWithAuth(url, options, false);
            }
          }
        } catch {
          // ignore clone inspection error
        }
      }
    }

    return res;
  }

  /**
   * Verify whether the current session is valid and active
   */
  async checkStatus(options = { allowAutoRelogin: true }) {
    const allowAutoRelogin = options.allowAutoRelogin !== false;
    if (!this.sessionCookie) {
      if (allowAutoRelogin && this.canAutoRelogin()) {
        const relog = await this.autoLogin();
        if (relog.success) {
          return {
            authenticated: true,
            user: this.user,
            sesskey: this.sesskey,
            serverUrl: this.baseUrl,
            autoRelogged: true,
          };
        }
      }
      return { authenticated: false, reason: 'No session cookie stored.' };
    }

    try {
      const res = await this.#request(`${this.baseUrl}/my/`, {
        headers: this.getHeaders(),
        redirect: 'manual',
      });

      const newCookie = this.extractCookieFromResponse(res);
      if (newCookie && newCookie !== this.sessionCookie) {
        this.sessionCookie = newCookie;
        await this.saveSession().catch(() => {});
      }

      if (res.status === 302 || res.status === 303) {
        const loc = (res.headers && typeof res.headers.get === 'function') ? (res.headers.get('location') || '') : '';
        if (loc.includes('/login/') && this.isSameOriginUrl(loc)) {
          if (allowAutoRelogin && this.canAutoRelogin()) {
            const relog = await this.autoLogin();
            if (relog.success) {
              return {
                authenticated: true,
                user: this.user,
                sesskey: this.sesskey,
                serverUrl: this.baseUrl,
                autoRelogged: true,
              };
            }
          }
          return { authenticated: false, reason: 'Session expired or invalidated by server.' };
        }
      }

      if (res.status !== 200) {
        if (res.status === 500 && allowAutoRelogin && this.canAutoRelogin()) {
          const relog = await this.autoLogin();
          if (relog.success) {
            return {
              authenticated: true,
              user: this.user,
              sesskey: this.sesskey,
              serverUrl: this.baseUrl,
              autoRelogged: true,
            };
          }
        }
        return { authenticated: false, reason: `Server returned HTTP status ${res.status}` };
      }

      const html = await res.text();
      if ((html.includes('login/index.php') && html.includes('You are not logged in')) || html.includes('name="logintoken"')) {
        if (allowAutoRelogin && this.canAutoRelogin()) {
          const relog = await this.autoLogin();
          if (relog.success) {
            return {
              authenticated: true,
              user: this.user,
              sesskey: this.sesskey,
              serverUrl: this.baseUrl,
              autoRelogged: true,
            };
          }
        }
        return { authenticated: false, reason: 'Session expired.' };
      }

      this.sesskey = this.extractSesskey(html) || this.sesskey;
      const user = this.extractUserInfo(html);
      if (user && user.fullname) this.user = user;
      await this.saveSession();

      return {
        authenticated: true,
        user: this.user,
        sesskey: this.sesskey,
        serverUrl: this.baseUrl,
      };
    } catch (err) {
      return { authenticated: false, isNetworkError: true, reason: `Network error: ${err.message}` };
    }
  }

  /**
   * Ping Moodle dashboard to refresh sliding session window
   */
  async touch() {
    const res = await this.fetchWithAuth(`${this.baseUrl}/my/`);
    if (!res.ok) {
      throw new Error(`Session touch failed with HTTP ${res.status}`);
    }
    const html = await res.text();
    try {
      assertAuthenticatedHtml(html);
    } catch {
      throw new Error('Session is not authenticated.');
    }
    this.sesskey = this.extractSesskey(html) || this.sesskey;
    const user = this.extractUserInfo(html);
    if (user && user.fullname) this.user = user;
    await this.saveSession();
    return {
      success: true,
      user: this.user,
      sessionRefreshedAt: new Date().toISOString(),
    };
  }

  async keepalive() {
    return this.touch();
  }

  /**
   * Make a standard Moodle AJAX service call
   */
  async callAjax(methodname, args = {}) {
    if (!this.sesskey) {
      const status = await this.checkStatus({ allowAutoRelogin: true });
      if (!status.authenticated) {
        throw new Error('Not authenticated. Please run `vsuee login` or set a valid session cookie.');
      }
    }

    const payload = [{ index: 0, methodname, args }];
    const sendAjax = async () => {
      const url = `${this.baseUrl}/lib/ajax/service.php?sesskey=${encodeURIComponent(this.sesskey)}&info=${encodeURIComponent(methodname)}`;
      return this.fetchWithAuth(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: JSON.stringify(payload),
      }, false);
    };

    const parseAjaxResponse = async (response) => {
      if (response.status === 302 || response.status === 303) {
        const loc = (response.headers && typeof response.headers.get === 'function') ? (response.headers.get('location') || '') : '';
        if (loc.includes('/login/') && this.isSameOriginUrl(loc)) {
          return { authExpired: true };
        }
      }
      if (!response.ok) {
        throw new Error(`Moodle AJAX request failed with HTTP ${response.status}`);
      }
      const ct = (response.headers && typeof response.headers.get === 'function')
        ? (response.headers.get('content-type') || '').toLowerCase()
        : '';
      if (ct.includes('text/html')) {
        return { authExpired: true };
      }
      try {
        return { data: await response.json() };
      } catch {
        return { authExpired: true };
      }
    };

    const refreshAndRetry = async (allowCheckStatus = false) => {
      let recovered = false;
      if (allowCheckStatus) {
        const status = await this.checkStatus({ allowAutoRelogin: true });
        recovered = Boolean(status.authenticated && this.sesskey);
      } else if (this.canAutoRelogin()) {
        const relog = await this.autoLogin();
        recovered = Boolean(relog.success && this.sesskey);
      }
      if (!recovered) return null;
      const retryParsed = await parseAjaxResponse(await sendAjax());
      if (retryParsed.authExpired) return null;
      const retryResult = retryParsed.data;
      if (Array.isArray(retryResult) && retryResult[0]) {
        if (retryResult[0].error) {
          const retryErr = retryResult[0].exception?.errorcode;
          throw new Error(`Moodle error [${retryErr || 'RPC'}]: ${retryResult[0].exception?.message || 'Unknown error'}`);
        }
        return { ok: true, value: retryResult[0].data };
      }
      return { ok: true, value: retryResult };
    };

    const parsed = await parseAjaxResponse(await sendAjax());
    if (parsed.authExpired) {
      const retried = await refreshAndRetry(false);
      if (retried?.ok) return retried.value;
      throw new Error('Session expired or non-JSON response from Moodle AJAX service.');
    }

    const result = parsed.data;
    if (Array.isArray(result) && result[0]) {
      if (result[0].error) {
        const errCode = result[0].exception?.errorcode;
        if (errCode === 'servicerequireslogin' || errCode === 'sessionerror' || errCode === 'invalidsesskey') {
          const retried = await refreshAndRetry(errCode === 'invalidsesskey');
          if (retried?.ok) return retried.value;
        }
        throw new Error(`Moodle error [${errCode || 'RPC'}]: ${result[0].exception?.message || 'Unknown error'}`);
      }
      return result[0].data;
    }
    return result;
  }

  /**
   * Get enrolled courses across active, past, future, or hidden classifications.
   * strict rejects failed HTML fallbacks and accepts authoritative empty AJAX results.
   */
  async getCourses(options = {}) {
    const reportCalendarFailure = options[CALENDAR_READ_FAILURE];
    let classification = options.classification || 'all';
    if (options.all || options.includeHidden) {
      classification = 'allincludinghidden';
    } else if (options.filter) {
      classification = options.filter;
    }

    let malformedCatalog = false;
    try {
      const data = await this.callAjax('core_course_get_enrolled_courses_by_timeline_classification', {
        offset: 0,
        limit: 0,
        classification,
        sort: 'fullname',
      });
      if (reportCalendarFailure && !options.requireVerifiedCatalog) {
        if (!Array.isArray(data?.courses)) reportCalendarFailure();
        else {
          const normalized = normalizeAjaxCourseCatalog(data.courses, this.baseUrl, options);
          if (normalized.malformed) reportCalendarFailure();
          if (normalized.courses.length) return normalized.courses.map(({ id, fullname }) => ({ id, fullname }));
        }
      } else if (data && Array.isArray(data.courses) && (options.strict || data.courses.length > 0)) {
        if (options.requireVerifiedCatalog) {
          // Markdown needs only identity and display fields, not enrollment dates.
          // Reject ambiguous IDs while preserving unrelated verified records.
          const entries = new Map();
          const ambiguous = new Set();
          for (const course of data.courses) {
            if (!course || typeof course !== 'object' || Array.isArray(course)
              || !isStablePositiveId(course.id) || typeof course.fullname !== 'string') {
              options.onIncomplete?.();
              continue;
            }
            const id = Number(course.id);
            const hidden = Boolean(course.hidden);
            if (entries.has(id)) {
              ambiguous.add(id);
              options.onIncomplete?.();
              continue;
            }
            entries.set(id, {
              id, fullname: course.fullname,
              shortname: typeof course.shortname === 'string' ? course.shortname : '',
              progress: Number.isFinite(course.progress) ? course.progress : null,
              hasprogress: Boolean(course.hasprogress),
              hidden,
              viewurl: `${this.baseUrl}/course/view.php?id=${id}`,
            });
          }
          return [...entries.values()].filter(course => !ambiguous.has(course.id)
            && (!course.hidden || options.all || options.includeHidden));
        }
        const normalized = normalizeAjaxCourseCatalog(data.courses, this.baseUrl, options);
        let courses = normalized.courses;
        malformedCatalog = normalized.malformed;
        if (malformedCatalog && options.strict) throw new Error('Incomplete course catalog.');

        if (options.search) {
          const q = String(options.search).toLowerCase().trim();
          courses = courses.filter(c =>
            (c.fullname && c.fullname.toLowerCase().includes(q)) ||
            (c.shortname && c.shortname.toLowerCase().includes(q)) ||
            String(c.id).includes(q)
          );
        }

        return courses;
      }
    } catch (error) {
      if (malformedCatalog && options.strict) throw error;
      reportCalendarFailure?.();
      // Fallback to HTML
    }

    // Calendar may recover additional rows from dashboard HTML. An empty result
    // here does not override a valid empty AJAX catalog or erase an observed AJAX failure.
    // Dashboard HTML does not establish visibility, classification, or completeness.
    // Markdown exports need the catalog API so fallback links cannot be mistaken for enrollment.
    if (options.requireVerifiedCatalog) throw new Error('Unable to verify the course catalog.');

    const res = await this.fetchWithAuth(`${this.baseUrl}/my/`);
    if ((options.strict || reportCalendarFailure) && !res.ok) throw new Error('Unable to fetch the course catalog.');
    const html = await res.text();
    if (reportCalendarFailure) assertCalendarListingHtml(html);
    else if (options.strict) assertAuthenticatedHtml(html);
    let courses = [];
    const seen = new Map();
    const ambiguous = new Set();
    const markup = visibleAssignmentMarkup(html);
    if (markup === null) {
      if (options.strict || reportCalendarFailure) throw new Error('Unable to read the course dashboard.');
      return [];
    }
    const courseRoute = new URL(this.baseUrl + '/course/view.php');
    const courseAnchor = /<a(?=\s|>)((?:[^<>"']|"[^"]*"|'[^']*')*)>((?:(?!<a(?=\s|>))[\s\S])*?)<\/a\s*>/gi;
    for (const [, attrs, content] of markup.matchAll(courseAnchor)) {
      const href = decodeHtmlEntities(assignmentAttribute(attrs, 'href'));
      if (!href || assignmentAttribute(attrs, 'class').split(/\s+/).includes('d-none')) continue;
      let parsed;
      try {
        parsed = new URL(href, this.baseUrl + '/my/');
      } catch {
        continue;
      }
      if (parsed.origin !== courseRoute.origin || parsed.pathname !== courseRoute.pathname ||
          parsed.username || parsed.password || parsed.searchParams.getAll('id').length !== 1) continue;
      const idValue = parsed.searchParams.get('id');
      if (!isStablePositiveId(idValue)) continue;
      const id = Number(idValue);
      const rawTitle = decodeHtmlEntities(content.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
      if (!rawTitle || /^view course$/i.test(rawTitle)) continue;
      const previous = seen.get(id);
      if (previous && previous !== rawTitle) {
        ambiguous.add(id);
        continue;
      }
      if (!previous) seen.set(id, rawTitle);
    }
    if (ambiguous.size && options.strict) throw new Error('Conflicting course dashboard entries.');
    if (ambiguous.size) reportCalendarFailure?.();
    for (const [id, fullname] of seen) {
      if (!ambiguous.has(id)) courses.push({ id, fullname, viewurl: `${this.baseUrl}/course/view.php?id=${id}` });
    }

    if (options.search) {
      const q = String(options.search).toLowerCase().trim();
      courses = courses.filter(c =>
        (c.fullname && c.fullname.toLowerCase().includes(q)) ||
        String(c.id).includes(q)
      );
    }

    return courses;
  }

  /**
   * Hide or unhide a course from the student's dashboard / overview view
   */
  async setCourseHidden(courseId, hide = true) {
    if (!courseId) throw new Error('Course ID is required');
    const id = parseInt(courseId, 10);
    if (isNaN(id)) throw new Error(`Invalid course ID: ${courseId}`);
    const prefName = `block_myoverview_hidden_course_${id}`;
    const prefValue = hide ? 1 : 0;
    await this.callAjax('core_user_update_user_preferences', {
      preferences: [{ type: prefName, value: prefValue }],
    });
    return { success: true, courseId: id, hidden: Boolean(hide) };
  }

  /**
   * Get upcoming timeline action events (deadlines, quizzes, submissions).
   * strict rejects failed HTML fallbacks and accepts authoritative empty AJAX results.
   * requireStructured rejects the HTML fallback, which lacks event and course IDs.
   */
  async getTimeline(limit = 20, options = {}) {
    const reportCalendarFailure = options[CALENDAR_READ_FAILURE];
    try {
      const data = await this.callAjax('core_calendar_get_action_events_by_timesort', {
        limitnum: limit,
        timesortfrom: Math.floor(Date.now() / 1000) - 86400,
      });

      if (reportCalendarFailure && !Array.isArray(data?.events)) reportCalendarFailure();
      if (data && Array.isArray(data.events) &&
          (options.strict || options.requireStructured || data.events.length > 0)) {
        if (options.requireStructured) {
          const isId = value => (typeof value === 'number' ||
            (typeof value === 'string' && /^[1-9][0-9]*$/.test(value))) &&
            Number.isSafeInteger(Number(value)) && Number(value) > 0;
          if (data.events.some(event => !isId(event?.id) ||
              (event.course != null && !isId(event.course.id)))) {
            throw new Error('Timeline response has an invalid event or course identity.');
          }
          // A malformed time must not replace a known deadline in a scoped snapshot.
          if (data.events.some(event => event.timestart && isoFromMoodleEpochSeconds(event.timestart) === null)) {
            throw new Error('Timeline response has an invalid start time.');
          }
        }
        const events = reportCalendarFailure
          ? data.events.filter(ev => {
              const malformedCourse = options.courseId && ev?.course != null && !isStablePositiveId(ev.course.id);
              if (isStablePositiveId(ev?.id) && !malformedCourse) return true;
              reportCalendarFailure();
              return false;
            })
          : data.events;
        return events.map(ev => ({
          id: ev.id,
          name: ev.name,
          activityname: ev.activityname,
          coursename: ev.course?.fullname || '',
          courseid: ev.course?.id || null,
          modulename: ev.modulename,
          ...(options.includeAssignmentDueIdentity && ev.modulename === 'assign' &&
            ev.eventtype === 'due' && Number.isSafeInteger(ev.instance) && ev.instance > 0
            ? { assignmentDueModuleId: ev.instance }
            : {}),
          timestart: isoFromMoodleEpochSeconds(ev.timestart),
          formattedtime: ev.formattedtime || null,
          actionurl: ev.action?.url || ev.url || '',
          overdue: ev.overdue ?? false,
        }));
      }
    } catch {
      reportCalendarFailure?.();
      // Fallback
    }

    // Calendar may recover additional rows from HTML, but an empty fallback
    // cannot override a valid structured empty result or erase an observed read failure.
    // The HTML fallback does not identify events or their courses.
    if (options.requireStructured) throw new Error('Structured timeline unavailable.');
    const res = await this.fetchWithAuth(`${this.baseUrl}/calendar/view.php?view=upcoming`);
    if ((options.strict || reportCalendarFailure) && !res.ok) throw new Error('Unable to fetch the timeline.');
    const html = await res.text();
    if (reportCalendarFailure) assertCalendarListingHtml(html);
    else if (options.strict) assertAuthenticatedHtml(html);
    const events = [];
    const eventBlocks = html.split('class="event"');
    for (let i = 1; i < eventBlocks.length; i++) {
      const block = eventBlocks[i];
      const titleMatch = block.match(/data-event-title="([^"]+)"/) || block.match(/<h3><a[^>]*>([^<]+)<\/a>/);
      const dateMatch = block.match(/class="date"[^>]*>([^<]+)<\/span>/);
      const linkMatch = block.match(/href="([^"]+)"/);
      if (titleMatch) {
        events.push({
          name: decodeHtmlEntities(titleMatch[1].trim()),
          formattedtime: dateMatch ? decodeHtmlEntities(dateMatch[1].trim()) : 'Unknown',
          actionurl: linkMatch ? linkMatch[1].replace(/&amp;/g, '&') : '',
        });
      }
    }
    return events;
  }

  /**
   * Parse full contents of a specific course with deep metadata extraction
   */
  async getCourseContents(courseId, options = {}) {
    const url = `${this.baseUrl}/course/view.php?id=${courseId}`;
    const res = await this.fetchWithAuth(url);
    if (!res.ok) {
      throw new Error(`Failed to load course view (HTTP ${res.status})`);
    }
    if (options.requireMatchingCourseView && !matchesRequestedCourseRoute(url, res.url)) {
      throw new Error('Unable to verify the requested course view.');
    }

    const html = await res.text();
    assertAuthenticatedHtml(html);
    if (options.requireMatchingCourseView) {
      const markup = visibleAssignmentMarkup(html);
      if (markup === null || !matchesCourseBodyIdentity(markup, courseId, /^page-course-view(?:-[a-z0-9-]+)?$/i)) {
        throw new Error('Unable to verify the requested course view.');
      }
    }
    const courseTitleMatch = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i) ||
                             html.match(/<title>Course: ([^<]+)<\/title>/i);
    const courseTitle = courseTitleMatch ? decodeHtmlEntities(courseTitleMatch[1].replace(/<[^>]+>/g, '').trim()) : `Course ${courseId}`;

    const sectionSplits = html.split(/<li\s+id="section-(\d+)"/i);
    const sections = [];

    for (let i = 1; i < sectionSplits.length; i += 2) {
      const secNum = parseInt(sectionSplits[i], 10);
      const secChunk = sectionSplits[i + 1];

      // Extract section header/classes and persistent section database ID
      const secTagMatch = secChunk.match(/^\s*class="([^"]*)"/i);
      const secClasses = secTagMatch ? secTagMatch[1] : '';

      const secDbIdMatch = secChunk.match(/aria-labelledby="sectionid-(\d+)-title"/i) ||
                           secChunk.match(/data-sectionid="(\d+)"/i);
      const sectionId = secDbIdMatch ? parseInt(secDbIdMatch[1], 10) : secNum;

      const activityStartMatch = secChunk.match(/<ul\b[^>]*class=["'][^"']*\bsection\b|<li\b[^>]*class=["'][^"']*\bactivity\b/i);
      const secHeaderSlice = activityStartMatch ? secChunk.slice(0, activityStartMatch.index) : secChunk;
      const isSecHidden = secClasses.includes('hidden') ||
                          secClasses.includes('dimmed') ||
                          secHeaderSlice.includes('Hidden from students') ||
                          secHeaderSlice.includes('Not available unless');

      const titleMatch = secChunk.match(/class="sectionname[^"]*"[^>]*>[\s\S]*?<span>([\s\S]*?)<\/span>/i) ||
                         secChunk.match(/class="sectionname[^"]*"[^>]*>([\s\S]*?)<\/h3>/i);
      const sectionName = titleMatch ? decodeHtmlEntities(titleMatch[1].replace(/<[^>]+>/g, '').trim()) : (secNum === 0 ? 'General' : `Topic ${secNum}`);

      const summaryMatch = secChunk.match(/<div\s+class="summary">([\s\S]*?)<\/div>/i);
      const summary = summaryMatch ? decodeHtmlEntities(summaryMatch[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()) : null;

      const actSplits = secChunk.split(/<li\s+class="activity\s+([a-zA-Z0-9_]+)\s+modtype_([a-zA-Z0-9_]+)[^"]*"\s+id="module-(\d+)"/gi);
      const activities = [];

      for (let j = 1; j < actSplits.length; j += 4) {
        const modType = actSplits[j + 1];
        const modId = parseInt(actSplits[j + 2], 10);
        const actBody = actSplits[j + 3];

        // Clean screen reader text (e.g. "<span class='accesshide '> Forum</span>") from instance name
        const instNameMatch = actBody.match(/<span[^>]*class=["'][^"']*instancename[^"']*["'][^>]*>([\s\S]*?)<\/span>\s*<\/a>/i) ||
                              actBody.match(/class=["'][^"']*instancename[^"']*["'][^>]*>([\s\S]*?)<span\s+class=["'][^"']*accesshide/i) ||
                              actBody.match(/class=["'][^"']*instancename[^"']*["'][^>]*>([\s\S]*?)<\/span>/i);
        const linkMatch = actBody.match(/<a\s+[^>]*class=["'][^"']*aalink[^"']*["'][^>]*href=["']([^"']+)["']/i) ||
                          actBody.match(/<a\s+[^>]*href=["']([^"']+)["'][^>]*class=["'][^"']*aalink/i) ||
                          actBody.match(/<a\s+[^>]*href=["']([^"']+)["']/i);

        let name = instNameMatch ? decodeHtmlEntities(instNameMatch[1].replace(/<span\s+class=["'][^"']*accesshide[^"']*["'][^>]*>[\s\S]*?<\/span>/gi, '').replace(/<[^>]+>/g, '').trim()) : null;

        // For labels or items without instancename, parse text from contentwithoutlink
        if (!name && (modType === 'label' || actBody.includes('contentwithoutlink'))) {
          const labelMatch = actBody.match(/<div\s+class="contentwithoutlink[^"]*">([\s\S]*?)<\/div>/i);
          if (labelMatch) {
            const rawLabel = decodeHtmlEntities(labelMatch[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
            if (rawLabel) {
              name = rawLabel.length > 90 ? `${rawLabel.slice(0, 87)}...` : rawLabel;
            }
          }
        }
        if (!name) name = `Module ${modId}`;

        const link = linkMatch ? linkMatch[1].replace(/&amp;/g, '&') : null;

        const isCompleted = actBody.includes('autocompletion-complete') ||
                            actBody.includes('completion-complete') ||
                            actBody.includes('title="Completed"');

        const isActHidden = actBody.includes('class="dimmed') ||
                            actBody.includes('class="hidden') ||
                            actBody.includes('Hidden from students') ||
                            actBody.includes('stealth');

        // Extract availability restrictions if present
        let availability = null;
        const availMatch = actBody.match(/<div\s+class="availabilityinfo[^"]*">([\s\S]*?)<\/div>/i);
        if (availMatch) {
          availability = availMatch[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
        }

        // Extract description/instructions after link
        let description = null;
        const descMatch = actBody.match(/<div\s+class="contentafterlink[^"]*">([\s\S]*?)<\/div>/i);
        if (descMatch) {
          description = descMatch[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
        }

        // Extract resource details (upload date, size, file description) if displayed
        let details = null;
        const detailsMatch = actBody.match(/<span\s+class="resourcedetails[^"]*">([\s\S]*?)<\/span>/i);
        if (detailsMatch) {
          details = detailsMatch[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
        }

        // Detect file type / format (from icons, details text, or file extension in name/link)
        let fileType = null;
        if (actBody.includes('/f/pdf') || (details && /pdf/i.test(details))) fileType = 'pdf';
        else if (actBody.includes('/f/powerpoint') || (details && /powerpoint|presentation/i.test(details))) fileType = 'pptx';
        else if (actBody.includes('/f/document') || (details && /word|document/i.test(details))) fileType = 'docx';
        else if (actBody.includes('/f/spreadsheet') || (details && /excel|spreadsheet/i.test(details))) fileType = 'xlsx';
        else if (actBody.includes('/f/archive') || (details && /zip|archive/i.test(details))) fileType = 'zip';
        else if (actBody.includes('/f/video') || (details && /video/i.test(details))) fileType = 'video';
        else if (actBody.includes('/f/audio') || (details && /audio/i.test(details))) fileType = 'audio';
        else if (/\.(pdf|pptx?|docx?|xlsx?|zip|rar|mp4|py|c|cpp|java|sql)(\?|$)/i.test(name || link || '')) {
          const extMatch = (name || link || '').match(/\.(pdf|pptx?|docx?|xlsx?|zip|rar|mp4|py|c|cpp|java|sql)(\?|$)/i);
          if (extMatch) fileType = extMatch[1].toLowerCase();
        }

        activities.push({
          id: modId,
          type: modType,
          name,
          link,
          completed: isCompleted,
          hidden: isActHidden,
          availability,
          fileType,
          description,
          details,
        });
      }

      sections.push({
        id: sectionId,
        number: secNum,
        name: sectionName,
        hidden: isSecHidden,
        summary,
        isEmpty: activities.length === 0,
        activities,
      });
    }

    return {
      id: courseId,
      title: courseTitle,
      url,
      sections,
    };
  }

  /**
   * Get assignments across a specific course or all enrolled courses.
   * strict rejects the whole collection if any course cannot be fetched.
   */
  async getAssignments(courseId = null, options = {}) {
    const reportCalendarFailure = options[CALENDAR_READ_FAILURE];
    const verifyListing = options.requireRecognizedEmpty || Boolean(reportCalendarFailure);
    if (!courseId) {
      const courses = await this.getCourses({
        ...(options.strict ? { strict: true } : {}),
        ...(reportCalendarFailure ? { [CALENDAR_READ_FAILURE]: reportCalendarFailure } : {}),
      });
      const allAssignments = [];
      for (const course of courses) {
        try {
          const assigns = await this.getAssignments(course.id, options);
          allAssignments.push(...assigns.map(a => ({ ...a, coursename: course.fullname })));
        } catch {
          reportCalendarFailure?.();
          if (options.strict) throw new Error('Unable to fetch all assignments.');
          // Best-effort listing remains available to non-snapshot callers.
        }
      }
      return allAssignments;
    }

    const url = `${this.baseUrl}/mod/assign/index.php?id=${courseId}`;
    const res = await this.fetchWithAuth(url);
    if (!res.ok) {
      reportCalendarFailure?.();
      if (options.strict) throw new Error('Unable to fetch assignments.');
      return [];
    }
    if (verifyListing && !matchesRequestedCourseRoute(url, res.url)) {
      throw new Error('Unable to verify the assignment index route.');
    }

    const html = await res.text();
    if (reportCalendarFailure) assertCalendarListingHtml(html);
    else if (options.strict) assertAuthenticatedHtml(html);
    let listingHtml = verifyListing ? visibleAssignmentMarkup(html) : html;
    if (listingHtml === null || (verifyListing && !matchesCourseBodyIdentity(listingHtml, courseId, /^page-mod-assign-index$/i))) {
      throw new Error('Unable to read the verified assignment index markup.');
    }
    if (options.requireRecognizedEmpty) listingHtml = filterAssignmentTables(listingHtml, options.onIncomplete);
    const assignments = [];
    // HTML permits the closing row tag to be omitted before the next row or
    // the end of the table section. Do not let one row consume its sibling.
    const rowRegex = verifyListing
      ? /<tr(?=\s|>)[^>]*>([\s\S]*?)(?:<\/tr\s*>|(?=<\/?(?:tr|tbody|thead|tfoot|table)(?=\s|>)|$))/gi
      : /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
    let rowMatch;

    while ((rowMatch = rowRegex.exec(listingHtml)) !== null) {
      const row = rowMatch[1];
      const expectedAssignmentColumn = options.requireRecognizedEmpty ? row.match(assignmentDataRow)?.[1] : undefined;
      let linkMatch;
      if (options.requireRecognizedEmpty) {
        if (row.includes(nestedAssignmentTable)) {
          options.onIncomplete?.();
          continue;
        }
        if (expectedAssignmentColumn === undefined) {
          if (assignmentLinkShape.test(row)) options.onIncomplete?.();
          continue;
        }
        const anchors = [...row.matchAll(/<a(?=\s|>)((?:[^<>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/a\s*>/gi)];
        const assignmentPath = /(?:^|\/mod\/assign\/)view\.php(?:[?#]|$)/i;
        const possible = anchors.filter(([, attrs]) =>
          assignmentPath.test(assignmentAttribute(attrs, 'href'))
          || assignmentPath.test(assignmentAttribute(attrs, 'data-href')));
        if (!possible.length) {
          if (/<a(?=\s|>)[^>]*\/mod\/assign\/view\.php[?#]/i.test(row)
            || (expectedAssignmentColumn !== undefined && /<td(?=\s|>)/i.test(row))) {
            options.onIncomplete?.();
          }
          continue;
        }
        const [anchor] = possible;
        const href = assignmentAttribute(anchor[1], 'href');
        const exact = /^(?:(?:https?:\/\/[^/?#]+)?\/mod\/assign\/view\.php\?id=)(\d+)$/.exec(href);
        if (possible.length !== 1 || !exact || !isStablePositiveId(exact[1]) || !this.isSameOriginUrl(href)) {
          options.onIncomplete?.();
          continue;
        }
        linkMatch = [anchor[0], href, exact[1], anchor[2]];
        linkMatch.index = anchor.index;
      } else {
        linkMatch = row.match(/<a\b[^>]*href=["']((?:https?:\/\/[^"']*)?\/mod\/assign\/view\.php\?id=(\d+))["'][^>]*>([\s\S]*?)<\/a>/i);
        if (!linkMatch) continue;
        const href = linkMatch[1].replace(/&amp;/g, '&');
        if (!this.isSameOriginUrl(href) && !/^https?:\/\/elearning\.vsu\.edu\.ph\//i.test(href)) continue;
      }

      if (!isStablePositiveId(linkMatch[2])) {
        reportCalendarFailure?.();
        continue;
      }
      const id = Number(linkMatch[2]);
      const name = decodeHtmlEntities(linkMatch[3].replace(/<[^>]+>/g, '').trim());

      const cols = [];
      let assignmentColumn = -1;
      let ambiguousCell = false;
      let cellCursor = 0;
      let unexpectedMarkup = false;
      const rowGap = value => value.replace(assignmentDataRow, '').replace(/<!>|\s/g, '');
      const colRegex = options.requireRecognizedEmpty
        ? /<td(?=\s|>)((?:[^<>"']|"[^"]*"|'[^']*')*)>((?:(?!<\/?(?:td|th|tr|table)(?=\s|>))[\s\S])*)<\/td\s*>/gi
        : /<td[^>]*>([\s\S]*?)<\/td>/gi;
      let colMatch;
      while ((colMatch = colRegex.exec(row)) !== null) {
        if (linkMatch.index >= colMatch.index && linkMatch.index < colRegex.lastIndex) {
          assignmentColumn = cols.length;
        }
        const html = options.requireRecognizedEmpty ? colMatch[2] : colMatch[1];
        const plain = verifyListing ? html.replace(/<br(?=\s|\/|>)[^>]*>/gi, ' ') : html;
        const decoded = decodeHtmlEntities(plain.replace(/<[^>]+>/g, '').trim());
        const value = options.requireRecognizedEmpty ? decoded.trim() : decoded;
        if (options.requireRecognizedEmpty) {
          unexpectedMarkup ||= rowGap(row.slice(cellCursor, colMatch.index)) !== '';
          cellCursor = colRegex.lastIndex;
          const [, attrs] = colMatch;
          ambiguousCell ||= Boolean(assignmentAttribute(attrs, 'headers'))
            || decodeHtmlEntities(assignmentAttribute(attrs, 'role')).trim().toLowerCase() === 'columnheader'
            || ['colspan', 'rowspan'].some(key => {
            const span = assignmentAttribute(attrs, key);
            return span !== '' && span !== '1';
          });
          const withheld = !value && html.includes(hiddenAssignmentContent);
          const unreadable = !value
            && (hasNontextAssignmentLabel(attrs) || html.includes(unreadableAssignmentContent)
              || /<(?:img|time|input|select|textarea|button|svg|object|embed|canvas|video|audio|math)(?=\s|\/|>)/i.test(html)
              || [...html.matchAll(new RegExp(assignmentTagPattern.source, 'gi'))].some(([, closing, , tagAttrs]) =>
                !closing && hasNontextAssignmentLabel(tagAttrs)));
          if (unreadable) options.onIncomplete?.();
          cols.push(withheld || unreadable ? 'Unavailable' : value);
        } else {
          cols.push(value);
        }
      }

      if (options.requireRecognizedEmpty && (assignmentColumn < 0 || assignmentColumn > 1
        || (expectedAssignmentColumn !== undefined && assignmentColumn !== Number(expectedAssignmentColumn))
        || cols.length - assignmentColumn !== 4 || ambiguousCell || unexpectedMarkup || rowGap(row.slice(cellCursor)) !== '')) {
        options.onIncomplete?.();
        continue;
      }

      // The section column is optional. The listing command can use the link as
      // its anchor without changing how saved sync and watch snapshots compare.
      const column = options.alignListingColumns && assignmentColumn >= 0
        ? assignmentColumn : 1;
      if (reportCalendarFailure && (assignmentColumn < 0 || !cols[column + 1]?.trim())) {
        reportCalendarFailure();
        continue;
      }

      assignments.push({
        id,
        courseid: parseInt(courseId, 10),
        topic: column > 0 ? cols[0] || '' : '',
        name: name || cols[column] || `Assignment ${id}`,
        link: `${this.baseUrl}/mod/assign/view.php?id=${id}`,
        duedate: cols[column + 1] || 'No due date',
        submissionStatus: cols[column + 2] || 'Unknown',
        grade: cols[column + 3] || 'No grade',
      });
    }

    if (options.requireRecognizedEmpty && assignments.length) {
      const unique = new Map();
      const conflicting = new Set();
      for (const assignment of assignments) {
        const previous = unique.get(assignment.id);
        if (previous && JSON.stringify(previous) !== JSON.stringify(assignment)) conflicting.add(assignment.id);
        if (!previous) unique.set(assignment.id, assignment);
      }
      if (conflicting.size) options.onIncomplete?.();
      for (const id of conflicting) options.onAmbiguousAssignment?.(id);
      return [...unique.values()].filter(assignment => !conflicting.has(assignment.id));
    }
    if (verifyListing && assignments.length === 0
      && !matchesEmptyAssignmentIndex(listingHtml)) {
      throw new Error('Unable to verify an empty assignment index.');
    }
    return assignments;
  }

  /**
   * Get detailed view of an assignment including rubric, grade, feedback, and files
   */
  async getAssignmentDetails(assignId) {
    const url = `${this.baseUrl}/mod/assign/view.php?id=${assignId}`;
    const res = await this.fetchWithAuth(url);
    if (!res.ok) {
      throw new Error(`Failed to load assignment ${assignId} (HTTP ${res.status})`);
    }

    const html = await res.text();
    assertAuthenticatedHtml(html);
    const titleMatch = html.match(/<h2[^>]*>([\s\S]*?)<\/h2>/i);
    const title = titleMatch ? decodeHtmlEntities(titleMatch[1].replace(/<[^>]+>/g, '').trim()) : `Assignment ${assignId}`;

    let description = '';
    const introIdx = html.indexOf('id="intro"');
    if (introIdx !== -1) {
      const afterIntro = html.slice(introIdx);
      const contentStart = afterIntro.indexOf('>');
      const nextSectionMatch = afterIntro.match(/<(?:div class="submissionstatustable"|div class="submission"|div class="box"|section|form|div id="page-footer")/i);
      const introSnippet = nextSectionMatch ? afterIntro.slice(contentStart + 1, nextSectionMatch.index) : afterIntro.slice(contentStart + 1, 3000);
      description = introSnippet.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    } else {
      const descMatch = html.match(/id="intro"[^>]*>([\s\S]*?)<\/div>/i);
      description = descMatch ? descMatch[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : '';
    }

    const tableData = {};
    const rowRegex = /<tr[^>]*>[\s\S]*?<th[^>]*>([\s\S]*?)<\/th>[\s\S]*?<td[^>]*>([\s\S]*?)<\/td>[\s\S]*?<\/tr>/gi;
    let m;
    while ((m = rowRegex.exec(html)) !== null) {
      const key = m[1].replace(/<[^>]+>/g, '').trim();
      const val = m[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      if (key) tableData[key] = val;
    }

    // Clean comments boilerplate
    let cleanComments = null;
    const rawComments = tableData['Submission comments'] || '';
    if (rawComments) {
      const countMatch = rawComments.match(/Comments\s*\(([0-9]+)\)/i);
      const commentCount = countMatch ? parseInt(countMatch[1], 10) : 0;
      if (commentCount > 0) {
        let stripped = rawComments
          .replace(/___[a-zA-Z0-9_]+___/gi, '')
          .replace(/Show comments/gi, '')
          .replace(/Save comment\s*\|\s*Cancel/gi, '')
          .replace(/Comments\s*\(\d+\)/gi, '')
          .replace(/[\r\n\t]+/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        stripped = stripped.replace(/^[-–—\s]+/, '').replace(/[-–—\s]+$/, '').trim();
        cleanComments = stripped.length > 0 ? `${commentCount} comment(s): ${stripped}` : `${commentCount} comment(s)`;
      }
    }

    // Extract student online text submission if present
    let onlineText = null;
    const onlineTextMatch = html.match(/<th[^>]*>Online text<\/th>[\s\S]*?<td[^>]*>([\s\S]*?)<\/td>/i);
    if (onlineTextMatch) {
      const cellHtml = onlineTextMatch[1];
      const contentMatch = cellHtml.match(/<div class="no-overflow">([\s\S]*?)<\/div>/i);
      const rawText = contentMatch ? contentMatch[1] : cellHtml;
      onlineText = rawText
        .replace(/<script[\s\S]*?<\/script>/gi, '')
        .replace(/<style[\s\S]*?<\/style>/gi, '')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/p>/gi, '\n\n')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/\n\s+\n/g, '\n\n')
        .replace(/\r?\n/g, '\n')
        .replace(/[ \t]+/g, ' ')
        .trim();
      if (!onlineText) onlineText = tableData['Online text'] || null;
    }

    // Extract teacher feedback comments if present
    let feedbackComments = null;
    const feedbackCommentMatch = html.match(/<th[^>]*>Feedback comments<\/th>[\s\S]*?<td[^>]*>([\s\S]*?)<\/td>/i);
    if (feedbackCommentMatch) {
      const cellHtml = feedbackCommentMatch[1];
      const contentMatch = cellHtml.match(/<div class="no-overflow">([\s\S]*?)<\/div>/i);
      const rawText = contentMatch ? contentMatch[1] : cellHtml;
      feedbackComments = rawText
        .replace(/<script[\s\S]*?<\/script>/gi, '')
        .replace(/<style[\s\S]*?<\/style>/gi, '')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/p>/gi, '\n\n')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/\n\s+\n/g, '\n\n')
        .replace(/\r?\n/g, '\n')
        .replace(/[ \t]+/g, ' ')
        .trim();
      if (!feedbackComments) feedbackComments = tableData['Feedback comments'] || null;
    }

    // Extract instructor file attachments from full main content area without cutting off at inner nested divs
    const attachments = [];
    const seenUrls = new Set();
    let contentToSearch = html;
    const mainStart = html.indexOf('id="region-main"') !== -1
      ? html.indexOf('id="region-main"')
      : (html.indexOf('role="main"') !== -1 ? html.indexOf('role="main"') : html.indexOf('id="maincontent"'));
    const footerStart = html.indexOf('id="page-footer"') !== -1
      ? html.indexOf('id="page-footer"')
      : (html.indexOf('<footer') !== -1 ? html.indexOf('<footer') : -1);

    if (mainStart !== -1) {
      contentToSearch = footerStart !== -1 && footerStart > mainStart
        ? html.slice(mainStart, footerStart)
        : html.slice(mainStart);
    }

    const linkRegex = /<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
    let lMatch;
    while ((lMatch = linkRegex.exec(contentToSearch)) !== null) {
      let url = lMatch[1].replace(/&amp;/g, '&');
      if (url.startsWith('/')) url = `${this.baseUrl}${url}`;
      const text = lMatch[2].replace(/<[^>]+>/g, '').trim();

      // Skip navigation, user profile, theme chrome links, and submission/feedback components
      if (
        url.includes('/theme/') ||
        url.includes('/pix/') ||
        url.includes('/user/') ||
        url.includes('/mod/assign/view.php') ||
        url.includes('/course/view.php') ||
        url.includes('assignsubmission_file') ||
        url.includes('assignsubmission_onlinetext') ||
        url.includes('assignfeedback_file') ||
        url.includes('assignfeedback_comments')
      ) {
        continue;
      }

      const isPluginFile = url.includes('pluginfile.php') && (url.includes('mod_assign') || url.includes('intro') || url.includes('attachment'));
      const isDocUrl = /\.(pdf|pptx?|docx?|xlsx?|zip|rar|tar|gz|7z|png|jpe?g|mp4|webm|mp3|txt|md)(?:\?|$)/i.test(url);
      const isDocText = /\.(pdf|pptx?|docx?|xlsx?|zip|rar|tar|gz|7z|png|jpe?g|mp4|webm|mp3|txt|md)$/i.test(text);

      if (isPluginFile || isDocUrl || isDocText) {
        if (!seenUrls.has(url)) {
          seenUrls.add(url);
          let name = text;
          if (!name || name.startsWith('http')) {
            try {
              name = path.basename(new URL(url).pathname);
            } catch {
              name = `attachment_${attachments.length + 1}`;
            }
          }
          attachments.push({
            name,
            url,
          });
        }
      }
    }

    // Extract submitted files with download URLs and timestamps
    const submittedFiles = [];
    const fileSubRow = html.match(/<th[^>]*>File submissions<\/th>[\s\S]*?<td[^>]*>([\s\S]*?)<\/td>/i);
    if (fileSubRow) {
      const cellHtml = fileSubRow[1];
      const aRegex = /<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
      let aMatch;
      while ((aMatch = aRegex.exec(cellHtml)) !== null) {
        let href = aMatch[1].replace(/&amp;/g, '&');
        if (href.startsWith('/')) href = `${this.baseUrl}${href}`;
        if (!href.includes('forcedownload=1')) {
          href += (href.includes('?') ? '&' : '?') + 'forcedownload=1';
        }
        const fname = aMatch[2].replace(/<[^>]+>/g, '').trim();
        const timeMatch = cellHtml.slice(aMatch.index, aMatch.index + 350).match(/class="fileuploadsubmissiontime"[^>]*>([^<]+)<\/div>/i);
        const uploadTime = timeMatch ? timeMatch[1].trim() : null;
        submittedFiles.push({
          name: fname || path.basename(new URL(href).pathname),
          url: href,
          uploadedAt: uploadTime,
        });
      }
    }

    // Extract feedback files
    const feedbackFiles = [];
    const feedbackRow = html.match(/<th[^>]*>Feedback files<\/th>[\s\S]*?<td[^>]*>([\s\S]*?)<\/td>/i);
    if (feedbackRow) {
      const cellHtml = feedbackRow[1];
      const aRegex = /<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
      let aMatch;
      while ((aMatch = aRegex.exec(cellHtml)) !== null) {
        let href = aMatch[1].replace(/&amp;/g, '&');
        if (href.startsWith('/')) href = `${this.baseUrl}${href}`;
        if (!href.includes('forcedownload=1')) {
          href += (href.includes('?') ? '&' : '?') + 'forcedownload=1';
        }
        const fname = aMatch[2].replace(/<[^>]+>/g, '').trim();
        feedbackFiles.push({
          name: fname || path.basename(new URL(href).pathname),
          url: href,
        });
      }
    }

    // Extract structured rubric criteria if present
    let rubric = null;
    const rubricBoxMatch = html.match(/class="(?:gradingform_rubric|gradingform_guide)[^"]*"[^>]*>([\s\S]*?)<\/div>\s*<\/div>/i);
    if (rubricBoxMatch) {
      const rubricHtml = rubricBoxMatch[0];
      const criteria = [];
      const critRegex = /<tr class="criterion[^"]*"[^>]*>([\s\S]*?)<\/tr>/gi;
      let crMatch;
      while ((crMatch = critRegex.exec(rubricHtml)) !== null) {
        const crHtml = crMatch[1];
        const descMatch = crHtml.match(/class="description"[^>]*>([\s\S]*?)<\/td>/i);
        const desc = descMatch ? descMatch[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : '';
        const levels = [];
        const levRegex = /<td class="level[^"]*"[^>]*>([\s\S]*?)<\/td>/gi;
        let levMatch;
        while ((levMatch = levRegex.exec(crHtml)) !== null) {
          const lHtml = levMatch[1];
          const isChecked = levMatch[0].includes('checked') || levMatch[0].includes('currentchecked');
          const scoreMatch = lHtml.match(/class="score"[^>]*>([\s\S]*?)<\/span>/i);
          const defMatch = lHtml.match(/class="definition"[^>]*>([\s\S]*?)<\/div>/i);
          levels.push({
            score: scoreMatch ? scoreMatch[1].replace(/<[^>]+>/g, '').trim() : '',
            definition: defMatch ? defMatch[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : '',
            checked: isChecked,
          });
        }
        const remarkMatch = crHtml.match(/class="remark"[^>]*>([\s\S]*?)<\/td>/i);
        criteria.push({
          description: desc,
          levels,
          remark: remarkMatch ? remarkMatch[1].replace(/<[^>]+>/g, ' ').trim() : null,
        });
      }
      if (criteria.length > 0) {
        rubric = { criteria };
      }
    }

    // Extract course name from breadcrumb or title
    const courseMatch = html.match(/<li class="breadcrumb-item"[^>]*>[\s\S]*?<a[^>]*course\/view\.php\?id=\d+[^>]*>([\s\S]*?)<\/a>/i) ||
                        html.match(/<a[^>]*href="[^"]*course\/view\.php\?id=\d+"[^>]*>([\s\S]*?)<\/a>/i);
    const courseName = courseMatch ? courseMatch[1].replace(/<[^>]+>/g, '').trim() : null;

    // Separate rubric/guideline attachments from generic attachments
    const rubricAttachments = attachments.filter(att => {
      const text = `${att.name} ${att.url}`.toLowerCase();
      return text.includes('rubric') || text.includes('criteri') || text.includes('guideline') || text.includes('scoring') || text.includes('grading');
    });

    // Extract dates from Moodle 4+ activity-dates block or tableData
    const dueMatch = html.match(/data-region="activity-dates"[\s\S]*?<strong>\s*Due:\s*<\/strong>\s*([^<\n]+)/i) ||
                     html.match(/<strong>\s*Due:\s*<\/strong>\s*([^<\n]+)/i);
    const openedMatch = html.match(/data-region="activity-dates"[\s\S]*?<strong>\s*Opened:\s*<\/strong>\s*([^<\n]+)/i) ||
                       html.match(/<strong>\s*Opened:\s*<\/strong>\s*([^<\n]+)/i);

    const rawDueDate = (dueMatch ? dueMatch[1].trim() : null) || tableData['Due date'] || null;
    const openedDate = (openedMatch ? openedMatch[1].trim() : null) || tableData['Opened'] || null;
    const dueDate = rawDueDate || 'None';

    const subStatus = tableData['Submission status'] || 'Not submitted';
    const gradStatus = tableData['Grading status'] || 'Not graded';
    const timeRem = tableData['Time remaining'] || 'Unknown';
    const isSubmitted = (
      (/submitted/i.test(subStatus) && !/not submitted/i.test(subStatus)) ||
      (/graded/i.test(gradStatus) && !/not graded/i.test(gradStatus)) ||
      submittedFiles.length > 0 ||
      Boolean(onlineText && onlineText.length > 0)
    ) && !/no attempt/i.test(subStatus) && !/no submission/i.test(subStatus) && !/not submitted/i.test(subStatus);

    let isOverdue = /overdue/i.test(timeRem) || /overdue/i.test(subStatus);
    if (!isOverdue && !isSubmitted && dueDate && dueDate !== 'None') {
      const parsedDue = new Date(dueDate);
      if (!isNaN(parsedDue.getTime()) && parsedDue.getTime() < Date.now()) {
        isOverdue = true;
      }
    }

    return {
      id: assignId,
      title,
      course: courseName,
      url,
      description,
      status: subStatus,
      isSubmitted,
      gradingStatus: gradStatus,
      isGraded: /graded|released/i.test(gradStatus) && !/not graded/i.test(gradStatus),
      dueDate,
      openedDate,
      timeRemaining: timeRem,
      isOverdue,
      lastModified: tableData['Last modified'] || null,
      grade: tableData['Grade'] ? tableData['Grade'].replace(/&nbsp;/g, ' ') : null,
      gradedOn: tableData['Graded on'] || null,
      gradedBy: tableData['Graded by'] || null,
      group: tableData['Group'] || null,
      onlineText,
      fileSubmissions: tableData['File submissions'] || null,
      submittedFiles,
      feedbackFiles,
      feedbackComments,
      rubric,
      rubricAttachments,
      submissionComments: cleanComments,
      attachments,
    };
  }

  /**
   * Direct inspection of assignment submission status
   */
  async getSubmissionStatus(assignId) {
    return this.getAssignmentDetails(assignId);
  }

  /**
   * Get submission statuses across all assignments in a course (with concurrency pool)
   */
  async getCourseSubmissions(courseId, options = {}) {
    const assignments = await this.getAssignments(courseId);
    const concurrency = Math.max(1, Math.min(8, parseInt(options.concurrency, 10) || 4));
    const results = [];

    const settled = await asyncPool(concurrency, assignments, async (assign) => {
      try {
        const details = await this.getSubmissionStatus(assign.id);
        return {
          id: assign.id,
          name: assign.name,
          course: details.course || assign.coursename,
          status: details.status,
          isSubmitted: details.isSubmitted,
          gradingStatus: details.gradingStatus,
          isGraded: details.isGraded,
          grade: details.grade,
          dueDate: details.dueDate,
          openedDate: details.openedDate,
          timeRemaining: details.timeRemaining,
          isOverdue: details.isOverdue,
          submittedFileCount: details.submittedFiles.length,
          hasOnlineText: Boolean(details.onlineText),
          onlineText: details.onlineText,
          feedbackComments: details.feedbackComments,
          rubricCount: details.rubricAttachments.length + (details.rubric ? 1 : 0),
          url: details.url,
        };
      } catch (err) {
        return {
          id: assign.id,
          name: assign.name,
          error: err instanceof Error && typeof err.message === 'string' ? err.message : 'Submission status inspection failed',
        };
      }
    }, {
      onStart: options.onStart,
      onProgress: options.onProgress,
    });

    for (const s of settled) {
      if (s.status === 'fulfilled') {
        results.push(s.value);
      }
    }

    return {
      courseId,
      total: results.length,
      unavailable: results.filter(r => Object.hasOwn(r, 'error')).length,
      submitted: results.filter(r => r.isSubmitted).length,
      graded: results.filter(r => r.isGraded).length,
      overdue: results.filter(r => r.isOverdue).length,
      submissions: results,
    };
  }

  /**
   * Download attached rubric files, guidelines, and rubric markdown for an assignment
   */
  async downloadAssignmentRubrics(assignId, destDir = null, options = {}) {
    const details = await this.getAssignmentDetails(assignId);
    const sanitizedTitle = sanitizePathSegment(details.title, `Assignment_${assignId}`);
    const resolvedDest = destDir
      ? expandHome(destDir)
      : resolveContainedPath(path.join(os.homedir(), 'Downloads', 'VSUEE', 'Rubrics'), sanitizedTitle);

    await fs.mkdir(resolvedDest, { recursive: true });

    let filesToDownload = details.rubricAttachments && details.rubricAttachments.length > 0
      ? details.rubricAttachments
      : (details.attachments || []);

    const concurrency = Math.max(1, Math.min(16, parseInt(options.concurrency, 10) || 4));
    const downloadedFiles = [];

    if (filesToDownload.length > 0) {
      const settled = await asyncPool(concurrency, filesToDownload, async (att, idx) => {
        const res = await this.downloadResource(att.url, resolvedDest, {
          ...options,
          isDir: true,
          defaultName: sanitizePathSegment(att.name, `rubric_${idx + 1}`),
        });
        return { name: att.name, ...res };
      }, {
        onStart: options.onStart,
        onProgress: options.onProgress,
      });

      for (const item of settled) {
        if (item.status === 'fulfilled') {
          downloadedFiles.push(item.value);
        } else {
          downloadedFiles.push({ error: item.reason?.message || String(item.reason) });
        }
      }
    }

    let rubricMarkdownPath = null;
    if (details.rubric && details.rubric.criteria && details.rubric.criteria.length > 0) {
      rubricMarkdownPath = resolveContainedPath(resolvedDest, 'rubric_criteria.md');
      let md = `# Rubric: ${details.title}\n\n`;
      md += `- **URL**: ${details.url}\n`;
      md += `- **Due Date**: ${details.dueDate}\n`;
      md += `- **Status**: ${details.status}\n`;
      if (details.grade) md += `- **Grade**: ${details.grade}\n`;
      if (details.feedbackComments) md += `- **Teacher Feedback Comments**: ${details.feedbackComments}\n`;
      md += `\n## Criteria\n\n`;
      for (const crit of details.rubric.criteria) {
        md += `### ${crit.description}\n\n`;
        if (crit.remark) md += `**Feedback**: ${crit.remark}\n\n`;
        md += `| Level | Score | Definition | Selected |\n`;
        md += `| :--- | :--- | :--- | :---: |\n`;
        for (let idx = 0; idx < crit.levels.length; idx++) {
          const l = crit.levels[idx];
          const sel = l.checked ? '✔ [SELECTED]' : '';
          md += `| Level ${idx + 1} | ${l.score} | ${l.definition.replace(/\|/g, '\\|')} | ${sel} |\n`;
        }
        md += `\n`;
      }
      await fs.writeFile(rubricMarkdownPath, md, 'utf8');
    }

    return {
      assignmentId: details.id,
      title: details.title,
      destination: resolvedDest,
      downloadedFiles,
      rubricMarkdownPath,
      count: downloadedFiles.filter(f => !f.error && !f.skipped).length + (rubricMarkdownPath ? 1 : 0),
    };
  }

  /**
   * Download student's submitted files for an assignment
   */
  async downloadSubmissionFiles(assignId, destDir = null, options = {}) {
    const details = await this.getAssignmentDetails(assignId);
    const sanitizedTitle = sanitizePathSegment(details.title, `Assignment_${assignId}`);
    const resolvedDest = destDir
      ? expandHome(destDir)
      : resolveContainedPath(path.join(os.homedir(), 'Downloads', 'VSUEE', 'Submissions'), sanitizedTitle);

    await fs.mkdir(resolvedDest, { recursive: true });

    if (!details.submittedFiles || details.submittedFiles.length === 0) {
      return {
        assignmentId: details.id,
        title: details.title,
        destination: resolvedDest,
        count: 0,
        files: [],
        message: 'No submitted files found for this assignment.',
      };
    }

    const concurrency = Math.max(1, Math.min(16, parseInt(options.concurrency, 10) || 4));
    const downloadedFiles = [];

    const settled = await asyncPool(concurrency, details.submittedFiles, async (file) => {
      const res = await this.downloadResource(file.url, resolvedDest, options);
      return { name: file.name, uploadedAt: file.uploadedAt, ...res };
    }, {
      onStart: options.onStart,
      onProgress: options.onProgress,
    });

    for (const item of settled) {
      if (item.status === 'fulfilled') {
        downloadedFiles.push(item.value);
      } else {
        downloadedFiles.push({ error: item.reason?.message || String(item.reason) });
      }
    }

    return {
      assignmentId: details.id,
      title: details.title,
      destination: resolvedDest,
      count: downloadedFiles.filter(f => !f.error && !f.skipped).length,
      files: downloadedFiles,
    };
  }

  /**
   * Submit an assignment (file and/or online text) to Moodle.
   *
   * @param {number|string} assignId - Moodle assignment module ID
   * @param {Object} options
   * @param {string} [options.filePath] - Absolute or relative path to file to upload
   * @param {string} [options.onlineText] - Text content for online text submissions
   * @param {boolean} [options.final=false] - Whether to finalize submission for grading
   * @param {Function} [options.onProgress] - Optional progress callback
   * @returns {Promise<Object>} Result details including verified assignment status, file name, sha256, etc.
   */
  async submitAssignment(assignId, options = {}) {
    if (!assignId) {
      throw new Error('Assignment ID is required');
    }

    const { filePath, onlineText, final: isFinal = false } = options;
    if (!filePath && !onlineText) {
      throw new Error('Must provide either a file (--file <path>) or online text (--text <string>) to submit');
    }

    let fileInfo = null;
    let resolvedFilePath = null;
    if (filePath) {
      resolvedFilePath = path.resolve(expandHome(filePath));
      if (!fsSync.existsSync(resolvedFilePath)) {
        throw new Error(`File not found: ${resolvedFilePath}`);
      }
      const stats = fsSync.statSync(resolvedFilePath);
      if (stats.isDirectory()) {
        throw new Error(`Target file path is a directory: ${resolvedFilePath}`);
      }
      if (stats.size === 0) {
        throw new Error(`Target file is empty (0 bytes): ${resolvedFilePath}`);
      }

      const fileBuffer = fsSync.readFileSync(resolvedFilePath);
      const sha256 = crypto.createHash('sha256').update(fileBuffer).digest('hex');
      fileInfo = {
        name: path.basename(resolvedFilePath),
        path: resolvedFilePath,
        size: stats.size,
        sha256,
        buffer: fileBuffer,
      };
    }

    // Step 1: Fetch edit submission form
    const editUrl = `${this.baseUrl}/mod/assign/view.php?id=${assignId}&action=editsubmission`;
    const editRes = await this.fetchWithAuth(editUrl);
    if (!editRes.ok) {
      throw new Error(`Failed to load submission form for assignment ${assignId} (HTTP ${editRes.status})`);
    }

    const html = await editRes.text();

    // Check if form is present
    const formMatch = html.match(/<form[^>]+action=["']([^"']*view\.php[^"']*)["'][^>]*>([\s\S]*?)<\/form>/i);
    if (!formMatch) {
      if (html.includes('Submissions are not accepted') || html.includes('not accepting submissions') || html.includes('cut-off date')) {
        throw new Error(`Assignment ${assignId} is closed or not accepting submissions.`);
      }
      throw new Error(`Could not find submission form for assignment ${assignId}. Submissions may be locked or disabled.`);
    }

    const formHtml = formMatch[2];
    let formAction;
    try {
      formAction = new URL(formMatch[1], editUrl).toString();
    } catch {
      throw new Error(`Invalid submission form action URL: ${formMatch[1]}`);
    }
    if (!this.isSameOriginUrl(formAction)) {
      throw new Error(`Refusing to submit assignment form to cross-origin URL: ${formAction}`);
    }

    // Extract sesskey
    const sesskey = this.extractSesskey(html) || this.sesskey;
    if (!sesskey) {
      throw new Error('Could not determine session key (sesskey) for submission');
    }

    // Extract hidden fields
    const inputs = {};
    const inputRegex = /<input[^>]+name=["']([^"']+)["'][^>]*value=["']([^"']*)["']/gi;
    let inMatch;
    while ((inMatch = inputRegex.exec(formHtml)) !== null) {
      inputs[inMatch[1]] = inMatch[2];
    }

    // Check for filemanager configuration
    let draftItemId = null;
    let repoId = 4;
    let clientId = null;
    let maxbytes = null;
    let acceptedTypes = null;
    let author = this.userName || 'Student';
    let defaultLicense = 'allrightsreserved';
    let contextId = 0;
    let areaMaxBytes = -1;

    const fmMatch = html.match(/M\.form_filemanager\.init\(Y,\s*(\{[\s\S]*?\})\);/);
    if (fmMatch) {
      try {
        const fmOpts = JSON.parse(fmMatch[1]);
        draftItemId = fmOpts.itemid || null;
        clientId = fmOpts.client_id || null;
        maxbytes = fmOpts.maxbytes ? parseInt(fmOpts.maxbytes, 10) : null;
        acceptedTypes = fmOpts.accepted_types || null;
        if (fmOpts.author) author = fmOpts.author;
        if (fmOpts.defaultlicense) defaultLicense = fmOpts.defaultlicense;
        if (fmOpts.context?.id) contextId = fmOpts.context.id;
        if (fmOpts.areamaxbytes) areaMaxBytes = fmOpts.areamaxbytes;

        const repos = fmOpts.filepicker?.repositories || fmOpts.repositories || {};
        for (const [rid, rdata] of Object.entries(repos)) {
          if (rdata.type === 'upload') {
            repoId = parseInt(rid, 10);
            break;
          }
        }
      } catch {
        const fallbackItem = html.match(/"itemid":\s*(\d+)/);
        if (fallbackItem) draftItemId = parseInt(fallbackItem[1], 10);
      }
    }

    // Step 2: Validate file against constraints
    if (fileInfo) {
      if (maxbytes && maxbytes > 0 && fileInfo.size > maxbytes) {
        const maxMb = (maxbytes / (1024 * 1024)).toFixed(1);
        const fileMb = (fileInfo.size / (1024 * 1024)).toFixed(1);
        throw new Error(`File size (${fileMb} MB) exceeds maximum allowed size (${maxMb} MB) for this assignment`);
      }

      if (acceptedTypes && Array.isArray(acceptedTypes) && acceptedTypes.length > 0 && !acceptedTypes.includes('*')) {
        const ext = path.extname(fileInfo.name).toLowerCase();
        const isAccepted = acceptedTypes.some(t => {
          const cleanT = t.toLowerCase().trim();
          if (cleanT.startsWith('.')) return cleanT === ext;
          if (cleanT === 'document') return ['.pdf', '.doc', '.docx', '.txt', '.odt', '.rtf'].includes(ext);
          if (cleanT === 'archive') return ['.zip', '.rar', '.7z', '.tar', '.gz'].includes(ext);
          if (cleanT === 'image') return ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg'].includes(ext);
          return false;
        });
        if (!isAccepted) {
          throw new Error(`File extension "${ext}" is not accepted for this assignment. Accepted types: ${acceptedTypes.join(', ')}`);
        }
      }

      if (!draftItemId) {
        throw new Error('This assignment does not accept file submissions or file area is not available');
      }

      // Step 3: Upload file to draft file area via Moodle repository AJAX
      if (typeof options.onProgress === 'function') {
        options.onProgress({ step: 'uploading', filename: fileInfo.name, size: fileInfo.size });
      }

      const uploadUrl = `${this.baseUrl}/repository/repository_ajax.php?action=upload`;
      const formData = new FormData();
      formData.append('repo_id', String(repoId));
      formData.append('itemid', String(draftItemId));
      formData.append('p', '');
      formData.append('page', '');
      formData.append('env', 'filemanager');
      formData.append('sesskey', sesskey);
      formData.append('client_id', clientId || String(draftItemId));
      formData.append('maxbytes', String(maxbytes || -1));
      formData.append('areamaxbytes', String(areaMaxBytes || -1));
      formData.append('ctx_id', String(contextId || 0));
      formData.append('saveas_filename', fileInfo.name);
      formData.append('saveas_author', author);
      formData.append('saveas_license', defaultLicense);

      const mimeType = getMimeType(fileInfo.name);
      const blob = new Blob([fileInfo.buffer], { type: mimeType });
      formData.append('repo_upload_file', blob, fileInfo.name);

      const uploadRes = await this.fetchWithAuth(uploadUrl, {
        method: 'POST',
        body: formData,
      });

      if (!uploadRes.ok) {
        throw new Error(`Failed to upload file to Moodle repository (HTTP ${uploadRes.status})`);
      }

      const uploadJson = await uploadRes.json();
      if (uploadJson.error) {
        throw new Error(`Moodle file upload rejected: ${uploadJson.error}`);
      }
    }

    // Step 4: Submit the submission form (savesubmission)
    if (typeof options.onProgress === 'function') {
      options.onProgress({ step: 'saving' });
    }

    const saveFormData = new FormData();
    saveFormData.append('id', String(assignId));
    saveFormData.append('action', 'savesubmission');
    saveFormData.append('sesskey', sesskey);
    saveFormData.append('_qf__mod_assign_submission_form', inputs['_qf__mod_assign_submission_form'] || '1');
    if (inputs['lastmodified']) saveFormData.append('lastmodified', inputs['lastmodified']);
    if (inputs['userid']) saveFormData.append('userid', inputs['userid']);
    if (draftItemId) saveFormData.append('files_filemanager', String(draftItemId));

    if (onlineText) {
      const otItemMatch = formHtml.match(/name=["']onlinetext_editor\[itemid\]["'][^>]*value=["'](\d+)["']/i);
      const otItemId = otItemMatch ? otItemMatch[1] : '';
      const escapedOnlineText = String(onlineText)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/\n/g, '<br />');
      saveFormData.append('onlinetext_editor[text]', `<p>${escapedOnlineText}</p>`);
      saveFormData.append('onlinetext_editor[format]', '1');
      if (otItemId) saveFormData.append('onlinetext_editor[itemid]', otItemId);
    }

    saveFormData.append('submitbutton', 'Save changes');

    const saveRes = await this.fetchWithAuth(formAction, {
      method: 'POST',
      body: saveFormData,
    });

    if (!saveRes.ok) {
      throw new Error(`Failed to save submission (HTTP ${saveRes.status})`);
    }
    const saveHtml = typeof saveRes.text === 'function' ? await saveRes.text() : '';
    assertAuthenticatedHtml(saveHtml);
    const saveErr = extractMoodleHtmlError(saveHtml);
    if (saveErr) {
      throw new Error(`Moodle rejected submission: ${saveErr}`);
    }

    // Step 5: Finalize submission for grading if requested
    let finalized = false;
    let finalizationError = null;
    if (isFinal) {
      if (typeof options.onProgress === 'function') {
        options.onProgress({ step: 'finalizing' });
      }

      const finalViewUrl = `${this.baseUrl}/mod/assign/view.php?id=${assignId}&action=submit`;
      const finalRes = await this.fetchWithAuth(finalViewUrl);
      if (!finalRes.ok) {
        finalizationError = `Failed to load final submission confirmation (HTTP ${finalRes.status})`;
      } else {
        const finalHtml = await finalRes.text();
        assertAuthenticatedHtml(finalHtml);
        const finalViewErr = extractMoodleHtmlError(finalHtml);
        if (finalViewErr) {
          finalizationError = `Moodle rejected final submission confirmation: ${finalViewErr}`;
        } else if (finalHtml.includes('submissionstatement') || finalHtml.includes('confirm') || finalHtml.includes('action="savesubmit"')) {
          const confirmData = new FormData();
          confirmData.append('id', String(assignId));
          confirmData.append('action', 'submit');
          confirmData.append('sesskey', sesskey);
          confirmData.append('submissionstatement', '1');
          confirmData.append('confirm', '1');
          confirmData.append('submitbutton', 'Continue');

          const submitRes = await this.fetchWithAuth(`${this.baseUrl}/mod/assign/view.php`, {
            method: 'POST',
            body: confirmData,
          });
          if (!submitRes.ok) {
            finalizationError = `Failed to confirm final submission (HTTP ${submitRes.status})`;
          } else {
            const submitHtml = typeof submitRes.text === 'function' ? await submitRes.text() : '';
            assertAuthenticatedHtml(submitHtml);
            const submitErr = extractMoodleHtmlError(submitHtml);
            if (submitErr) {
              finalizationError = `Moodle rejected final submission: ${submitErr}`;
            } else {
              finalized = true;
            }
          }
        }
      }
    }

    // Step 6: Verify post-submission state
    const details = await this.getAssignmentDetails(assignId);
    const statusText = String(details.status || details.submissionStatus || '').trim();
    const statusLower = statusText.toLowerCase();
    const isDraftStatus = statusLower.includes('draft');
    const isSubmittedForGrading = !isDraftStatus && (
      Boolean(details.isSubmitted) || (
        statusLower.includes('submitted') &&
        !statusLower.includes('not submitted')
      )
    );
    const isExplicitlyUnsubmitted = !isSubmittedForGrading && !isDraftStatus && (
      statusLower.includes('no attempt') ||
      statusLower.includes('no submission') ||
      statusLower.includes('nothing has been submitted') ||
      statusLower.includes('not submitted')
    );
    const hasSubmittedContent = Boolean(
      (Array.isArray(details.submittedFiles) && details.submittedFiles.length > 0) ||
      details.onlineText
    );
    if (isExplicitlyUnsubmitted && !hasSubmittedContent) {
      throw new Error(`Submission could not be verified on VSUEE (current status: "${statusText || 'Unknown'}").`);
    }
    if (isFinal && !isSubmittedForGrading && (isDraftStatus || !finalized)) {
      throw new Error(finalizationError || `Submission was saved as draft ("${statusText || 'Draft'}"), but finalization for grading did not complete.`);
    }

    // Step 7: Write local audit log
    const auditDir = this.#configDir;
    try {
      await fs.mkdir(auditDir, { recursive: true, mode: 0o700 });
      const logPath = path.join(auditDir, 'submissions.log');
      const timestamp = new Date().toISOString();
      const logEntry = `[${timestamp}] ASSIGN_ID=${assignId} MODE=${isFinal ? 'final' : 'draft'} STATUS="${details.status || 'Submitted'}" FILE="${fileInfo ? fileInfo.name : 'none'}" SHA256="${fileInfo ? fileInfo.sha256 : 'none'}"\n`;
      await fs.appendFile(logPath, logEntry, { encoding: 'utf8', mode: 0o600 });
      try { await fs.chmod(logPath, 0o600); } catch {}
    } catch {
      // Non-critical if audit logging fails
    }

    return {
      success: true,
      assignId: Number(assignId),
      title: details.title,
      course: details.course,
      status: details.status || details.submissionStatus,
      isFinal: Boolean(isFinal && !isDraftStatus && (finalized || isSubmittedForGrading)),
      mode: isFinal ? 'final' : 'draft',
      file: fileInfo ? {
        name: fileInfo.name,
        path: fileInfo.path,
        size: fileInfo.size,
        sha256: fileInfo.sha256,
      } : null,
      onlineText: onlineText || null,
      submittedFiles: details.submittedFiles || [],
      timestamp: new Date().toISOString(),
      verified: true,
    };
  }

  /**
   * Export calendar deadlines, quizzes, and events to standard RFC 5545 .ics file
   */
  async exportCalendarIcs(destFilePath = null, options = {}) {
    const targetPath = destFilePath
      ? expandHome(destFilePath)
      : path.join(os.homedir(), 'Downloads', 'vsuee_calendar.ics');

    const allEvents = [];
    const seenUids = new Set();
    const nativeEventStarts = new Map();
    let fetchedFromMoodle = false;
    let nativeTimezones = new Map();
    let skippedUnresolvedCalendarTimes = 0;
    let nativeCalendarMalformed = false;
    let calendarReadFailed = false;
    const reportCalendarFailure = () => { calendarReadFailed = true; };
    let assignmentDateUnreadable = false;

    // 1. Attempt official Moodle calendar export endpoint to get native calendar events
    try {
      if (this.sesskey) {
        const form = new URLSearchParams();
        form.append('sesskey', this.sesskey);
        form.append('_qf__core_calendar_export_form', '1');
        form.append('events[exportevents]', options.events || 'all');
        form.append('period[timeperiod]', options.period || 'recentupcoming');
        form.append('export', 'Export');

        const res = await this.fetchWithAuth(`${this.baseUrl}/calendar/export.php`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: form.toString(),
        });

        if (!res.ok) calendarReadFailed = true;
        if (res.ok) {
          // RFC 5545 content lines are unfolded before component and property parsing.
          const text = (await res.text()).replace(/\r?\n[ \t]/g, '');
          const nativeCalendar = collectNativeCalendar(text);
          nativeCalendarMalformed = nativeCalendar.malformed === true;
          if (nativeCalendar.events.length > 0) {
            fetchedFromMoodle = true;
            nativeTimezones = nativeCalendar.zones;
            for (const block of nativeCalendar.events) {
              const TEXT_PROPERTIES = new Set(['SUMMARY', 'DESCRIPTION', 'LOCATION', 'CATEGORIES']);
              const getProperty = (name, source = block) => {
                const fMatch = source.match(new RegExp(`(?:^|\\r?\\n)${name}(;(?:"[^"\\r\\n]*"|[^":\\r\\n])*)?:(.*(?:\\r?\\n[ \t][^\\r\\n]*)*)`, 'i'));
                if (!fMatch) return null;
                const unfolded = fMatch[2].replace(/\r?\n[ \t]/g, '');
                const value = TEXT_PROPERTIES.has(name.toUpperCase())
                  ? unescapeIcsText(unfolded).trim()
                  : unfolded.trim();
                return {
                  parameters: fMatch[1] ?? '',
                  value,
                };
              };
              const getField = (name, source = block) => getProperty(name, source)?.value ?? null;
              const isDateProperty = (property) => property?.parameters
                .match(/;(?:"[^"\r\n]*"|[^;"\r\n])*/g)?.some(part => /^;VALUE=(?:"DATE"|DATE)$/i.test(part));
              const uid = getField('UID') || `vsuee-moodle-${crypto.randomUUID()}@elearning.vsu.edu.ph`;
              const summary = getField('SUMMARY') || 'VSU Event';
              const categories = getField('CATEGORIES') || '';
              // Filter by courseId if specified
              if (options.courseId) {
                const cIdStr = String(options.courseId);
                const matchesCourse = /^\d+$/.test(cIdStr)
                  ? ((categories + ' ' + summary).match(/\d+/g) ?? []).includes(cIdStr)
                  : categories.includes(cIdStr) || summary.includes(cIdStr);
                if (!matchesCourse) continue;
              }
              const startProperty = getProperty('DTSTART');
              const endProperty = getProperty('DTEND');
              let dtstart = startProperty?.value ?? null;
              let dtend = endProperty?.value ?? null;
              // Event properties come before nested VALARMs. An alarm's DURATION is not the event's.
              const eventProperties = block.split(/\r?\nBEGIN:VALARM[ \t]*(?=\r?\n|$)/i, 1)[0];
              // RFC 5545 treats a timed event with neither DTEND nor DURATION as instantaneous.
              const duration = getField('DURATION', eventProperties);
              const nativeDate = isDateProperty(startProperty) === true;
              // Don't invent dates from a malformed all-day event; leave fallback rows eligible.
              if (nativeDate && (!isValidIcsDateEvent(dtstart, dtend, duration) ||
                (endProperty && !isDateProperty(endProperty)))) {
                skippedUnresolvedCalendarTimes++;
                continue;
              }
              const hasTzid = [startProperty, endProperty].some(prop => readIcsTzid(prop) !== undefined);
              const hasFloatingTime = [dtstart, dtend].some(value => /^\d{8}T\d{6}$/i.test(value ?? ''));
              let wallClock = null;
              if (!nativeDate || hasTzid) {
                const start = readIcsWallTime(startProperty, nativeTimezones);
                const end = readIcsWallTime(endProperty, nativeTimezones);
                if (!start || (endProperty && !end) ||
                  (!endProperty && duration !== null && !isPositiveIcsDuration(duration)) ||
                  (end && start.id === end.id && start.val === end.val) ||
                  (end && (start.val.endsWith('Z') && end.val.endsWith('Z') || start.floating && end.floating) &&
                    end.val < start.val)) {
                  skippedUnresolvedCalendarTimes++;
                  continue;
                }
                if (hasTzid || hasFloatingTime) wallClock = { start, end };
                else {
                  dtstart = start.val;
                  dtend = end?.val ?? null;
                }
              }
              const nativeUtcWithoutEnd = dtend === null && /^\d{8}T\d{6}Z$/.test(dtstart ?? '');
              const nativeDuration = nativeDate && dtend === null ? duration
                : (nativeUtcWithoutEnd || wallClock) && dtend === null && isPositiveIcsDuration(duration) ? duration : null;
              const omitEnd = nativeUtcWithoutEnd && (duration === null || nativeDuration !== null);
              const description = getField('DESCRIPTION');
              const location = getField('LOCATION') || categories || 'VSU eLearning';

              const uidKey = uid.toLowerCase();
              seenUids.add(uidKey);
              const numMatch = uid.match(/^(\d+)@/);
              if (numMatch) {
                seenUids.add(`vsuee-timeline-${numMatch[1]}@elearning.vsu.edu.ph`.toLowerCase());
                seenUids.add(numMatch[1]);
              }


              // Only an emitted native event with an explicit UTC start can corroborate a timeline row.
              if (numMatch) {
                const starts = nativeEventStarts.get(numMatch[1]) ?? [];
                starts.push(/^\d{8}T\d{6}Z$/.test(dtstart || '') ? dtstart : null);
                nativeEventStarts.set(numMatch[1], starts);
              }
              allEvents.push({
                uid,
                summary,
                name: summary,
                categories,
                coursename: categories,
                location,
                dtstart: dtstart || new Date(),
                dtend: nativeDate || omitEnd ? dtend : dtend || new Date(),
                omitEnd,
                nativeDate,
                nativeDuration,
                [NATIVE_WALL_CLOCK]: wallClock,
                description: description || '',
              });
            }
          }
        }
      }
    } catch {
      calendarReadFailed = true;
      // Fallback to local timeline & assignment synthesis
    }

    const nativeEventCount = allEvents.length;

    // 2. Fetch timeline events and merge any not already present
    const timelineEvents = await this.getTimeline(100, {
      includeAssignmentDueIdentity: true,
      courseId: options.courseId,
      [CALENDAR_READ_FAILURE]: reportCalendarFailure,
    }).catch(() => {
      calendarReadFailed = true;
      return [];
    });
    const assignmentDueTimes = new Map();
    for (const tl of timelineEvents) {
      if (options.courseId && String(tl.courseid) !== String(options.courseId)) continue;
      const start = tl.timestart ? new Date(tl.timestart) : null;
      const instant = start?.getTime();
      const end = new Date(instant + 3600000);
      // This serializer needs a four-digit UTC year for both event times.
      if (!(start?.getUTCFullYear() >= 1000 && end.getUTCFullYear() <= 9999)) {
        skippedUnresolvedCalendarTimes++;
        continue;
      }
      const uid = `vsuee-timeline-${tl.id}@elearning.vsu.edu.ph`.toLowerCase();
      const rawUid = `${tl.id}@elearning.vsu.edu.ph`.toLowerCase();
      const alreadyRepresented = seenUids.has(uid) || seenUids.has(rawUid) || seenUids.has(String(tl.id));
      if (tl.courseid && tl.assignmentDueModuleId) {
        const key = `${tl.courseid}:${tl.assignmentDueModuleId}`;
        const match = assignmentDueTimes.get(key) ?? { instants: new Set(), emitted: false };
        const nativeStarts = nativeEventStarts.get(String(tl.id));
        match.instants.add(instant);
        match.emitted ||= !alreadyRepresented ||
          (nativeStarts?.length === 1 && nativeStarts[0] === formatIcsDate(start));
        assignmentDueTimes.set(key, match);
      }
      if (alreadyRepresented) continue;
      seenUids.add(uid);
      allEvents.push({
        uid,
        id: tl.id,
        name: tl.coursename ? `[${tl.coursename}] ${tl.name}` : tl.name,
        summary: tl.coursename ? `[${tl.coursename}] ${tl.name}` : tl.name,
        dtstart: start,
        dtend: end,
        description: `Activity: ${tl.activityname || tl.name}\nCourse: ${tl.coursename}\nAction Link: ${tl.actionurl}`,
        coursename: tl.coursename,
        location: tl.coursename || 'VSU eLearning',
        actionurl: tl.actionurl,
        url: tl.actionurl,
        categories: tl.coursename,
      });
    }

    // 3. Fetch course assignments and include all assignments with due dates!
    if (options.includeAssignments !== false) {
      try {
        const assigns = await this.getAssignments(options.courseId || null, {
          alignListingColumns: true,
          [CALENDAR_READ_FAILURE]: reportCalendarFailure,
        });
        for (const assign of assigns) {
          if (assign.duedate != null && typeof assign.duedate !== 'string') {
            assignmentDateUnreadable = true;
            continue;
          }
          if (!assign.duedate || assign.duedate === '-' || assign.duedate.toLowerCase().includes('no due')) {
            continue;
          }
          // A single, positively identified timeline instant wins over display text.
          // Preserve the fallback when there is no match or competing due instants.
          const dueTimes = assignmentDueTimes.get(`${assign.courseid}:${assign.id}`);
          if (dueTimes?.emitted && dueTimes.instants.size === 1) continue;
          const uid = `vsuee-assign-${assign.id}@elearning.vsu.edu.ph`.toLowerCase();
          if (seenUids.has(uid)) continue;

          const validDate = parseCalendarAssignmentDate(assign.duedate);
          const end = validDate && new Date(validDate.getTime() + 1800000);
          if (!validDate || !(validDate.getUTCFullYear() >= 1000 && end.getUTCFullYear() <= 9999)) {
            assignmentDateUnreadable = true;
            continue;
          }
          seenUids.add(uid);
          allEvents.push({
            uid,
            id: assign.id,
            name: assign.coursename ? `[${assign.coursename}] ${assign.name} Due` : `${assign.name} Due`,
            summary: assign.coursename ? `[${assign.coursename}] ${assign.name} Due` : `${assign.name} Due`,
            dtstart: validDate,
            dtend: end,
            description: `Assignment: ${assign.name}\nCourse: ${assign.coursename || 'VSUEE'}\nStatus: ${assign.submissionStatus}\nGrade: ${assign.grade}\nLink: ${assign.link}`,
            coursename: assign.coursename,
            location: assign.coursename || 'VSU eLearning',
            actionurl: assign.link,
            url: assign.link,
            categories: assign.coursename,
          });
        }
      } catch {
        calendarReadFailed = true;
      }
    }

    // Only the native response is scoped by the Moodle server's selected period.
    // Its resolved boundaries aren't available to the local fallback readers.
    const boundedPeriod = options.period && options.period !== 'recentupcoming';
    const omittedUnverifiedPeriodFallbackEvents = boundedPeriod ? allEvents.length - nativeEventCount : 0;
    if (omittedUnverifiedPeriodFallbackEvents) allEvents.length = nativeEventCount;

    if (allEvents.length === 0) {
      const summary = calendarReadFailed || nativeCalendarMalformed
        ? 'Some calendar data could not be read.'
        : 'No exportable events were found.';
      const unresolved = skippedUnresolvedCalendarTimes > 0
        ? ' Calendar events with unresolved times were skipped.'
        : '';
      const unreadable = assignmentDateUnreadable ? ' Assignments with unreadable due dates were skipped.' : '';
      const unverified = omittedUnverifiedPeriodFallbackEvents
        ? ' Fallback events were omitted because the client could not verify the requested period. Check the period in Moodle or use the default export for a broader schedule.' : '';
      throw new Error(`${summary} The export was not written.${unresolved}${unreadable}${unverified}`);
    }

    // 4. Generate clean, standards-compliant RFC 5545 iCalendar content with alarms and folding
    const calName = options.courseId
      ? `VSUEE Course ${options.courseId} Schedule`
      : (options.calendarName || 'VSU eLearning Schedule');

    const icsContent = generateIcsCalendar(allEvents, {
      calendarName: calName,
      includeAlarms: options.includeAlarms !== false,
      [NATIVE_TIMEZONES]: nativeTimezones,
    });

    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    let previous;
    try {
      previous = await fs.lstat(targetPath);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    if (previous && !previous.isFile()) {
      throw new Error('Calendar destination must be a regular file. The export was not written.');
    }
    if (previous) {
      // Check write permission the same way an actual write would, without truncating.
      const flags = fsSync.constants.O_WRONLY | (fsSync.constants.O_NOFOLLOW ?? 0) |
        (fsSync.constants.O_NONBLOCK ?? 0);
      const existing = await fs.open(targetPath, flags);
      try {
        const current = await existing.stat();
        if (!current.isFile() || current.dev !== previous.dev || current.ino !== previous.ino) {
          throw new Error('Calendar destination changed. The export was not written.');
        }
      } finally {
        await existing.close();
      }
    }
    const staging = await fs.mkdtemp(path.join(path.dirname(targetPath), '.vsuee-calendar-'));
    const stagedFile = path.join(staging, 'export.ics');
    try {
      await fs.writeFile(stagedFile, icsContent, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      if (previous) await fs.chmod(stagedFile, previous.mode & 0o777);
      await fs.rename(stagedFile, targetPath);
    } finally {
      await fs.unlink(stagedFile).catch(() => {});
      await fs.rmdir(staging).catch(() => {});
    }

    return {
      savedPath: targetPath,
      eventCount: allEvents.length,
      bytes: Buffer.byteLength(icsContent, 'utf8'),
      fetchedFromMoodle,
      ...(skippedUnresolvedCalendarTimes > 0 ? { skippedUnresolvedCalendarTimes } : {}),
      ...(nativeCalendarMalformed ? { nativeCalendarMalformed } : {}),
      ...(omittedUnverifiedPeriodFallbackEvents ? { omittedUnverifiedPeriodFallbackEvents } : {}),
    };
  }

  /**
   * Get content of a Moodle Page module (e.g. syllabus, reading materials, instructor notes)
   */
  async getPageContent(pageId) {
    const url = `${this.baseUrl}/mod/page/view.php?id=${pageId}`;
    const res = await this.fetchWithAuth(url);
    if (!res.ok) {
      throw new Error(`Failed to load page module ${pageId} (HTTP ${res.status})`);
    }

    const html = await res.text();
    assertAuthenticatedHtml(html);
    const titleMatch = html.match(/<h2[^>]*>([\s\S]*?)<\/h2>/i);
    const title = titleMatch ? decodeHtmlEntities(titleMatch[1].replace(/<[^>]+>/g, '').trim()) : `Page ${pageId}`;

    const contentMatch = html.match(/class="box py-3 generalbox[^"]*"[^>]*>([\s\S]*?)<\/div>\s*<\/section>/i) ||
                         html.match(/class="box py-3 generalbox[^"]*"[^>]*>([\s\S]*?)<\/div>/i) ||
                         html.match(/role="main"[^>]*>([\s\S]*?)<\/section>/i);

    const rawContent = contentMatch ? contentMatch[1] : '';
    const plainText = rawContent
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/p>/gi, '\n\n')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/\n\s+\n/g, '\n\n')
      .trim();

    const modifiedMatch = html.match(/class="modified"[^>]*>([\s\S]*?)<\/div>/i);
    const lastModified = modifiedMatch ? modifiedMatch[1].replace(/<[^>]+>/g, '').trim() : null;

    return {
      id: pageId,
      title,
      url,
      lastModified,
      content: plainText,
      contentHtml: rawContent.trim(),
    };
  }

  /**
   * Get details, time limits, and attempt status of a Moodle Quiz
   */
  async getQuizDetails(quizId) {
    const url = `${this.baseUrl}/mod/quiz/view.php?id=${quizId}`;
    const res = await this.fetchWithAuth(url);
    if (!res.ok) {
      throw new Error(`Failed to load quiz ${quizId} (HTTP ${res.status})`);
    }

    const html = await res.text();
    assertAuthenticatedHtml(html);
    const titleMatch = html.match(/<h2[^>]*>([\s\S]*?)<\/h2>/i);
    const title = titleMatch ? decodeHtmlEntities(titleMatch[1].replace(/<[^>]+>/g, '').trim()) : `Quiz ${quizId}`;

    const introMatch = html.match(/id="intro"[^>]*>([\s\S]*?)<\/div>/i) ||
                       html.match(/class="quizinfo"[^>]*>([\s\S]*?)<\/div>/i);
    const intro = introMatch ? introMatch[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : '';

    const mainMatch = html.match(/role="main"[\s\S]*?<\/section>/i) ||
                      html.match(/id="region-main"[\s\S]*?<\/section>/i);
    const mainHtml = mainMatch ? mainMatch[0] : html;

    const openedMatch = mainHtml.match(/(?:Opened|Opens):?(?:<\/[^>]+>)?\s*([^<\n]+)/i) ||
                        mainHtml.match(/This quiz opened at\s*([^<\n]+)/i);
    const closedMatch = mainHtml.match(/(?:Closed|Closes):?(?:<\/[^>]+>)?\s*([^<\n]+)/i) ||
                        mainHtml.match(/This quiz will close on\s*([^<\n]+)/i);
    const limitMatch = mainHtml.match(/Time limit:?(?:<\/[^>]+>)?\s*([^<\n]+)/i);
    const attemptsMatch = mainHtml.match(/Attempts allowed:?(?:<\/[^>]+>)?\s*([^<\n]+)/i);
    const gradingMatch = mainHtml.match(/Grading method:?(?:<\/[^>]+>)?\s*([^<\n]+)/i);

    const attemptsTable = [];
    const trRegex = /<tr class="[^"]*attemptsummary[^"]*"[^>]*>([\s\S]*?)<\/tr>/gi;
    let tr;
    while ((tr = trRegex.exec(mainHtml)) !== null) {
      const cells = [...tr[1].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map(c => c[1].replace(/<[^>]+>/g, '').trim());
      if (cells.length > 0) attemptsTable.push(cells);
    }

    return {
      id: quizId,
      title,
      url,
      instructions: intro,
      opened: openedMatch ? openedMatch[1].trim() : null,
      closed: closedMatch ? closedMatch[1].trim() : null,
      timeLimit: limitMatch ? limitMatch[1].trim() : null,
      attemptsAllowed: attemptsMatch ? attemptsMatch[1].trim() : null,
      gradingMethod: gradingMatch ? gradingMatch[1].trim() : null,
      attempts: attemptsTable,
    };
  }

  /**
   * Get discussions from a Moodle Forum module
   */
  async getForumDiscussions(forumId) {
    const url = `${this.baseUrl}/mod/forum/view.php?id=${forumId}`;
    const res = await this.fetchWithAuth(url);
    if (!res.ok) {
      throw new Error(`Failed to load forum ${forumId} (HTTP ${res.status})`);
    }

    const html = await res.text();
    assertAuthenticatedHtml(html);
    const titleMatch = html.match(/<h2[^>]*>([\s\S]*?)<\/h2>/i);
    const title = titleMatch ? decodeHtmlEntities(titleMatch[1].replace(/<[^>]+>/g, '').trim()) : `Forum ${forumId}`;

    const introMatch = html.match(/id="intro"[^>]*>([\s\S]*?)<\/div>/i);
    const intro = introMatch ? introMatch[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : '';

    const discussions = [];
    const trRegex = /<tr class="discussion[^"]*"[^>]*>([\s\S]*?)<\/tr>/gi;
    let tr;
    while ((tr = trRegex.exec(html)) !== null) {
      const row = tr[1];
      const topicMatch = row.match(/class="topic[^"]*"[^>]*>[\s\S]*?<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
      const authorMatch = row.match(/class="author[^"]*"[^>]*>[\s\S]*?<a[^>]*>([\s\S]*?)<\/a>/i);
      const repliesMatch = row.match(/class="replies[^"]*"[^>]*>[\s\S]*?<a[^>]*>([\s\S]*?)<\/a>/i) ||
                           row.match(/class="replies[^"]*"[^>]*>([\s\S]*?)<\/td>/i);
      const lastPostMatch = row.match(/class="lastpost[^"]*"[^>]*>[\s\S]*?<a[^>]*>([\s\S]*?)<\/a>/i);

      if (topicMatch) {
        discussions.push({
          topic: decodeHtmlEntities(topicMatch[2].replace(/<[^>]+>/g, '').trim()),
          link: topicMatch[1].replace(/&amp;/g, '&'),
          author: authorMatch ? decodeHtmlEntities(authorMatch[1].replace(/<[^>]+>/g, '').trim()) : 'Unknown',
          replies: repliesMatch ? repliesMatch[1].replace(/<[^>]+>/g, '').trim() : '0',
          lastPost: lastPostMatch ? decodeHtmlEntities(lastPostMatch[1].replace(/<[^>]+>/g, '').trim()) : null,
        });
      }
    }

    return {
      id: forumId,
      title,
      url,
      intro,
      discussions,
      coverage: { scope: 'retrieved_page', pagesFetched: 1, complete: null },
    };
  }

  /**
   * Get external or video URL from a Moodle URL module
   */
  async getUrlDetails(urlId) {
    const url = `${this.baseUrl}/mod/url/view.php?id=${urlId}`;
    const res = await this.fetchWithAuth(url);
    if (!res.ok) {
      throw new Error(`Failed to load URL module ${urlId} (HTTP ${res.status})`);
    }

    const html = await res.text();
    assertAuthenticatedHtml(html);
    const titleMatch = html.match(/<h2[^>]*>([\s\S]*?)<\/h2>/i);
    const title = titleMatch ? decodeHtmlEntities(titleMatch[1].replace(/<[^>]+>/g, '').trim()) : `URL ${urlId}`;

    const videoMatch = html.match(/&quot;src&quot;:&quot;([^&"]+)&quot;/i) ||
                       html.match(/data-setup-lazy='[\s\S]*?"src":"([^"]+)"/i);
    const linkMatch = html.match(/class=["']urlworkaround["'][^>]*>[\s\S]*?<a[^>]*href=["']([^"']+)["']/i) ||
                      html.match(/<div class=["'][^"']*box[^"']*generalbox[^"']*">[\s\S]*?<a[^>]*href=["']([^"']+)["']/i);

    const targetUrl = videoMatch
      ? videoMatch[1].replace(/&amp;/g, '&')
      : (linkMatch ? linkMatch[1].replace(/&amp;/g, '&') : null);

    return {
      id: urlId,
      title,
      url,
      targetUrl,
    };
  }

  /**
   * Get gradebook overview or course-specific user grade report
   */
  async getGrades(courseId = null) {
    const url = courseId
      ? `${this.baseUrl}/grade/report/user/index.php?id=${courseId}`
      : `${this.baseUrl}/grade/report/overview/index.php`;

    const res = await this.fetchWithAuth(url);
    if (!res.ok) {
      throw new Error(`Failed to fetch grades (HTTP ${res.status})`);
    }

    const html = await res.text();
    assertAuthenticatedHtml(html);
    const rows = [];
    let hasDataRow = false;
    const trRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
    let trMatch;

    while ((trMatch = trRegex.exec(html)) !== null) {
      const tr = trMatch[1];
      const cells = [];
      let hasDataCell = false;
      const cellRegex = /<(td|th)[^>]*>([\s\S]*?)<\/\1>/gi;
      let cMatch;
      while ((cMatch = cellRegex.exec(tr)) !== null) {
        const value = cMatch[2].replace(/<[^>]+>/g, '').trim();
        cells.push(value);
        if (cMatch[1].toLowerCase() === 'td') {
          // Normalize whitespace references in each text segment, without joining entities across tags or decoding twice.
          const text = cMatch[2].split(/<[^>]+>/g).map(part => part.replace(
            /&(?:nbsp;?|(?:Tab|NewLine|NonBreakingSpace|ensp|emsp|emsp13|emsp14|numsp|puncsp|thinsp|ThinSpace|hairsp|VeryThinSpace|MediumSpace|ThickSpace);|#([xX][0-9a-fA-F]+|\d+);?)/g,
            (match, numeric) => {
              if (numeric === undefined) return ' ';
              const hex = /^[xX]/.test(numeric);
              const code = Number.parseInt(hex ? numeric.slice(1) : numeric, hex ? 16 : 10);
              return Number.isSafeInteger(code) && code <= 0x10ffff && !String.fromCodePoint(code).trim()
                ? ' '
                : match;
            },
          )).join('');
          if (text.trim()) hasDataCell = true;
        }
      }
      if (cells.length > 1 && cells.some(c => c.trim().length > 0)) {
        rows.push(cells);
        if (hasDataCell) hasDataRow = true;
      }
    }

    return {
      courseId,
      url,
      table: rows,
      ...(!hasDataRow ? {
        coverage: 'unverified',
        warning: 'No recognizable grade rows were returned. The gradebook may be unavailable or its layout may have changed; try again or check Moodle directly.',
      } : {}),
    };
  }

  /**
   * Download a single resource file directly from Moodle with smart incremental caching
   */
  async downloadResource(url, destFilePath, options = {}) {
    const skipExisting = options.skipExisting !== false;
    const force = Boolean(options.force);
    const counts = options[courseFileCounts];
    // Count only completed file outcomes, never folder wrappers or failed children.
    const recordLeaf = result => {
      if (counts) counts[result.skipped ? 'skipped' : 'downloaded'] += 1;
      return result;
    };

    // 1. Direct handling for data URIs (e.g. data:image/png;base64,...)
    if (url.startsWith('data:')) {
      const match = url.match(/^data:([^;,]+)?(?:;charset=[^;,]+)?(;base64)?,([\s\S]*)$/i);
      if (!match) {
        throw new Error('Invalid data URI format');
      }
      const mime = (match[1] || 'application/octet-stream').toLowerCase();
      const isBase64 = Boolean(match[2]);
      const rawData = match[3];
      const buffer = isBase64 ? Buffer.from(rawData, 'base64') : Buffer.from(safeDecodeURIComponent(rawData), 'utf8');

      const mimeExt = getExtensionFromMimeType(mime) || (mime.startsWith('image/') ? `.${mime.split('/')[1]}` : '');
      const fallbackDataName = `data_${crypto.createHash('sha1').update(buffer).digest('hex').slice(0, 10)}`;
      let fileName = sanitizePathSegment(options.defaultName, fallbackDataName);
      if (!path.extname(fileName) && mimeExt) {
        fileName = sanitizePathSegment(`${fileName}${mimeExt}`, `${fallbackDataName}${mimeExt}`);
      }

      const resolvedDest = expandHome(destFilePath);
      let targetPath = resolvedDest;
      const isDir = Boolean(
        (fsSync.existsSync(resolvedDest) && (await fs.stat(resolvedDest)).isDirectory()) ||
        options.isDir ||
        (!path.extname(resolvedDest) && !options.isFile)
      );

      if (isDir) {
        if (!fsSync.existsSync(resolvedDest)) {
          await fs.mkdir(resolvedDest, { recursive: true });
        }
        targetPath = resolveContainedPath(resolvedDest, fileName);
      }

      if (!(isDir && options.uniqueNames) && skipExisting && !force && fsSync.existsSync(targetPath)) {
        const localStat = await fs.stat(targetPath);
        if (localStat.size === buffer.length) {
          return recordLeaf({
            savedPath: targetPath,
            size: localStat.size,
            skipped: true,
            name: path.basename(targetPath),
          });
        }
      }

      const dir = path.dirname(targetPath);
      if (!fsSync.existsSync(dir)) {
        await fs.mkdir(dir, { recursive: true });
      }

      const randSuffix = crypto.randomBytes(4).toString('hex');
      const tempPath = `${targetPath}.part_${Date.now()}_${randSuffix}`;
      try {
        await fs.writeFile(tempPath, buffer);
        if (isDir && options.uniqueNames) {
          const published = await publishUniqueDownload(tempPath, targetPath, skipExisting && !force);
          targetPath = published.savedPath;
          if (published.skipped) return recordLeaf({ ...published, name: path.basename(targetPath), size: (await fs.stat(targetPath)).size });
        } else {
          await fs.rename(tempPath, targetPath);
        }
      } catch (err) {
        try { await fs.unlink(tempPath); } catch {}
        throw err;
      }

      return recordLeaf({
        savedPath: targetPath,
        size: buffer.length,
        skipped: false,
        name: path.basename(targetPath),
      });
    }

    // 2. Normalize HTTP/HTTPS or relative URLs
    let currentUrl = url;
    if (currentUrl.startsWith('//')) currentUrl = `https:${currentUrl}`;
    else if (currentUrl.startsWith('/')) currentUrl = `${this.baseUrl}${currentUrl}`;

    let res = await this.fetchWithAuth(currentUrl, {
      redirect: 'follow',
    });

    if (!res.ok) {
      throw new DownloadHttpError(`Failed to download resource from ${currentUrl} (HTTP ${res.status})`, res.status, currentUrl);
    }

    const contentType = res.headers.get('content-type') || '';
    if (contentType.includes('text/html')) {
      const html = await res.text();

      // Check for Moodle folder download zip
      const folderZipMatch = html.match(/href="([^"]*download_folder\.php[^"]+)"/i) ||
                             html.match(/action="([^"]*download_folder\.php[^"]+)"/i);
      if (folderZipMatch) {
        let realUrl = folderZipMatch[1].replace(/&amp;/g, '&');
        if (realUrl.startsWith('//')) realUrl = `https:${realUrl}`;
        else if (!/^https?:\/\//i.test(realUrl)) {
          const requested = new URL(currentUrl);
          const effective = new URL(res.url || currentUrl);
          if (effective.origin !== requested.origin) {
            throw new Error('Cannot resolve a relative folder archive link after a cross-origin redirect.');
          }
          const archive = new URL(realUrl, effective);
          if (archive.origin !== effective.origin || !['http:', 'https:'].includes(archive.protocol)) {
            throw new Error('Folder archive link is not a same-origin HTTP URL.');
          }
          realUrl = archive.href;
        }
        currentUrl = realUrl;
        res = await this.fetchWithAuth(currentUrl, {
          redirect: 'follow',
        });
        if (!res.ok) {
          throw new Error(`Failed to download folder archive from ${currentUrl} (HTTP ${res.status})`);
        }
        const nextCt = (res.headers.get('content-type') || '').toLowerCase();
        if (nextCt.includes('text/html')) {
          const nextHtml = await res.text();
          assertAuthenticatedHtml(nextHtml);
          throw new Error(`Folder archive URL returned an HTML page instead of a downloadable archive (${currentUrl}).`);
        }
      } else {
        // Check for embedded file in iframe/object/resourceworkaround
        const embedMatch = html.match(/<object[^>]*data="([^"]+pluginfile\.php[^"]+)"/i) ||
                           html.match(/<iframe[^>]*src="([^"]+pluginfile\.php[^"]+)"/i) ||
                           html.match(/<a[^>]*href="([^"]+pluginfile\.php\/\d+\/mod_resource\/content\/[^"]+)"/i) ||
                           html.match(/class="resourceworkaround"[^>]*><a[^>]*href="([^"]+)"/i);
        if (embedMatch) {
          let realUrl = embedMatch[1].replace(/&amp;/g, '&');
          if (realUrl.startsWith('//')) realUrl = `https:${realUrl}`;
          else if (realUrl.startsWith('/')) realUrl = `${this.baseUrl}${realUrl}`;
          currentUrl = realUrl;
          res = await this.fetchWithAuth(currentUrl, {
            redirect: 'follow',
          });
          if (!res.ok) {
            throw new Error(`Failed to download embedded resource from ${currentUrl} (HTTP ${res.status})`);
          }
          const nextCt = (res.headers.get('content-type') || '').toLowerCase();
          if (nextCt.includes('text/html')) {
            const nextHtml = await res.text();
            assertAuthenticatedHtml(nextHtml);
            throw new Error(`Embedded resource URL returned an HTML page instead of a downloadable file (${currentUrl}).`);
          }
        } else {
          // Check for multiple folder files in fp-filename
          const folderFiles = [];
          const fpRegex = /<span\s+class="fp-filename"[^>]*>[\s\S]*?<a\s+href="([^"]+pluginfile\.php[^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
          let fpMatch;
          while ((fpMatch = fpRegex.exec(html)) !== null) {
            folderFiles.push({
              url: fpMatch[1].replace(/&amp;/g, '&'),
              name: decodeHtmlEntities(fpMatch[2].replace(/<[^>]+>/g, '').trim()),
            });
          }

          if (folderFiles.length > 0) {
            const currentDepth = Number.isInteger(options._folderDepth) ? options._folderDepth : 0;
            const maxDepth = Number.isInteger(options.maxFolderDepth) ? options.maxFolderDepth : 5;
            if (currentDepth >= maxDepth) {
              throw new Error(`Maximum folder recursion depth (${maxDepth}) exceeded while downloading ${currentUrl}`);
            }
            const folderDir = expandHome(destFilePath);
            if (!fsSync.existsSync(folderDir)) {
              await fs.mkdir(folderDir, { recursive: true });
            }
            let totalSize = 0;
            let filesDownloaded = 0;
            let hadCollision = false;
            const childOptions = {
              ...options, isDir: false, isFile: true, _folderDepth: currentDepth + 1,
              [folderChildOutput]: { paths: new Set(), fileIds: new Set(), committed: () => filesDownloaded },
            };
            for (let i = 0; i < folderFiles.length; i++) {
              const file = folderFiles[i];
              const safeName = sanitizePathSegment(file.name, `file_${i + 1}`);
              const fPath = resolveContainedPath(folderDir, safeName);
              try {
                const r = await this.downloadResource(file.url, fPath, childOptions);
                if (!r.isFolder) {
                  childOptions[folderChildOutput].fileIds.add(await folderFileId(r.savedPath));
                }
                totalSize += r.size;
                if (!r.skipped) filesDownloaded++;
              } catch (error) {
                if (!(error instanceof FolderOutputNameCollision) || error[folderChildOutput] !== childOptions[folderChildOutput]) {
                  if (hadCollision) {
                    throw new FolderOutputNameCollision(filesDownloaded, error);
                  }
                  throw error;
                }
                hadCollision = true;
              }
            }
            if (hadCollision) {
              throw new FolderOutputNameCollision(filesDownloaded);
            }
            return {
              savedPath: folderDir,
              size: totalSize,
              skipped: filesDownloaded === 0,
              isFolder: true,
              fileCount: folderFiles.length,
            };
          }

          // Surface expired sessions before accepting an empty folder or falling through.
          assertAuthenticatedHtml(html);
          if (matchesEmptyFolderView(html, currentUrl, res.url, this.baseUrl)) {
            const folderDir = expandHome(destFilePath);
            const existing = await fs.lstat(folderDir).catch(error => {
              if (error.code !== 'ENOENT') throw error;
              return null;
            });
            if (existing && !existing.isDirectory()) {
              throw new Error('Cannot save an empty Moodle folder: the destination is not a directory.');
            }
            if (!existing) await fs.mkdir(folderDir, { recursive: true });
            return { savedPath: folderDir, size: 0, skipped: false, isFolder: true, fileCount: 0 };
          }

          // HTML page without any downloadable binary
          throw new Error(`Resource URL returned an HTML page with no downloadable file or folder content.`);
        }
      }
    }

    const resolvedDest = expandHome(destFilePath);
    let targetPath = resolvedDest;
    const isDir = Boolean(
      (fsSync.existsSync(resolvedDest) && (await fs.stat(resolvedDest)).isDirectory()) ||
      options.isDir ||
      (!path.extname(resolvedDest) && !options.isFile)
    );

    // Determine filename
    let detectedName = parseContentDispositionFilename(res.headers.get('content-disposition') || '');
    if (!detectedName) {
      try {
        const urlObj = new URL(currentUrl);
        const qFile = urlObj.searchParams.get('file') || urlObj.searchParams.get('filename');
        if (qFile) {
          detectedName = safeDecodeURIComponent(path.basename(qFile));
        } else {
          const parsedPath = urlObj.pathname;
          const base = path.basename(parsedPath);
          if (base && !base.endsWith('.php')) {
            detectedName = safeDecodeURIComponent(base);
          }
        }
      } catch {
        // ignore URL parsing error
      }
    }

    const fallbackName = sanitizePathSegment(options.defaultName, `resource_${Date.now()}`);
    if (!detectedName || detectedName.endsWith('.php')) {
      detectedName = fallbackName;
    } else {
      detectedName = sanitizePathSegment(detectedName, fallbackName);
    }

    // Ensure detectedName has an extension if mime type is known
    const ext = path.extname(detectedName);
    const mimeExt = getExtensionFromMimeType(res.headers.get('content-type'));
    if (!ext && mimeExt) {
      detectedName = `${detectedName}${mimeExt}`;
    }
    if (detectedName.length > 100) {
      const fileExt = path.extname(detectedName);
      detectedName = `${detectedName.slice(0, 80)}_${Date.now()}${fileExt}`;
    }
    detectedName = sanitizePathSegment(detectedName, fallbackName);

    if (isDir) {
      if (!fsSync.existsSync(resolvedDest)) {
        await fs.mkdir(resolvedDest, { recursive: true });
      }
      targetPath = resolveContainedPath(resolvedDest, detectedName);
    } else if (detectedName && path.extname(detectedName) && !path.extname(targetPath)) {
      targetPath = `${targetPath}${path.extname(detectedName)}`;
    }

    // Reserve the final name, including any inferred extension, before either
    // an incremental skip or a write. Scope reservations to this folder only.
    const folderOutput = options[folderChildOutput];
    if (folderOutput) {
      const outputKey = path.resolve(targetPath);
      const existingId = await folderFileId(outputKey).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      if (folderOutput.paths.has(outputKey) || folderOutput.fileIds.has(existingId)) {
        await res.body?.cancel().catch(() => {});
        const error = new FolderOutputNameCollision(folderOutput.committed());
        error[folderChildOutput] = folderOutput;
        throw error;
      }
      folderOutput.paths.add(outputKey);
    }

    // Incremental skipping: check if target file already exists with same size or mtime
    const contentLength = parseInt(res.headers.get('content-length') || '0', 10);
    const lastModifiedHeader = res.headers.get('last-modified');
    if (!(isDir && options.uniqueNames) && skipExisting && !force && fsSync.existsSync(targetPath)) {
      const localStat = await fs.stat(targetPath);
      const isSizeMatch = localStat.size > 0 && contentLength > 0 && localStat.size === contentLength;
      const isMtimeMatch = localStat.size > 0 && lastModifiedHeader && Math.abs(localStat.mtime.getTime() - new Date(lastModifiedHeader).getTime()) < 2000;
      if (isSizeMatch || isMtimeMatch) {
        try { await res.body?.cancel(); } catch {}
        return recordLeaf({
          savedPath: targetPath,
          size: localStat.size,
          skipped: true,
          name: path.basename(targetPath),
        });
      }
    }

    const dir = path.dirname(targetPath);
    if (!fsSync.existsSync(dir)) {
      await fs.mkdir(dir, { recursive: true });
    }

    // Atomic write to unique temporary file
    const randSuffix = crypto.randomBytes(4).toString('hex');
    const tempPath = `${targetPath}.part_${Date.now()}_${randSuffix}`;
    const writeStream = createWriteStream(tempPath);
    try {
      await pipeline(res.body, writeStream);

      // Deduplication check for chunked / zero-content-length responses
      if (!(isDir && options.uniqueNames) && skipExisting && !force && fsSync.existsSync(targetPath)) {
        const existingStat = await fs.stat(targetPath);
        const tempStat = await fs.stat(tempPath);
        if (existingStat.size > 0 && existingStat.size === tempStat.size) {
          await fs.unlink(tempPath);
          return recordLeaf({
            savedPath: targetPath,
            size: existingStat.size,
            skipped: true,
            name: path.basename(targetPath),
          });
        }
      }

      if (isDir && options.uniqueNames) {
        const published = await publishUniqueDownload(tempPath, targetPath, skipExisting && !force);
        targetPath = published.savedPath;
        if (published.skipped) return recordLeaf({ ...published, name: path.basename(targetPath), size: (await fs.stat(targetPath)).size });
      } else {
        await fs.rename(tempPath, targetPath);
      }
      if (lastModifiedHeader) {
        try { await fs.utimes(targetPath, new Date(), new Date(lastModifiedHeader)); } catch {}
      }
    } catch (pipeErr) {
      try { await fs.unlink(tempPath); } catch {}
      throw pipeErr;
    }

    return recordLeaf({
      savedPath: targetPath,
      size: (await fs.stat(targetPath)).size,
      skipped: false,
      name: path.basename(targetPath),
    });
  }

  /**
   * Download a single module (resource, folder, page, or assignment attachments) by ID or URL
   */
  async downloadModule(moduleIdOrUrl, destPath = null, options = {}) {
    const target = String(moduleIdOrUrl).trim();
    const defaultDir = destPath ? expandHome(destPath) : path.join(os.homedir(), 'Downloads', 'VSUEE');
    const isTargetFile = Boolean(path.extname(defaultDir) || options.isFile);
    const modOptions = { isDir: !isTargetFile, ...options };

    // 1. Shortcut matches
    const assignMatch = target.match(/^(?:assign|assignment|a)[:\/\s]+(\d+)$/i);
    const resMatch = target.match(/^(?:mod|resource|file|r)[:\/\s]+(\d+)$/i);
    const folderMatch = target.match(/^(?:folder|f)[:\/\s]+(\d+)$/i);
    const pageMatch = target.match(/^(?:page|p)[:\/\s]+(\d+)$/i);

    if (assignMatch) {
      return await this.downloadAssignmentAttachments(assignMatch[1], defaultDir, modOptions);
    }
    if (resMatch) {
      const resUrl = `${this.baseUrl}/mod/resource/view.php?id=${resMatch[1]}`;
      return { id: resMatch[1], type: 'resource', ...(await this.downloadResource(resUrl, defaultDir, modOptions)) };
    }
    if (folderMatch) {
      const folderUrl = `${this.baseUrl}/mod/folder/view.php?id=${folderMatch[1]}`;
      return { id: folderMatch[1], type: 'folder', ...(await this.downloadResource(folderUrl, defaultDir, modOptions)) };
    }

    // 2. Full URL
    if (target.startsWith('http://') || target.startsWith('https://')) {
      if (target.includes('/mod/assign/')) {
        const match = target.match(/[?&]id=(\d+)/);
        if (match) {
          return await this.downloadAssignmentAttachments(match[1], defaultDir, modOptions);
        }
      }
      return await this.downloadResource(target, defaultDir, modOptions);
    }

    // 3. Pure numeric ID
    if (/^\d+$/.test(target)) {
      const modId = target;
      if (options.type === 'assign' || options.assign) {
        return { id: modId, type: 'assign', ...(await this.downloadAssignmentAttachments(modId, defaultDir, modOptions)) };
      }
      if (options.type === 'folder' || options.folder) {
        const folderUrl = `${this.baseUrl}/mod/folder/view.php?id=${modId}`;
        return { id: modId, type: 'folder', ...(await this.downloadResource(folderUrl, defaultDir, modOptions)) };
      }

      // Default cascade: mod_resource -> mod_folder -> assignment
      const resUrl = `${this.baseUrl}/mod/resource/view.php?id=${modId}`;
      try {
        const res = await this.downloadResource(resUrl, defaultDir, modOptions);
        return { id: modId, type: 'resource', ...res };
      } catch (resourceErr) {
        if (resourceErr instanceof FolderOutputNameCollision) throw resourceErr;
        const folderUrl = `${this.baseUrl}/mod/folder/view.php?id=${modId}`;
        try {
          const folderRes = await this.downloadResource(folderUrl, defaultDir, modOptions);
          return { id: modId, type: 'folder', ...folderRes };
        } catch (folderErr) {
          if (folderErr instanceof FolderOutputNameCollision) throw folderErr;
          if (resourceErr instanceof DownloadHttpError && resourceErr.status === 404
            && resourceErr.requestUrl === resUrl
            && folderErr instanceof DownloadHttpError && folderErr.status === 503
            && folderErr.requestUrl === folderUrl) {
            throw new DownloadHttpError('The Moodle folder is temporarily unavailable (HTTP 503). Try again later.', 503, folderUrl, { cause: folderErr });
          }
          try {
            const assignRes = await this.downloadAssignmentAttachments(modId, defaultDir, modOptions);
            if (assignRes.files.length > 0) {
              return { id: modId, type: 'assign', ...assignRes };
            }
          } catch {}
          throw new Error(`Could not download module ${modId}: ${resourceErr.message}`);
        }
      }
    }

    throw new Error(`Invalid module ID or URL: "${target}"`);
  }

  /**
   * Download all instructor attachments associated with an assignment
   */
  async downloadAssignmentAttachments(assignId, destDir = null, options = {}, { includeFailedNames = false } = {}) {
    const assign = await this.getAssignmentDetails(assignId);
    const sanitizedTitle = sanitizePathSegment(assign.title, `Assignment_${assignId}`);
    const targetFolder = destDir
      ? expandHome(destDir)
      : resolveContainedPath(path.join(os.homedir(), 'Downloads', 'VSUEE'), sanitizedTitle, 'attachments');
    await fs.mkdir(targetFolder, { recursive: true });

    const downloaded = [];
    const typeFilter = options.typeFilter ? options.typeFilter.toLowerCase().replace(/^\./, '') : null;

    let filteredAtts = assign.attachments || [];
    if (typeFilter) {
      filteredAtts = filteredAtts.filter(att => {
        const ext = path.extname(att.name || att.url).toLowerCase().replace(/^\./, '');
        return matchesType(ext, typeFilter);
      });
    }

    const concurrency = Math.max(1, Math.min(16, parseInt(options.concurrency, 10) || 4));
    const settled = await asyncPool(concurrency, filteredAtts, async (att, idx) => {
      const safeName = sanitizePathSegment(att.name, `attachment_${idx + 1}_${Date.now()}`);
      const dest = resolveContainedPath(targetFolder, safeName);
      const res = await this.downloadResource(att.url, dest, { ...options, isDir: false, isFile: true });
      return {
        name: att.name,
        url: att.url,
        path: res.savedPath,
        size: res.size,
        skipped: res.skipped || false,
      };
    }, {
      onStart: options.onStart,
      onProgress: options.onProgress,
    });

    for (const item of settled) {
      if (item.status === 'fulfilled') {
        downloaded.push(item.value);
      } else {
        downloaded.push({
          ...(includeFailedNames ? { name: filteredAtts[item.index]?.name } : {}),
          error: options[courseFileCounts] && item.reason instanceof FolderOutputNameCollision
            ? item.reason.courseSummaryMessage()
            : item.reason?.message || String(item.reason),
        });
      }
    }

    return {
      id: assignId,
      title: assign.title,
      destination: targetFolder,
      downloadCount: downloaded.filter(d => !d.error && !d.skipped).length,
      skippedCount: downloaded.filter(d => d.skipped).length,
      errors: downloaded.filter(d => d.error),
      files: downloaded,
    };
  }

  /**
   * Download all downloadable materials in a course with incremental skipping, section filter, and optional assignment attachments
   */
  async downloadCourseMaterials(courseId, destDir = path.join(os.homedir(), 'Downloads', 'VSUEE'), options = {}) {
    const resolvedDest = expandHome(destDir);
    const contents = await this.getCourseContents(courseId);
    const sanitizedCourseTitle = sanitizePathSegment(contents.title, `Course_${courseId}`);
    const courseFolder = resolveContainedPath(resolvedDest, sanitizedCourseTitle);

    const typeFilter = options.typeFilter ? options.typeFilter.toLowerCase().replace(/^\./, '') : null;
    const tasks = [];

    for (const section of contents.sections) {
      if (options.section !== undefined && options.section !== null && String(section.number) !== String(options.section)) {
        continue;
      }

      const secNum = sanitizePathSegment(section.number ?? 0, '0');
      const secNamePart = sanitizePathSegment(section.name, `Section_${secNum}`);
      const sanitizedSecName = sanitizePathSegment(`${secNum}_${secNamePart}`, `Section_${secNum}`);
      const secFolder = resolveContainedPath(courseFolder, sanitizedSecName);

      for (const act of section.activities) {
        if (act.type === 'resource' || act.type === 'folder') {
          if (!act.link) continue;

          if (typeFilter) {
            let ft = act.fileType;
            if (!ft) {
              const nameExt = path.extname(act.name).toLowerCase().replace(/^\./, '');
              if (nameExt) ft = nameExt;
            }
            if (!matchesType(ft, typeFilter)) {
              continue;
            }
          }

          const sanitizedActName = sanitizePathSegment(act.name, `Activity_${act.id || Date.now()}`);
          tasks.push({
            type: 'resource',
            name: act.name,
            link: act.link,
            sectionName: section.name,
            dest: resolveContainedPath(secFolder, sanitizedActName),
          });
        } else if (options.includeAssignments && act.type === 'assign') {
          const sanitizedAssignName = sanitizePathSegment(act.name, `Assignment_${act.id || Date.now()}`);
          const assignFolder = resolveContainedPath(secFolder, 'assignments', sanitizedAssignName);
          tasks.push({
            type: 'assign',
            name: act.name,
            id: act.id,
            sectionName: section.name,
            assignFolder,
          });
        }
      }
    }

    const concurrency = Math.max(1, Math.min(16, parseInt(options.concurrency, 10) || 4));
    const downloads = [];
    const reportFileCounts = options.onCourseFileCounts;
    const fileCounts = typeof reportFileCounts === 'function' ? { downloaded: 0, skipped: 0 } : null;
    const leafOptions = fileCounts ? { ...options, [courseFileCounts]: fileCounts } : options;

    const settled = await asyncPool(concurrency, tasks, async (task) => {
      if (task.type === 'resource') {
        try {
          const result = await this.downloadResource(task.link, task.dest, leafOptions);
          return [{
            module: task.name,
            section: task.sectionName,
            path: result.savedPath,
            size: result.size,
            skipped: result.skipped || false,
          }];
        } catch (err) {
          return [{
            module: task.name,
            section: task.sectionName,
            // The human summary already reports exact leaf totals. The
            // collision's legacy count is of immediate children, not leaves.
            error: fileCounts && err instanceof FolderOutputNameCollision
              ? err.courseSummaryMessage()
              : err.message,
          }];
        }
      } else if (task.type === 'assign') {
        try {
          const assignRes = await this.downloadAssignmentAttachments(task.id, task.assignFolder, { ...leafOptions, typeFilter }, { includeFailedNames: true });
          const items = [];
          for (const f of assignRes.files) {
            const rawName = typeof f.name === 'string' && f.name.trim() ? f.name : '';
            const name = f.error
              ? rawName.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, ' ').trim()
              : rawName;
            items.push({
              module: name ? `${task.name} (Attachment: ${name})` : `${task.name} (Attachment)`,
              section: task.sectionName,
              path: f.path,
              size: f.size,
              skipped: f.skipped || false,
              error: f.error,
            });
          }
          return items;
        } catch (err) {
          return [{
            module: `${task.name} (Attachments)`,
            section: task.sectionName,
            error: err.message,
          }];
        }
      }
      return [];
    }, {
      onStart: options.onStart,
      onProgress: options.onProgress,
    });

    for (const item of settled) {
      if (item.status === 'fulfilled' && Array.isArray(item.value)) {
        downloads.push(...item.value);
      } else if (item.status === 'rejected') {
        downloads.push({ module: 'Task error', error: item.reason?.message || String(item.reason) });
      }
    }

    if (fileCounts) {
      // A reporting observer must not turn completed file work into a rejection.
      try { void Promise.resolve(reportFileCounts(fileCounts)).catch(() => {}); } catch {}
    }
    return {
      course: contents.title,
      destination: courseFolder,
      downloadCount: downloads.filter(d => !d.error && !d.skipped).length,
      skippedCount: downloads.filter(d => d.skipped).length,
      errors: downloads.filter(d => d.error),
      items: downloads,
    };
  }

  /**
   * Extract image links from HTML markup with theme filtering
   */
  /**
   * Extract image links from HTML markup with theme filtering and lazy loading support
   */
  extractImagesFromHtml(html, pageBaseUrl = null, options = {}) {
    const base = pageBaseUrl || this.baseUrl;
    const urls = new Map();

    const normalizeUrl = (raw) => {
      if (!raw) return null;
      let s = raw.trim().replace(/&amp;/g, '&');
      if (!s) return null;
      if (s.startsWith('//')) s = `https:${s}`;
      else if (s.startsWith('/')) s = `${this.baseUrl}${s}`;
      else if (!s.startsWith('http://') && !s.startsWith('https://') && !s.startsWith('data:')) {
        try { s = new URL(s, base).href; } catch { return null; }
      }
      return s;
    };

    const isThemeChrome = (s) => {
      if (options.includeTheme) return false;
      return (
        s.includes('/theme/image.php/') ||
        s.includes('/pix/') ||
        s.includes('spacer.gif') ||
        s.includes('favicon') ||
        s.includes('monologo') ||
        /\/icon(?:\.png|\.svg|\.gif)?(?:\?|$)/i.test(s) ||
        /\/f\/(?:pdf|document|powerpoint|spreadsheet|archive)/i.test(s) ||
        s.includes('vsuseal') ||
        s.includes('brandlogo') ||
        s.includes('vsu%20logo') ||
        s.includes('vsu+logo')
      );
    };

    // 1. Process <img> tags (src, data-src, data-original, data-lazy-src, srcset)
    const imgRegex = /<img[^>]+>/gi;
    let imgTagMatch;
    while ((imgTagMatch = imgRegex.exec(html)) !== null) {
      const tag = imgTagMatch[0];
      const altMatch = tag.match(/alt=["']([^"']*)["']/i);
      const titleMatch = tag.match(/title=["']([^"']*)["']/i);
      const alt = altMatch ? altMatch[1].trim() : '';
      const title = titleMatch ? titleMatch[1].trim() : '';

      const srcMatch = tag.match(/src=["']([^"']+)["']/i);
      const dataSrcMatch = tag.match(/(?:data-src|data-original|data-lazy-src|data-url)=["']([^"']+)["']/i);
      const srcsetMatch = tag.match(/srcset=["']([^"']+)["']/i);

      const candidateUrls = [];
      if (dataSrcMatch) candidateUrls.push(dataSrcMatch[1]);
      if (srcMatch) candidateUrls.push(srcMatch[1]);
      if (srcsetMatch) {
        const parts = srcsetMatch[1].split(',').map(p => p.trim().split(/\s+/)[0]).filter(Boolean);
        candidateUrls.push(...parts);
      }

      for (const raw of candidateUrls) {
        const u = normalizeUrl(raw);
        if (u && !isThemeChrome(u) && !urls.has(u)) {
          urls.set(u, { url: u, alt, title });
        }
      }
    }

    // 2. Process <source srcset="..."> inside <picture>
    const sourceRegex = /<source[^>]+srcset=["']([^"']+)["'][^>]*>/gi;
    let sMatch;
    while ((sMatch = sourceRegex.exec(html)) !== null) {
      const parts = sMatch[1].split(',').map(p => p.trim().split(/\s+/)[0]).filter(Boolean);
      for (const raw of parts) {
        const u = normalizeUrl(raw);
        if (u && !isThemeChrome(u) && !urls.has(u)) {
          urls.set(u, { url: u, alt: '', title: '' });
        }
      }
    }

    // 3. Direct image links <a href="...png|jpg|jpeg|gif|webp|svg">
    const aImgRegex = /<a[^>]+href=["']([^"']+\.(?:png|jpe?g|gif|webp|svg|bmp)(?:\?[^"']*)?)["'][^>]*>([\s\S]*?)<\/a>/gi;
    let aMatch;
    while ((aMatch = aImgRegex.exec(html)) !== null) {
      const u = normalizeUrl(aMatch[1]);
      if (u && !isThemeChrome(u) && !urls.has(u)) {
        urls.set(u, { url: u, alt: aMatch[2].replace(/<[^>]+>/g, '').trim(), title: '' });
      }
    }

    return Array.from(urls.values());
  }

  /**
   * Extract and download embedded content images from a course, page, assignment, forum, or URL
   */
  async downloadImagesFromTarget(target, destDir = null, options = {}, { onDiscoveryFailureCount } = {}) {
    let targetUrl = String(target).trim();
    let targetType = 'url';
    let targetId = null;

    const courseMatch = targetUrl.match(/^(?:course|c)[:\/\s]+(\d+)$/i);
    const assignMatch = targetUrl.match(/^(?:assign|assignment|a)[:\/\s]+(\d+)$/i);
    const quizMatch = targetUrl.match(/^(?:quiz|q)[:\/\s]+(\d+)$/i);
    const pageMatch = targetUrl.match(/^(?:page|p)[:\/\s]+(\d+)$/i);
    const forumMatch = targetUrl.match(/^(?:forum|f)[:\/\s]+(\d+)$/i);
    const discussMatch = targetUrl.match(/^(?:discuss|discussion|d)[:\/\s]+(\d+)$/i);

    if (courseMatch) {
      targetType = 'course';
      targetId = courseMatch[1];
      targetUrl = `${this.baseUrl}/course/view.php?id=${targetId}`;
    } else if (assignMatch) {
      targetType = 'assign';
      targetId = assignMatch[1];
      targetUrl = `${this.baseUrl}/mod/assign/view.php?id=${targetId}`;
    } else if (quizMatch) {
      targetType = 'quiz';
      targetId = quizMatch[1];
      targetUrl = `${this.baseUrl}/mod/quiz/view.php?id=${targetId}`;
    } else if (pageMatch) {
      targetType = 'page';
      targetId = pageMatch[1];
      targetUrl = `${this.baseUrl}/mod/page/view.php?id=${targetId}`;
    } else if (forumMatch) {
      targetType = 'forum';
      targetId = forumMatch[1];
      targetUrl = `${this.baseUrl}/mod/forum/view.php?id=${targetId}`;
    } else if (discussMatch) {
      targetType = 'discuss';
      targetId = discussMatch[1];
      targetUrl = `${this.baseUrl}/mod/forum/discuss.php?d=${targetId}`;
    } else if (/^\d+$/.test(targetUrl)) {
      if (options.type === 'page' || options.page) {
        targetType = 'page';
        targetId = targetUrl;
        targetUrl = `${this.baseUrl}/mod/page/view.php?id=${targetId}`;
      } else if (options.type === 'assign' || options.assign) {
        targetType = 'assign';
        targetId = targetUrl;
        targetUrl = `${this.baseUrl}/mod/assign/view.php?id=${targetId}`;
      } else if (options.type === 'forum' || options.forum) {
        targetType = 'forum';
        targetId = targetUrl;
        targetUrl = `${this.baseUrl}/mod/forum/view.php?id=${targetId}`;
      } else if (options.type === 'discuss' || options.discuss) {
        targetType = 'discuss';
        targetId = targetUrl;
        targetUrl = `${this.baseUrl}/mod/forum/discuss.php?d=${targetId}`;
      } else if (options.type === 'quiz' || options.quiz) {
        targetType = 'quiz';
        targetId = targetUrl;
        targetUrl = `${this.baseUrl}/mod/quiz/view.php?id=${targetId}`;
      } else {
        targetType = 'course';
        targetId = targetUrl;
        targetUrl = `${this.baseUrl}/course/view.php?id=${targetId}`;
      }
    } else if (targetUrl.startsWith('/')) {
      targetUrl = `${this.baseUrl}${targetUrl}`;
    }

    const res = await this.fetchWithAuth(targetUrl);
    if (!res.ok) {
      throw new Error(`Failed to fetch page for image extraction (HTTP ${res.status})`);
    }

    const html = await res.text();
    assertAuthenticatedHtml(html);
    const titleMatch = html.match(/<h2[^>]*>([\s\S]*?)<\/h2>/i) ||
                       html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i) ||
                       html.match(/<title>([^<]+)<\/title>/i);
    const pageTitle = titleMatch ? decodeHtmlEntities(titleMatch[1].replace(/<[^>]+>/g, '').trim()) : 'VSUEE_Images';
    const sanitizedTitle = sanitizePathSegment(pageTitle, 'VSUEE_Images');
    const imgFolder = destDir ? expandHome(destDir) : resolveContainedPath(path.join(os.homedir(), 'Downloads', 'VSUEE'), sanitizedTitle, 'images');
    await fs.mkdir(imgFolder, { recursive: true });

    let htmlToParse = html;
    if (targetType === 'course' && options.section !== undefined && options.section !== null) {
      const wantedSection = String(options.section).trim();
      const sectionSplits = html.split(/<(?:li|section|div)\b[^>]*\bid=["']section-(\d+)["'][^>]*>/i);
      let matchedSection = '';
      for (let i = 1; i < sectionSplits.length; i += 2) {
        if (sectionSplits[i] === wantedSection) {
          matchedSection = sectionSplits[i + 1].split(/<footer\b|id=["']page-footer["']/i, 1)[0];
          break;
        }
      }
      htmlToParse = matchedSection;
    }

    let extractedList = this.extractImagesFromHtml(htmlToParse, targetUrl, options);
    let discoveryFailures = 0;
    const readChildImages = async (url) => {
      try {
        const response = await this.fetchWithAuth(url);
        if (response.ok) {
          const childHtml = await response.text();
          assertAuthenticatedHtml(childHtml);
          return this.extractImagesFromHtml(childHtml, url, options);
        }
      } catch {
        // A failed child read does not prevent scanning healthy siblings.
      }
      discoveryFailures++;
      return [];
    };

    // Deep scan: for courses, also extract embedded diagrams/figures from all page modules
    if (targetType === 'course' && options.deep && targetId) {
      try {
        const courseData = await this.getCourseContents(targetId);
        for (const sec of courseData.sections) {
          if (options.section !== undefined && options.section !== null && String(sec.number) !== String(options.section)) {
            continue;
          }
          for (const act of sec.activities) {
            if (act.type === 'page' && act.link) {
              for (const img of await readChildImages(act.link)) {
                if (!extractedList.some(e => e.url === img.url)) {
                  extractedList.push({ ...img, module: act.name });
                }
              }
            }
          }
        }
      } catch {
        discoveryFailures++;
      }
    }

    // Forum post scan: if target is a forum, scan discussions for embedded images
    if (targetType === 'forum') {
      const discussRegex = /<a[^>]+href=["']([^"']*discuss\.php\?d=(\d+)[^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi;
      const seenDiscuss = new Set();
      let dMatch;
      while ((dMatch = discussRegex.exec(html)) !== null) {
        let dUrl = dMatch[1].replace(/&amp;/g, '&');
        if (dUrl.startsWith('/')) dUrl = `${this.baseUrl}${dUrl}`;
        const dTitle = dMatch[3].replace(/<[^>]+>/g, '').trim();
        if (!seenDiscuss.has(dUrl)) {
          seenDiscuss.add(dUrl);
          for (const img of await readChildImages(dUrl)) {
            if (!extractedList.some(e => e.url === img.url)) {
              extractedList.push({
                ...img,
                module: dTitle ? `Discussion: ${dTitle}` : 'Forum Post',
              });
            }
          }
        }
      }
    }

    if (discoveryFailures) onDiscoveryFailureCount?.(discoveryFailures);

    const concurrency = Math.max(1, Math.min(16, parseInt(options.concurrency, 10) || 4));
    const downloaded = [];
    const transferErrorMessage = (error) => {
      if (isNativeError(error)) {
        try {
          const message = error.message;
          if (typeof message === 'string' && message.trim()) return message;
        } catch {
          // A custom error getter need not be readable.
        }
      }
      return 'Image transfer failed.';
    };

    const settled = await asyncPool(concurrency, extractedList, async (item, idx) => {
      const imgIndex = idx + 1;
      const defaultName = item.alt
        ? `${sanitizePathSegment(item.alt, 'image').slice(0, 30)}_${imgIndex}`
        : `image_${imgIndex}`;
      try {
        const result = await this.downloadResource(item.url, imgFolder, {
          isDir: true,
          uniqueNames: true,
          defaultName,
          ...options,
        });
        return {
          url: item.url,
          alt: item.alt,
          module: item.module,
          path: result.savedPath,
          size: result.size,
          skipped: result.skipped || false,
        };
      } catch (err) {
        return {
          url: item.url,
          alt: item.alt,
          module: item.module,
          error: transferErrorMessage(err),
        };
      }
    }, {
      onStart: options.onStart,
      onProgress: options.onProgress,
    });

    for (const res of settled) {
      if (res.status === 'fulfilled' && res.value) {
        downloaded.push(res.value);
      } else if (res.status === 'rejected') {
        downloaded.push({ error: transferErrorMessage(res.reason) });
      }
    }

    return {
      target: targetUrl,
      title: pageTitle,
      destination: imgFolder,
      totalFound: extractedList.length,
      downloadCount: downloaded.filter(d => !d.error && !d.skipped).length,
      skippedCount: downloaded.filter(d => d.skipped).length,
      errors: downloaded.filter(d => d.error),
      images: downloaded,
    };
  }

  /**
   * Alias for backward compatibility
   */
  async downloadCourseImages(courseIdOrUrl, destDir, options = {}) {
    return this.downloadImagesFromTarget(courseIdOrUrl, destDir, options);
  }
}


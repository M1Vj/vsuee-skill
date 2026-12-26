export function isIcsDate(value) {
  const match = typeof value === 'string' && /^(\d{4})(\d{2})(\d{2})$/.exec(value);
  if (!match || match[0] !== value) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return year > 0 && day > 0 && day <= days[month - 1];
}

// Keep TZIDs paired with their source rules; an IANA-looking ID may describe different rules.
const SAFE_ICS_TZID = /^\/?[A-Za-z0-9_.+-]+(?:\/[A-Za-z0-9_.+-]+)*$/;

function isIcsLocalDateTime(value) {
  const m = typeof value === 'string' && /^(\d{8})T([01]\d|2[0-3])([0-5]\d)([0-5]\d|60)$/.exec(value);
  return !!m && m[0] === value && isIcsDate(m[1]);
}

function isIcsUtcOffset(value) {
  const m = /^[+-](?:[01]\d|2[0-3])[0-5]\d(?:[0-5]\d)?$/.exec(value);
  return !!m && m[0] === value && !/^-0+$/.test(value);
}


function normalizeTimezoneRule(value) {
  const entries = new Map();
  for (const item of value.split(';')) {
    const pair = /^([A-Z]+)=([A-Z0-9,+-]+)$/.exec(item);
    if (!pair || entries.has(pair[1])) return null;
    const [ , key, val ] = pair;
    let valid;
    switch (key) {
      case 'FREQ': valid = val === 'YEARLY'; break;
      case 'UNTIL': valid = val.endsWith('Z') && isIcsLocalDateTime(val.slice(0, -1)); break;
      case 'INTERVAL': valid = /^\d{1,4}$/.test(val) && Number(val) > 0; break;
      case 'BYMONTH': valid = val.split(',').every(n => /^(?:0?[1-9]|1[0-2])$/.test(n)); break;
      case 'BYMONTHDAY':
        valid = val.split(',').every(n => /^[+-]?\d{1,2}$/.test(n) && Math.abs(Number(n)) >= 1 && Math.abs(Number(n)) <= 31);
        break;
      case 'BYDAY':
        valid = val.split(',').every(d => /^(?:[+-]?[1-5])?(?:MO|TU|WE|TH|FR|SA|SU)$/.test(d));
        break;
      default: return null;
    }
    if (!valid) return null;
    entries.set(key, val);
  }
  if (entries.get('FREQ') !== 'YEARLY') return null;
  entries.delete('FREQ');
  return ['FREQ=YEARLY', ...[...entries].map(([key, val]) => key + '=' + val)].join(';');
}

function utcOffsetSeconds(value) {
  const h = Number(value.slice(1, 3)), min = Number(value.slice(3, 5)), sec = Number(value.slice(5));
  return (value[0] === '-' ? -1 : 1) * (h * 3600 + min * 60 + sec);
}

function readNativeTimezone(lines) {
  const declaredIds = lines.flatMap(line => {
    const match = /^TZID(?:;(?:"[^"\r\n]*"|[^":\r\n])*)?:(.*)$/i.exec(line);
    return match ? [match[1]] : [];
  });
  const ids = [...new Set(declaredIds.filter(id => SAFE_ICS_TZID.test(id)))];
  const reject = { ids, lines: null };
  if (declaredIds.length !== 1 || ids.length !== 1 || lines.length > 512 ||
    lines.some(line => line.length > 16384)) return reject;
  const [id] = ids;

  const result = ['BEGIN:VTIMEZONE', 'TZID:' + id];
  const explicitTransitions = new Map();
  let explicitTransitionCount = 0;
  let observance = null;
  let count = 0;
  for (const line of lines) {
    if (/^TZID(?:;|:)/i.test(line)) {
      if (observance) return reject;
      continue;
    }
    const marker = /^(BEGIN|END):(STANDARD|DAYLIGHT)$/i.exec(line);
    if (marker) {
      const [ , verb, kind ] = marker.map(part => part.toUpperCase());
      if (verb === 'BEGIN') {
        if (observance) return reject;
        observance = { kind, fields: new Map(), dates: [] };
      } else {
        if (observance?.kind !== kind) return reject;
        const { fields, dates } = observance;
        if (!isIcsLocalDateTime(fields.get('DTSTART')) ||
          !isIcsUtcOffset(fields.get('TZOFFSETFROM') ?? '') || !isIcsUtcOffset(fields.get('TZOFFSETTO') ?? '')) return reject;
        const from = utcOffsetSeconds(fields.get('TZOFFSETFROM'));
        const to = utcOffsetSeconds(fields.get('TZOFFSETTO'));
        // Reject direct contradictions without trying to expand recurring observances.
        for (const group of [fields.get('DTSTART'), ...dates]) {
          for (const value of group.split(',')) {
            if (++explicitTransitionCount > 4096) return reject;
            const transition = value + '@' + from;
            if (explicitTransitions.has(transition) && explicitTransitions.get(transition) !== to) return reject;
            explicitTransitions.set(transition, to);
          }
        }
        result.push('BEGIN:' + kind, ...[...fields].map(([key, val]) => key + ':' + val),
          ...dates.map(val => 'RDATE:' + val), 'END:' + kind);
        observance = null;
        count++;
      }
      continue;
    }
    if (/^(?:COMMENT|TZNAME|LAST-MODIFIED|TZURL|X-LIC-LOCATION)(?:;[^:]*)?:/i.test(line) || line === '') continue;
    if (!observance) return reject;
    const field = /^(DTSTART|TZOFFSETFROM|TZOFFSETTO|RRULE|RDATE)(?:;VALUE=DATE-TIME)?:(.+)$/i.exec(line);
    if (!field) return reject;
    const key = field[1].toUpperCase();
    let val = field[2].toUpperCase();
    if (key === 'RDATE') {
      if (!val.split(',').every(isIcsLocalDateTime)) return reject;
      observance.dates.push(val);
    } else {
      if (observance.fields.has(key)) return reject;
      if (key === 'RRULE') {
        val = normalizeTimezoneRule(val);
        if (val === null) return reject;
      }
      observance.fields.set(key, val);
    }
  }
  return { ids, lines: count > 0 && !observance ? [...result, 'END:VTIMEZONE'] : null };
}

export function collectNativeCalendar(text) {
  const calendar = { zones: new Map(), events: [] };
  const invalid = () => ({ zones: new Map(), events: [], malformed: true });
  const stack = [];
  let lines = null;
  let calendars = 0;
  let hasCalendarVersion = false;
  let malformedEnvelope = false;
  for (const line of text.split(/\r?\n/)) {
    const marker = /^(BEGIN|END):([A-Z0-9-]+)$/i.exec(line);
    if (!marker) {
      if (lines) lines.push(line);
      else if (line.trim()) {
        if (!stack.length) malformedEnvelope = true;
        else if (stack.length === 1) {
          const property = /^([A-Z0-9-]+)(?:;[A-Z0-9-]+=(?:"[^"\r\n]*"|[^",:;\r\n]*)(?:,(?:"[^"\r\n]*"|[^",:;\r\n]*))*)*:(.*)$/i.exec(line);
          if (!property || /^(?:BEGIN|END)$/i.test(property[1])) malformedEnvelope = true;
          else if (property[1].toUpperCase() === 'VERSION') {
            if (hasCalendarVersion || property[2] !== '2.0') malformedEnvelope = true;
            hasCalendarVersion = property[2] === '2.0';
          }
        }
      }
      continue;
    }
    const verb = marker[1].toUpperCase();
    const kind = marker[2].toUpperCase();
    if (verb === 'BEGIN') {
      if (stack.length === 0 && (kind !== 'VCALENDAR' || ++calendars !== 1)) return invalid();
      if (stack.length === 1 && stack[0] === 'VCALENDAR' && (kind === 'VTIMEZONE' || kind === 'VEVENT')) {
        lines = [];
      } else if (lines) lines.push(line);
      if (stack.length >= 16) return invalid();
      stack.push(kind);
    } else {
      if (stack.at(-1) !== kind) return invalid();
      if (stack.length === 2 && lines) {
        if (kind === 'VTIMEZONE') {
          const zone = readNativeTimezone(lines);
          for (const id of zone.ids) calendar.zones.set(id, calendar.zones.has(id) ? null : zone.lines);
        } else if (kind === 'VEVENT') {
          calendar.events.push(lines.join('\r\n'));
        }
        lines = null;
      } else if (lines) lines.push(line);
      stack.pop();
    }
  }
  if (stack.length || calendars !== 1) return invalid();
  // A balanced wrapper alone is not evidence of a successfully read empty calendar.
  // Preserve usable event blocks even if the surrounding properties are damaged.
  if (malformedEnvelope || (!hasCalendarVersion && !calendar.events.length)) calendar.malformed = true;
  return calendar;
}

export function readIcsTzid(property) {
  const params = property?.parameters.match(/;(?:"[^"\r\n]*"|[^;"\r\n])*/g) ?? [];
  const ids = params.filter(part => /^;TZID=/i.test(part)).map(part => part.slice(6));
  if (!ids.length) return undefined;
  if (ids.length !== 1) return null;
  const id = ids[0].replace(/^"([^"]+)"$/, '$1');
  return SAFE_ICS_TZID.test(id) ? id : null;
}

export function readIcsWallTime(property, zones) {
  if (!property) return null;
  const val = property.value.toUpperCase();
  const id = readIcsTzid(property);
  if (val.endsWith('Z')) {
    return id === undefined && isIcsLocalDateTime(val.slice(0, -1)) ? { val, floating: false } : null;
  }
  if (!isIcsLocalDateTime(val) || id === null || (id !== undefined && !zones.get(id))) return null;
  return { val, id, floating: id === undefined };
}

export function formatIcsWallTime(name, time) {
  return name + (time.id === undefined ? '' : ';TZID=' + time.id) + ':' + time.val;
}

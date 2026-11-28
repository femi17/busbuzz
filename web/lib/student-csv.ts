/**
 * Student CSV import — one strict, forgiving-where-safe reader shared by
 * Students → Bulk Import and the Student Map's CSV upload.
 *
 * Columns are matched by HEADER NAME (not position), so a re-ordered or
 * Excel-edited sheet still lands in the right fields; unknown headers are
 * rejected up front instead of silently shifting data. Handles Excel's BOM,
 * `;`/tab delimiters (some locales), quoted fields with commas/newlines.
 *
 * validateStudentRows() then checks every row against the school's real
 * routes and existing students so the preview can show exactly what will
 * be imported — and why anything won't — before the admin clicks Import.
 */

export type TripType = 'MORNING' | 'AFTERNOON' | 'BOTH';

export type StudentCsvRow = {
  /** 1-based line number in the file (header = 1) — for error messages. */
  line: number;
  name: string;
  className: string;
  address: string;
  routeName: string;
  tripRaw: string;
  parentName: string;
  parentEmail: string;
};

export type CheckedRow = StudentCsvRow & {
  tripType: TripType;
  routeId: string | null;
  /** Blocking problems — the row will not be imported. */
  errors: string[];
};

type Field = 'name' | 'className' | 'address' | 'routeName' | 'tripRaw' | 'parentName' | 'parentEmail';

// Normalised header (lowercase, letters/digits only) → field.
const HEADER_ALIASES: Record<string, Field> = {
  name: 'name', studentname: 'name', student: 'name', fullname: 'name', childname: 'name', pupilname: 'name', pupil: 'name',
  class: 'className', classname: 'className', grade: 'className', form: 'className', year: 'className', yeargroup: 'className',
  address: 'address', pickupaddress: 'address', homeaddress: 'address', pickup: 'address', pickuplocation: 'address',
  route: 'routeName', routename: 'routeName', busroute: 'routeName',
  trip: 'tripRaw', triptype: 'tripRaw', rides: 'tripRaw', runs: 'tripRaw', session: 'tripRaw',
  parentname: 'parentName', parent: 'parentName', guardianname: 'parentName', guardian: 'parentName', parentfullname: 'parentName',
  parentemail: 'parentEmail', email: 'parentEmail', guardianemail: 'parentEmail', parentsemail: 'parentEmail', emailaddress: 'parentEmail',
};

const REQUIRED: Field[] = ['name', 'className', 'address', 'routeName'];
const FIELD_LABEL: Record<Field, string> = {
  name: 'name', className: 'class', address: 'address', routeName: 'route',
  tripRaw: 'trip', parentName: 'parent_name', parentEmail: 'parent_email',
};

export const CSV_COLUMNS = ['name', 'class', 'address', 'route', 'trip', 'parent_name', 'parent_email'] as const;

/** Template with the school's REAL route names, so copied rows actually match. */
export function buildTemplate(routeNames: string[]): string {
  const r1 = routeNames[0] ?? 'Your Route Name';
  const r2 = routeNames[1] ?? r1;
  const q = (s: string) => (/[",\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  return [
    CSV_COLUMNS.join(','),
    ['Chidi Okafor', 'JSS1', '"14 Awolowo Road, Ikoyi, Lagos"', q(r1), 'both', 'Ngozi Okafor', 'ngozi.okafor@example.com'].join(','),
    ['Amina Bello', 'Primary 4', '"5 Broad Street, Lagos Island"', q(r2), 'morning', 'Musa Bello', 'musa.bello@example.com'].join(','),
  ].join('\r\n');
}

/** RFC 4180 records: quoted fields may contain the delimiter, "" and newlines. */
function parseRecords(text: string, delim: string): string[][] {
  const records: string[][] = [];
  let field = '';
  let record: string[] = [];
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else inQuotes = false;
      } else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === delim) { record.push(field.trim()); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      record.push(field.trim()); field = '';
      records.push(record); record = [];
    } else field += c;
  }
  record.push(field.trim());
  records.push(record);
  return records;
}

export function parseStudentCsv(raw: string): {
  rows: StudentCsvRow[];
  headerError: string | null;
  /** Extra columns (phone, notes…) that were ignored — shown to the admin, not an error. */
  ignoredColumns: string[];
} {
  const text = raw.replace(/^﻿/, ''); // Excel "CSV UTF-8" BOM
  const firstLine = text.split(/\r?\n/, 1)[0] ?? '';
  const delim = [',', ';', '\t'].reduce((best, d) =>
    firstLine.split(d).length > firstLine.split(best).length ? d : best, ',');

  // Records with line numbers (blank lines dropped but counted).
  const all = parseRecords(text, delim);
  const records: { line: number; cells: string[] }[] = [];
  let line = 0;
  for (const cells of all) {
    const start = line + 1; // a quoted address can span lines — report where the row STARTS
    line += 1 + cells.reduce((n, c) => n + (c.match(/\n/g)?.length ?? 0), 0);
    if (cells.every((c) => c === '')) continue;
    records.push({ line: start, cells });
  }
  if (records.length === 0) return { rows: [], headerError: 'The file is empty.', ignoredColumns: [] };

  const header = records[0].cells;
  const map: (Field | null)[] = [];
  const unknown: string[] = [];
  const seen = new Set<Field>();
  for (const h of header) {
    const key = h.toLowerCase().replace(/[^a-z0-9]/g, '');
    const field = HEADER_ALIASES[key] ?? null;
    if (!key) { map.push(null); continue; }
    if (!field) unknown.push(h);
    else if (seen.has(field)) unknown.push(`${h} (duplicate)`);
    map.push(field && !seen.has(field) ? field : null);
    if (field) seen.add(field);
  }
  const missing = REQUIRED.filter((f) => !seen.has(f));
  if (missing.length > 0) {
    // No recognisable heading at all = a headerless file; say so plainly.
    return {
      rows: [],
      headerError: seen.size === 0
        ? `The first row must be the column headings (${CSV_COLUMNS.join(', ')}). Download the template to start from the right layout.`
        : `Missing column${missing.length > 1 ? 's' : ''}: ${missing.map((f) => FIELD_LABEL[f]).join(', ')}. ` +
          `Expected headings: ${CSV_COLUMNS.join(', ')} — download the template to start from the right layout.`,
      ignoredColumns: [],
    };
  }

  const rows = records.slice(1).map(({ line: ln, cells }) => {
    const row: StudentCsvRow = {
      line: ln, name: '', className: '', address: '', routeName: '', tripRaw: '', parentName: '', parentEmail: '',
    };
    map.forEach((field, i) => {
      if (field) row[field] = (cells[i] ?? '').replace(/\s+/g, ' ').trim();
    });
    return row;
  });
  return { rows, headerError: null, ignoredColumns: unknown };
}

const TRIP_VALUES: Record<string, TripType> = {
  '': 'BOTH', both: 'BOTH', b: 'BOTH', all: 'BOTH', 'morning & afternoon': 'BOTH', 'morning and afternoon': 'BOTH',
  morning: 'MORNING', am: 'MORNING', m: 'MORNING', pickup: 'MORNING',
  afternoon: 'AFTERNOON', pm: 'AFTERNOON', a: 'AFTERNOON', dropoff: 'AFTERNOON', 'drop-off': 'AFTERNOON',
};

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
export const studentKey = (name: string, className: string) =>
  `${name.toLowerCase().replace(/\s+/g, ' ').trim()}|${className.toLowerCase().replace(/\s+/g, ' ').trim()}`;

export function validateStudentRows(
  rows: StudentCsvRow[],
  routes: { id: string; name: string }[],
  existing: { name: string; className: string }[],
): CheckedRow[] {
  const routeByName = new Map(routes.map((r) => [r.name.toLowerCase().trim(), r.id]));
  const existingKeys = new Set(existing.map((s) => studentKey(s.name, s.className)));
  const firstLineForKey = new Map<string, number>();

  return rows.map((row) => {
    const errors: string[] = [];
    if (!row.name) errors.push('Name is empty');
    if (!row.className) errors.push('Class is empty');
    if (!row.address) errors.push('Address is empty — the bus needs a pickup point');
    else if (row.address.length < 8 || !/[a-z]/i.test(row.address)) errors.push('Address looks incomplete');

    let routeId: string | null = null;
    if (!row.routeName) errors.push('Route is empty');
    else {
      routeId = routeByName.get(row.routeName.toLowerCase().trim()) ?? null;
      if (!routeId) {
        const near = row.routeName.length >= 3 && routes.find((r) =>
          r.name.toLowerCase().includes(row.routeName.toLowerCase()) ||
          row.routeName.toLowerCase().includes(r.name.toLowerCase()));
        errors.push(near ? `No route "${row.routeName}" — did you mean "${near.name}"?` : `No route named "${row.routeName}"`);
      }
    }

    const tripType = TRIP_VALUES[row.tripRaw.toLowerCase()];
    if (!tripType) errors.push(`Trip must be morning, afternoon or both (got "${row.tripRaw}")`);

    if (/@example\.com$/i.test(row.parentEmail)) errors.push('Example row from the template — delete it');
    else if (row.parentEmail && !EMAIL_RE.test(row.parentEmail)) errors.push(`Parent email "${row.parentEmail}" isn't valid`);
    if (row.parentEmail && !row.parentName) errors.push('Parent email given without a parent name');
    if (row.parentName && !row.parentEmail) errors.push('Parent name given without a parent email');

    if (row.name && row.className) {
      const key = studentKey(row.name, row.className);
      if (existingKeys.has(key)) errors.push('Already in BusBuzz (same name and class)');
      const first = firstLineForKey.get(key);
      if (first !== undefined) errors.push(`Duplicate of line ${first} in this file`);
      else firstLineForKey.set(key, row.line);
    }

    return { ...row, tripType: tripType ?? 'BOTH', routeId, errors };
  });
}

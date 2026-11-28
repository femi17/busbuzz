'use client';

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { Download, CheckCircle2, AlertCircle } from 'lucide-react';
import { createClient } from '@/lib/supabase';
import {
  buildTemplate,
  parseStudentCsv,
  validateStudentRows,
  type CheckedRow,
  type StudentCsvRow,
} from '@/lib/student-csv';

type ImportResult = {
  created: number;
  skipped: number;
  unmatchedRoutes: string[];
  duplicates?: string[];
  notLocated?: string[];
  parentsLinked?: number;
  parentErrors?: string[];
  emailsSent?: number;
  notEmailed?: string[];
};

const TRIP_LABEL = { MORNING: 'Morning', AFTERNOON: 'Afternoon', BOTH: 'Both' } as const;

const COLUMN_GUIDE: { col: string; required: boolean; help: string }[] = [
  { col: 'name', required: true, help: "Student's full name" },
  { col: 'class', required: true, help: 'e.g. JSS1, Primary 4' },
  { col: 'address', required: true, help: 'Full pickup address — street, area, Lagos' },
  { col: 'route', required: true, help: 'Exactly as named under Routes' },
  { col: 'trip', required: false, help: 'morning, afternoon or both (blank = both)' },
  { col: 'parent_name', required: false, help: 'With parent_email — gets a welcome email' },
  { col: 'parent_email', required: false, help: 'One parent per row; same email links siblings' },
];

export default function BulkImportStudentsPage() {
  const dropId = useId();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [routes, setRoutes] = useState<{ id: string; name: string }[]>([]);
  const [existing, setExisting] = useState<{ name: string; className: string }[]>([]);
  const [contextReady, setContextReady] = useState(false);
  const [rawRows, setRawRows] = useState<StudentCsvRow[]>([]);
  const [headerError, setHeaderError] = useState<string | null>(null);
  const [ignoredColumns, setIgnoredColumns] = useState<string[]>([]);
  const [fileName, setFileName] = useState<string | null>(null);
  const [isImporting, setIsImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [showOnlyProblems, setShowOnlyProblems] = useState(false);

  // The school's routes and current students — the preview checks against both.
  useEffect(() => {
    (async () => {
      const supabase = createClient();
      const [{ data: routeData }, { data: studentData }] = await Promise.all([
        supabase.from('routes').select('id, name').order('name'),
        supabase.from('students').select('name, class_name').eq('is_active', true),
      ]);
      setRoutes((routeData ?? []) as { id: string; name: string }[]);
      setExisting(((studentData ?? []) as { name: string; class_name: string }[])
        .map((s) => ({ name: s.name, className: s.class_name })));
      setContextReady(true);
    })();
  }, []);

  const checked: CheckedRow[] = useMemo(
    () => (contextReady ? validateStudentRows(rawRows, routes, existing) : []),
    [rawRows, routes, existing, contextReady],
  );
  const ready = checked.filter((r) => r.errors.length === 0);
  const problems = checked.filter((r) => r.errors.length > 0);
  const withParent = ready.filter((r) => r.parentEmail).length;
  const visible = showOnlyProblems ? problems : checked;

  function downloadTemplate() {
    const blob = new Blob(['﻿' + buildTemplate(routes.map((r) => r.name))], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'busbuzz-students-template.csv';
    a.click();
    URL.revokeObjectURL(url);
  }

  function readFile(file: File) {
    const reader = new FileReader();
    reader.onload = () => {
      const { rows, headerError: err, ignoredColumns: ignored } = parseStudentCsv(String(reader.result ?? ''));
      setIgnoredColumns(ignored);
      setRawRows(rows);
      setHeaderError(err ?? (rows.length === 0 ? 'No student rows found under the headings.' : null));
      setFileName(file.name);
      setResult(null);
      setImportError(null);
      setShowOnlyProblems(false);
    };
    reader.readAsText(file);
  }

  function handleFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (file) readFile(file);
  }

  function handleDrop(e: React.DragEvent<HTMLLabelElement>) {
    e.preventDefault();
    setIsDragging(false);
    const file = e.dataTransfer.files?.[0];
    if (file) readFile(file);
  }

  function handleCancel() {
    setRawRows([]);
    setHeaderError(null);
    setFileName(null);
    setResult(null);
    setImportError(null);
    if (fileInputRef.current) fileInputRef.current.value = '';
  }

  async function handleImport() {
    if (ready.length === 0) return;
    if (ready.length > 500) {
      setImportError(`That's ${ready.length} students — import at most 500 at a time. Split the file into smaller ones.`);
      return;
    }
    setIsImporting(true);
    setImportError(null);
    try {
      const supabase = createClient();
      const { data: sessionData } = await supabase.auth.getSession();
      const accessToken = sessionData.session?.access_token;
      const response = await fetch(`${process.env.NEXT_PUBLIC_SUPABASE_URL}/functions/v1/manage-student`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${accessToken}`,
          apikey: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
        },
        body: JSON.stringify({
          action: 'bulk',
          students: ready.map((r) => ({
            name: r.name,
            className: r.className,
            pickupAddress: r.address,
            routeName: r.routeName,
            tripType: r.tripType,
            parentName: r.parentEmail ? r.parentName : undefined,
            parentEmail: r.parentEmail || undefined,
          })),
        }),
      });
      if (!response.ok) {
        const errorBody = await response.json().catch(() => null);
        setImportError(errorBody?.error ?? 'Failed to import students');
        return;
      }
      const successBody = await response.json();
      setResult(successBody.data as ImportResult);
    } finally {
      setIsImporting(false);
    }
  }

  const hasFile = rawRows.length > 0 || !!headerError;

  return (
    <div className="max-w-[1200px] mx-auto">
      <div className="mb-6 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="font-heading font-bold text-[28px] tracking-tight text-ink">Bulk Import Students</h1>
          <p className="text-sm text-sub mt-1">Add many students (and their parents) from one spreadsheet</p>
        </div>
        <button
          type="button"
          onClick={downloadTemplate}
          disabled={!contextReady}
          className="flex items-center gap-2 rounded-[var(--radius-btn)] border border-rule px-4 py-2.5 text-sm font-medium text-ink hover:bg-canvas disabled:opacity-60 transition-colors duration-150 active:scale-95"
        >
          <Download size={15} strokeWidth={2} />
          Download Template
        </button>
      </div>

      <div className="mx-auto max-w-4xl bg-surface shadow-[var(--shadow-card)] rounded-[var(--radius-card)] p-6">
        {/* Format guide */}
        <div className="rounded-[var(--radius-btn)] bg-navy-light border border-navy/10 px-4 py-3">
          <p className="text-[12px] font-semibold text-navy mb-2">Columns — first row must be these headings (any order)</p>
          <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-1.5">
            {COLUMN_GUIDE.map(({ col, required, help }) => (
              <div key={col} className="flex items-baseline gap-2 min-w-0">
                <dt>
                  <code className="text-[12px] text-navy font-mono bg-navy/10 rounded px-1.5 py-0.5">{col}</code>
                </dt>
                <dd className="text-[11px] text-sub truncate">
                  {required ? <span className="font-semibold text-navy">required · </span> : 'optional · '}
                  {help}
                </dd>
              </div>
            ))}
          </dl>
          <p className="text-[11px] text-sub mt-2.5">
            {contextReady && routes.length > 0 ? (
              <>Your routes: <span className="font-medium text-ink">{routes.map((r) => r.name).join(' · ')}</span>. </>
            ) : contextReady ? (
              <span className="font-medium text-red">You have no routes yet — create routes before importing. </span>
            ) : null}
            Save from Excel or Google Sheets as <span className="font-medium">CSV</span>. Students already in BusBuzz are skipped, so re-uploading a file is safe.
          </p>
        </div>

        {importError && (
          <div className="mt-4 rounded-[var(--radius-btn)] bg-red-bg border border-red/30 text-red text-sm px-4 py-3">{importError}</div>
        )}

        {result ? (
          <div className="mt-5 flex flex-col gap-3">
            <div className="rounded-[var(--radius-btn)] bg-green-bg border border-green/20 text-green text-sm px-4 py-3">
              {result.created} {result.created === 1 ? 'student' : 'students'} imported.
              {!!result.parentsLinked && ` ${result.parentsLinked} parent ${result.parentsLinked === 1 ? 'link' : 'links'} created`}
              {!!result.emailsSent && `, ${result.emailsSent} welcome ${result.emailsSent === 1 ? 'email' : 'emails'} sent`}
              {!!result.parentsLinked && '.'}
            </div>
            {!!result.notLocated?.length && (
              <Notice tone="amber">
                Couldn&apos;t find these addresses on the map — open <b>Student Map</b> and drag their pin into place:{' '}
                {result.notLocated.join(', ')}
              </Notice>
            )}
            {!!result.notEmailed?.length && (
              <Notice tone="amber">
                Linked, but the welcome email couldn&apos;t be sent to {result.notEmailed.join(', ')}. Ask them to sign in at
                {' '}<b>app.busbuzz.com.ng</b> with that email.
              </Notice>
            )}
            {!!result.parentErrors?.length && (
              <Notice tone="red">Parents not added: {result.parentErrors.join(' · ')}</Notice>
            )}
            {(result.unmatchedRoutes.length > 0 || !!result.duplicates?.length) && (
              <Notice tone="amber">
                {result.skipped} skipped
                {result.unmatchedRoutes.length > 0 && <> — route not found: {result.unmatchedRoutes.join(', ')}</>}
                {!!result.duplicates?.length && <> — already in BusBuzz: {result.duplicates.join(', ')}</>}
              </Notice>
            )}
            <Link
              href="/dashboard/students?imported=1"
              className="mt-2 self-start rounded-[var(--radius-btn)] bg-amber px-4 py-2.5 text-sm font-semibold text-navy hover:brightness-110 active:scale-95 transition-all duration-150"
            >
              Back to Students
            </Link>
          </div>
        ) : !hasFile ? (
          <label
            htmlFor={dropId}
            onDrop={handleDrop}
            onDragOver={(e) => { e.preventDefault(); setIsDragging(true); }}
            onDragLeave={() => setIsDragging(false)}
            className={`mt-5 flex cursor-pointer flex-col items-center justify-center gap-2 rounded-[var(--radius-card)] border-2 border-dashed px-5 py-16 text-center transition-colors duration-150 ${isDragging ? 'border-amber bg-amber/5' : 'border-rule hover:border-amber'}`}
          >
            <p className="text-sm font-medium text-ink">Drop your CSV here</p>
            <p className="text-[12px] text-sub">or click to browse files</p>
            <input
              id={dropId}
              ref={fileInputRef}
              type="file"
              accept=".csv,text/csv"
              onChange={handleFileChange}
              className="sr-only"
            />
          </label>
        ) : (
          <div className="mt-5 flex flex-col gap-4">
            {fileName && (
              <p className="text-sm text-sub">
                File: <span className="font-medium text-ink">{fileName}</span>
              </p>
            )}

            {headerError ? (
              <Notice tone="red">{headerError}</Notice>
            ) : (
              <>
                <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-sm">
                  <span className="flex items-center gap-1.5 text-green font-medium">
                    <CheckCircle2 size={16} /> {ready.length} ready to import
                    {withParent > 0 && <span className="text-sub font-normal">({withParent} with a parent)</span>}
                  </span>
                  {problems.length > 0 && (
                    <>
                      <span className="flex items-center gap-1.5 text-red font-medium">
                        <AlertCircle size={16} /> {problems.length} {problems.length === 1 ? 'row needs' : 'rows need'} fixing
                      </span>
                      <label className="flex items-center gap-1.5 text-[12px] text-sub cursor-pointer">
                        <input type="checkbox" checked={showOnlyProblems} onChange={(e) => setShowOnlyProblems(e.target.checked)} />
                        Show only problems
                      </label>
                    </>
                  )}
                </div>
                {ignoredColumns.length > 0 && (
                  <p className="text-[12px] text-sub -mt-2">
                    Ignored column{ignoredColumns.length > 1 ? 's' : ''} (not used by BusBuzz):{' '}
                    <span className="font-medium text-ink">{ignoredColumns.join(', ')}</span>
                  </p>
                )}
                {problems.length > 0 && (
                  <p className="text-[12px] text-sub -mt-2">
                    Rows with problems are left out. Fix them in your spreadsheet and upload again — students already imported will be skipped automatically.
                  </p>
                )}

                <div className="rounded-[var(--radius-card)] border border-rule overflow-auto max-h-[60vh]">
                  <table className="w-full min-w-[820px] text-left text-sm">
                    <thead className="sticky top-0 z-[1]">
                      <tr className="bg-canvas border-b border-rule">
                        {['Line', 'Name', 'Class', 'Address', 'Route', 'Trip', 'Parent', 'Status'].map((h) => (
                          <th key={h} className="px-3 py-2.5 text-[11px] font-semibold text-sub uppercase tracking-widest whitespace-nowrap">{h}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {visible.map((row) => {
                        const bad = row.errors.length > 0;
                        return (
                          <tr key={row.line} className={`border-b border-rule last:border-0 align-top ${bad ? 'bg-red-bg/40' : 'bg-surface'}`}>
                            <td className="px-3 py-2 text-[12px] text-sub font-mono">{row.line}</td>
                            <td className="px-3 py-2 text-[13px] text-ink">{row.name || '—'}</td>
                            <td className="px-3 py-2 text-[13px] text-ink">{row.className || '—'}</td>
                            <td className="px-3 py-2 text-[13px] text-sub max-w-[220px]">{row.address || '—'}</td>
                            <td className="px-3 py-2 text-[13px] text-ink">{row.routeName || '—'}</td>
                            <td className="px-3 py-2 text-[13px] text-ink">{TRIP_LABEL[row.tripType]}</td>
                            <td className="px-3 py-2 text-[12px] text-sub max-w-[180px]">
                              {row.parentEmail ? (<>{row.parentName}<br />{row.parentEmail}</>) : '—'}
                            </td>
                            <td className="px-3 py-2 text-[12px]">
                              {bad ? (
                                <ul className="text-red flex flex-col gap-0.5">
                                  {row.errors.map((e) => <li key={e}>{e}</li>)}
                                </ul>
                              ) : (
                                <span className="text-green font-medium">Ready</span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </>
            )}

            <div className="flex justify-end gap-3">
              <button
                type="button"
                onClick={handleCancel}
                className="rounded-[var(--radius-btn)] border border-rule px-4 py-2.5 text-sm font-medium text-sub hover:bg-canvas transition-colors duration-150 active:scale-95"
              >
                {headerError ? 'Choose another file' : 'Cancel'}
              </button>
              {!headerError && (
                <button
                  type="button"
                  onClick={handleImport}
                  disabled={isImporting || ready.length === 0}
                  className="rounded-[var(--radius-btn)] bg-amber px-4 py-2.5 text-sm font-semibold text-navy hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-60 active:scale-95 transition-all duration-150"
                >
                  {isImporting
                    ? 'Importing… (finding addresses on the map)'
                    : `Import ${ready.length} ${ready.length === 1 ? 'Student' : 'Students'}`}
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function Notice({ tone, children }: { tone: 'amber' | 'red'; children: React.ReactNode }) {
  const cls = tone === 'red'
    ? 'bg-red-bg border-red/30 text-red'
    : 'bg-amber-light border-amber/30 text-amber-dark';
  return <div className={`rounded-[var(--radius-btn)] border text-sm px-4 py-3 ${cls}`}>{children}</div>;
}

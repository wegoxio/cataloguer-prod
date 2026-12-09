'use client';

import React, { useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, Download, FileSpreadsheet, RotateCcw, ShieldCheck, UploadCloud } from 'lucide-react';
import Button from '../../components/ui/button';
import { apiUpload, saveBlob } from '../../lib/api-client';

type Issue = { severity: 'ERROR' | 'WARNING'; code: string; message: string; excelRow?: number };
type RowPlan = { excelRow: number; productId: string | null; name: string; action: 'CREATE' | 'UPDATE' | 'UNCHANGED'; changes: string[] };
type Plan = {
  valid: boolean;
  digest: string;
  fileName: string;
  organization: { id: string; name: string };
  store: { id: string; name: string; slug: string };
  summary: {
    totalRows: number;
    creates: number;
    updates: number;
    unchanged: number;
    categoriesToCreate: number;
    categoryRenames: number;
    stockChanges: number;
    blankPricesPreserved: number;
    uncategorizedProducts: number;
  };
  issues: Issue[];
  rows: RowPlan[];
  categoriesToCreate: string[];
  generatedAt: string;
  executionId?: string;
  executedAt?: string;
};

const requiredColumns = [
  'Nombre del producto', 'Descripción', 'Categorías', 'Precio regular', 'Precio de oferta',
  'Stock disponible', 'SKU interno DesignHof', 'Código de proveedor', 'ID plataforma (no editar)',
];

const actionStyle = {
  CREATE: 'bg-blue-50 text-blue-700',
  UPDATE: 'bg-amber-50 text-amber-700',
  UNCHANGED: 'bg-emerald-50 text-emerald-700',
};
const actionLabel = { CREATE: 'Nuevo', UPDATE: 'Actualizar', UNCHANGED: 'Sin cambios' };

export function DesignhofMatrixImporter({ token }: { token: string }) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [plan, setPlan] = useState<Plan | null>(null);
  const [result, setResult] = useState<Plan | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState<'preview' | 'execute' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<'ALL' | RowPlan['action']>('ALL');

  const reset = () => {
    setFile(null); setPlan(null); setResult(null); setConfirmed(false); setError(null); setFilter('ALL');
    if (inputRef.current) inputRef.current.value = '';
  };

  const analyze = async (selected: File) => {
    if (!selected.name.toLowerCase().endsWith('.xlsx')) {
      setError('La matriz debe ser un archivo Excel .xlsx.');
      return;
    }
    setFile(selected); setPlan(null); setResult(null); setConfirmed(false); setError(null); setBusy('preview');
    try {
      const form = new FormData(); form.append('file', selected);
      const response = await apiUpload<{ data: Plan }>('/import/designhof-matrix/preview', form, { token });
      setPlan(response.data);
    } catch (reason: any) {
      setError(reason?.message ?? 'No se pudo analizar el archivo.');
    } finally { setBusy(null); }
  };

  const execute = async () => {
    if (!file || !plan || !confirmed || !plan.valid) return;
    setBusy('execute'); setError(null);
    try {
      const form = new FormData();
      form.append('file', file); form.append('expectedDigest', plan.digest); form.append('confirmed', 'true');
      const response = await apiUpload<{ data: Plan }>('/import/designhof-matrix/execute', form, { token });
      setResult(response.data); setPlan(response.data);
    } catch (reason: any) {
      setError(reason?.message ?? 'La importación falló. No se guardó ningún cambio.');
    } finally { setBusy(null); }
  };

  const downloadReport = () => {
    if (!result) return;
    saveBlob(new Blob([JSON.stringify(result, null, 2)], { type: 'application/json;charset=utf-8' }),
      `reporte-importacion-designhof-${result.executionId ?? 'resultado'}.json`);
  };

  const visibleRows = plan?.rows.filter((row) => filter === 'ALL' || row.action === filter) ?? [];

  return (
    <section className="overflow-hidden rounded-2xl border border-blue-200 bg-white shadow-sm">
      <header className="border-b border-blue-100 bg-gradient-to-r from-blue-50 via-white to-white p-5 sm:p-6">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex gap-3">
            <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-primary text-white"><FileSpreadsheet className="h-5 w-5" /></span>
            <div>
              <p className="text-[11px] font-bold uppercase tracking-[.16em] text-primary">Flujo recomendado</p>
              <h3 className="mt-1 text-lg font-bold text-slate-900">Actualizar catálogo con la matriz DesignHof</h3>
              <p className="mt-1 max-w-3xl text-sm text-slate-600">Previsualiza productos, precios, categorías y existencias antes de aplicar un único cambio atómico.</p>
            </div>
          </div>
          {(file || result) && <Button variant="secondary" onClick={reset}><RotateCcw className="h-4 w-4" /> Nueva importación</Button>}
        </div>
      </header>

      <div className="space-y-5 p-5 sm:p-6">
        {result ? (
          <div className="rounded-2xl border border-emerald-200 bg-emerald-50 p-5">
            <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex gap-3"><CheckCircle2 className="mt-0.5 h-6 w-6 text-emerald-600" /><div><h4 className="font-bold text-emerald-950">Importación completada y verificada</h4><p className="mt-1 text-sm text-emerald-800">Se aplicaron {result.summary.totalRows} filas. La operación completa quedó registrada con el ID {result.executionId}.</p></div></div>
              <Button variant="secondary" onClick={downloadReport}><Download className="h-4 w-4" /> Descargar reporte</Button>
            </div>
          </div>
        ) : !plan ? (
          <div
            className="flex min-h-52 cursor-pointer flex-col items-center justify-center rounded-2xl border-2 border-dashed border-slate-300 bg-slate-50 p-6 text-center transition hover:border-primary hover:bg-blue-50/40"
            onClick={() => !busy && inputRef.current?.click()}
            onDragOver={(event) => event.preventDefault()}
            onDrop={(event) => { event.preventDefault(); const dropped = event.dataTransfer.files[0]; if (dropped) void analyze(dropped); }}
          >
            <UploadCloud className="h-9 w-9 text-primary" />
            <p className="mt-3 font-semibold text-slate-900">{busy === 'preview' ? 'Analizando toda la matriz…' : 'Arrastra aquí la matriz actualizada'}</p>
            <p className="mt-1 text-sm text-slate-500">o selecciónala desde tu equipo · solo .xlsx</p>
            <input ref={inputRef} className="hidden" type="file" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" onChange={(event) => { const selected = event.target.files?.[0]; if (selected) void analyze(selected); }} />
          </div>
        ) : null}

        {error && <div role="alert" className="flex gap-3 rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-800"><AlertTriangle className="h-5 w-5 shrink-0" /><div><strong>No se realizó ningún cambio.</strong><p className="mt-1">{error}</p></div></div>}

        {plan && (
          <>
            <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
              {[
                ['Filas leídas', plan.summary.totalRows], ['Productos nuevos', plan.summary.creates],
                ['Por actualizar', plan.summary.updates], ['Sin cambios', plan.summary.unchanged], ['Cambios de stock', plan.summary.stockChanges],
              ].map(([label, value]) => <div key={label} className="rounded-xl border border-slate-200 bg-slate-50 p-4"><p className="text-xs font-medium text-slate-500">{label}</p><p className="mt-1 text-2xl font-bold text-slate-900">{value}</p></div>)}
            </div>

            {plan.issues.length > 0 && <div className="space-y-2">{plan.issues.map((issue, index) => <div key={`${issue.code}-${index}`} className={`rounded-xl border p-3 text-sm ${issue.severity === 'ERROR' ? 'border-red-200 bg-red-50 text-red-800' : 'border-amber-200 bg-amber-50 text-amber-800'}`}><strong>{issue.severity === 'ERROR' ? 'Error' : 'Advertencia'}{issue.excelRow ? ` · fila ${issue.excelRow}` : ''}:</strong> {issue.message}</div>)}</div>}

            <div className="rounded-2xl border border-slate-200">
              <div className="flex flex-col gap-3 border-b border-slate-200 p-4 sm:flex-row sm:items-center sm:justify-between">
                <div><h4 className="font-bold text-slate-900">Detalle de cambios</h4><p className="text-xs text-slate-500">{file?.name} · se muestran {visibleRows.length} filas</p></div>
                <div className="flex flex-wrap gap-2">{(['ALL', 'CREATE', 'UPDATE', 'UNCHANGED'] as const).map((value) => <button key={value} onClick={() => setFilter(value)} className={`rounded-lg px-3 py-1.5 text-xs font-medium ${filter === value ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}>{value === 'ALL' ? 'Todos' : actionLabel[value]}</button>)}</div>
              </div>
              <div className="max-h-80 overflow-auto">
                {visibleRows.map((row) => <div key={row.excelRow} className="grid gap-2 border-b border-slate-100 px-4 py-3 last:border-0 sm:grid-cols-[5rem_minmax(12rem,1fr)_2fr] sm:items-center"><span className={`w-fit rounded-full px-2.5 py-1 text-[11px] font-bold ${actionStyle[row.action]}`}>{actionLabel[row.action]}</span><div><p className="text-sm font-semibold text-slate-800">{row.name}</p><p className="text-xs text-slate-400">Fila {row.excelRow}</p></div><p className="text-xs text-slate-500">{row.changes.length ? row.changes.join(' · ') : 'Coincide exactamente con producción'}</p></div>)}
              </div>
            </div>

            {!result && <div className="rounded-2xl border border-slate-200 bg-slate-50 p-4 sm:p-5">
              <div className="flex gap-3"><ShieldCheck className="h-5 w-5 shrink-0 text-primary" /><div><h4 className="font-bold text-slate-900">Aplicación segura, completa e idempotente</h4><p className="mt-1 text-sm text-slate-600">Los productos ausentes del Excel permanecen intactos. Si una fila, el inventario o la verificación final falla, se revierte toda la operación. Volver a importar esta misma matriz producirá cero cambios.</p></div></div>
              <label className="mt-4 flex cursor-pointer items-start gap-3 rounded-xl bg-white p-3 text-sm text-slate-700"><input type="checkbox" className="mt-0.5 h-4 w-4" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} /><span>Revisé el resumen y autorizo reemplazar los datos de los productos incluidos con los valores de esta matriz.</span></label>
              <div className="mt-4 flex justify-end"><Button onClick={execute} isLoading={busy === 'execute'} disabled={!confirmed || !plan.valid}>{plan.valid ? `Aplicar ${plan.summary.creates + plan.summary.updates} cambios` : 'Corrige los errores del archivo'}</Button></div>
            </div>}
          </>
        )}

        <details className="rounded-xl border border-slate-200 p-4 text-sm text-slate-600"><summary className="cursor-pointer font-semibold text-slate-800">Formato exacto admitido</summary><p className="mt-3">La hoja debe llamarse <strong>Productos</strong> y conservar estas columnas:</p><div className="mt-2 flex flex-wrap gap-2">{requiredColumns.map((column) => <code key={column} className="rounded bg-slate-100 px-2 py-1 text-xs">{column}</code>)}</div><p className="mt-3 text-xs">El ID de plataforma identifica con precisión un producto existente y no debe editarse. Las categorías se separan con “|”. Un precio regular vacío conserva el precio existente.</p></details>
      </div>
    </section>
  );
}

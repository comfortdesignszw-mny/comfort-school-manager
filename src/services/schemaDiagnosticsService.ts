import { apiFetch } from './apiClient';

export type DiagnosticSeverity = 'pass' | 'warning' | 'error';

export interface SchemaConstraintCheck {
  kind: 'primary_key' | 'unique' | 'check' | 'not_null';
  target: string;
  expected: string;
  actual: string;
  status: DiagnosticSeverity;
  message?: string;
}

export interface SchemaForeignKeyCheck {
  from: string;
  refTable: string;
  refColumn: string;
  onDelete: string;
  status: DiagnosticSeverity;
  message?: string;
}

export interface SchemaIndexCheck {
  name: string;
  expectedUnique: boolean;
  actualUnique: boolean | null;
  expectedColumns: string[];
  actualColumns: string[];
  status: DiagnosticSeverity;
  message?: string;
}

export interface SchemaTableDiagnostic {
  name: string;
  exists: boolean;
  status: DiagnosticSeverity;
  columnCount: number;
  missingColumns: string[];
  legacyDriftIssues: string[];
  unexpectedNotNullColumns: string[];
  constraints: SchemaConstraintCheck[];
  foreignKeys: SchemaForeignKeyCheck[];
  indexes: SchemaIndexCheck[];
  orphanCount: number;
}

export interface SchemaForeignKeyViolation {
  table: string;
  parentTable: string;
  count: number;
}

export interface SchemaDiagnosticSummary {
  expectedTables: number;
  presentTables: number;
  missingTables: number;
  missingColumns: number;
  constraintIssues: number;
  foreignKeyIssues: number;
  foreignKeyViolations: number;
  indexIssues: number;
  legacyDriftTables: number;
  warnings: number;
  errors: number;
}

export interface SchemaDiagnosticReport {
  checkedAt: string;
  latencyMs: number;
  d1CallsUsed: number;
  overallStatus: 'healthy' | 'warning' | 'error';
  foreignKeysEnforced: boolean | null;
  summary: SchemaDiagnosticSummary;
  tables: SchemaTableDiagnostic[];
  orphanViolations: SchemaForeignKeyViolation[];
  recommendations: string[];
  repairAttempted?: boolean;
  repairError?: string;
}

export interface SchemaDiagnosticResponse {
  ok: boolean;
  offline?: boolean;
  noBackend?: boolean;
  authFailure?: boolean;
  status: number;
  report?: SchemaDiagnosticReport;
  error?: string;
}

export async function runD1SchemaDiagnostics(): Promise<SchemaDiagnosticResponse> {
  const res = await apiFetch<SchemaDiagnosticReport>('/api/diagnostics/schema', {
    method: 'GET',
    timeoutMs: 12000,
  });

  if (!res.ok || !res.data) {
    return {
      ok: false,
      offline: res.offline,
      noBackend: res.noBackend,
      authFailure: res.authFailure,
      status: res.status,
      error: res.error || 'Could not run D1 schema diagnostics.',
    };
  }

  return {
    ok: true,
    status: res.status,
    report: res.data,
  };
}

export async function repairD1SchemaAndVerify(): Promise<SchemaDiagnosticResponse> {
  const res = await apiFetch<SchemaDiagnosticReport>('/api/diagnostics/schema/repair', {
    method: 'POST',
    body: {},
    timeoutMs: 20000,
  });

  if (!res.ok || !res.data) {
    return {
      ok: false,
      offline: res.offline,
      noBackend: res.noBackend,
      authFailure: res.authFailure,
      status: res.status,
      error: res.error || 'Could not repair D1 schema.',
    };
  }

  return {
    ok: true,
    status: res.status,
    report: res.data,
  };
}

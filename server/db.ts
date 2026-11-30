import { createClient, type Client, type InValue, type ResultSet } from '@libsql/client/web';
import pg from 'pg';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { Pool, types } = pg;

// Parse PostgreSQL int8 (COUNT, SUM of ints) and numeric (ROUND, SUM) as JS numbers to match SQLite
types.setTypeParser(20, (val: string) => parseInt(val, 10));
types.setTypeParser(1700, (val: string) => parseFloat(val));

export interface RunResult {
  lastInsertRowid: number | bigint;
  changes: number;
}

export interface DbStatement {
  get<T = Record<string, unknown>>(...params: unknown[]): Promise<T | undefined>;
  all<T = Record<string, unknown>>(...params: unknown[]): Promise<T[]>;
  run(...params: unknown[]): Promise<RunResult>;
}

export interface DbExecutor {
  prepare(sql: string): DbStatement;
  exec(sql: string): Promise<void>;
}

const TABLES_WITHOUT_ID = new Set(['system_config', 'student_projects', 'class_enrollments']);

function getPostgresConnectionString(): string | null {
  const candidates = [
    process.env.SUPABASE_DB_URL,
    process.env.DATABASE_URL,
    process.env.POSTGRES_URL,
    process.env.POSTGRES_PRISMA_URL,
    process.env.POSTGRES_URL_NON_POOLING,
  ];
  for (const c of candidates) {
    const trimmed = c?.trim();
    if (trimmed) return trimmed;
  }
  return null;
}

function getTursoConfig(): { url: string; authToken?: string } | null {
  const url = (process.env.TURSO_DATABASE_URL || process.env.LIBSQL_URL || '').trim();
  if (!url) return null;
  const authToken = (process.env.TURSO_AUTH_TOKEN || process.env.LIBSQL_AUTH_TOKEN || '').trim();
  return authToken ? { url, authToken } : { url };
}

export function isPostgresConfigured(): boolean {
  return getPostgresConnectionString() !== null;
}

export function isTursoConfigured(): boolean {
  return !isPostgresConfigured() && getTursoConfig() !== null;
}

export function isCloudDbConfigured(): boolean {
  return isPostgresConfigured() || getTursoConfig() !== null;
}

export function isEphemeralServerless(): boolean {
  return (
    (process.env.VERCEL === '1' ||
      Boolean(process.env.VERCEL_ENV) ||
      Boolean(process.env.AWS_LAMBDA_FUNCTION_NAME)) &&
    !isCloudDbConfigured() &&
    !process.env.SQLITE_DATA_DIR?.trim()
  );
}

/**
 * Translates SQLite-flavored SQL queries (?, datetime('now'), date('now'), INSERT OR IGNORE)
 * into PostgreSQL-compatible SQL ($1, $2, ..., to_char(...), ON CONFLICT DO NOTHING, RETURNING id).
 */
export function translateSqliteToPostgres(rawSql: string, forRun = false): string {
  let out = '';
  let paramIdx = 1;
  let i = 0;

  // Outside single-quoted string literals, rewrite SQLite date/ignore tokens and '?' placeholders
  while (i < rawSql.length) {
    const ch = rawSql[i];
    if (ch === "'") {
      // Preserve single-quoted literal verbatim (except if preceded by datetime( or date( handled outside)
      out += ch;
      i++;
      while (i < rawSql.length) {
        const sc = rawSql[i];
        out += sc;
        i++;
        if (sc === "'" && rawSql[i] === "'") {
          out += rawSql[i];
          i++;
        } else if (sc === "'") {
          break;
        }
      }
      continue;
    }

    const rest = rawSql.slice(i);
    const dtMatch = rest.match(/^datetime\s*\(\s*'now'\s*\)/i);
    if (dtMatch && (i === 0 || !/[a-zA-Z0-9_]/.test(rawSql[i - 1]))) {
      out += `to_char(timezone('UTC', now()), 'YYYY-MM-DD HH24:MI:SS')`;
      i += dtMatch[0].length;
      continue;
    }

    const dMatch = rest.match(/^date\s*\(\s*'now'\s*\)/i);
    if (dMatch && (i === 0 || !/[a-zA-Z0-9_]/.test(rawSql[i - 1]))) {
      out += `to_char(timezone('UTC', now()), 'YYYY-MM-DD')`;
      i += dMatch[0].length;
      continue;
    }

    if (ch === '?') {
      out += `$${paramIdx++}`;
      i++;
      continue;
    }

    out += ch;
    i++;
  }

  let hadInsertIgnore = false;
  if (/^\s*INSERT\s+OR\s+IGNORE\s+INTO\b/i.test(out)) {
    hadInsertIgnore = true;
    out = out.replace(/^\s*INSERT\s+OR\s+IGNORE\s+INTO\b/i, 'INSERT INTO');
  }

  const trimmed = out.trim().replace(/;+$/, '');
  if (hadInsertIgnore && !/\bON\s+CONFLICT\b/i.test(trimmed)) {
    out = `${trimmed} ON CONFLICT DO NOTHING`;
  } else {
    out = trimmed;
  }

  if (forRun && /^\s*INSERT\b/i.test(out) && !/\bRETURNING\b/i.test(out)) {
    const tblMatch = out.match(/^\s*INSERT\s+INTO\s+([a-zA-Z0-9_]+)/i);
    const tblName = tblMatch?.[1]?.toLowerCase() ?? '';
    if (tblName && !TABLES_WITHOUT_ID.has(tblName)) {
      out = `${out} RETURNING id`;
    }
  }

  return out;
}

function sanitizePostgresConnectionString(rawConnStr: string): { connStr: string; isLocal: boolean } {
  let candidate = rawConnStr.trim();
  const protoMatch = candidate.match(/^(postgres(?:ql)?:\/\/)([^@]+)@(.+)$/i);
  if (protoMatch) {
    // Use the LAST '@' as host separator in case the password itself contains unencoded '@' or '#'
    const lastAt = candidate.lastIndexOf('@');
    const protoEnd = candidate.indexOf('://') + 3;
    const creds = candidate.slice(protoEnd, lastAt);
    const hostAndRest = candidate.slice(lastAt + 1);
    const colonIdx = creds.indexOf(':');
    if (colonIdx !== -1) {
      const user = creds.slice(0, colonIdx);
      const rawPass = creds.slice(colonIdx + 1);
      let decodedPass = rawPass;
      try {
        decodedPass = decodeURIComponent(rawPass);
      } catch {
        decodedPass = rawPass;
      }
      candidate = `${candidate.slice(0, protoEnd)}${user}:${encodeURIComponent(decodedPass)}@${hostAndRest}`;
    }
  }

  let isLocal = false;
  try {
    const parsed = new URL(candidate);
    isLocal = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
    if (!isLocal) {
      parsed.searchParams.delete('sslmode');
      candidate = parsed.toString();
    }
  } catch {
    isLocal = /@(localhost|127\.0\.0\.1)[:/]/i.test(candidate);
    if (!isLocal) {
      candidate = candidate.replace(/([?&])sslmode=[^&]*&?/gi, '$1').replace(/[?&]$/, '');
    }
  }
  return { connStr: candidate, isLocal };
}

function buildPostgresPool(rawConnStr: string): pg.Pool {
  const { connStr, isLocal } = sanitizePostgresConnectionString(rawConnStr);
  return new Pool({
    connectionString: connStr,
    ssl: isLocal ? false : { rejectUnauthorized: false },
    max: 5,
    idleTimeoutMillis: 10000,
    connectionTimeoutMillis: 10000,
  });
}

function resolveWritableDataDir(): string {
  const customDir = process.env.SQLITE_DATA_DIR?.trim();
  const isServerless =
    process.env.VERCEL === '1' ||
    Boolean(process.env.VERCEL_ENV) ||
    Boolean(process.env.AWS_LAMBDA_FUNCTION_NAME);

  const candidates = customDir
    ? [path.resolve(customDir), path.join(os.tmpdir(), 'instituto_ser_data')]
    : isServerless
      ? [path.join(os.tmpdir(), 'instituto_ser_data')]
      : [path.resolve(process.cwd(), 'data'), path.join(os.tmpdir(), 'instituto_ser_data')];

  for (const dir of candidates) {
    try {
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.accessSync(dir, fs.constants.W_OK);
      return dir;
    } catch {
      // Try next candidate if directory is read-only
    }
  }
  return os.tmpdir();
}

function normalizeTursoArgs(params: unknown[]): InValue[] {
  return params.map((p) => {
    if (p === undefined || p === null) return null;
    if (typeof p === 'string' || typeof p === 'number' || typeof p === 'bigint' || typeof p === 'boolean') {
      return p;
    }
    if (p instanceof Uint8Array) return p;
    return String(p);
  });
}

function normalizePgArgs(params: unknown[]): unknown[] {
  return params.map((p) => (p === undefined ? null : p));
}

function mapTursoRows<T>(result: ResultSet): T[] {
  const cols = result.columns;
  return result.rows.map((row) => {
    const obj: Record<string, unknown> = {};
    for (let i = 0; i < cols.length; i++) {
      const val = row[i];
      obj[cols[i]] = typeof val === 'bigint' ? Number(val) : val;
    }
    return obj as T;
  });
}

type LocalSqliteDb = {
  prepare(sql: string): {
    get(...args: unknown[]): unknown;
    all(...args: unknown[]): unknown[];
    run(...args: unknown[]): { lastInsertRowid: number | bigint; changes: number | bigint };
  };
  exec(sql: string): void;
};

let pgPool: pg.Pool | null = null;
let tursoClient: Client | null = null;
let localSqlitePromise: Promise<LocalSqliteDb> | null = null;

function getPgPool(): pg.Pool {
  if (!pgPool) {
    const connStr = getPostgresConnectionString();
    if (!connStr) {
      throw new Error('String de conexão PostgreSQL/Supabase não configurada.');
    }
    pgPool = buildPostgresPool(connStr);
  }
  return pgPool;
}

async function getTursoClient(): Promise<Client> {
  if (!tursoClient) {
    const cfg = getTursoConfig();
    if (!cfg) {
      throw new Error('TURSO_DATABASE_URL não configurada.');
    }
    tursoClient = createClient(cfg);
  }
  return tursoClient;
}

async function getLocalSqlite(): Promise<LocalSqliteDb> {
  if (!localSqlitePromise) {
    localSqlitePromise = (async () => {
      const { DatabaseSync } = await import('node:sqlite');
      const dataDir = resolveWritableDataDir();
      const dbPath = path.join(dataDir, 'instituto_ser.sqlite');
      const instance = new DatabaseSync(dbPath) as unknown as LocalSqliteDb;
      try {
        instance.exec('PRAGMA journal_mode = WAL;');
      } catch {
        // Fallback if WAL unsupported
      }
      instance.exec('PRAGMA foreign_keys = ON;');
      return instance;
    })();
  }
  return localSqlitePromise;
}

function makeLocalExecutor(local: LocalSqliteDb): DbExecutor {
  return {
    prepare(sql: string): DbStatement {
      const stmt = local.prepare(sql);
      return {
        async get<T = Record<string, unknown>>(...params: unknown[]) {
          return stmt.get(...params) as T | undefined;
        },
        async all<T = Record<string, unknown>>(...params: unknown[]) {
          return stmt.all(...params) as T[];
        },
        async run(...params: unknown[]) {
          const r = stmt.run(...params);
          return {
            lastInsertRowid: Number(r.lastInsertRowid ?? 0),
            changes: Number(r.changes ?? 0),
          };
        },
      };
    },
    async exec(sql: string) {
      local.exec(sql);
    },
  };
}

function makePgExecutor(queryable: pg.Pool | pg.PoolClient): DbExecutor {
  return {
    prepare(sql: string): DbStatement {
      return {
        async get<T = Record<string, unknown>>(...params: unknown[]): Promise<T | undefined> {
          const pgSql = translateSqliteToPostgres(sql, false);
          const res = await queryable.query(pgSql, normalizePgArgs(params));
          return res.rows[0] as T | undefined;
        },
        async all<T = Record<string, unknown>>(...params: unknown[]): Promise<T[]> {
          const pgSql = translateSqliteToPostgres(sql, false);
          const res = await queryable.query(pgSql, normalizePgArgs(params));
          return res.rows as T[];
        },
        async run(...params: unknown[]): Promise<RunResult> {
          const pgSql = translateSqliteToPostgres(sql, true);
          const res = await queryable.query(pgSql, normalizePgArgs(params));
          const rowId = (res.rows[0] as { id?: number | string } | undefined)?.id;
          return {
            lastInsertRowid: rowId != null ? Number(rowId) : 0,
            changes: res.rowCount ?? 0,
          };
        },
      };
    },
    async exec(sql: string): Promise<void> {
      const pgSql = translateSqliteToPostgres(sql, false);
      await queryable.query(pgSql);
    },
  };
}

export const db = {
  prepare(sql: string): DbStatement {
    return {
      async get<T = Record<string, unknown>>(...params: unknown[]): Promise<T | undefined> {
        if (isPostgresConfigured()) {
          return makePgExecutor(getPgPool()).prepare(sql).get<T>(...params);
        }
        if (isTursoConfigured()) {
          const client = await getTursoClient();
          const res = await client.execute({ sql, args: normalizeTursoArgs(params) });
          return mapTursoRows<T>(res)[0];
        }
        const local = await getLocalSqlite();
        return makeLocalExecutor(local).prepare(sql).get<T>(...params);
      },
      async all<T = Record<string, unknown>>(...params: unknown[]): Promise<T[]> {
        if (isPostgresConfigured()) {
          return makePgExecutor(getPgPool()).prepare(sql).all<T>(...params);
        }
        if (isTursoConfigured()) {
          const client = await getTursoClient();
          const res = await client.execute({ sql, args: normalizeTursoArgs(params) });
          return mapTursoRows<T>(res);
        }
        const local = await getLocalSqlite();
        return makeLocalExecutor(local).prepare(sql).all<T>(...params);
      },
      async run(...params: unknown[]): Promise<RunResult> {
        if (isPostgresConfigured()) {
          return makePgExecutor(getPgPool()).prepare(sql).run(...params);
        }
        if (isTursoConfigured()) {
          const client = await getTursoClient();
          const res = await client.execute({ sql, args: normalizeTursoArgs(params) });
          return {
            lastInsertRowid: Number(res.lastInsertRowid ?? 0),
            changes: res.rowsAffected,
          };
        }
        const local = await getLocalSqlite();
        return makeLocalExecutor(local).prepare(sql).run(...params);
      },
    };
  },

  async exec(sql: string): Promise<void> {
    if (isPostgresConfigured()) {
      await makePgExecutor(getPgPool()).exec(sql);
      return;
    }
    if (isTursoConfigured()) {
      const client = await getTursoClient();
      await client.executeMultiple(sql);
      return;
    }
    const local = await getLocalSqlite();
    local.exec(sql);
  },

  async transaction<T>(fn: (tx: DbExecutor) => Promise<T>): Promise<T> {
    if (isPostgresConfigured()) {
      const client = await getPgPool().connect();
      try {
        await client.query('BEGIN');
        const result = await fn(makePgExecutor(client));
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    }

    if (isTursoConfigured()) {
      const client = await getTursoClient();
      const tx = await client.transaction('write');
      const txExec: DbExecutor = {
        prepare(sql: string): DbStatement {
          return {
            async get<R = Record<string, unknown>>(...params: unknown[]) {
              const res = await tx.execute({ sql, args: normalizeTursoArgs(params) });
              return mapTursoRows<R>(res)[0];
            },
            async all<R = Record<string, unknown>>(...params: unknown[]) {
              const res = await tx.execute({ sql, args: normalizeTursoArgs(params) });
              return mapTursoRows<R>(res);
            },
            async run(...params: unknown[]) {
              const res = await tx.execute({ sql, args: normalizeTursoArgs(params) });
              return {
                lastInsertRowid: Number(res.lastInsertRowid ?? 0),
                changes: res.rowsAffected,
              };
            },
          };
        },
        async exec(sql: string) {
          await tx.executeMultiple(sql);
        },
      };
      try {
        const result = await fn(txExec);
        await tx.commit();
        return result;
      } catch (err) {
        await tx.rollback();
        throw err;
      }
    }

    const local = await getLocalSqlite();
    const localExec = makeLocalExecutor(local);
    local.exec('BEGIN;');
    try {
      const result = await fn(localExec);
      local.exec('COMMIT;');
      return result;
    } catch (err) {
      local.exec('ROLLBACK;');
      throw err;
    }
  },
};

async function initPostgresSchema(): Promise<void> {
  const pool = getPgPool();
  const nowDefault = `to_char(timezone('UTC', now()), 'YYYY-MM-DD HH24:MI:SS')`;
  const dateDefault = `to_char(timezone('UTC', now()), 'YYYY-MM-DD')`;

  await pool.query(`
    CREATE TABLE IF NOT EXISTS system_config (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS users (
      id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('admin','diretoria','financeiro','coordenacao_social','saude','psicologo','medico','professor','voluntario')),
      specialty TEXT,
      active INTEGER NOT NULL DEFAULT 1,
      approval_status TEXT NOT NULL DEFAULT 'aprovado',
      requested_role TEXT,
      approval_notes TEXT NOT NULL DEFAULT '',
      approved_by TEXT,
      approved_at TEXT,
      roles_json TEXT NOT NULL DEFAULT '[]',
      requested_roles_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL DEFAULT ${nowDefault},
      last_login_at TEXT
    );

    CREATE TABLE IF NOT EXISTS password_resets (
      id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used_at TEXT,
      created_at TEXT NOT NULL DEFAULT ${nowDefault}
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
      user_id INTEGER,
      user_name TEXT NOT NULL,
      user_role TEXT NOT NULL,
      action TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id TEXT,
      details TEXT NOT NULL,
      ip_address TEXT,
      created_at TEXT NOT NULL DEFAULT ${nowDefault}
    );

    CREATE TABLE IF NOT EXISTS families (
      id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
      responsible_name TEXT NOT NULL,
      responsible_phone TEXT NOT NULL,
      responsible_cpf TEXT UNIQUE,
      address TEXT NOT NULL,
      neighborhood TEXT NOT NULL,
      household_size INTEGER NOT NULL DEFAULT 1,
      working_members INTEGER NOT NULL DEFAULT 0,
      family_income DOUBLE PRECISION NOT NULL DEFAULT 0,
      vulnerability_level TEXT NOT NULL DEFAULT 'Moderada',
      vulnerability_notes TEXT NOT NULL DEFAULT '',
      assistance_history TEXT NOT NULL DEFAULT '',
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT ${nowDefault},
      updated_at TEXT NOT NULL DEFAULT ${nowDefault}
    );

    CREATE TABLE IF NOT EXISTS projects (
      id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      description TEXT NOT NULL,
      objective TEXT NOT NULL,
      target_audience TEXT NOT NULL,
      manager_name TEXT NOT NULL,
      start_date TEXT NOT NULL,
      end_date TEXT NOT NULL,
      planned_budget DOUBLE PRECISION NOT NULL DEFAULT 0,
      target_beneficiaries INTEGER NOT NULL DEFAULT 0,
      impact_indicator_label TEXT NOT NULL DEFAULT '',
      impact_indicator_value TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'Ativo',
      created_at TEXT NOT NULL DEFAULT ${nowDefault},
      updated_at TEXT NOT NULL DEFAULT ${nowDefault}
    );

    CREATE TABLE IF NOT EXISTS students (
      id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
      family_id INTEGER REFERENCES families(id) ON DELETE SET NULL,
      full_name TEXT NOT NULL,
      birth_date TEXT NOT NULL,
      cpf TEXT UNIQUE,
      rg TEXT,
      photo_url TEXT,
      address TEXT NOT NULL,
      school_name TEXT NOT NULL,
      school_year TEXT NOT NULL,
      school_shift TEXT NOT NULL DEFAULT 'Manhã',
      guardian_name TEXT NOT NULL,
      guardian_phone TEXT NOT NULL,
      family_composition TEXT NOT NULL DEFAULT '',
      household_size INTEGER NOT NULL DEFAULT 1,
      family_income DOUBLE PRECISION NOT NULL DEFAULT 0,
      working_members INTEGER NOT NULL DEFAULT 0,
      vulnerability_situation TEXT NOT NULL DEFAULT '',
      identified_needs TEXT NOT NULL DEFAULT '',
      assistance_history TEXT NOT NULL DEFAULT '',
      social_notes TEXT NOT NULL DEFAULT '',
      programs_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'ativo' CHECK (status IN ('ativo','inativo','aguardando_vaga','desligado')),
      entry_date TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT ${nowDefault},
      updated_at TEXT NOT NULL DEFAULT ${nowDefault}
    );

    CREATE TABLE IF NOT EXISTS student_projects (
      student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      enrolled_at TEXT NOT NULL DEFAULT ${dateDefault},
      PRIMARY KEY (student_id, project_id)
    );

    CREATE TABLE IF NOT EXISTS student_evolutions (
      id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
      student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
      author_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      author_name TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'Pedagógico',
      note TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT ${nowDefault}
    );

    CREATE TABLE IF NOT EXISTS patients (
      id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
      student_id INTEGER UNIQUE REFERENCES students(id) ON DELETE CASCADE,
      full_name TEXT NOT NULL,
      birth_date TEXT NOT NULL,
      cpf TEXT UNIQUE,
      guardian_name TEXT NOT NULL,
      contact_phone TEXT NOT NULL,
      responsible_professional TEXT NOT NULL,
      specialty TEXT NOT NULL,
      follow_up_status TEXT NOT NULL DEFAULT 'Em acompanhamento',
      blood_type TEXT NOT NULL DEFAULT '',
      emergency_contact TEXT NOT NULL DEFAULT '',
      clinical_allergies TEXT NOT NULL DEFAULT '',
      clinical_medications TEXT NOT NULL DEFAULT '',
      clinical_history TEXT NOT NULL DEFAULT '',
      school_observations TEXT NOT NULL DEFAULT '',
      family_dynamics TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT ${nowDefault},
      updated_at TEXT NOT NULL DEFAULT ${nowDefault}
    );

    CREATE TABLE IF NOT EXISTS appointments (
      id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
      patient_id INTEGER NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
      professional_name TEXT NOT NULL,
      specialty TEXT NOT NULL,
      scheduled_date TEXT NOT NULL,
      scheduled_time TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'Agendada',
      is_return INTEGER NOT NULL DEFAULT 0,
      referral_to TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT ${nowDefault},
      updated_at TEXT NOT NULL DEFAULT ${nowDefault}
    );

    CREATE TABLE IF NOT EXISTS medical_records (
      id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
      patient_id INTEGER NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
      appointment_id INTEGER REFERENCES appointments(id) ON DELETE SET NULL,
      author_id INTEGER NOT NULL,
      author_name TEXT NOT NULL,
      specialty TEXT NOT NULL,
      record_type TEXT NOT NULL DEFAULT 'Psicológico',
      checklist_json TEXT NOT NULL DEFAULT '{}',
      vitals_json TEXT NOT NULL DEFAULT '{}',
      evolution_text TEXT NOT NULL,
      professional_notes TEXT NOT NULL DEFAULT '',
      referrals TEXT NOT NULL DEFAULT '',
      lgpd_consent_verified INTEGER NOT NULL DEFAULT 1,
      recorded_at TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT ${nowDefault}
    );

    CREATE TABLE IF NOT EXISTS suppliers (
      id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
      legal_name TEXT NOT NULL,
      trade_name TEXT NOT NULL,
      document TEXT NOT NULL UNIQUE,
      commercial_contact TEXT NOT NULL,
      phone TEXT NOT NULL,
      email TEXT NOT NULL,
      address TEXT NOT NULL,
      category TEXT NOT NULL,
      bank_details TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'ativo',
      created_at TEXT NOT NULL DEFAULT ${nowDefault},
      updated_at TEXT NOT NULL DEFAULT ${nowDefault}
    );

    CREATE TABLE IF NOT EXISTS donors (
      id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
      name TEXT NOT NULL,
      document TEXT NOT NULL UNIQUE,
      phone TEXT NOT NULL,
      email TEXT NOT NULL,
      address TEXT NOT NULL,
      donor_type TEXT NOT NULL,
      frequency TEXT NOT NULL DEFAULT 'Mensal',
      status TEXT NOT NULL DEFAULT 'ativo',
      notes TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT ${nowDefault},
      updated_at TEXT NOT NULL DEFAULT ${nowDefault}
    );

    CREATE TABLE IF NOT EXISTS financial_transactions (
      id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
      type TEXT NOT NULL CHECK (type IN ('receita','despesa')),
      description TEXT NOT NULL,
      category TEXT NOT NULL,
      amount DOUBLE PRECISION NOT NULL,
      status TEXT NOT NULL,
      issue_date TEXT NOT NULL,
      due_date TEXT NOT NULL,
      settlement_date TEXT,
      payment_method TEXT NOT NULL,
      recurrence TEXT NOT NULL DEFAULT 'Única',
      cost_center TEXT NOT NULL DEFAULT 'Institucional',
      project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
      supplier_id INTEGER REFERENCES suppliers(id) ON DELETE SET NULL,
      donor_id INTEGER REFERENCES donors(id) ON DELETE SET NULL,
      receipt_ref TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT ${nowDefault},
      updated_at TEXT NOT NULL DEFAULT ${nowDefault}
    );

    CREATE TABLE IF NOT EXISTS financial_history (
      id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
      transaction_id INTEGER NOT NULL,
      changed_by TEXT NOT NULL,
      change_type TEXT NOT NULL,
      previous_json TEXT,
      new_json TEXT,
      changed_at TEXT NOT NULL DEFAULT ${nowDefault}
    );

    CREATE TABLE IF NOT EXISTS volunteers (
      id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
      full_name TEXT NOT NULL,
      birth_date TEXT,
      cpf TEXT NOT NULL UNIQUE,
      phone TEXT NOT NULL,
      email TEXT NOT NULL,
      area TEXT NOT NULL,
      education TEXT NOT NULL,
      availability TEXT NOT NULL,
      schedule_hours TEXT NOT NULL,
      project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
      entry_date TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'ativo',
      created_at TEXT NOT NULL DEFAULT ${nowDefault},
      updated_at TEXT NOT NULL DEFAULT ${nowDefault}
    );

    CREATE TABLE IF NOT EXISTS volunteer_hours (
      id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
      volunteer_id INTEGER NOT NULL REFERENCES volunteers(id) ON DELETE CASCADE,
      project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
      activity_date TEXT NOT NULL,
      hours DOUBLE PRECISION NOT NULL,
      activity_description TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT ${nowDefault}
    );

    CREATE TABLE IF NOT EXISTS activity_types (
      id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      category TEXT NOT NULL DEFAULT 'Educacional',
      description TEXT NOT NULL DEFAULT '',
      default_shift TEXT NOT NULL DEFAULT 'Manhã',
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT ${nowDefault},
      updated_at TEXT NOT NULL DEFAULT ${nowDefault}
    );

    CREATE TABLE IF NOT EXISTS attendance_classes (
      id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
      activity_type_id INTEGER REFERENCES activity_types(id) ON DELETE SET NULL,
      instructor_name TEXT NOT NULL,
      schedule_label TEXT NOT NULL,
      shift TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS class_enrollments (
      class_id INTEGER NOT NULL REFERENCES attendance_classes(id) ON DELETE CASCADE,
      student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
      PRIMARY KEY (class_id, student_id)
    );

    CREATE TABLE IF NOT EXISTS attendance_records (
      id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
      class_id INTEGER NOT NULL REFERENCES attendance_classes(id) ON DELETE CASCADE,
      student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
      date TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('presente','falta','justificada')),
      justification TEXT NOT NULL DEFAULT '',
      recorded_by TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT ${nowDefault},
      UNIQUE (class_id, student_id, date)
    );

    CREATE TABLE IF NOT EXISTS documents (
      id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
      title TEXT NOT NULL,
      category TEXT NOT NULL,
      person_type TEXT NOT NULL,
      person_id INTEGER,
      person_name TEXT NOT NULL DEFAULT '',
      project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
      access_level TEXT NOT NULL DEFAULT 'geral',
      file_name TEXT NOT NULL,
      file_mime TEXT NOT NULL,
      file_size INTEGER NOT NULL DEFAULT 0,
      file_data_url TEXT,
      uploaded_by TEXT NOT NULL,
      uploaded_at TEXT NOT NULL DEFAULT ${nowDefault}
    );

    CREATE TABLE IF NOT EXISTS events (
      id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
      title TEXT NOT NULL,
      event_date TEXT NOT NULL,
      event_time TEXT NOT NULL,
      location TEXT NOT NULL,
      project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
      description TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT ${nowDefault}
    );
  `);
}

export async function initSchema(): Promise<void> {
  if (isPostgresConfigured()) {
    await initPostgresSchema();
    return;
  }

  await db.exec(`
    CREATE TABLE IF NOT EXISTS system_config (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('admin','diretoria','financeiro','coordenacao_social','saude','psicologo','medico','professor','voluntario')),
      specialty TEXT,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_login_at TEXT
    );

    CREATE TABLE IF NOT EXISTS password_resets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      user_name TEXT NOT NULL,
      user_role TEXT NOT NULL,
      action TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id TEXT,
      details TEXT NOT NULL,
      ip_address TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS families (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      responsible_name TEXT NOT NULL,
      responsible_phone TEXT NOT NULL,
      responsible_cpf TEXT UNIQUE,
      address TEXT NOT NULL,
      neighborhood TEXT NOT NULL,
      household_size INTEGER NOT NULL DEFAULT 1,
      working_members INTEGER NOT NULL DEFAULT 0,
      family_income REAL NOT NULL DEFAULT 0,
      vulnerability_level TEXT NOT NULL DEFAULT 'Moderada',
      vulnerability_notes TEXT NOT NULL DEFAULT '',
      assistance_history TEXT NOT NULL DEFAULT '',
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS projects (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      description TEXT NOT NULL,
      objective TEXT NOT NULL,
      target_audience TEXT NOT NULL,
      manager_name TEXT NOT NULL,
      start_date TEXT NOT NULL,
      end_date TEXT NOT NULL,
      planned_budget REAL NOT NULL DEFAULT 0,
      target_beneficiaries INTEGER NOT NULL DEFAULT 0,
      impact_indicator_label TEXT NOT NULL DEFAULT '',
      impact_indicator_value TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'Ativo',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS students (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      family_id INTEGER REFERENCES families(id) ON DELETE SET NULL,
      full_name TEXT NOT NULL,
      birth_date TEXT NOT NULL,
      cpf TEXT UNIQUE,
      rg TEXT,
      photo_url TEXT,
      address TEXT NOT NULL,
      school_name TEXT NOT NULL,
      school_year TEXT NOT NULL,
      school_shift TEXT NOT NULL DEFAULT 'Manhã',
      guardian_name TEXT NOT NULL,
      guardian_phone TEXT NOT NULL,
      family_composition TEXT NOT NULL DEFAULT '',
      household_size INTEGER NOT NULL DEFAULT 1,
      family_income REAL NOT NULL DEFAULT 0,
      working_members INTEGER NOT NULL DEFAULT 0,
      vulnerability_situation TEXT NOT NULL DEFAULT '',
      identified_needs TEXT NOT NULL DEFAULT '',
      assistance_history TEXT NOT NULL DEFAULT '',
      social_notes TEXT NOT NULL DEFAULT '',
      programs_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'ativo' CHECK (status IN ('ativo','inativo','aguardando_vaga','desligado')),
      entry_date TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS student_projects (
      student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      enrolled_at TEXT NOT NULL DEFAULT (date('now')),
      PRIMARY KEY (student_id, project_id)
    );

    CREATE TABLE IF NOT EXISTS student_evolutions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
      author_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      author_name TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'Pedagógico',
      note TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS patients (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      student_id INTEGER UNIQUE REFERENCES students(id) ON DELETE CASCADE,
      full_name TEXT NOT NULL,
      birth_date TEXT NOT NULL,
      cpf TEXT UNIQUE,
      guardian_name TEXT NOT NULL,
      contact_phone TEXT NOT NULL,
      responsible_professional TEXT NOT NULL,
      specialty TEXT NOT NULL,
      follow_up_status TEXT NOT NULL DEFAULT 'Em acompanhamento',
      blood_type TEXT NOT NULL DEFAULT '',
      emergency_contact TEXT NOT NULL DEFAULT '',
      clinical_allergies TEXT NOT NULL DEFAULT '',
      clinical_medications TEXT NOT NULL DEFAULT '',
      clinical_history TEXT NOT NULL DEFAULT '',
      school_observations TEXT NOT NULL DEFAULT '',
      family_dynamics TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS appointments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      patient_id INTEGER NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
      professional_name TEXT NOT NULL,
      specialty TEXT NOT NULL,
      scheduled_date TEXT NOT NULL,
      scheduled_time TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'Agendada',
      is_return INTEGER NOT NULL DEFAULT 0,
      referral_to TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS medical_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      patient_id INTEGER NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
      appointment_id INTEGER REFERENCES appointments(id) ON DELETE SET NULL,
      author_id INTEGER NOT NULL,
      author_name TEXT NOT NULL,
      specialty TEXT NOT NULL,
      record_type TEXT NOT NULL DEFAULT 'Psicológico',
      checklist_json TEXT NOT NULL DEFAULT '{}',
      vitals_json TEXT NOT NULL DEFAULT '{}',
      evolution_text TEXT NOT NULL,
      professional_notes TEXT NOT NULL DEFAULT '',
      referrals TEXT NOT NULL DEFAULT '',
      lgpd_consent_verified INTEGER NOT NULL DEFAULT 1,
      recorded_at TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS suppliers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      legal_name TEXT NOT NULL,
      trade_name TEXT NOT NULL,
      document TEXT NOT NULL UNIQUE,
      commercial_contact TEXT NOT NULL,
      phone TEXT NOT NULL,
      email TEXT NOT NULL,
      address TEXT NOT NULL,
      category TEXT NOT NULL,
      bank_details TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'ativo',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS donors (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      document TEXT NOT NULL UNIQUE,
      phone TEXT NOT NULL,
      email TEXT NOT NULL,
      address TEXT NOT NULL,
      donor_type TEXT NOT NULL,
      frequency TEXT NOT NULL DEFAULT 'Mensal',
      status TEXT NOT NULL DEFAULT 'ativo',
      notes TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS financial_transactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT NOT NULL CHECK (type IN ('receita','despesa')),
      description TEXT NOT NULL,
      category TEXT NOT NULL,
      amount REAL NOT NULL,
      status TEXT NOT NULL,
      issue_date TEXT NOT NULL,
      due_date TEXT NOT NULL,
      settlement_date TEXT,
      payment_method TEXT NOT NULL,
      recurrence TEXT NOT NULL DEFAULT 'Única',
      cost_center TEXT NOT NULL DEFAULT 'Institucional',
      project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
      supplier_id INTEGER REFERENCES suppliers(id) ON DELETE SET NULL,
      donor_id INTEGER REFERENCES donors(id) ON DELETE SET NULL,
      receipt_ref TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS financial_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      transaction_id INTEGER NOT NULL,
      changed_by TEXT NOT NULL,
      change_type TEXT NOT NULL,
      previous_json TEXT,
      new_json TEXT,
      changed_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS volunteers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      full_name TEXT NOT NULL,
      birth_date TEXT,
      cpf TEXT NOT NULL UNIQUE,
      phone TEXT NOT NULL,
      email TEXT NOT NULL,
      area TEXT NOT NULL,
      education TEXT NOT NULL,
      availability TEXT NOT NULL,
      schedule_hours TEXT NOT NULL,
      project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
      entry_date TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'ativo',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS volunteer_hours (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      volunteer_id INTEGER NOT NULL REFERENCES volunteers(id) ON DELETE CASCADE,
      project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
      activity_date TEXT NOT NULL,
      hours REAL NOT NULL,
      activity_description TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS activity_types (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      category TEXT NOT NULL DEFAULT 'Educacional',
      description TEXT NOT NULL DEFAULT '',
      default_shift TEXT NOT NULL DEFAULT 'Manhã',
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS attendance_classes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
      activity_type_id INTEGER REFERENCES activity_types(id) ON DELETE SET NULL,
      instructor_name TEXT NOT NULL,
      schedule_label TEXT NOT NULL,
      shift TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS class_enrollments (
      class_id INTEGER NOT NULL REFERENCES attendance_classes(id) ON DELETE CASCADE,
      student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
      PRIMARY KEY (class_id, student_id)
    );

    CREATE TABLE IF NOT EXISTS attendance_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      class_id INTEGER NOT NULL REFERENCES attendance_classes(id) ON DELETE CASCADE,
      student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
      date TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('presente','falta','justificada')),
      justification TEXT NOT NULL DEFAULT '',
      recorded_by TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (class_id, student_id, date)
    );

    CREATE TABLE IF NOT EXISTS documents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      category TEXT NOT NULL,
      person_type TEXT NOT NULL,
      person_id INTEGER,
      person_name TEXT NOT NULL DEFAULT '',
      project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
      access_level TEXT NOT NULL DEFAULT 'geral',
      file_name TEXT NOT NULL,
      file_mime TEXT NOT NULL,
      file_size INTEGER NOT NULL DEFAULT 0,
      file_data_url TEXT,
      uploaded_by TEXT NOT NULL,
      uploaded_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      event_date TEXT NOT NULL,
      event_time TEXT NOT NULL,
      location TEXT NOT NULL,
      project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
      description TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);

  const volCols = await db.prepare(`PRAGMA table_info(volunteers)`).all<{ name: string }>();
  if (!volCols.some((c) => c.name === 'birth_date')) {
    await db.exec(`ALTER TABLE volunteers ADD COLUMN birth_date TEXT;`);
  }

  const classCols = await db.prepare(`PRAGMA table_info(attendance_classes)`).all<{ name: string }>();
  if (!classCols.some((c) => c.name === 'activity_type_id')) {
    await db.exec(`ALTER TABLE attendance_classes ADD COLUMN activity_type_id INTEGER REFERENCES activity_types(id) ON DELETE SET NULL;`);
  }

  const patCols = await db.prepare(`PRAGMA table_info(patients)`).all<{ name: string }>();
  const patAdditions: [string, string][] = [
    ['blood_type', `TEXT NOT NULL DEFAULT ''`],
    ['emergency_contact', `TEXT NOT NULL DEFAULT ''`],
    ['clinical_allergies', `TEXT NOT NULL DEFAULT ''`],
    ['clinical_medications', `TEXT NOT NULL DEFAULT ''`],
    ['clinical_history', `TEXT NOT NULL DEFAULT ''`],
    ['school_observations', `TEXT NOT NULL DEFAULT ''`],
    ['family_dynamics', `TEXT NOT NULL DEFAULT ''`],
  ];
  for (const [colName, colDef] of patAdditions) {
    if (!patCols.some((c) => c.name === colName)) {
      await db.exec(`ALTER TABLE patients ADD COLUMN ${colName} ${colDef};`);
    }
  }

  const medCols = await db.prepare(`PRAGMA table_info(medical_records)`).all<{ name: string }>();
  const medAdditions: [string, string][] = [
    ['record_type', `TEXT NOT NULL DEFAULT 'Psicológico'`],
    ['checklist_json', `TEXT NOT NULL DEFAULT '{}'`],
    ['vitals_json', `TEXT NOT NULL DEFAULT '{}'`],
  ];
  for (const [colName, colDef] of medAdditions) {
    if (!medCols.some((c) => c.name === colName)) {
      await db.exec(`ALTER TABLE medical_records ADD COLUMN ${colName} ${colDef};`);
    }
  }

  const usersMeta = await db
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'users'`)
    .get<{ sql: string }>();
  if (usersMeta && (!usersMeta.sql.includes("'psicologo'") || !usersMeta.sql.includes("'medico'"))) {
    await db.exec('PRAGMA foreign_keys = OFF;');
    try {
      await db.transaction(async (tx) => {
        await tx.exec(`
          CREATE TABLE users_new (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            email TEXT NOT NULL UNIQUE,
            password_hash TEXT NOT NULL,
            role TEXT NOT NULL CHECK (role IN ('admin','diretoria','financeiro','coordenacao_social','saude','psicologo','medico','professor','voluntario')),
            specialty TEXT,
            active INTEGER NOT NULL DEFAULT 1,
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            last_login_at TEXT
          );
          INSERT INTO users_new (id, name, email, password_hash, role, specialty, active, created_at, last_login_at)
          SELECT id, name, email, password_hash, role, specialty, active, created_at, last_login_at FROM users;
          DROP TABLE users;
          ALTER TABLE users_new RENAME TO users;
        `);
      });
    } finally {
      await db.exec('PRAGMA foreign_keys = ON;');
    }
  }

  const userCols = await db.prepare(`PRAGMA table_info(users)`).all<{ name: string }>();
  const userAdditions: [string, string][] = [
    ['approval_status', `TEXT NOT NULL DEFAULT 'aprovado'`],
    ['requested_role', `TEXT`],
    ['approval_notes', `TEXT NOT NULL DEFAULT ''`],
    ['approved_by', `TEXT`],
    ['approved_at', `TEXT`],
    ['roles_json', `TEXT NOT NULL DEFAULT '[]'`],
    ['requested_roles_json', `TEXT NOT NULL DEFAULT '[]'`],
  ];
  for (const [colName, colDef] of userAdditions) {
    if (!userCols.some((c) => c.name === colName)) {
      await db.exec(`ALTER TABLE users ADD COLUMN ${colName} ${colDef};`);
    }
  }

  await db.exec(
    `UPDATE users SET roles_json = '["' || role || '"]' WHERE roles_json IS NULL OR roles_json = '' OR roles_json = '[]';`
  );
  await db.exec(
    `UPDATE users SET requested_roles_json = '["' || requested_role || '"]'
     WHERE requested_role IS NOT NULL AND requested_role != '' AND (requested_roles_json IS NULL OR requested_roles_json = '' OR requested_roles_json = '[]');`
  );
}

export async function logAudit(params: {
  userId?: number | null;
  userName: string;
  userRole: string;
  action: string;
  entityType: string;
  entityId?: string | number | null;
  details: string;
  ipAddress?: string;
}): Promise<void> {
  await db
    .prepare(`
      INSERT INTO audit_logs (user_id, user_name, user_role, action, entity_type, entity_id, details, ip_address)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `)
    .run(
      params.userId ?? null,
      params.userName,
      params.userRole,
      params.action,
      params.entityType,
      params.entityId != null ? String(params.entityId) : null,
      params.details,
      params.ipAddress ?? null
    );
}

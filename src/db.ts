import Database from 'better-sqlite3';
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { accessSync, constants, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_BUILD_TAGS, DEFAULT_ENVIRONMENTS, DEFAULT_MAX_PACKAGE_BYTES, DEFAULT_SESSION_TTL_SECONDS } from './config.ts';
import type { LegacySettingsSeed } from './config.ts';
import { httpError, text } from './errors.ts';
import type { AppIconMime } from './logo.ts';

export type InstallAuthType = 'public' | 'password' | 'question';

export interface SystemSettingsRecord {
  admin_username: string;
  admin_password_hash: string;
  secret: string;
  session_version: number;
  site_name: string | null;
  site_footer: string | null;
  site_logo_show_name: boolean | null;
  public_base_url: string | null;
  allowed_origins: string[];
  environments: string[];
  build_tags: string[];
  max_package_bytes: number;
  session_ttl_seconds: number;
  time_zone: string | null;
  initialized_at: string;
  updated_at: string;
}

interface RawSystemSettingsRow {
  admin_username: string;
  admin_password_hash: string;
  secret: string;
  session_version: number;
  site_name: string | null;
  site_footer: string | null;
  site_logo_show_name: number | null;
  public_base_url: string | null;
  allowed_origins: string;
  environments: string;
  build_tags: string;
  max_package_bytes: number;
  session_ttl_seconds: number;
  time_zone: string | null;
  initialized_at: string;
  updated_at: string;
}

export interface SystemSettingsInitOptions {
  secret?: string;
  site_name?: string | null;
  site_footer?: string | null;
  site_logo_show_name?: boolean | null;
  public_base_url?: string | null;
  allowed_origins?: string[];
  environments?: string[];
  build_tags?: string[];
  max_package_bytes?: number;
  session_ttl_seconds?: number;
  time_zone?: string | null;
}

export interface SystemSettingsUpdatePatch {
  site_name?: string | null;
  site_footer?: string | null;
  site_logo_show_name?: boolean | null;
  public_base_url?: string | null;
  allowed_origins?: string[];
  environments?: string[];
  build_tags?: string[];
  max_package_bytes?: number;
  session_ttl_seconds?: number;
  time_zone?: string | null;
}

export interface AppRecord {
  id: string;
  name: string;
  description: string | null;
  ios_bundle_id: string | null;
  icon_mime: AppIconMime | null;
  icon_updated_at: string | null;
  install_auth_type: InstallAuthType;
  install_question: string | null;
  show_history: boolean;
  install_auth_updated_at: string;
  created_at: string;
  latest_published_at?: string | null;
}

export interface AppAdminRecord extends AppRecord {
  install_password: string | null;
  install_answer: string | null;
}

interface RawAppRow {
  id: string;
  name: string;
  description: string | null;
  ios_bundle_id: string | null;
  icon_mime: AppIconMime | null;
  icon_updated_at: string | null;
  install_auth_type: InstallAuthType;
  install_password_enc: string | null;
  install_question: string | null;
  install_answer_enc: string | null;
  show_history: number;
  install_auth_updated_at: string;
  created_at: string;
  latest_published_at?: string | null;
}

export interface ReleaseRecord {
  id: string;
  app_id: string;
  platform: 'android' | 'ios';
  environment: string | null;
  build_tag: string | null;
  display_version: string | null;
  build_version: string | null;
  bundle_id: string | null;
  release_notes: string | null;
  original_filename: string;
  size_bytes: number;
  published_at: string;
}

export interface AppInputOptions {
  ios_bundle_id?: unknown;
  install_auth_type?: unknown;
  install_password?: unknown;
  install_question?: unknown;
  install_answer?: unknown;
  show_history?: unknown;
}

function parseBoolFlag(value: unknown, fallback = false): boolean {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (value === 0) return false;
    if (value === 1) return true;
  }
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (['true', '1', 'on', 'yes'].includes(normalized)) return true;
    if (['false', '0', 'off', 'no'].includes(normalized)) return false;
  }
  throw httpError(400, 'INVALID_INPUT', 'error.invalidBool');
}

function parseInstallAuthType(value: unknown, fallback: InstallAuthType = 'public'): InstallAuthType {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'string' && (value === 'public' || value === 'password' || value === 'question')) {
    return value;
  }
  throw httpError(400, 'INVALID_INSTALL_AUTH', 'error.invalidInstallAuth');
}

function parseNonEmptyPassword(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw httpError(400, 'INSTALL_PASSWORD_REQUIRED', 'error.installPasswordRequired');
  }
  return value;
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

export class Store {
  private _db: Database.Database | null = null;
  private _system: SystemSettingsRecord | null = null;
  private _hasExistingData = false;
  readonly directory: string;

  constructor(directory: string, migrationSeed: LegacySettingsSeed = {}) {
    this.directory = directory;
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    accessSync(directory, constants.R_OK | constants.W_OK | constants.X_OK);
    const dbPath = join(directory, 'app.sqlite');
    if (!existsSync(dbPath)) {
      // 全新目录延迟建库，等待首次访问 /setup 提交后在单事务内初始化数据库。
      return;
    }
    const db = new Database(dbPath);
    try {
      this.configurePragmas(db);
      const version = Number(db.pragma('user_version', { simple: true }));
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[];
      if (version === 0 && tables.length === 0) {
        this._db = db;
        return;
      }
      if (![1, 2, 3, 4, 5].includes(version)) {
        throw new Error('Unsupported database schema');
      }
      if (version === 1) {
        this.upgradeV1ToV2(db);
      }
      if (version === 1 || version === 2) {
        db.prepare('SELECT id, name, description, created_at, ios_bundle_id FROM apps LIMIT 0').all();
        db.prepare('SELECT id, app_id, platform, environment, build_tag, display_version, build_version, bundle_id, release_notes, original_filename, size_bytes, published_at FROM releases LIMIT 0').all();
        this._db = db;
        this._hasExistingData = true;
        return;
      }
      if (version === 3) {
        this.upgradeV3ToV4(db, migrationSeed);
      }
      if (version === 3 || version === 4) {
        this.upgradeV4ToV5(db, migrationSeed);
      }
      // Schema v5：校验结构并加载系统初始化配置。
      db.prepare('SELECT id, admin_username, admin_password_hash, secret, session_version, site_name, site_footer, site_logo_show_name, public_base_url, allowed_origins, environments, build_tags, max_package_bytes, session_ttl_seconds, time_zone, initialized_at, updated_at FROM system_settings LIMIT 0').all();
      db.prepare('SELECT id, name, description, created_at, ios_bundle_id, icon_mime, icon_updated_at, install_auth_type, install_password_enc, install_question, install_answer_enc, show_history, install_auth_updated_at FROM apps LIMIT 0').all();
      db.prepare('SELECT id, app_id, platform, environment, build_tag, display_version, build_version, bundle_id, release_notes, original_filename, size_bytes, published_at FROM releases LIMIT 0').all();
      const row = db.prepare('SELECT admin_username, admin_password_hash, secret, session_version, site_name, site_footer, site_logo_show_name, public_base_url, allowed_origins, environments, build_tags, max_package_bytes, session_ttl_seconds, time_zone, initialized_at, updated_at FROM system_settings WHERE id = 1').get() as RawSystemSettingsRow | undefined;
      this._db = db;
      this._system = row ? this.mapSystem(row) : null;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  private mapSystem(row: RawSystemSettingsRow): SystemSettingsRecord {
    const environments = (row.environments ?? '').split(',').map(v => v.trim()).filter(Boolean);
    const buildTags = (row.build_tags ?? '').split(',').map(v => v.trim()).filter(Boolean);
    return {
      admin_username: row.admin_username,
      admin_password_hash: row.admin_password_hash,
      secret: row.secret,
      session_version: row.session_version,
      site_name: row.site_name ?? null,
      site_footer: row.site_footer ?? null,
      site_logo_show_name: row.site_logo_show_name === null || row.site_logo_show_name === undefined
        ? null
        : Boolean(row.site_logo_show_name),
      public_base_url: row.public_base_url ?? null,
      allowed_origins: (row.allowed_origins ?? '').split(',').map(v => v.trim()).filter(Boolean),
      environments: environments.length ? environments : [...DEFAULT_ENVIRONMENTS],
      build_tags: buildTags.length ? buildTags : [...DEFAULT_BUILD_TAGS],
      max_package_bytes: row.max_package_bytes,
      session_ttl_seconds: row.session_ttl_seconds,
      time_zone: row.time_zone ?? null,
      initialized_at: row.initialized_at,
      updated_at: row.updated_at,
    };
  }

  private configurePragmas(db: Database.Database) {
    const integrity = db.pragma('quick_check') as { quick_check: string }[];
    if (integrity.length !== 1 || integrity[0].quick_check !== 'ok') {
      throw new Error('Database integrity check failed');
    }
    db.pragma('foreign_keys = ON');
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = FULL');
  }

  private upgradeV1ToV2(db: Database.Database) {
    db.transaction(() => {
      // 仅升级已知首版结构，保留全部应用、发布 ID 及文件；未知结构不猜测修复。
      db.prepare('SELECT id, name, description, created_at FROM apps LIMIT 0').all();
      const conflicts = db.prepare("SELECT app_id FROM releases WHERE platform='ios' GROUP BY app_id HAVING COUNT(DISTINCT bundle_id) != 1 OR COUNT(*) != COUNT(NULLIF(trim(bundle_id),''))").all();
      if (conflicts.length) throw new Error('Existing iOS Bundle IDs conflict within an application');
      db.exec(`ALTER TABLE apps ADD COLUMN ios_bundle_id TEXT;
        UPDATE apps SET ios_bundle_id=(SELECT MIN(bundle_id) FROM releases WHERE app_id=apps.id AND platform='ios');
        PRAGMA user_version = 2;`);
    })();
  }

  private upgradeV3ToV4(db: Database.Database, seed: LegacySettingsSeed) {
    db.transaction(() => {
      db.prepare('SELECT id, admin_username, admin_password_hash, secret, session_version, initialized_at, updated_at FROM system_settings LIMIT 0').all();
      db.exec(`
        ALTER TABLE system_settings ADD COLUMN site_name TEXT;
        ALTER TABLE system_settings ADD COLUMN site_footer TEXT;
        ALTER TABLE system_settings ADD COLUMN site_logo_show_name INTEGER CHECK(site_logo_show_name IS NULL OR site_logo_show_name IN (0, 1));
        ALTER TABLE system_settings ADD COLUMN public_base_url TEXT;
        ALTER TABLE system_settings ADD COLUMN allowed_origins TEXT NOT NULL DEFAULT '';
        ALTER TABLE system_settings ADD COLUMN environments TEXT NOT NULL DEFAULT 'qa,stage';
        ALTER TABLE system_settings ADD COLUMN build_tags TEXT NOT NULL DEFAULT 'preview,development,adhoc';
        ALTER TABLE system_settings ADD COLUMN max_package_bytes INTEGER NOT NULL DEFAULT ${DEFAULT_MAX_PACKAGE_BYTES} CHECK(max_package_bytes > 0);
        ALTER TABLE system_settings ADD COLUMN session_ttl_seconds INTEGER NOT NULL DEFAULT ${DEFAULT_SESSION_TTL_SECONDS} CHECK(session_ttl_seconds > 0);
        ALTER TABLE apps ADD COLUMN icon_mime TEXT CHECK(icon_mime IS NULL OR icon_mime IN ('image/png','image/webp','image/jpeg'));
        ALTER TABLE apps ADD COLUMN icon_updated_at TEXT;
      `);
      const existing = db.prepare('SELECT id FROM system_settings WHERE id = 1').get();
      if (existing) {
        const logoFlag = seed.siteLogoShowName === undefined || seed.siteLogoShowName === null
          ? null
          : (seed.siteLogoShowName ? 1 : 0);
        db.prepare(`
          UPDATE system_settings SET
            site_name = ?,
            site_footer = ?,
            site_logo_show_name = ?,
            public_base_url = ?,
            allowed_origins = ?,
            max_package_bytes = ?,
            session_ttl_seconds = ?
          WHERE id = 1
        `).run(
          seed.siteName ?? null,
          seed.siteFooter ?? null,
          logoFlag,
          seed.publicBaseUrl ?? null,
          (seed.allowedOrigins ?? []).join(','),
          seed.maxPackageBytes ?? DEFAULT_MAX_PACKAGE_BYTES,
          seed.sessionTtlSeconds ?? DEFAULT_SESSION_TTL_SECONDS,
        );
      }
      db.exec('PRAGMA user_version = 4;');
    })();
  }

  private upgradeV4ToV5(db: Database.Database, seed: LegacySettingsSeed) {
    db.transaction(() => {
      db.prepare('SELECT id, admin_username, admin_password_hash, secret, session_version, site_name, site_footer, site_logo_show_name, public_base_url, allowed_origins, environments, build_tags, max_package_bytes, session_ttl_seconds, initialized_at, updated_at FROM system_settings LIMIT 0').all();
      db.exec('ALTER TABLE system_settings ADD COLUMN time_zone TEXT;');
      if (seed.timeZone) {
        const existing = db.prepare('SELECT id FROM system_settings WHERE id = 1').get();
        if (existing) {
          db.prepare('UPDATE system_settings SET time_zone = ? WHERE id = 1').run(seed.timeZone);
        }
      }
      db.exec('PRAGMA user_version = 5;');
    })();
  }

  get initialized(): boolean {
    return this._system !== null;
  }

  get hasExistingData(): boolean {
    return this._hasExistingData;
  }

  get db(): Database.Database {
    if (!this._db) throw httpError(503, 'SYSTEM_NOT_INITIALIZED', 'error.systemNotInitializedWizard');
    return this._db;
  }

  system(): SystemSettingsRecord {
    if (!this._system) throw httpError(503, 'SYSTEM_NOT_INITIALIZED', 'error.systemNotInitializedWizard');
    return this._system;
  }

  initialize(username: string, passwordHash: string, secretOrOptions?: string | SystemSettingsInitOptions): SystemSettingsRecord {
    if (this._system) {
      throw httpError(404, 'ALREADY_INITIALIZED', 'error.alreadyInitialized');
    }
    const opts: SystemSettingsInitOptions = typeof secretOrOptions === 'string'
      ? { secret: secretOrOptions }
      : (secretOrOptions ?? {});
    if (!this._db) {
      const db = new Database(join(this.directory, 'app.sqlite'));
      try {
        this.configurePragmas(db);
        this._db = db;
      } catch (error) {
        db.close();
        throw error;
      }
    }
    const now = new Date().toISOString();
    const secret = opts.secret || randomBytes(32).toString('base64');
    const siteName = opts.site_name ?? null;
    const siteFooter = opts.site_footer ?? null;
    const siteLogoShowName = opts.site_logo_show_name ?? null;
    const publicBaseUrl = opts.public_base_url ?? null;
    const allowedOrigins = opts.allowed_origins ?? [];
    const environments = opts.environments?.length ? [...opts.environments] : [...DEFAULT_ENVIRONMENTS];
    const buildTags = opts.build_tags?.length ? [...opts.build_tags] : [...DEFAULT_BUILD_TAGS];
    const maxPackageBytes = opts.max_package_bytes ?? DEFAULT_MAX_PACKAGE_BYTES;
    const sessionTtlSeconds = opts.session_ttl_seconds ?? DEFAULT_SESSION_TTL_SECONDS;
    const timeZone = opts.time_zone ?? null;
    const version = Number(this._db.pragma('user_version', { simple: true }));
    this._db.transaction(() => {
      if (version === 0) {
        this._db!.exec(`
          CREATE TABLE system_settings (
            id INTEGER PRIMARY KEY CHECK(id = 1),
            admin_username TEXT NOT NULL CHECK(length(trim(admin_username)) > 0),
            admin_password_hash TEXT NOT NULL,
            secret TEXT NOT NULL,
            session_version INTEGER NOT NULL DEFAULT 1 CHECK(session_version >= 1),
            site_name TEXT,
            site_footer TEXT,
            site_logo_show_name INTEGER CHECK(site_logo_show_name IS NULL OR site_logo_show_name IN (0, 1)),
            public_base_url TEXT,
            allowed_origins TEXT NOT NULL DEFAULT '',
            environments TEXT NOT NULL DEFAULT 'qa,stage' CHECK(length(trim(environments)) > 0),
            build_tags TEXT NOT NULL DEFAULT 'preview,development,adhoc' CHECK(length(trim(build_tags)) > 0),
            max_package_bytes INTEGER NOT NULL DEFAULT ${DEFAULT_MAX_PACKAGE_BYTES} CHECK(max_package_bytes > 0),
            session_ttl_seconds INTEGER NOT NULL DEFAULT ${DEFAULT_SESSION_TTL_SECONDS} CHECK(session_ttl_seconds > 0),
            time_zone TEXT,
            initialized_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
          CREATE TABLE apps (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL CHECK(length(trim(name)) > 0),
            description TEXT,
            created_at TEXT NOT NULL,
            ios_bundle_id TEXT,
            icon_mime TEXT CHECK(icon_mime IS NULL OR icon_mime IN ('image/png','image/webp','image/jpeg')),
            icon_updated_at TEXT,
            install_auth_type TEXT NOT NULL DEFAULT 'public' CHECK(install_auth_type IN ('public','password','question')),
            install_password_enc TEXT,
            install_question TEXT,
            install_answer_enc TEXT,
            show_history INTEGER NOT NULL DEFAULT 0 CHECK(show_history IN (0, 1)),
            install_auth_updated_at TEXT NOT NULL
          );
          CREATE TABLE releases (
            id TEXT PRIMARY KEY,
            app_id TEXT NOT NULL REFERENCES apps(id),
            platform TEXT NOT NULL CHECK(platform IN ('android','ios')),
            environment TEXT CHECK(environment IS NULL OR length(trim(environment)) > 0),
            build_tag TEXT CHECK(build_tag IS NULL OR length(trim(build_tag)) > 0),
            display_version TEXT,
            build_version TEXT,
            bundle_id TEXT,
            release_notes TEXT,
            original_filename TEXT NOT NULL,
            size_bytes INTEGER NOT NULL CHECK(size_bytes > 0),
            published_at TEXT NOT NULL,
            CHECK(platform != 'ios' OR (length(trim(build_version)) > 0 AND length(trim(bundle_id)) > 0 AND build_version IS NOT NULL AND bundle_id IS NOT NULL))
          );
          CREATE INDEX releases_app_time ON releases(app_id, published_at DESC, id DESC);
          PRAGMA user_version = 5;
        `);
      } else if (version === 2) {
        // 兼容既有 v2 数据库：保留全部应用、发版及包目录，平滑补齐系统表与应用安装控制字段。
        this._db!.exec(`
          CREATE TABLE system_settings (
            id INTEGER PRIMARY KEY CHECK(id = 1),
            admin_username TEXT NOT NULL CHECK(length(trim(admin_username)) > 0),
            admin_password_hash TEXT NOT NULL,
            secret TEXT NOT NULL,
            session_version INTEGER NOT NULL DEFAULT 1 CHECK(session_version >= 1),
            site_name TEXT,
            site_footer TEXT,
            site_logo_show_name INTEGER CHECK(site_logo_show_name IS NULL OR site_logo_show_name IN (0, 1)),
            public_base_url TEXT,
            allowed_origins TEXT NOT NULL DEFAULT '',
            environments TEXT NOT NULL DEFAULT 'qa,stage' CHECK(length(trim(environments)) > 0),
            build_tags TEXT NOT NULL DEFAULT 'preview,development,adhoc' CHECK(length(trim(build_tags)) > 0),
            max_package_bytes INTEGER NOT NULL DEFAULT ${DEFAULT_MAX_PACKAGE_BYTES} CHECK(max_package_bytes > 0),
            session_ttl_seconds INTEGER NOT NULL DEFAULT ${DEFAULT_SESSION_TTL_SECONDS} CHECK(session_ttl_seconds > 0),
            time_zone TEXT,
            initialized_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
          ALTER TABLE apps ADD COLUMN icon_mime TEXT CHECK(icon_mime IS NULL OR icon_mime IN ('image/png','image/webp','image/jpeg'));
          ALTER TABLE apps ADD COLUMN icon_updated_at TEXT;
          ALTER TABLE apps ADD COLUMN install_auth_type TEXT NOT NULL DEFAULT 'public';
          ALTER TABLE apps ADD COLUMN install_password_enc TEXT;
          ALTER TABLE apps ADD COLUMN install_question TEXT;
          ALTER TABLE apps ADD COLUMN install_answer_enc TEXT;
          ALTER TABLE apps ADD COLUMN show_history INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE apps ADD COLUMN install_auth_updated_at TEXT NOT NULL DEFAULT '';
          UPDATE apps SET install_auth_updated_at = created_at WHERE install_auth_updated_at = '';
          PRAGMA user_version = 5;
        `);
      } else if (version !== 5) {
        throw new Error('Unsupported database schema');
      }
      this._db!.prepare(`
        INSERT INTO system_settings (
          id, admin_username, admin_password_hash, secret, session_version,
          site_name, site_footer, site_logo_show_name, public_base_url,
          allowed_origins, environments, build_tags, max_package_bytes, session_ttl_seconds,
          time_zone, initialized_at, updated_at
        ) VALUES (1, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        username,
        passwordHash,
        secret,
        siteName,
        siteFooter,
        siteLogoShowName === null ? null : (siteLogoShowName ? 1 : 0),
        publicBaseUrl,
        allowedOrigins.join(','),
        environments.join(','),
        buildTags.join(','),
        maxPackageBytes,
        sessionTtlSeconds,
        timeZone,
        now,
        now,
      );
    })();
    this._hasExistingData = false;
    this._system = {
      admin_username: username,
      admin_password_hash: passwordHash,
      secret,
      session_version: 1,
      site_name: siteName,
      site_footer: siteFooter,
      site_logo_show_name: siteLogoShowName,
      public_base_url: publicBaseUrl,
      allowed_origins: [...allowedOrigins],
      environments: [...environments],
      build_tags: [...buildTags],
      max_package_bytes: maxPackageBytes,
      session_ttl_seconds: sessionTtlSeconds,
      time_zone: timeZone,
      initialized_at: now,
      updated_at: now,
    };
    return this._system;
  }

  updateSystemSettings(patch: SystemSettingsUpdatePatch): SystemSettingsRecord {
    const current = this.system();
    if ('environments' in patch && (!patch.environments || patch.environments.length === 0)) {
      throw httpError(400, 'ENVIRONMENTS_REQUIRED', 'error.environmentsRequired');
    }
    if ('build_tags' in patch && (!patch.build_tags || patch.build_tags.length === 0)) {
      throw httpError(400, 'BUILD_TAGS_REQUIRED', 'error.buildTagsRequired');
    }
    const next: SystemSettingsRecord = {
      ...current,
      site_name: 'site_name' in patch ? (patch.site_name ?? null) : current.site_name,
      site_footer: 'site_footer' in patch ? (patch.site_footer ?? null) : current.site_footer,
      site_logo_show_name: 'site_logo_show_name' in patch ? (patch.site_logo_show_name ?? null) : current.site_logo_show_name,
      public_base_url: 'public_base_url' in patch ? (patch.public_base_url ?? null) : current.public_base_url,
      allowed_origins: 'allowed_origins' in patch && patch.allowed_origins ? [...patch.allowed_origins] : current.allowed_origins,
      environments: 'environments' in patch && patch.environments ? [...patch.environments] : current.environments,
      build_tags: 'build_tags' in patch && patch.build_tags ? [...patch.build_tags] : current.build_tags,
      max_package_bytes: 'max_package_bytes' in patch && patch.max_package_bytes !== undefined ? patch.max_package_bytes : current.max_package_bytes,
      session_ttl_seconds: 'session_ttl_seconds' in patch && patch.session_ttl_seconds !== undefined ? patch.session_ttl_seconds : current.session_ttl_seconds,
      time_zone: 'time_zone' in patch ? (patch.time_zone ?? null) : current.time_zone,
      updated_at: new Date().toISOString(),
    };
    this.db.prepare(`
      UPDATE system_settings SET
        site_name = ?,
        site_footer = ?,
        site_logo_show_name = ?,
        public_base_url = ?,
        allowed_origins = ?,
        environments = ?,
        build_tags = ?,
        max_package_bytes = ?,
        session_ttl_seconds = ?,
        time_zone = ?,
        updated_at = ?
      WHERE id = 1
    `).run(
      next.site_name,
      next.site_footer,
      next.site_logo_show_name === null ? null : (next.site_logo_show_name ? 1 : 0),
      next.public_base_url,
      next.allowed_origins.join(','),
      next.environments.join(','),
      next.build_tags.join(','),
      next.max_package_bytes,
      next.session_ttl_seconds,
      next.time_zone,
      next.updated_at,
    );
    this._system = next;
    return this._system;
  }

  updateAdminCredentials(username: string, passwordHash?: string): SystemSettingsRecord {
    const current = this.system();
    const now = new Date().toISOString();
    const nextVersion = current.session_version + 1;
    const nextHash = passwordHash ?? current.admin_password_hash;
    this.db.prepare('UPDATE system_settings SET admin_username = ?, admin_password_hash = ?, session_version = ?, updated_at = ? WHERE id = 1')
      .run(username, nextHash, nextVersion, now);
    this._system = {
      ...current,
      admin_username: username,
      admin_password_hash: nextHash,
      session_version: nextVersion,
      updated_at: now,
    };
    return this._system;
  }

  resetAdminPassword(passwordHash: string): SystemSettingsRecord {
    const current = this.system();
    return this.updateAdminCredentials(current.admin_username, passwordHash);
  }

  close() {
    this._db?.close();
    this._db = null;
  }

  private credentialKey(): Buffer {
    // 独立基于数据库内置 secret 派生应用凭据加密密钥，避免外部 SESSION_SECRET 轮换导致已保存凭据无法解密。
    const root = Buffer.from(this.system().secret, 'base64');
    return Buffer.from(hkdfSync('sha256', root, '', 'app-build-shelf:app-install-credential', 32));
  }

  private encryptCredential(plain: string | null): string | null {
    if (plain === null) return null;
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.credentialKey(), iv);
    const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
  }

  private decryptCredential(encoded: string | null): string | null {
    if (!encoded) return null;
    const parts = encoded.split(':');
    if (parts.length !== 4 || parts[0] !== 'v1') throw new Error('Invalid encrypted credential format');
    const [, ivB64, tagB64, dataB64] = parts;
    const decipher = createDecipheriv('aes-256-gcm', this.credentialKey(), Buffer.from(ivB64, 'base64'));
    decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
    const plain = Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64')), decipher.final()]);
    return plain.toString('utf8');
  }

  private mapApp(row: RawAppRow): AppRecord {
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      ios_bundle_id: row.ios_bundle_id,
      icon_mime: row.icon_mime ?? null,
      icon_updated_at: row.icon_updated_at ?? null,
      install_auth_type: row.install_auth_type,
      install_question: row.install_question,
      show_history: Boolean(row.show_history),
      install_auth_updated_at: row.install_auth_updated_at,
      created_at: row.created_at,
      ...(row.latest_published_at !== undefined ? { latest_published_at: row.latest_published_at } : {}),
    };
  }

  private mapAdminApp(row: RawAppRow): AppAdminRecord {
    return {
      ...this.mapApp(row),
      install_password: this.decryptCredential(row.install_password_enc),
      install_answer: this.decryptCredential(row.install_answer_enc),
    };
  }

  private rawApp(id: string): RawAppRow {
    const row = this.db.prepare('SELECT * FROM apps WHERE id=?').get(id) as RawAppRow | undefined;
    if (!row) throw httpError(404, 'APP_NOT_FOUND', 'error.appNotFound');
    return row;
  }

  apps(): AppAdminRecord[] {
    const rows = this.db.prepare(`
      SELECT a.*, MAX(r.published_at) latest_published_at
      FROM apps a LEFT JOIN releases r ON r.app_id=a.id
      GROUP BY a.id ORDER BY a.created_at DESC, a.id DESC
    `).all() as RawAppRow[];
    return rows.map(row => this.mapAdminApp(row));
  }

  app(id: string): AppRecord {
    return this.mapApp(this.rawApp(id));
  }

  appAdmin(id: string): AppAdminRecord {
    return this.mapAdminApp(this.rawApp(id));
  }

  verifyAppInstallCredential(appId: string, credential: unknown): boolean {
    const row = this.rawApp(appId);
    if (row.install_auth_type === 'public') return true;
    if (typeof credential !== 'string') return false;
    if (row.install_auth_type === 'password') {
      const expected = this.decryptCredential(row.install_password_enc);
      if (expected === null) return false;
      return timingSafeEqual(sha256(credential), sha256(expected));
    }
    // 回答问题安装：去除首尾空白后严格区分大小写精确比对。
    const expected = this.decryptCredential(row.install_answer_enc);
    if (expected === null) return false;
    return timingSafeEqual(sha256(credential.trim()), sha256(expected));
  }

  createApp(name: unknown, description: unknown, iosBundleIdOrOptions?: unknown | AppInputOptions): AppAdminRecord {
    const clean = text(name);
    if (!clean) throw httpError(400, 'NAME_REQUIRED', 'error.nameRequired');
    const options: AppInputOptions = iosBundleIdOrOptions && typeof iosBundleIdOrOptions === 'object' && !Array.isArray(iosBundleIdOrOptions)
      ? (iosBundleIdOrOptions as AppInputOptions)
      : { ios_bundle_id: iosBundleIdOrOptions };
    const authType = parseInstallAuthType(options.install_auth_type, 'public');
    let passwordPlain: string | null = null;
    let question: string | null = null;
    let answerPlain: string | null = null;
    if (authType === 'password') {
      passwordPlain = parseNonEmptyPassword(options.install_password);
    } else if (authType === 'question') {
      question = text(options.install_question);
      answerPlain = text(options.install_answer);
      if (!question || !answerPlain) {
        throw httpError(400, 'INSTALL_QUESTION_REQUIRED', 'error.installQuestionRequired');
      }
    }
    const showHistory = parseBoolFlag(options.show_history, false);
    const now = new Date().toISOString();
    const id = randomUUID();
    this.db.prepare(`
      INSERT INTO apps (
        id, name, description, created_at, ios_bundle_id,
        install_auth_type, install_password_enc, install_question, install_answer_enc,
        show_history, install_auth_updated_at
      ) VALUES (
        @id, @name, @description, @created_at, @ios_bundle_id,
        @install_auth_type, @install_password_enc, @install_question, @install_answer_enc,
        @show_history, @install_auth_updated_at
      )
    `).run({
      id,
      name: clean,
      description: text(description),
      created_at: now,
      ios_bundle_id: text(options.ios_bundle_id),
      install_auth_type: authType,
      install_password_enc: this.encryptCredential(passwordPlain),
      install_question: question,
      install_answer_enc: this.encryptCredential(answerPlain),
      show_history: showHistory ? 1 : 0,
      install_auth_updated_at: now,
    });
    return this.appAdmin(id);
  }

  releases(appId: string): ReleaseRecord[] {
    this.rawApp(appId);
    return this.db.prepare('SELECT * FROM releases WHERE app_id=? ORDER BY published_at DESC,id DESC').all(appId) as ReleaseRecord[];
  }

  updateApp(id: string, body: Record<string, unknown>): AppAdminRecord {
    const currentRaw = this.rawApp(id);
    const current = this.mapAdminApp(currentRaw);
    this.allowedFields(body, [
      'name', 'description', 'ios_bundle_id',
      'install_auth_type', 'install_password', 'install_question', 'install_answer', 'show_history',
    ]);
    const name = 'name' in body ? text(body.name) : current.name;
    if (!name) throw httpError(400, 'NAME_REQUIRED', 'error.nameRequired');
    const description = 'description' in body ? text(body.description) : current.description;
    const bundle = 'ios_bundle_id' in body ? text(body.ios_bundle_id) : current.ios_bundle_id;
    if (current.ios_bundle_id && bundle !== current.ios_bundle_id) {
      throw httpError(400, 'BUNDLE_ID_FIXED', 'error.bundleIdFixed');
    }
    const authType = 'install_auth_type' in body
      ? parseInstallAuthType(body.install_auth_type, current.install_auth_type)
      : current.install_auth_type;
    let passwordPlain: string | null = null;
    let question: string | null = null;
    let answerPlain: string | null = null;
    if (authType === 'password') {
      const candidate = 'install_password' in body ? body.install_password : current.install_password;
      passwordPlain = parseNonEmptyPassword(candidate);
    } else if (authType === 'question') {
      question = 'install_question' in body ? text(body.install_question) : current.install_question;
      answerPlain = 'install_answer' in body ? text(body.install_answer) : current.install_answer;
      if (!question || !answerPlain) {
        throw httpError(400, 'INSTALL_QUESTION_REQUIRED', 'error.installQuestionRequired');
      }
    }
    const showHistory = 'show_history' in body
      ? parseBoolFlag(body.show_history, current.show_history)
      : current.show_history;

    const authChanged = authType !== current.install_auth_type
      || passwordPlain !== current.install_password
      || question !== current.install_question
      || answerPlain !== current.install_answer;
    const authUpdatedAt = authChanged ? new Date().toISOString() : current.install_auth_updated_at;

    this.db.prepare(`
      UPDATE apps SET
        name = ?, description = ?, ios_bundle_id = ?,
        install_auth_type = ?, install_password_enc = ?, install_question = ?, install_answer_enc = ?,
        show_history = ?, install_auth_updated_at = ?
      WHERE id = ?
    `).run(
      name,
      description,
      bundle,
      authType,
      this.encryptCredential(passwordPlain),
      question,
      this.encryptCredential(answerPlain),
      showHistory ? 1 : 0,
      authUpdatedAt,
      id,
    );
    return this.appAdmin(id);
  }

  updateAppIcon(id: string, iconMime: AppIconMime | null, updatedAt: string | null = iconMime ? new Date().toISOString() : null): AppAdminRecord {
    this.rawApp(id);
    this.db.prepare('UPDATE apps SET icon_mime = ?, icon_updated_at = ? WHERE id = ?').run(iconMime, updatedAt, id);
    return this.appAdmin(id);
  }

  updateRelease(id: string, body: Record<string, unknown>): ReleaseRecord {
    const current = this.release(id);
    const sys = this.system();
    const fields = ['environment', 'build_tag', 'display_version', 'build_version', 'release_notes'] as const;
    this.allowedFields(body, fields);
    const row = { ...current };
    for (const field of fields) if (field in body) row[field] = text(body[field]);
    // 编辑历史发版时允许保留该发版已存的历史旧标签，或更改为当前系统配置的选项 / 未指定。
    const validEnv = !row.environment || sys.environments.includes(row.environment) || row.environment === current.environment;
    const validTag = !row.build_tag || sys.build_tags.includes(row.build_tag) || row.build_tag === current.build_tag;
    if (!validEnv || !validTag) {
      throw httpError(400, 'INVALID_TAG', 'error.invalidTag');
    }
    if (row.platform === 'ios' && !row.build_version) {
      throw httpError(400, 'BUILD_VERSION_REQUIRED', 'error.buildVersionRequiredIos');
    }
    this.db.prepare('UPDATE releases SET environment=@environment, build_tag=@build_tag, display_version=@display_version, build_version=@build_version, release_notes=@release_notes WHERE id=@id').run(row);
    return this.release(id);
  }

  private allowedFields(body: Record<string, unknown>, fields: readonly string[]) {
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !fields.includes(key))) {
      throw httpError(400, 'INVALID_INPUT', 'error.disallowedFields');
    }
  }

  deleteApp(id: string) {
    this.rawApp(id);
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM releases WHERE app_id=?').run(id);
      this.db.prepare('DELETE FROM apps WHERE id=?').run(id);
    })();
  }

  deleteRelease(id: string) {
    this.release(id);
    this.db.prepare('DELETE FROM releases WHERE id=?').run(id);
  }

  release(id: string): ReleaseRecord {
    const row = this.db.prepare('SELECT * FROM releases WHERE id=?').get(id) as ReleaseRecord | undefined;
    if (!row) throw httpError(404, 'RELEASE_NOT_FOUND', 'error.releaseNotFound');
    return row;
  }

  publish(row: ReleaseRecord) {
    const app = this.app(row.app_id);
    if (row.platform === 'ios' && (!app.ios_bundle_id || row.bundle_id !== app.ios_bundle_id)) {
      throw httpError(400, 'BUNDLE_ID_MISMATCH', 'error.bundleIdMismatch');
    }
    this.db.transaction(() => this.db.prepare(`INSERT INTO releases VALUES (@id,@app_id,@platform,@environment,@build_tag,@display_version,@build_version,@bundle_id,@release_notes,@original_filename,@size_bytes,@published_at)`).run(row))();
  }
}

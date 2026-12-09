import { isAbsolute, resolve } from 'node:path';
import { isIP } from 'node:net';
import { fileURLToPath } from 'node:url';
import type { Request } from 'express';
import { httpError } from './errors.ts';
import { isValidTimeZone, parseLocale, parseTimeZone } from './i18n.ts';
import type { Locale, MessageKey } from './i18n.ts';
import type { Store } from './db.ts';

export const DEFAULT_MAX_PACKAGE_BYTES = 262144000; // 250 MiB
export const DEFAULT_SESSION_TTL_SECONDS = 604800; // 7 天
export const DEFAULT_ENVIRONMENTS = ['qa', 'stage'] as const;
export const DEFAULT_BUILD_TAGS = ['preview', 'development', 'adhoc'] as const;
export const MAX_PACKAGE_MIB_LIMIT = 10240; // 10 GiB
export const MAX_SESSION_TTL_DAYS = 365;
export const MAX_SITE_NAME_LENGTH = 80;
export const MAX_SITE_FOOTER_LENGTH = 200;
export const MAX_RELEASE_TAG_LENGTH = 32;
export const MAX_RELEASE_TAG_COUNT = 20;

const RELEASE_TAG_PATTERN = /^[A-Za-z][A-Za-z0-9._-]{0,31}$/;

export interface LegacySettingsSeed {
  siteName?: string | null;
  siteFooter?: string | null;
  siteLogoShowName?: boolean | null;
  publicBaseUrl?: string | null;
  allowedOrigins?: string[];
  maxPackageBytes?: number;
  sessionTtlSeconds?: number;
  timeZone?: string | null;
}

export interface Config {
  production: boolean;
  locale: Locale;
  /** 可选环境变量默认时区：null 表示跟随服务器时区；系统初始化后以数据库 system_settings.time_zone 为唯一配置源。 */
  timeZone: string | null;
  secret: Buffer | null;
  passwordResetEnabled: boolean;
  passwordResetSecret: string | null;
  /** 可选环境变量兜底白名单：与数据库 allowed_origins 取并集，便于换域名时运维救援。 */
  envAllowedOrigins: string[];
  dataDir: string;
  port: number;
  host: string;
  basePath: string;
  trustedProxies: string[];
  uploadTimeout: number;
  shutdownTimeout: number;
  /** 仅用于存量 v3 -> v4 启动自动迁移一次性回填旧环境变量，不作为运行时配置源。 */
  legacySeed: LegacySettingsSeed;
}

export function parseBasePath(raw: unknown): string {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') {
    throw new Error('BASE_PATH is invalid');
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '/') return '';
  const normalized = trimmed.endsWith('/') ? trimmed.slice(0, -1) : trimmed;
  if (
    !/^\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(normalized)
    || normalized.slice(1).split('/').some(segment => segment === '.' || segment === '..')
  ) {
    throw new Error('BASE_PATH is invalid');
  }
  return normalized;
}

export function withBasePath(path: string, basePath: string): string {
  return basePath ? `${basePath}${path}` : path;
}

export function stripBasePath(pathname: string, basePath: string): string {
  if (!basePath) return pathname;
  if (pathname === basePath) return '/';
  if (pathname.startsWith(`${basePath}/`)) return pathname.slice(basePath.length);
  return pathname;
}

export function isValidHttpOrigin(entry: string): boolean {
  let url: URL;
  try {
    url = new URL(entry);
  } catch {
    return false;
  }
  return ['http:', 'https:'].includes(url.protocol)
    && !url.hostname.includes('*')
    && !url.username
    && !url.password
    && url.pathname === '/'
    && !url.search
    && !url.hash
    && entry === url.origin;
}

export function parsePublicBaseUrl(raw: unknown, production: boolean): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') {
    throw httpError(400, 'INVALID_PUBLIC_BASE_URL', 'error.invalidPublicBaseUrl');
  }
  const input = raw.trim();
  if (!input) return null;
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw httpError(400, 'INVALID_PUBLIC_BASE_URL', 'error.invalidPublicBaseUrl');
  }
  const localHttp = !production && url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((!localHttp && url.protocol !== 'https:') || url.username || url.password || url.pathname !== '/' || url.search || url.hash || input !== url.origin) {
    throw httpError(400, 'INVALID_PUBLIC_BASE_URL', 'error.invalidPublicBaseUrlHttps');
  }
  return url.origin;
}

export function parseAllowedOrigins(raw: unknown, options: { allowEmpty?: boolean } = {}): string[] {
  let parts: string[];
  if (raw === undefined || raw === null) {
    parts = [];
  } else if (Array.isArray(raw)) {
    if (raw.some(item => typeof item !== 'string')) {
      throw httpError(400, 'INVALID_ALLOWED_ORIGINS', 'error.invalidAllowedOrigins');
    }
    parts = raw.map(item => item.trim());
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) {
      parts = [];
    } else {
      // 同时支持逗号与换行分隔，允许尾部空行但不允许逗号间出现空条目。
      parts = trimmed.split(/[\r\n,]+/).map(item => item.trim());
    }
  } else {
    throw httpError(400, 'INVALID_ALLOWED_ORIGINS', 'error.invalidAllowedOrigins');
  }

  if (parts.length === 0) {
    if (options.allowEmpty) return [];
    throw httpError(400, 'ALLOWED_ORIGINS_REQUIRED', 'error.allowedOriginsRequired');
  }

  const result: string[] = [];
  const seen = new Set<string>();
  for (const entry of parts) {
    if (!entry || !isValidHttpOrigin(entry)) {
      throw httpError(400, 'INVALID_ALLOWED_ORIGINS', 'error.invalidAllowedOrigins');
    }
    if (!seen.has(entry)) {
      seen.add(entry);
      result.push(entry);
    }
  }
  return result;
}

export function parseSiteLogoShowName(raw: unknown): boolean | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'number') {
    if (raw === 1) return true;
    if (raw === 0) return false;
    throw httpError(400, 'INVALID_LOGO_SHOW_NAME', 'error.invalidLogoShowName');
  }
  if (typeof raw === 'string') {
    const normalized = raw.trim().toLowerCase();
    if (!normalized || normalized === 'auto') return null;
    if (normalized === 'true' || normalized === '1' || normalized === 'show') return true;
    if (normalized === 'false' || normalized === '0' || normalized === 'hide') return false;
  }
  throw httpError(400, 'INVALID_LOGO_SHOW_NAME', 'error.invalidLogoShowName');
}

export function parseSiteText(raw: unknown, maxLength: number, errorCode: string, errorKey: MessageKey): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') throw httpError(400, errorCode, errorKey);
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length > maxLength || /[\r\n\x00-\x1f\x7f]/.test(trimmed)) {
    throw httpError(400, errorCode, errorKey);
  }
  return trimmed;
}

/**
 * 解析并校验后台「系统设置」或初始化提交的时区值；留空或 auto 返回 null（跟随服务器时区）。
 */
export function parseTimeZoneSetting(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') {
    throw httpError(400, 'INVALID_TIME_ZONE', 'error.invalidTimeZone');
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === 'auto') return null;
  if (!isValidTimeZone(trimmed)) {
    throw httpError(400, 'INVALID_TIME_ZONE', 'error.invalidTimeZone');
  }
  return trimmed;
}

/**
 * 解析并校验发版「环境」或「构建标签」配置列表：仅限英文 ASCII 标识符，去重保序，且每类至少保留 1 项。
 */
export function parseReleaseTagOptions(raw: unknown, kind: 'environments' | 'build_tags'): string[] {
  const isEnv = kind === 'environments';
  const requiredError = () => httpError(
    400,
    isEnv ? 'ENVIRONMENTS_REQUIRED' : 'BUILD_TAGS_REQUIRED',
    isEnv ? 'error.environmentsRequired' : 'error.buildTagsRequired',
  );
  const invalidError = () => httpError(
    400,
    isEnv ? 'INVALID_ENVIRONMENTS' : 'INVALID_BUILD_TAGS',
    isEnv ? 'error.invalidEnvironments' : 'error.invalidBuildTags',
  );

  if (raw === undefined || raw === null) throw requiredError();

  let parts: string[];
  if (Array.isArray(raw)) {
    if (raw.some(item => typeof item !== 'string')) throw invalidError();
    parts = raw.map(item => item.trim()).filter(Boolean);
  } else if (typeof raw === 'string') {
    parts = raw.split(/[\r\n,]+/).map(item => item.trim()).filter(Boolean);
  } else {
    throw invalidError();
  }

  if (parts.length === 0) throw requiredError();

  const result: string[] = [];
  const seen = new Set<string>();
  for (const entry of parts) {
    if (entry.length > MAX_RELEASE_TAG_LENGTH || !RELEASE_TAG_PATTERN.test(entry)) {
      throw invalidError();
    }
    if (!seen.has(entry)) {
      seen.add(entry);
      result.push(entry);
    }
  }
  if (result.length > MAX_RELEASE_TAG_COUNT) throw invalidError();
  return result;
}

function parseOptionalPositiveInt(raw: string | undefined, min = 1, max = Number.MAX_SAFE_INTEGER): number | undefined {
  const trimmed = raw?.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return undefined;
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < min || value > max) return undefined;
  return value;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const integer = (key: string, fallback: number, min = 1, max = Number.MAX_SAFE_INTEGER) => {
    const raw = env[key] ?? String(fallback);
    const value = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < min || value > max) {
      throw new Error(`${key} is invalid`);
    }
    return value;
  };
  const production = env.NODE_ENV !== 'development' && env.NODE_ENV !== 'test';

  // SESSION_SECRET 选填；若显式配置则严格校验至少 32 随机字节的标准 Base64 编码，留空时由首次安装自动生成入库。
  const encodedSecret = env.SESSION_SECRET?.trim();
  let secret: Buffer | null = null;
  if (encodedSecret) {
    const decoded = Buffer.from(encodedSecret, 'base64');
    if (decoded.length < 32 || decoded.toString('base64') !== encodedSecret) {
      throw new Error('SESSION_SECRET must be canonical base64 encoding of at least 32 random bytes');
    }
    secret = decoded;
  }

  // 密码重置默认关闭；开启时强制要求配置不少于 16 个字符的重置密钥。
  const rawResetEnabled = env.PASSWORD_RESET_ENABLED?.trim().toLowerCase();
  let passwordResetEnabled = false;
  if (rawResetEnabled === 'true') passwordResetEnabled = true;
  else if (!rawResetEnabled || rawResetEnabled === 'false') passwordResetEnabled = false;
  else throw new Error('PASSWORD_RESET_ENABLED must be true or false');

  let passwordResetSecret: string | null = null;
  if (passwordResetEnabled) {
    const rawResetSecret = env.PASSWORD_RESET_SECRET?.trim() ?? '';
    if (rawResetSecret.length < 16) {
      throw new Error('PASSWORD_RESET_SECRET must be at least 16 characters when PASSWORD_RESET_ENABLED=true');
    }
    passwordResetSecret = rawResetSecret;
  }

  // ALLOWED_ORIGINS 改为选填运维兜底；若在环境变量中显式填写则严格校验格式且不暴露输入值。
  let envAllowedOrigins: string[] = [];
  if (env.ALLOWED_ORIGINS !== undefined && env.ALLOWED_ORIGINS.trim() !== '') {
    const entries = env.ALLOWED_ORIGINS.split(',').map(value => value.trim());
    const seen = new Set<string>();
    for (const entry of entries) {
      if (!entry || !isValidHttpOrigin(entry)) {
        throw new Error('ALLOWED_ORIGINS must contain complete HTTP(S) origins without wildcards or paths');
      }
      if (!seen.has(entry)) {
        seen.add(entry);
        envAllowedOrigins.push(entry);
      }
    }
  }

  const trustedProxies = (env.TRUSTED_PROXY_CIDRS ?? '').split(',').map(v => v.trim()).filter(Boolean);
  for (const entry of trustedProxies) {
    const [ip, mask, extra] = entry.split('/');
    const family = isIP(ip);
    if (!family || extra !== undefined || (mask !== undefined && (!/^\d+$/.test(mask) || Number(mask) > (family === 4 ? 32 : 128) || Number(mask) === 0))) {
      throw new Error('TRUSTED_PROXY_CIDRS must contain explicit IP addresses or bounded CIDRs');
    }
  }

  // 源码位于 src/，构建产物位于 dist/src/；默认数据始终定位到项目根目录。
  const defaultDataUrl = new URL(import.meta.url.endsWith('.ts') ? '../data/' : '../../data/', import.meta.url);
  const dataDir = env.DATA_DIR?.trim() || fileURLToPath(defaultDataUrl);
  if (!isAbsolute(dataDir)) throw new Error('DATA_DIR must be absolute');
  const host = env.HOST ?? '127.0.0.1';
  if (!isIP(host)) throw new Error('HOST must be an IP address');

  const locale = parseLocale(env.APP_LOCALE);
  const timeZone = parseTimeZone(env.TIME_ZONE);
  const port = integer('PORT', 3000, 0, 65535);
  const basePath = parseBasePath(env.BASE_PATH);

  // 采集旧版环境变量作为存量 v3 -> v4 迁移的一次性种子，解析失败时安全忽略不阻断启动。
  const legacySeed: LegacySettingsSeed = {};
  try {
    const siteName = parseSiteText(env.SITE_NAME, MAX_SITE_NAME_LENGTH, 'INVALID_SITE_NAME', 'error.invalidSiteName');
    if (siteName !== null) legacySeed.siteName = siteName;
  } catch { /* ignore invalid legacy env */ }
  try {
    const siteFooter = parseSiteText(env.SITE_FOOTER, MAX_SITE_FOOTER_LENGTH, 'INVALID_SITE_FOOTER', 'error.invalidSiteFooter');
    if (siteFooter !== null) legacySeed.siteFooter = siteFooter;
  } catch { /* ignore invalid legacy env */ }
  try {
    if (env.SITE_LOGO_SHOW_NAME?.trim()) {
      legacySeed.siteLogoShowName = parseSiteLogoShowName(env.SITE_LOGO_SHOW_NAME);
    }
  } catch { /* ignore invalid legacy env */ }
  try {
    const publicBaseUrl = parsePublicBaseUrl(env.PUBLIC_BASE_URL, production);
    if (publicBaseUrl !== null) legacySeed.publicBaseUrl = publicBaseUrl;
  } catch { /* ignore invalid legacy env */ }
  if (envAllowedOrigins.length > 0) {
    legacySeed.allowedOrigins = [...envAllowedOrigins];
  } else {
    legacySeed.allowedOrigins = [`http://localhost:${port || 3000}`];
  }
  const legacyMaxBytes = parseOptionalPositiveInt(env.MAX_PACKAGE_BYTES);
  if (legacyMaxBytes !== undefined) legacySeed.maxPackageBytes = legacyMaxBytes;
  const legacySessionTtl = parseOptionalPositiveInt(env.SESSION_TTL_SECONDS);
  if (legacySessionTtl !== undefined) legacySeed.sessionTtlSeconds = legacySessionTtl;
  if (timeZone !== null) legacySeed.timeZone = timeZone;

  return {
    production,
    locale,
    timeZone,
    secret,
    passwordResetEnabled,
    passwordResetSecret,
    envAllowedOrigins,
    dataDir: resolve(dataDir),
    host,
    basePath,
    trustedProxies,
    port,
    uploadTimeout: integer('UPLOAD_TIMEOUT_SECONDS', 1800) * 1000,
    shutdownTimeout: integer('SHUTDOWN_TIMEOUT_SECONDS', 30) * 1000,
    legacySeed,
  };
}

export function publicOrigin(req: Request, config: Config, store?: Store): string {
  const configured = store?.initialized ? store.system().public_base_url : null;
  if (configured) {
    if (config.production && !configured.startsWith('https://')) {
      throw httpError(400, 'HTTPS_REQUIRED', 'error.httpsRequired');
    }
    return configured;
  }
  // 未配置时按本次访问地址生成，不缓存 Host，不读取 X-Forwarded-Host。
  // req.protocol 仅在 Express 确认实际代理来源可信后才使用转发协议。
  const host = req.headers.host;
  if (!host || /[\s/@\\?#]/.test(host) || !['http', 'https'].includes(req.protocol)) {
    throw httpError(400, 'INVALID_ORIGIN', 'error.invalidOrigin');
  }
  let url: URL;
  try { url = new URL(`${req.protocol}://${host}`); } catch { throw httpError(400, 'INVALID_ORIGIN', 'error.invalidOriginFormat'); }
  if (config.production && url.protocol !== 'https:') {
    throw httpError(400, 'HTTPS_REQUIRED', 'error.httpsRequired');
  }
  return url.origin;
}

export function publicBaseUrl(req: Request, config: Config, store?: Store): string {
  return `${publicOrigin(req, config, store)}${config.basePath}`;
}

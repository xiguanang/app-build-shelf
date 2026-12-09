import { createHash, hkdfSync, randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { SignJWT, jwtVerify } from 'jose';
import type { Request, RequestHandler } from 'express';
import type { Config } from './config.ts';
import { isValidHttpOrigin, publicOrigin, stripBasePath, withBasePath } from './config.ts';
import type { AppRecord, ReleaseRecord, Store } from './db.ts';
import { httpError } from './errors.ts';

const scrypt = promisify(scryptCallback);

const issuer = 'app-build-shelf';
const sessionAudience = 'app-build-shelf:session';
const resetAudience = 'app-build-shelf:password-reset';
const unlockAudience = 'app-build-shelf:install-unlock';
const downloadAudience = 'app-build-shelf:download';

export const cookieName = 'app_build_shelf_session';
export const resetCookieName = 'app_build_shelf_reset';
export const unlockCookieName = 'app_build_shelf_unlock';

export const RESET_TTL_SECONDS = 600;
export const UNLOCK_TTL_SECONDS = 7200;
export const DOWNLOAD_TOKEN_TTL_SECONDS = 900;

function sha256(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

function readCookie(req: Request, name: string): string | null {
  const entry = req.headers.cookie?.split(';').map(v => v.trim()).find(v => v.startsWith(`${name}=`));
  return entry ? entry.slice(name.length + 1) : null;
}

function effectiveRootSecret(config: Config, store: Store): Buffer {
  return config.secret ?? Buffer.from(store.system().secret, 'base64');
}

export function sessionKey(config: Config, store: Store): Uint8Array {
  return new Uint8Array(hkdfSync('sha256', effectiveRootSecret(config, store), '', 'app-build-shelf:session', 32));
}

function resetTicketKey(config: Config, store: Store): Uint8Array {
  const material = Buffer.concat([effectiveRootSecret(config, store), sha256(config.passwordResetSecret ?? '')]);
  return new Uint8Array(hkdfSync('sha256', material, '', 'app-build-shelf:password-reset', 32));
}

function unlockKey(config: Config, store: Store): Uint8Array {
  return new Uint8Array(hkdfSync('sha256', effectiveRootSecret(config, store), '', 'app-build-shelf:install-unlock', 32));
}

export function downloadTokenKey(config: Config, store: Store): Uint8Array {
  return new Uint8Array(hkdfSync('sha256', effectiveRootSecret(config, store), '', 'app-build-shelf:download-token', 32));
}

export function appAuthDigest(app: Pick<AppRecord, 'id' | 'install_auth_type' | 'install_auth_updated_at'>): string {
  return createHash('sha256')
    .update(`${app.id}:${app.install_auth_type}:${app.install_auth_updated_at}`)
    .digest('base64url')
    .slice(0, 16);
}

export function validateAdminUsername(value: unknown): string {
  if (typeof value !== 'string') throw httpError(400, 'INVALID_USERNAME', 'error.invalidUsernameRequired');
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 64 || /[\r\n\x00-\x1f\x7f]/.test(trimmed)) {
    throw httpError(400, 'INVALID_USERNAME', 'error.invalidUsernameFormat');
  }
  return trimmed;
}

export function validateAdminPassword(value: unknown): string {
  if (typeof value !== 'string' || value.length < 8 || value.length > 256) {
    throw httpError(400, 'INVALID_PASSWORD_FORMAT', 'error.invalidPasswordFormat');
  }
  return value;
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const derived = (await scrypt(password, salt, 64)) as Buffer;
  return `scrypt$${salt.toString('base64')}$${derived.toString('base64')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const salt = Buffer.from(parts[1], 'base64');
  const expected = Buffer.from(parts[2], 'base64');
  if (salt.length === 0 || expected.length !== 64) return false;
  const derived = (await scrypt(password, salt, 64)) as Buffer;
  return timingSafeEqual(derived, expected);
}

export async function verifyAdminCredentials(username: unknown, password: unknown, store: Store): Promise<boolean> {
  if (typeof username !== 'string' || typeof password !== 'string') return false;
  const system = store.system();
  const userMatch = timingSafeEqual(sha256(username.trim()), sha256(system.admin_username));
  const passMatch = await verifyPassword(password, system.admin_password_hash);
  return userMatch && passMatch;
}

export function verifyResetSecret(candidate: unknown, config: Config): boolean {
  if (!config.passwordResetEnabled || !config.passwordResetSecret || typeof candidate !== 'string') return false;
  return timingSafeEqual(sha256(candidate.trim()), sha256(config.passwordResetSecret));
}

export function signSession(config: Config, store: Store) {
  const system = store.system();
  return new SignJWT({ purpose: 'session', sub: system.admin_username, sv: system.session_version })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(issuer)
    .setAudience(sessionAudience)
    .setIssuedAt()
    .setExpirationTime(`${system.session_ttl_seconds}s`)
    .sign(sessionKey(config, store));
}

export function signResetTicket(config: Config, store: Store) {
  const system = store.system();
  return new SignJWT({ purpose: 'password-reset', sv: system.session_version })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(issuer)
    .setAudience(resetAudience)
    .setIssuedAt()
    .setExpirationTime(`${RESET_TTL_SECONDS}s`)
    .sign(resetTicketKey(config, store));
}

export async function hasValidResetTicket(req: Request, config: Config, store: Store): Promise<boolean> {
  if (!config.passwordResetEnabled || !store.initialized) return false;
  const token = readCookie(req, resetCookieName);
  if (!token) return false;
  try {
    const { payload } = await jwtVerify(token, resetTicketKey(config, store), {
      algorithms: ['HS256'], issuer, audience: resetAudience, requiredClaims: ['exp', 'iat', 'purpose', 'sv'],
    });
    return payload.purpose === 'password-reset' && payload.sv === store.system().session_version;
  } catch {
    return false;
  }
}

export async function readUnlockedApps(req: Request, config: Config, store: Store): Promise<Record<string, string>> {
  const token = readCookie(req, unlockCookieName);
  if (!token) return {};
  try {
    const { payload } = await jwtVerify(token, unlockKey(config, store), {
      algorithms: ['HS256'], issuer, audience: unlockAudience, requiredClaims: ['exp', 'iat', 'purpose', 'apps'],
    });
    if (payload.purpose !== 'install-unlock' || !payload.apps || typeof payload.apps !== 'object' || Array.isArray(payload.apps)) {
      return {};
    }
    const entries: Record<string, string> = {};
    for (const [appId, digest] of Object.entries(payload.apps as Record<string, unknown>)) {
      if (typeof digest === 'string') entries[appId] = digest;
    }
    return entries;
  } catch {
    return {};
  }
}

export async function isAppUnlocked(req: Request, app: AppRecord, config: Config, store: Store): Promise<boolean> {
  if (app.install_auth_type === 'public') return true;
  const unlocked = await readUnlockedApps(req, config, store);
  return unlocked[app.id] === appAuthDigest(app);
}

export async function signUnlockCookie(req: Request, app: AppRecord, config: Config, store: Store): Promise<string> {
  const existing = await readUnlockedApps(req, config, store);
  const next: Record<string, string> = {};
  // 单 Cookie 最多保留最近 20 个已解锁应用，避免 Cookie 体积膨胀。
  const keys = Object.keys(existing).filter(key => key !== app.id).slice(-19);
  for (const key of keys) next[key] = existing[key];
  next[app.id] = appAuthDigest(app);
  return new SignJWT({ purpose: 'install-unlock', apps: next })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(issuer)
    .setAudience(unlockAudience)
    .setIssuedAt()
    .setExpirationTime(`${UNLOCK_TTL_SECONDS}s`)
    .sign(unlockKey(config, store));
}

export function signDownloadToken(release: ReleaseRecord, app: AppRecord, config: Config, store: Store): Promise<string> {
  return new SignJWT({ purpose: 'download', rid: release.id, aid: app.id, ver: appAuthDigest(app) })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(issuer)
    .setAudience(downloadAudience)
    .setIssuedAt()
    .setExpirationTime(`${DOWNLOAD_TOKEN_TTL_SECONDS}s`)
    .sign(downloadTokenKey(config, store));
}

export interface VerifiedDownloadToken {
  releaseId: string;
  appId: string;
  authDigest: string;
}

export async function verifyDownloadToken(token: unknown, expectedReleaseId: string, config: Config, store: Store): Promise<VerifiedDownloadToken> {
  if (typeof token !== 'string' || !token) {
    throw httpError(403, 'DOWNLOAD_TOKEN_REQUIRED', 'error.downloadTokenRequired');
  }
  try {
    const { payload } = await jwtVerify(token, downloadTokenKey(config, store), {
      algorithms: ['HS256'], issuer, audience: downloadAudience, requiredClaims: ['exp', 'iat', 'purpose', 'rid', 'aid', 'ver'],
    });
    if (payload.purpose !== 'download' || payload.rid !== expectedReleaseId || typeof payload.aid !== 'string' || typeof payload.ver !== 'string') {
      throw new Error('Invalid download token claims');
    }
    return { releaseId: payload.rid, appId: payload.aid, authDigest: payload.ver };
  } catch {
    throw httpError(403, 'DOWNLOAD_TOKEN_INVALID', 'error.downloadTokenInvalid');
  }
}

export function requireInitialized(store: Store, basePath = ''): RequestHandler {
  return (req, res, next) => {
    if (store.initialized) return next();
    if (req.path === '/setup' || req.path === '/api/setup' || req.path === '/healthz' || req.path.startsWith('/assets/')) {
      return next();
    }
    if (req.path.startsWith('/api/') || req.path.startsWith('/install/') || /\/(download|qr|icon)(\/|$)/.test(req.path)) {
      return next(httpError(503, 'SYSTEM_NOT_INITIALIZED', 'error.systemNotInitializedSetup'));
    }
    return res.redirect(withBasePath('/setup', basePath));
  };
}

export function authenticate(config: Config, store: Store): RequestHandler {
  return async (req, res, next) => {
    const locals = res.locals as { admin?: unknown; _authChecked?: boolean };
    if (locals._authChecked) return next();
    locals._authChecked = true;
    if (!store.initialized) return next();
    const token = readCookie(req, cookieName);
    if (token) {
      try {
        const system = store.system();
        const { payload } = await jwtVerify(token, sessionKey(config, store), {
          algorithms: ['HS256'], issuer, audience: sessionAudience, requiredClaims: ['exp', 'iat', 'purpose', 'sub', 'sv'],
        });
        if (payload.purpose === 'session' && payload.sub === system.admin_username && payload.sv === system.session_version) {
          res.locals.admin = { username: system.admin_username };
        }
      } catch { /* 无效或已失效会话按未登录处理，不记录原始凭证。 */ }
    }
    next();
  };
}

export const safeReturnTo = (value: unknown) =>
  typeof value === 'string' && /^\/(?:settings|apps(?:\/[0-9a-f-]{36}(?:\/settings)?)?|releases\/[0-9a-f-]{36}(?:\/settings)?)$/.test(value)
    ? value
    : '/apps';

export function requireAdmin(basePath = ''): RequestHandler {
  return (req, res, next) => {
    if (!res.locals.admin) {
      if (req.path.startsWith('/api/') || /\/(qr|icon)$/.test(req.path)) {
        return next(httpError(401, 'LOGIN_REQUIRED', 'error.loginRequired'));
      }
      return res.redirect(`${withBasePath('/login', basePath)}?returnTo=${encodeURIComponent(safeReturnTo(req.path))}`);
    }
    next();
  };
}

export function effectiveAllowedOrigins(config: Config, store: Store): string[] {
  const merged = new Set<string>();
  if (store.initialized) {
    for (const origin of store.system().allowed_origins) merged.add(origin);
  }
  for (const origin of config.envAllowedOrigins) merged.add(origin);
  return [...merged];
}

export function sameOrigin(config: Config, store: Store): RequestHandler {
  return (req, _res, next) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      const origin = req.headers.origin;
      if (!origin) {
        return next(httpError(403, 'ORIGIN_REJECTED', 'error.originRejected'));
      }
      const routePath = stripBasePath(req.path, config.basePath);
      // 首次初始化尚未写入数据库白名单：允许携带合法 Origin 的 /api/setup 进入路由，由路由强制校验提交白名单包含该 Origin。
      if (!store.initialized && routePath === '/api/setup') {
        if (config.envAllowedOrigins.includes(origin) || isValidHttpOrigin(origin)) {
          return next();
        }
        return next(httpError(403, 'ORIGIN_REJECTED', 'error.originRejected'));
      }
      if (effectiveAllowedOrigins(config, store).includes(origin)) return next();
      // 对外安装页验证提交允许来自合法公网安装域名，管理写操作仍严格限定在白名单内。
      if (/^\/api\/s\/[^/]+\/verify$/.test(routePath)) {
        try {
          if (origin === publicOrigin(req, config, store)) return next();
        } catch { /* 推导失败按拒绝处理 */ }
      }
      return next(httpError(403, 'ORIGIN_REJECTED', 'error.originRejected'));
    }
    next();
  };
}

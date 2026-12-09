import express from 'express';
import type { Express, ErrorRequestHandler } from 'express';
import ejs from 'ejs';
import { accessSync, constants } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { basename, dirname } from 'node:path';
import { rateLimit } from 'express-rate-limit';
import QRCode from 'qrcode';
import type { Config } from './config.ts';
import {
  DEFAULT_BUILD_TAGS,
  DEFAULT_ENVIRONMENTS,
  MAX_PACKAGE_MIB_LIMIT,
  MAX_SESSION_TTL_DAYS,
  MAX_SITE_FOOTER_LENGTH,
  MAX_SITE_NAME_LENGTH,
  isValidHttpOrigin,
  parseAllowedOrigins,
  parsePublicBaseUrl,
  parseReleaseTagOptions,
  parseSiteLogoShowName,
  parseSiteText,
  parseTimeZoneSetting,
  publicBaseUrl,
  stripBasePath,
  withBasePath,
} from './config.ts';
import type { AppRecord, Store, SystemSettingsRecord, SystemSettingsUpdatePatch } from './db.ts';
import { MAX_APP_ICON_BYTES, Storage } from './storage.ts';
import {
  RESET_TTL_SECONDS,
  UNLOCK_TTL_SECONDS,
  appAuthDigest,
  authenticate,
  cookieName,
  hasValidResetTicket,
  hashPassword,
  isAppUnlocked,
  requireAdmin,
  requireInitialized,
  resetCookieName,
  safeReturnTo,
  sameOrigin,
  signDownloadToken,
  signResetTicket,
  signSession,
  signUnlockCookie,
  unlockCookieName,
  validateAdminPassword,
  validateAdminUsername,
  verifyAdminCredentials,
  verifyDownloadToken,
  verifyPassword,
  verifyResetSecret,
} from './auth.ts';
import { HttpError, httpError } from './errors.ts';
import { DEFAULT_LOCALE, clientMessages, createTranslator, formatDateTime, getSystemTimeZone, getTimeZoneOptions, resolveTimeZone } from './i18n.ts';
import { manifestXml, sharePageUrl, signedInstallUrl } from './install.ts';
import { detectBrandLogoFiles, resolveBrandLogo } from './logo.ts';

export interface AppOptions { config: Config; store: Store; storage?: Storage; publicDir?: string }

// 源码与构建产物保持相同的相对布局，资源定位不依赖进程工作目录。
export const resourcePaths = Object.freeze({
  views: fileURLToPath(new URL('../views/', import.meta.url)),
  public: fileURLToPath(new URL('../public/', import.meta.url)),
});

export function createApp(options?: AppOptions): Express {
  const app = express();
  app.disable('x-powered-by');
  app.engine('ejs', ejs.renderFile);
  app.set('view engine', 'ejs');
  app.set('views', resourcePaths.views);
  app.locals.locale = DEFAULT_LOCALE;
  app.locals.t = createTranslator(DEFAULT_LOCALE);
  app.locals.clientI18n = clientMessages(DEFAULT_LOCALE);
  app.locals.basePath = '';
  app.locals.url = (path: string) => path;
  if (!options) return app;

  const { config, store } = options;
  const basePath = config.basePath;
  const url = (path: string) => withBasePath(path, basePath);
  const adminOnly = requireAdmin(basePath);
  const t = createTranslator(config.locale);
  const publicDir = options.publicDir ?? resourcePaths.public;
  const brandLogoBase = detectBrandLogoFiles(publicDir);
  app.locals.locale = config.locale;
  app.locals.t = t;
  app.locals.clientI18n = clientMessages(config.locale);
  const storage = options.storage ?? new Storage(config, store);
  app.set('trust proxy', config.trustedProxies.length ? config.trustedProxies : false);
  app.set('etag', false);

  const authCookieOptions = (maxAgeSeconds?: number) => ({
    httpOnly: true,
    secure: config.production,
    sameSite: 'lax' as const,
    path: basePath || '/',
    ...(maxAgeSeconds !== undefined ? { maxAge: maxAgeSeconds * 1000 } : {}),
  });

  const BUILTIN_ENV_BADGES = new Set(['qa', 'stage']);
  const BUILTIN_TAG_BADGES = new Set(['preview', 'development', 'adhoc']);

  const sanitizeSystemSettings = (record: SystemSettingsRecord) => ({
    admin_username: record.admin_username,
    site_name: record.site_name,
    site_footer: record.site_footer,
    site_logo_show_name: record.site_logo_show_name,
    public_base_url: record.public_base_url,
    allowed_origins: record.allowed_origins,
    environments: record.environments,
    build_tags: record.build_tags,
    max_package_bytes: record.max_package_bytes,
    session_ttl_seconds: record.session_ttl_seconds,
    time_zone: record.time_zone,
    initialized_at: record.initialized_at,
    updated_at: record.updated_at,
  });

  const parseIntRange = (raw: unknown, min: number, max: number, code: string, messageKey: Parameters<typeof t>[0]): number => {
    const str = typeof raw === 'number' ? String(raw) : typeof raw === 'string' ? raw.trim() : '';
    if (!/^\d+$/.test(str)) throw httpError(400, code, messageKey);
    const value = Number(str);
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      throw httpError(400, code, messageKey);
    }
    return value;
  };

  app.use((req, res, next) => {
    res.set({
      'Cache-Control': 'private, no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    });
    const sys = store.initialized ? store.system() : null;
    res.locals.basePath = basePath;
    res.locals.url = url;
    res.locals.admin = null;
    res.locals.currentNav = stripBasePath(req.path, basePath) === '/settings' ? 'settings' : 'apps';
    res.locals.siteName = sys?.site_name || t('site.defaultName');
    res.locals.siteFooter = sys?.site_footer || t('site.defaultFooter');
    const resolvedLogo = resolveBrandLogo(brandLogoBase, sys?.site_logo_show_name ?? null);
    res.locals.brandLogo = {
      ...resolvedLogo,
      src: url(resolvedLogo.src),
      loginSrc: url(resolvedLogo.loginSrc),
    };
    res.locals.environments = sys ? sys.environments : [...DEFAULT_ENVIRONMENTS];
    res.locals.buildTags = sys ? sys.build_tags : [...DEFAULT_BUILD_TAGS];
    res.locals.maxAppIconBytes = MAX_APP_ICON_BYTES;
    res.locals.appIconUrl = (application: Pick<AppRecord, 'id' | 'icon_mime' | 'icon_updated_at'>, releaseId?: string | null) => {
      if (!application.icon_mime) return null;
      const version = application.icon_updated_at ? `?v=${encodeURIComponent(application.icon_updated_at)}` : '';
      return url(releaseId ? `/s/${releaseId}/icon${version}` : `/apps/${application.id}/icon${version}`);
    };
    res.locals.avatarTone = (id: string) => {
      let hash = 0;
      for (let i = 0; i < id.length; i++) hash = ((hash << 5) - hash + id.charCodeAt(i)) | 0;
      return Math.abs(hash) % 6;
    };
    res.locals.envBadgeClass = (value: string | null) =>
      !value ? 'release-badge--empty' : BUILTIN_ENV_BADGES.has(value) ? `release-badge--${value}` : 'release-badge--env-custom';
    res.locals.tagBadgeClass = (value: string | null) =>
      !value ? 'release-badge--empty' : BUILTIN_TAG_BADGES.has(value) ? `release-badge--${value}` : 'release-badge--tag-custom';
    res.locals.passwordResetEnabled = config.passwordResetEnabled;
    const effectiveTimeZone = sys ? resolveTimeZone(sys.time_zone) : resolveTimeZone(config.timeZone);
    res.locals.formatTime = (value: string | null) => formatDateTime(value, config.locale, effectiveTimeZone);
    res.locals.formatSize = (value: number) => `${(value / 1048576).toFixed(2)} MiB`;
    res.locals.authTypeLabel = (value: string) =>
      value === 'password' ? t('authType.password') : value === 'question' ? t('authType.question') : t('authType.public');
    next();
  });

  app.use(sameOrigin(config, store));
  app.use(express.json({ limit: '64kb' }));

  app.get('/healthz', (req, res) => {
    const address = req.socket.remoteAddress ?? '';
    const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address);
    const trusted = app.get('trust proxy fn')(address, 0);
    if (!local && !trusted) throw httpError(403, 'FORBIDDEN', 'error.forbidden');
    if (store.initialized) store.db.prepare('SELECT 1').get();
    else accessSync(store.directory, constants.R_OK | constants.W_OK);
    res.json({ ready: true, initialized: store.initialized });
  });

  const router = express.Router();
  router.use('/assets', express.static(publicDir, { dotfiles: 'deny', etag: false, index: false }));

  // 首次安装向导：仅在未初始化时可用，完成后永久关闭。
  router.get('/setup', (_req, res) => {
    if (store.initialized) throw httpError(404, 'NOT_FOUND', 'error.notFound');
    res.render('setup', {
      title: t('title.setup'),
      hasExistingData: store.hasExistingData,
      defaultSiteName: t('site.defaultName'),
      defaultSiteFooter: t('site.defaultFooter'),
      defaultEnvironments: DEFAULT_ENVIRONMENTS.join(', '),
      defaultBuildTags: DEFAULT_BUILD_TAGS.join(', '),
      envAllowedOrigins: config.envAllowedOrigins,
    });
  });

  router.post('/api/setup', async (req, res) => {
    if (store.initialized) throw httpError(404, 'ALREADY_INITIALIZED', 'error.alreadyInitialized');
    const body = req.body ?? {};
    const username = validateAdminUsername(body.username);
    const password = validateAdminPassword(body.password);
    if (body.confirmPassword !== undefined && body.confirmPassword !== password) {
      throw httpError(400, 'PASSWORD_MISMATCH', 'error.passwordMismatch');
    }
    const siteName = parseSiteText(body.site_name, MAX_SITE_NAME_LENGTH, 'INVALID_SITE_NAME', 'error.invalidSiteName');
    const siteFooter = parseSiteText(body.site_footer, MAX_SITE_FOOTER_LENGTH, 'INVALID_SITE_FOOTER', 'error.invalidSiteFooter');
    const siteLogoShowName = parseSiteLogoShowName(body.site_logo_show_name);
    const publicBaseUrl = parsePublicBaseUrl(body.public_base_url, config.production);
    const environments = body.environments !== undefined
      ? parseReleaseTagOptions(body.environments, 'environments')
      : [...DEFAULT_ENVIRONMENTS];
    const buildTags = body.build_tags !== undefined
      ? parseReleaseTagOptions(body.build_tags, 'build_tags')
      : [...DEFAULT_BUILD_TAGS];
    const timeZone = body.time_zone !== undefined ? parseTimeZoneSetting(body.time_zone) : config.timeZone;

    const requestOrigin = req.headers.origin;
    let allowedOrigins: string[];
    const hasExplicitOrigins = body.allowed_origins !== undefined
      && body.allowed_origins !== null
      && (Array.isArray(body.allowed_origins) ? body.allowed_origins.length > 0 : String(body.allowed_origins).trim() !== '');
    if (hasExplicitOrigins) {
      allowedOrigins = parseAllowedOrigins(body.allowed_origins, { allowEmpty: false });
    } else if (config.envAllowedOrigins.length > 0) {
      allowedOrigins = [...config.envAllowedOrigins];
    } else if (requestOrigin && isValidHttpOrigin(requestOrigin)) {
      allowedOrigins = [requestOrigin];
    } else {
      throw httpError(400, 'ALLOWED_ORIGINS_REQUIRED', 'error.allowedOriginsRequired');
    }
    if (requestOrigin && !allowedOrigins.includes(requestOrigin) && !config.envAllowedOrigins.includes(requestOrigin)) {
      throw httpError(400, 'CURRENT_ORIGIN_REQUIRED', 'error.currentOriginRequired', { origin: requestOrigin });
    }

    const passwordHash = await hashPassword(password);
    const initialized = store.initialize(username, passwordHash, {
      secret: config.secret?.toString('base64'),
      site_name: siteName,
      site_footer: siteFooter,
      site_logo_show_name: siteLogoShowName,
      public_base_url: publicBaseUrl,
      allowed_origins: allowedOrigins,
      environments,
      build_tags: buildTags,
      time_zone: timeZone,
    });
    res.cookie(cookieName, await signSession(config, store), authCookieOptions(initialized.session_ttl_seconds));
    res.status(201).json({ initialized: true, username, returnTo: url('/apps') });
  });

  // 拦截所有未初始化期间的业务、认证与对外安装请求。
  router.use(requireInitialized(store, basePath));
  router.use(authenticate(config, store));

  const loginLimiter = rateLimit({
    windowMs: 900000,
    limit: 10,
    skipSuccessfulRequests: true,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    handler: (_req, _res, next) => next(httpError(429, 'LOGIN_RATE_LIMIT', 'error.loginRateLimit')),
  });

  const resetLimiter = rateLimit({
    windowMs: 900000,
    limit: 10,
    skipSuccessfulRequests: true,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    handler: (_req, _res, next) => next(httpError(429, 'RESET_RATE_LIMIT', 'error.resetRateLimit')),
  });

  const installVerifyLimiter = rateLimit({
    windowMs: 900000,
    limit: 15,
    skipSuccessfulRequests: true,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    handler: (_req, _res, next) => next(httpError(429, 'VERIFY_RATE_LIMIT', 'error.verifyRateLimit')),
  });

  const credentialsLimiter = rateLimit({
    windowMs: 900000,
    limit: 10,
    skipSuccessfulRequests: true,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    handler: (_req, _res, next) => next(httpError(429, 'CREDENTIALS_RATE_LIMIT', 'error.credentialsRateLimit')),
  });

  // 受控管理员密码重置：默认关闭（返回 404），仅在 .env 显式开启后两步验证放行。
  router.get('/reset-password', async (req, res) => {
    if (!config.passwordResetEnabled) throw httpError(404, 'NOT_FOUND', 'error.notFound');
    const verified = await hasValidResetTicket(req, config, store);
    res.render('reset-password', {
      title: t('title.resetPassword'),
      verified,
      adminUsername: verified ? store.system().admin_username : null,
    });
  });

  router.post('/api/auth/reset-verify', resetLimiter, async (req, res) => {
    if (!config.passwordResetEnabled) throw httpError(404, 'NOT_FOUND', 'error.notFound');
    if (!verifyResetSecret(req.body?.secret, config)) {
      throw httpError(403, 'INVALID_RESET_SECRET', 'error.invalidResetSecret');
    }
    res.cookie(resetCookieName, await signResetTicket(config, store), authCookieOptions(RESET_TTL_SECONDS));
    res.json({ verified: true, returnTo: url('/reset-password') });
  });

  router.post('/api/auth/reset-password', resetLimiter, async (req, res) => {
    if (!config.passwordResetEnabled) throw httpError(404, 'NOT_FOUND', 'error.notFound');
    if (!await hasValidResetTicket(req, config, store)) {
      throw httpError(403, 'RESET_TICKET_REQUIRED', 'error.resetTicketRequired');
    }
    const password = validateAdminPassword(req.body?.password);
    if (req.body?.confirmPassword !== undefined && req.body.confirmPassword !== password) {
      throw httpError(400, 'PASSWORD_MISMATCH', 'error.passwordMismatch');
    }
    const passwordHash = await hashPassword(password);
    store.resetAdminPassword(passwordHash);
    res.clearCookie(resetCookieName, authCookieOptions());
    res.clearCookie(cookieName, authCookieOptions());
    res.json({ reset: true, returnTo: url('/login?reset=1') });
  });

  router.post('/api/auth/login', loginLimiter, async (req, res) => {
    const valid = await verifyAdminCredentials(req.body?.username, req.body?.password, store);
    if (!valid) throw httpError(401, 'INVALID_CREDENTIALS', 'error.invalidCredentials');
    res.cookie(cookieName, await signSession(config, store), authCookieOptions(store.system().session_ttl_seconds));
    res.json({ returnTo: url(safeReturnTo(req.body?.returnTo)) });
  });

  router.post('/api/auth/logout', adminOnly, (_req, res) => {
    res.clearCookie(cookieName, authCookieOptions());
    res.json({ returnTo: url('/login') });
  });

  router.get('/login', (req, res) => {
    if (res.locals.admin) return res.redirect(url('/apps'));
    res.render('login', {
      title: t('title.login'),
      returnTo: safeReturnTo(req.query.returnTo),
      resetDone: req.query.reset === '1',
      credentialsUpdated: req.query.updated === '1',
    });
  });

  router.get('/', (req, res, next) => {
    // 当挂载在 BASE_PATH=/apps 下时，透传前缀的 GET /apps/ 与剥离前缀后的 GET /apps（原路径 /apps/apps）均会命中此根路由且 req.baseUrl === '/apps'；直接渲染列表以避免重定向死循环。
    if (basePath === '/apps' && req.baseUrl === '/apps') {
      adminOnly(req, res, err => {
        if (err) return next(err);
        res.render('apps', { title: t('title.apps'), apps: store.apps() });
      });
      return;
    }
    res.redirect(url('/apps'));
  });

  // 后台管理页面与 API（全部仅管理员可访问）
  router.get('/apps', adminOnly, (_req, res) => res.render('apps', { title: t('title.apps'), apps: store.apps() }));

  router.get('/settings', adminOnly, (_req, res) => {
    const settings = store.system();
    const serverTimeZone = getSystemTimeZone();
    const effectiveTimeZone = resolveTimeZone(settings.time_zone);
    res.render('system-settings', {
      title: t('title.systemSettings'),
      settings,
      defaultSiteName: t('site.defaultName'),
      defaultSiteFooter: t('site.defaultFooter'),
      maxPackageMb: Math.max(1, Math.round(settings.max_package_bytes / 1048576)),
      sessionTtlDays: Math.max(1, Math.round(settings.session_ttl_seconds / 86400)),
      envAllowedOrigins: config.envAllowedOrigins,
      logoIsWide: brandLogoBase.isWide,
      serverTimeZone,
      effectiveTimeZone,
      timeZonePreview: formatDateTime(new Date().toISOString(), config.locale, effectiveTimeZone),
      timeZoneOptions: getTimeZoneOptions(settings.time_zone),
    });
  });

  router.get('/api/settings', adminOnly, (_req, res) => {
    res.json({ settings: sanitizeSystemSettings(store.system()) });
  });

  router.patch('/api/settings', adminOnly, (req, res) => {
    const body = req.body;
    const allowedKeys = [
      'site_name', 'site_footer', 'site_logo_show_name',
      'public_base_url', 'allowed_origins',
      'environments', 'build_tags',
      'max_package_mb', 'max_package_bytes',
      'session_ttl_days', 'session_ttl_seconds',
      'time_zone',
    ];
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !allowedKeys.includes(key))) {
      throw httpError(400, 'INVALID_INPUT', 'error.disallowedFields');
    }
    const patch: SystemSettingsUpdatePatch = {};
    if ('site_name' in body) {
      patch.site_name = parseSiteText(body.site_name, MAX_SITE_NAME_LENGTH, 'INVALID_SITE_NAME', 'error.invalidSiteName');
    }
    if ('site_footer' in body) {
      patch.site_footer = parseSiteText(body.site_footer, MAX_SITE_FOOTER_LENGTH, 'INVALID_SITE_FOOTER', 'error.invalidSiteFooter');
    }
    if ('site_logo_show_name' in body) {
      patch.site_logo_show_name = parseSiteLogoShowName(body.site_logo_show_name);
    }
    if ('public_base_url' in body) {
      patch.public_base_url = parsePublicBaseUrl(body.public_base_url, config.production);
    }
    if ('allowed_origins' in body) {
      const origins = parseAllowedOrigins(body.allowed_origins, { allowEmpty: false });
      const requestOrigin = req.headers.origin;
      if (requestOrigin && !origins.includes(requestOrigin) && !config.envAllowedOrigins.includes(requestOrigin)) {
        throw httpError(400, 'CURRENT_ORIGIN_REQUIRED', 'error.currentOriginRequired', { origin: requestOrigin });
      }
      patch.allowed_origins = origins;
    }
    if ('environments' in body) {
      patch.environments = parseReleaseTagOptions(body.environments, 'environments');
    }
    if ('build_tags' in body) {
      patch.build_tags = parseReleaseTagOptions(body.build_tags, 'build_tags');
    }
    if ('max_package_bytes' in body) {
      patch.max_package_bytes = parseIntRange(body.max_package_bytes, 1, MAX_PACKAGE_MIB_LIMIT * 1048576, 'INVALID_MAX_PACKAGE_BYTES', 'error.invalidMaxPackageBytes');
    } else if ('max_package_mb' in body) {
      patch.max_package_bytes = parseIntRange(body.max_package_mb, 1, MAX_PACKAGE_MIB_LIMIT, 'INVALID_MAX_PACKAGE_MB', 'error.invalidMaxPackageMb') * 1048576;
    }
    if ('session_ttl_seconds' in body) {
      patch.session_ttl_seconds = parseIntRange(body.session_ttl_seconds, 60, MAX_SESSION_TTL_DAYS * 86400, 'INVALID_SESSION_TTL', 'error.invalidSessionTtl');
    } else if ('session_ttl_days' in body) {
      patch.session_ttl_seconds = parseIntRange(body.session_ttl_days, 1, MAX_SESSION_TTL_DAYS, 'INVALID_SESSION_TTL_DAYS', 'error.invalidSessionTtlDays') * 86400;
    }
    if ('time_zone' in body) {
      patch.time_zone = parseTimeZoneSetting(body.time_zone);
    }
    const updated = store.updateSystemSettings(patch);
    res.json({ settings: sanitizeSystemSettings(updated) });
  });

  router.post('/api/settings/credentials', adminOnly, credentialsLimiter, async (req, res) => {
    const body = req.body ?? {};
    const current = store.system();
    const currentPassword = typeof body.currentPassword === 'string' ? body.currentPassword : '';
    if (!currentPassword || !await verifyPassword(currentPassword, current.admin_password_hash)) {
      throw httpError(401, 'INVALID_CURRENT_PASSWORD', 'error.invalidCurrentPassword');
    }
    const nextUsername = validateAdminUsername(body.username);
    const rawNewPassword = typeof body.newPassword === 'string' ? body.newPassword : '';
    const rawConfirmPassword = typeof body.confirmPassword === 'string' ? body.confirmPassword : '';
    const hasNewPassword = rawNewPassword.length > 0 || rawConfirmPassword.length > 0;
    let nextPasswordHash: string | undefined;
    if (hasNewPassword) {
      const validatedPassword = validateAdminPassword(rawNewPassword);
      if (rawConfirmPassword !== validatedPassword) {
        throw httpError(400, 'PASSWORD_MISMATCH', 'error.passwordMismatch');
      }
      nextPasswordHash = await hashPassword(validatedPassword);
    }
    if (nextUsername === current.admin_username && !nextPasswordHash) {
      throw httpError(400, 'NO_CREDENTIAL_CHANGES', 'error.noCredentialChanges');
    }
    store.updateAdminCredentials(nextUsername, nextPasswordHash);
    res.clearCookie(cookieName, authCookieOptions());
    res.json({ updated: true, username: nextUsername, returnTo: url('/login?updated=1') });
  });

  router.get('/apps/:appId/settings', adminOnly, (req, res) => {
    const application = store.appAdmin(String(req.params.appId));
    res.render('settings', { title: t('title.appSettings'), application, release: null, releases: store.releases(application.id) });
  });

  router.get('/releases/:releaseId/settings', adminOnly, (req, res) => {
    const release = store.release(String(req.params.releaseId));
    res.render('settings', { title: t('title.releaseSettings'), application: store.appAdmin(release.app_id), release });
  });

  router.get('/apps/:appId', adminOnly, (req, res) => {
    const application = store.appAdmin(String(req.params.appId));
    res.render('app', { title: application.name, application, releases: store.releases(application.id), maxPackageBytes: store.system().max_package_bytes });
  });

  router.get('/api/apps', adminOnly, (_req, res) => res.json({ apps: store.apps() }));

  router.post('/api/apps', adminOnly, (req, res) => {
    const body = req.body ?? {};
    const application = store.createApp(body.name, body.description, {
      ios_bundle_id: body.ios_bundle_id,
      install_auth_type: body.install_auth_type,
      install_password: body.install_password,
      install_question: body.install_question,
      install_answer: body.install_answer,
      show_history: body.show_history,
    });
    res.status(201).json({ app: application });
  });

  router.patch('/api/apps/:appId', adminOnly, (req, res) => {
    const id = String(req.params.appId);
    storage.assertEditable(id);
    res.json({ app: store.updateApp(id, req.body ?? {}) });
  });

  router.delete('/api/apps/:appId', adminOnly, async (req, res) => {
    await storage.remove(String(req.params.appId));
    res.json({ returnTo: url('/apps') });
  });

  const sendAppIcon = async (res: express.Response, application: AppRecord, next: express.NextFunction) => {
    const filePath = storage.iconPath(application);
    if (!application.icon_mime || !filePath || !await storage.iconAvailable(application)) {
      throw httpError(404, 'ICON_NOT_FOUND', 'error.iconNotFound');
    }
    res.sendFile(basename(filePath), {
      root: dirname(filePath),
      dotfiles: 'deny',
      etag: false,
      lastModified: false,
      cacheControl: false,
      headers: {
        'Cache-Control': 'private, no-store',
        'Content-Type': application.icon_mime,
        'X-Content-Type-Options': 'nosniff',
      },
    }, error => { if (error) next(error); });
  };

  router.get('/apps/:appId/icon', adminOnly, async (req, res, next) => {
    const application = store.app(String(req.params.appId));
    await sendAppIcon(res, application, next);
  });

  router.put('/api/apps/:appId/icon', adminOnly, async (req, res) => {
    const appRecord = await storage.saveIcon(req, String(req.params.appId));
    res.json({ app: appRecord });
  });

  router.delete('/api/apps/:appId/icon', adminOnly, async (req, res) => {
    const appRecord = await storage.removeIcon(String(req.params.appId));
    res.json({ app: appRecord });
  });

  router.get('/api/apps/:appId/releases', adminOnly, (req, res) => res.json({ releases: store.releases(String(req.params.appId)) }));

  router.post('/api/apps/:appId/releases', adminOnly, async (req, res) => {
    const baseUrl = publicBaseUrl(req, config, store);
    const release = await storage.upload(req, String(req.params.appId));
    res.status(201).json({
      release,
      detailUrl: `${baseUrl}/releases/${release.id}`,
      shareUrl: sharePageUrl(release, baseUrl),
    });
  });

  router.get('/api/releases/:releaseId', adminOnly, async (req, res) => {
    const release = store.release(String(req.params.releaseId));
    res.json({ release, available: await storage.available(release) });
  });

  router.patch('/api/releases/:releaseId', adminOnly, (req, res) => {
    const release = store.release(String(req.params.releaseId));
    storage.assertEditable(release.app_id);
    res.json({ release: store.updateRelease(release.id, req.body ?? {}) });
  });

  router.delete('/api/releases/:releaseId', adminOnly, async (req, res) => {
    const release = store.release(String(req.params.releaseId));
    await storage.remove(release.app_id, release.id);
    res.json({ returnTo: url(`/apps/${release.app_id}`) });
  });

  router.get('/releases/:releaseId', adminOnly, async (req, res) => {
    const release = store.release(String(req.params.releaseId));
    const application = store.appAdmin(release.app_id);
    const baseUrl = publicBaseUrl(req, config, store);
    const available = await storage.available(release);
    const adminToken = available ? await signDownloadToken(release, application, config, store) : null;
    res.render('release', {
      title: t('title.releaseDetail'),
      release,
      application,
      available,
      detailUrl: `${baseUrl}/releases/${release.id}`,
      shareUrl: sharePageUrl(release, baseUrl),
      directInstallUrl: adminToken ? signedInstallUrl(release, baseUrl, adminToken) : null,
    });
  });

  // 后台与分享二维码统一编码对外安装页 /s/:releaseId。
  router.get('/releases/:releaseId/qr', adminOnly, async (req, res) => {
    const release = store.release(String(req.params.releaseId));
    if (!await storage.available(release)) throw httpError(404, 'FILE_UNAVAILABLE', 'error.fileUnavailable');
    const target = sharePageUrl(release, publicBaseUrl(req, config, store));
    res.type('svg').send(await QRCode.toString(target, { type: 'svg', margin: 2, width: 256 }));
  });

  // 对外版本安装页与访问门禁（免后台登录）
  router.get('/s/:releaseId', async (req, res) => {
    const release = store.release(String(req.params.releaseId));
    const application = store.app(release.app_id);
    const unlocked = await isAppUnlocked(req, application, config, store);
    if (!unlocked) {
      res.render('install', {
        title: t('title.installGate', { name: application.name }),
        unlocked: false,
        application,
        releaseId: release.id,
        platform: release.platform,
        release: null,
        available: false,
        installActionUrl: null,
        shareUrl: null,
        historyReleases: [],
      });
      return;
    }
    const baseUrl = publicBaseUrl(req, config, store);
    const available = await storage.available(release);
    const downloadToken = available ? await signDownloadToken(release, application, config, store) : null;
    const historyReleases = application.show_history ? store.releases(application.id) : [];
    res.render('install', {
      title: `${application.name}${release.display_version ? ` ${release.display_version}` : ''}`,
      unlocked: true,
      application,
      releaseId: release.id,
      platform: release.platform,
      release,
      available,
      installActionUrl: downloadToken ? signedInstallUrl(release, baseUrl, downloadToken) : null,
      shareUrl: sharePageUrl(release, baseUrl),
      historyReleases,
    });
  });

  router.post('/api/s/:releaseId/verify', installVerifyLimiter, async (req, res) => {
    const release = store.release(String(req.params.releaseId));
    const application = store.app(release.app_id);
    if (application.install_auth_type === 'public') {
      res.json({ unlocked: true, returnTo: url(`/s/${release.id}`) });
      return;
    }
    const credential = req.body?.credential ?? (application.install_auth_type === 'password' ? req.body?.password : req.body?.answer);
    if (!store.verifyAppInstallCredential(application.id, credential)) {
      const key = application.install_auth_type === 'password' ? 'error.invalidInstallPassword' : 'error.invalidInstallAnswer';
      throw httpError(401, 'INVALID_INSTALL_CREDENTIAL', key);
    }
    res.cookie(unlockCookieName, await signUnlockCookie(req, application, config, store), authCookieOptions(UNLOCK_TTL_SECONDS));
    res.json({ unlocked: true, returnTo: url(`/s/${release.id}`) });
  });

  router.get('/s/:releaseId/icon', async (req, res, next) => {
    const release = store.release(String(req.params.releaseId));
    const application = store.app(release.app_id);
    await sendAppIcon(res, application, next);
  });

  router.get('/s/:releaseId/qr', async (req, res) => {
    const release = store.release(String(req.params.releaseId));
    const application = store.app(release.app_id);
    if (!await isAppUnlocked(req, application, config, store)) {
      throw httpError(403, 'INSTALL_AUTH_REQUIRED', 'error.installAuthRequired');
    }
    if (!await storage.available(release)) throw httpError(404, 'FILE_UNAVAILABLE', 'error.fileUnavailable');
    const target = sharePageUrl(release, publicBaseUrl(req, config, store));
    res.type('svg').send(await QRCode.toString(target, { type: 'svg', margin: 2, width: 256 }));
  });

  // 统一收口下载端点：强制校验 15 分钟有效签名 token（公开安装亦须从安装页触发，兼容 iOS 无 Cookie 系统拉取）。
  router.get('/install/:releaseId/manifest.plist', async (req, res) => {
    const releaseId = String(req.params.releaseId);
    const token = typeof req.query.token === 'string' ? req.query.token : '';
    const verified = await verifyDownloadToken(token, releaseId, config, store);
    const release = store.release(releaseId);
    const application = store.app(release.app_id);
    if (verified.appId !== application.id || verified.authDigest !== appAuthDigest(application)) {
      throw httpError(403, 'DOWNLOAD_TOKEN_INVALID', 'error.downloadTokenRevoked');
    }
    if (!await storage.available(release)) throw httpError(404, 'FILE_UNAVAILABLE', 'error.fileUnavailable');
    res.type('application/xml').send(manifestXml(release, application.name, publicBaseUrl(req, config, store), token));
  });

  // Express GET 同时处理 HEAD；所有安装文件请求统一校验签名 Token、记录、平台与实际文件。
  router.get(['/releases/:releaseId/download', '/releases/:releaseId/download/package.apk', '/install/:releaseId/package.ipa'], async (req, res, next) => {
    const releaseId = String(req.params.releaseId);
    const token = typeof req.query.token === 'string' ? req.query.token : '';
    const verified = await verifyDownloadToken(token, releaseId, config, store);
    const release = store.release(releaseId);
    const application = store.app(release.app_id);
    if (verified.appId !== application.id || verified.authDigest !== appAuthDigest(application)) {
      throw httpError(403, 'DOWNLOAD_TOKEN_INVALID', 'error.downloadTokenRevoked');
    }
    const ios = req.path.startsWith('/install/');
    if (release.platform !== (ios ? 'ios' : 'android')) throw httpError(400, 'PLATFORM_MISMATCH', 'error.platformMismatch');
    if (!await storage.available(release)) throw httpError(404, 'FILE_UNAVAILABLE', 'error.fileUnavailable');
    delete req.headers['if-none-match'];
    delete req.headers['if-modified-since'];
    delete req.headers['if-range'];
    const filename = release.original_filename.replace(/[\r\n\x00-\x1f\x7f]/g, '_');
    res.download(ios ? 'package.ipa' : 'package.apk', filename, {
      root: dirname(storage.path(release)),
      dotfiles: 'deny',
      etag: false,
      lastModified: false,
      cacheControl: false,
      headers: {
        'Cache-Control': 'private, no-store',
        'Content-Type': ios ? 'application/octet-stream' : 'application/vnd.android.package-archive',
      },
    }, error => { if (error) next(error); });
  });

  // 支持带 BASE_PATH 前缀（反代透传前缀）及根路径（直接部署或反代剥离前缀）两种访问方式。
  if (basePath) app.use(basePath, router);
  app.use(router);

  app.use((_req, _res, next) => next(httpError(404, 'NOT_FOUND', 'error.notFound')));

  const errors: ErrorRequestHandler = (error, req, res, _next) => {
    if (res.headersSent) { res.destroy(); return; }
    const status = error instanceof HttpError ? error.status : [400, 413, 416].includes(error.status) ? error.status : 500;
    const code = error instanceof HttpError ? error.code : status === 500 ? 'STORAGE_ERROR' : 'INVALID_REQUEST';
    const message = error instanceof HttpError
      ? (error.messageKey ? t(error.messageKey, error.messageParams) : error.message)
      : status === 500
        ? t('error.storageFallback')
        : t('error.invalidRequestFallback');
    if (status >= 500) console.error(`Request failed: ${code}`);
    res.removeHeader('Content-Disposition');
    res.removeHeader('Content-Length');
    res.set('Cache-Control', 'private, no-store');
    const routePath = stripBasePath(req.path, basePath);
    if (routePath.startsWith('/api/') || routePath.startsWith('/install/') || /\/(download|qr|icon)(\/|$)/.test(routePath)) {
      res.status(status).type('json').json({ error: { code, message } });
    } else {
      res.status(status).type('html').render('error', { title: t('title.error'), status, message });
    }
  };
  app.use(errors);
  return app;
}

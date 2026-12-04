import { zhCN } from './locales/zh-CN.ts';
import type { MessageKey, Messages } from './locales/zh-CN.ts';
import { en } from './locales/en.ts';

export type Locale = 'zh-CN' | 'en';
export type { MessageKey, Messages };
export type TranslateParams = Record<string, string | number>;
export type Translator = (key: MessageKey, params?: TranslateParams) => string;

export const DEFAULT_LOCALE: Locale = 'zh-CN';
export const MAX_TIME_ZONE_LENGTH = 64;

export const COMMON_TIME_ZONES = [
  'UTC',
  'Asia/Shanghai',
  'Asia/Hong_Kong',
  'Asia/Taipei',
  'Asia/Tokyo',
  'Asia/Seoul',
  'Asia/Singapore',
  'Europe/London',
  'Europe/Berlin',
  'Europe/Paris',
  'America/New_York',
  'America/Chicago',
  'America/Denver',
  'America/Los_Angeles',
  'Australia/Sydney',
] as const;

const dictionaries: Record<Locale, Messages> = {
  'zh-CN': zhCN,
  en,
};

const localeAliases: Record<string, Locale> = {
  'zh': 'zh-CN',
  'zh-cn': 'zh-CN',
  'zh-hans': 'zh-CN',
  'en': 'en',
  'en-us': 'en',
  'en-gb': 'en',
};

/**
 * 解析并归一化 APP_LOCALE 环境变量；未填写时默认 zh-CN，不受支持的值直接报错拒绝启动。
 */
export function parseLocale(raw: string | undefined): Locale {
  const trimmed = raw?.trim();
  if (!trimmed) return DEFAULT_LOCALE;
  const normalized = trimmed.replaceAll('_', '-').toLowerCase();
  const matched = localeAliases[normalized];
  if (!matched) {
    throw new Error('APP_LOCALE must be zh-CN or en');
  }
  return matched;
}

/**
 * 校验字符串是否为合法且受当前运行时支持的 IANA 时区名称。
 */
export function isValidTimeZone(value: string): boolean {
  if (!value || value.length > MAX_TIME_ZONE_LENGTH) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/**
 * 获取当前 Node.js 进程运行环境的默认时区（按 TZ > 系统时区 > UTC 顺序回退）。
 */
export function getSystemTimeZone(): string {
  try {
    const detected = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (detected && isValidTimeZone(detected)) return detected;
  } catch {
    // ignore runtime detection error and fall back to UTC
  }
  return 'UTC';
}

/**
 * 解析最终用于页面时间格式化的有效时区；未配置时自动跟随服务器时区。
 */
export function resolveTimeZone(timeZone: string | null | undefined): string {
  return timeZone?.trim() || getSystemTimeZone();
}

/**
 * 返回供后台系统设置下拉菜单使用的常用时区与其余全部 IANA 时区列表。
 */
export function getTimeZoneOptions(current: string | null = null): { common: string[]; all: string[] } {
  const common = [...COMMON_TIME_ZONES];
  const commonSet = new Set<string>(common);
  let supported: string[] = [];
  try {
    supported = Intl.supportedValuesOf('timeZone').filter(zone => !commonSet.has(zone));
  } catch {
    supported = [];
  }
  const trimmedCurrent = current?.trim();
  if (trimmedCurrent && !commonSet.has(trimmedCurrent) && !supported.includes(trimmedCurrent)) {
    supported = [trimmedCurrent, ...supported].sort((a, b) => a.localeCompare(b));
  }
  return { common, all: supported };
}

/**
 * 校验并解析可选 TIME_ZONE（IANA 时区名称），留空时返回 null 表示跟随服务器时区。
 */
export function parseTimeZone(raw: string | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  if (!isValidTimeZone(trimmed)) {
    throw new Error('TIME_ZONE must be a valid IANA time zone');
  }
  return trimmed;
}

export function translate(locale: Locale, key: MessageKey, params?: TranslateParams): string {
  const template = dictionaries[locale][key];
  if (!params) return template;
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, name: string) =>
    Object.hasOwn(params, name) ? String(params[name]) : match);
}

export function createTranslator(locale: Locale): Translator {
  return (key, params) => translate(locale, key, params);
}

export function formatDateTime(value: string | null, locale: Locale, timeZone?: string | null): string {
  if (!value) return translate(locale, 'common.noReleasesYet');
  return new Intl.DateTimeFormat(locale, {
    timeZone: resolveTimeZone(timeZone),
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date(value));
}

export function clientMessages(locale: Locale) {
  const t = createTranslator(locale);
  return {
    invalidResponse: t('client.invalidResponse'),
    actionFailed: t('client.actionFailed'),
    submitting: t('client.submitting'),
    deleting: t('client.deleting'),
    logoutFailed: t('client.logoutFailed'),
    show: t('common.show'),
    hide: t('common.hide'),
    copied: t('common.copied'),
    manualCopy: t('client.manualCopy'),
    buildVersionRequiredIpa: t('client.buildVersionRequiredIpa'),
    optional: t('common.optional'),
    missingIosBundleId: t('client.missingIosBundleId'),
    uploadStarting: t('client.uploadStarting'),
    uploadSaving: t('client.uploadSaving'),
    uploadProgress: t('client.uploadProgress'),
    uploadUncertain: t('client.uploadUncertain'),
    uploadSuccess: t('client.uploadSuccess'),
    uploadFailed: t('client.uploadFailed'),
    iconUploading: t('client.iconUploading'),
    iconSaved: t('client.iconSaved'),
    iconRemoved: t('client.iconRemoved'),
    iconRemoving: t('client.iconRemoving'),
    iconInvalidType: t('client.iconInvalidType'),
    iconTooLarge: t('client.iconTooLarge'),
    iconSelected: t('client.iconSelected'),
    iconPasted: t('client.iconPasted'),
    iconUploadFailedAfterCreate: t('client.iconUploadFailedAfterCreate'),
  };
}

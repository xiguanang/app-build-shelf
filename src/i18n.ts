import { zhCN } from './locales/zh-CN.ts';
import type { MessageKey, Messages } from './locales/zh-CN.ts';
import { en } from './locales/en.ts';

export type Locale = 'zh-CN' | 'en';
export type { MessageKey, Messages };
export type TranslateParams = Record<string, string | number>;
export type Translator = (key: MessageKey, params?: TranslateParams) => string;

export const DEFAULT_LOCALE: Locale = 'zh-CN';
export const DEFAULT_TIME_ZONE = 'Asia/Shanghai';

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
 * 校验并解析可选 TIME_ZONE（IANA 时区名称），未填写时默认 Asia/Shanghai。
 */
export function parseTimeZone(raw: string | undefined): string {
  const trimmed = raw?.trim();
  if (!trimmed) return DEFAULT_TIME_ZONE;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed });
  } catch {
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

export function formatDateTime(value: string | null, locale: Locale, timeZone: string): string {
  if (!value) return translate(locale, 'common.noReleasesYet');
  return new Intl.DateTimeFormat(locale, {
    timeZone,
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

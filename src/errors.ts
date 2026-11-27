import { DEFAULT_LOCALE, translate } from './i18n.ts';
import type { MessageKey, TranslateParams } from './i18n.ts';

export class HttpError extends Error {
  status: number;
  code: string;
  messageKey?: MessageKey;
  messageParams?: TranslateParams;
  constructor(
    status: number,
    code: string,
    message: string,
    options?: { messageKey?: MessageKey; messageParams?: TranslateParams },
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.messageKey = options?.messageKey;
    this.messageParams = options?.messageParams;
  }
}

export function httpError(
  status: number,
  code: string,
  messageKey: MessageKey,
  messageParams?: TranslateParams,
): HttpError {
  return new HttpError(status, code, translate(DEFAULT_LOCALE, messageKey, messageParams), {
    messageKey,
    messageParams,
  });
}

export function text(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw httpError(400, 'INVALID_INPUT', 'error.invalidInput');
  return value.trim() || null;
}

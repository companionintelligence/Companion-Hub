import messages from '@ci-hub/common/i18n/translations/en.json';
import { HttpException, type HttpExceptionOptions } from '@nestjs/common';

export type TranslationKey = keyof typeof messages;

export class TranslatableError extends HttpException {
  constructor(message: TranslationKey, intlParams?: Record<string, string | undefined>, statusCode = 500, options?: HttpExceptionOptions) {
    super({ message, intlParams }, statusCode, options);
  }
}

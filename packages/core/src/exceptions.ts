/**
 * Every code the IANA HTTP Status Code Registry assigns (306 and 418 are registered as unused), with the phrases of
 * RFC 9110 but for 413 and 422, which keep their older ones. Prototype-less, so `constructor` finds nothing.
 */
const STATUS_TEXT: Partial<Record<number, string>> = Object.assign(Object.create(null), {
  100: 'Continue',
  101: 'Switching Protocols',
  102: 'Processing',
  103: 'Early Hints',
  200: 'OK',
  201: 'Created',
  202: 'Accepted',
  203: 'Non-Authoritative Information',
  204: 'No Content',
  205: 'Reset Content',
  206: 'Partial Content',
  207: 'Multi-Status',
  208: 'Already Reported',
  226: 'IM Used',
  300: 'Multiple Choices',
  301: 'Moved Permanently',
  302: 'Found',
  303: 'See Other',
  304: 'Not Modified',
  305: 'Use Proxy',
  307: 'Temporary Redirect',
  308: 'Permanent Redirect',
  400: 'Bad Request',
  401: 'Unauthorized',
  402: 'Payment Required',
  403: 'Forbidden',
  404: 'Not Found',
  405: 'Method Not Allowed',
  406: 'Not Acceptable',
  407: 'Proxy Authentication Required',
  408: 'Request Timeout',
  409: 'Conflict',
  410: 'Gone',
  411: 'Length Required',
  412: 'Precondition Failed',
  413: 'Payload Too Large',
  414: 'URI Too Long',
  415: 'Unsupported Media Type',
  416: 'Range Not Satisfiable',
  417: 'Expectation Failed',
  421: 'Misdirected Request',
  422: 'Unprocessable Entity',
  423: 'Locked',
  424: 'Failed Dependency',
  425: 'Too Early',
  426: 'Upgrade Required',
  428: 'Precondition Required',
  429: 'Too Many Requests',
  431: 'Request Header Fields Too Large',
  451: 'Unavailable For Legal Reasons',
  500: 'Internal Server Error',
  501: 'Not Implemented',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
  504: 'Gateway Timeout',
  505: 'HTTP Version Not Supported',
  506: 'Variant Also Negotiates',
  507: 'Insufficient Storage',
  508: 'Loop Detected',
  510: 'Not Extended',
  511: 'Network Authentication Required',
})

/** The reason phrase of a status code, `'Error'` for one the registry does not assign. */
export function statusText(statusCode: number): string {
  return STATUS_TEXT[statusCode] ?? 'Error'
}

export class HttpException extends Error {
  constructor(
    public statusCode: number,
    message: string,
    public details?: unknown,
  ) {
    super(message)
    this.name = this.constructor.name
  }

  toJSON(): Record<string, unknown> {
    return errorBody(this.statusCode, this.message, this.details)
  }
}

/** The JSON body of an error response, also for the 404 the app answers without an exception. @internal */
export function errorBody(statusCode: number, message: string, details?: unknown): Record<string, unknown> {
  return {
    statusCode,
    error: statusText(statusCode),
    message,
    ...(details ? { details } : {}),
  }
}

export class BadRequestException extends HttpException {
  constructor(message = 'Bad Request', details?: unknown) {
    super(400, message, details)
  }
}

export class UnauthorizedException extends HttpException {
  constructor(message = 'Unauthorized', details?: unknown) {
    super(401, message, details)
  }
}

export class ForbiddenException extends HttpException {
  constructor(message = 'Forbidden', details?: unknown) {
    super(403, message, details)
  }
}

export class NotFoundException extends HttpException {
  constructor(message = 'Not Found', details?: unknown) {
    super(404, message, details)
  }
}

export class ConflictException extends HttpException {
  constructor(message = 'Conflict', details?: unknown) {
    super(409, message, details)
  }
}

export class PayloadTooLargeException extends HttpException {
  constructor(message = 'Payload Too Large', details?: unknown) {
    super(413, message, details)
  }
}

export class UnsupportedMediaTypeException extends HttpException {
  constructor(message = 'Unsupported Media Type', details?: unknown) {
    super(415, message, details)
  }
}

export class UnprocessableException extends HttpException {
  constructor(message = 'Unprocessable Entity', details?: unknown) {
    super(422, message, details)
  }
}

export class TooManyRequestsException extends HttpException {
  constructor(message = 'Too Many Requests', details?: unknown) {
    super(429, message, details)
  }
}

export class InternalServerException extends HttpException {
  constructor(message = 'Internal Server Error', details?: unknown) {
    super(500, message, details)
  }
}

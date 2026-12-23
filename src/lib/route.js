export const CANDIDATES_PATH = '/api/chat-rewind.candidates';
export const INPLACE_PATH = '/api/chat-rewind.inplace';
export const CUTS_PATH = '/api/chat-rewind.cuts';
/** A rewind request is a session id plus a Turn number or a seq. */
export const MAX_REQUEST_BYTES = 16 * 1024;

export class RequestBoundaryError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'RequestBoundaryError';
    this.status = status;
  }
}

function header(headers, name) {
  const value = headers?.[name];
  return Array.isArray(value) ? value[0] : typeof value === 'string' ? value : undefined;
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseAuthority(authority) {
  try {
    return new URL(`http://${authority}`);
  } catch {
    return undefined;
  }
}

function isLoopbackHostname(hostname) {
  if (hostname === 'localhost' || hostname === '[::1]') return true;
  const parts = hostname.split('.');
  return parts.length === 4
    && parts[0] === '127'
    && parts.every((part) => /^\d{1,3}$/u.test(part) && Number(part) <= 255);
}

function isTrustedAuthority(hostUrl, trustedHosts) {
  return trustedHosts.some((entry) => {
    if (typeof entry !== 'string') return false;
    const entryUrl = parseAuthority(entry);
    if (entryUrl === undefined) return false;
    return entryUrl.port === '' || entryUrl.port === hostUrl.port
      ? entryUrl.hostname === hostUrl.hostname
      : entryUrl.host === hostUrl.host;
  });
}

/**
 * Mirror DSH Web's own `/api` Host/Origin trust fence for a plugin route.
 * @param {import('node:http').IncomingMessage} request
 * @param {readonly string[]} trustedHosts
 * @returns {boolean}
 */
export function isTrustedRequest(request, trustedHosts) {
  const host = header(request.headers, 'host');
  if (host === undefined) return false;
  const hostUrl = parseAuthority(host);
  if (hostUrl === undefined) return false;
  if (!isLoopbackHostname(hostUrl.hostname) && !isTrustedAuthority(hostUrl, trustedHosts)) return false;
  if (header(request.headers, 'sec-fetch-site') === 'cross-site') return false;
  const origin = header(request.headers, 'origin');
  if (origin === undefined) return true;
  try {
    return new URL(origin).host === hostUrl.host;
  } catch {
    return false;
  }
}

async function readJsonBody(request) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.byteLength;
    if (bytes > MAX_REQUEST_BYTES) throw new RequestBoundaryError(413, 'request body is too large');
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (text === '') throw new RequestBoundaryError(400, 'request body must be valid JSON');
  try {
    return JSON.parse(text);
  } catch {
    throw new RequestBoundaryError(400, 'request body must be valid JSON');
  }
}

function writeJson(response, status, value) {
  response.writeHead(status, {
    'Cache-Control': 'no-store',
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(JSON.stringify(value));
}

// 严格限制请求字段，旧客户端携带额外参数时不执行任何操作。
export function endpoint(action, mutation, trustedHosts) {
  const keys = mutation ? ['sessionId', 'seq'] : ['sessionId'];
  return async (request, response) => {
    try {
      if (request.method !== 'POST') throw new RequestBoundaryError(405, 'Method not allowed');
      if (!isTrustedRequest(request, trustedHosts())) throw new RequestBoundaryError(403, 'Forbidden');
      if (header(request.headers, 'content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
        throw new RequestBoundaryError(415, 'Expected application/json');
      }
      const body = await readJsonBody(request);
      if (!isRecord(body) || Object.keys(body).some(key => !keys.includes(key)) ||
          typeof body.sessionId !== 'string' || !body.sessionId ||
          (mutation && (!Number.isSafeInteger(body.seq) || body.seq < 0))) {
        throw new RequestBoundaryError(400, 'Invalid request');
      }
      writeJson(response, 200, { ok: true, ...await action(body) });
    } catch (error) {
      const status = error.status ?? (error.code ? 409 : 500);
      writeJson(response, status, { ok: false, code: error.code, message: status === 500 ? 'Rewind failed' : error.message });
    }
  };
}

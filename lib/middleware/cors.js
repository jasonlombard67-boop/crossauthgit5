// lib/middleware/cors.js
import { parse, serialize } from 'cookie';

/**
 * Apply CORS headers and handle preflight OPTIONS requests.
 * APP_URL is read per-request so it works correctly in both dev and production.
 * Returns true if the handler should stop (preflight already handled).
 */
export function applyCors(req, res) {
  const origin = process.env.APP_URL || 'http://localhost:3000';
  res.setHeader('Access-Control-Allow-Origin',      origin);
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Methods',     'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers',     'Content-Type');

  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return true;
  }
  return false;
}

/** Parse cookies from the request into an object. */
export function parseCookies(req) {
  return parse(req.headers.cookie || '');
}

/** Append a Set-Cookie header. */
export function setCookie(res, name, value, options = {}) {
  const existing = res.getHeader('Set-Cookie') || [];
  const cookies  = Array.isArray(existing) ? existing : [existing];
  cookies.push(serialize(name, value, options));
  res.setHeader('Set-Cookie', cookies);
}

/** Clear a cookie by setting maxAge=0. */
export function clearCookie(res, name, options = {}) {
  setCookie(res, name, '', { ...options, maxAge: 0 });
}

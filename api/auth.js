// api/auth.js — single serverless function handling all /api/auth/* routes
// Vercel rewrites /api/auth/:action → /api/auth?action=:action (query params merged)
import bcrypt from 'bcrypt';
import { prisma } from '../lib/config/prisma.js';
import { applyCors, parseCookies, setCookie, clearCookie } from '../lib/middleware/cors.js';
import { requireAuth } from '../lib/middleware/auth.js';
import { generateAccessToken, generateRefreshToken, verifyRefreshToken } from '../lib/services/jwtService.js';
import { createOtpToken, expireUserOtps, validateOtpToken, markOtpUsed } from '../lib/services/otpService.js';
import { createSessionConfirmation, getSessionStatus, confirmSession } from '../lib/services/sessionService.js';
import { sendLoginDeepLink } from '../lib/services/telegramService.js';
import {
  COOKIE_OPTIONS, ACCESS_TOKEN_COOKIE, REFRESH_TOKEN_COOKIE,
  OTP_TYPES, SESSION_STATUS,
} from '../lib/config/constants.js';

export default async function handler(req, res) {
  if (applyCors(req, res)) return;

  const action = (req.query.action || '').replace(/\/$/, '');

  switch (action) {

    // ── POST /api/auth/register ───────────────────────────────────────────
    case 'register': {
      if (req.method !== 'POST') return res.status(405).json({ message: 'Method not allowed.' });
      try {
        const { email, password, fullName } = req.body;
        if (!email || !password || !fullName)
          return res.status(400).json({ success: false, message: 'email, password, and fullName are required.' });
        if (password.length < 8)
          return res.status(400).json({ success: false, message: 'Password must be at least 8 characters.' });

        const existing = await prisma.user.findUnique({ where: { email } });
        if (existing)
          return res.status(409).json({ success: false, message: 'Email already registered.' });

        const passwordHash = await bcrypt.hash(password, 12);
        const user = await prisma.user.create({
          data:   { email, passwordHash, fullName },
          select: { id: true, email: true, fullName: true, createdAt: true },
        });
        return res.status(201).json({ success: true, user });
      } catch (err) {
        console.error('register error:', err);
        return res.status(500).json({ success: false, message: 'Registration failed.' });
      }
    }

    // ── POST /api/auth/login ──────────────────────────────────────────────
    case 'login': {
      if (req.method !== 'POST') return res.status(405).json({ message: 'Method not allowed.' });
      try {
        const { email, password, requestDevice } = req.body;
        if (!email || !password)
          return res.status(400).json({ success: false, message: 'Email and password are required.' });

        const requestIp = req.headers['x-forwarded-for']?.split(',')[0].trim() || req.socket?.remoteAddress;
        const user = await prisma.user.findUnique({ where: { email } });
        if (!user || !user.isActive)
          return res.status(401).json({ success: false, message: 'Invalid credentials.' });

        const valid = await bcrypt.compare(password, user.passwordHash);
        if (!valid)
          return res.status(401).json({ success: false, message: 'Invalid credentials.' });

        if (!user.telegramChatId)
          return res.status(403).json({
            success: false,
            message: 'No Telegram account linked. Please link Telegram first.',
            requiresTelegramLink: true,
          });

        await expireUserOtps(user.id, OTP_TYPES.LOGIN);
        const otp = await createOtpToken({
          userId:        user.id,
          type:          OTP_TYPES.LOGIN,
          requestIp,
          requestDevice: requestDevice || 'Unknown Device',
        });
        const sc = await createSessionConfirmation(user.id, otp.id);

        const appUrl = process.env.APP_URL || `https://${req.headers.host}`;
        await sendLoginDeepLink({
          chatId:        user.telegramChatId,
          otpToken:      otp.token,
          requestDevice: requestDevice || 'Unknown Device',
          requestIp,
          appUrl,
        });

        return res.json({
          success:   true,
          message:   '📱 A login link has been sent to your Telegram. Please click it to continue.',
          sessionId: sc.id,
        });
      } catch (err) {
        console.error('login error:', err);
        return res.status(500).json({ success: false, message: 'Login failed. Please try again.' });
      }
    }

    // ── POST /api/auth/login-for-link ─────────────────────────────────────
    case 'login-for-link': {
      if (req.method !== 'POST') return res.status(405).json({ message: 'Method not allowed.' });
      try {
        const { email, password } = req.body;
        if (!email || !password)
          return res.status(400).json({ success: false, message: 'Email and password required.' });

        const user = await prisma.user.findUnique({ where: { email } });
        if (!user || !user.isActive)
          return res.status(401).json({ success: false, message: 'Invalid credentials.' });

        const valid = await bcrypt.compare(password, user.passwordHash);
        if (!valid)
          return res.status(401).json({ success: false, message: 'Invalid credentials.' });

        const token = generateAccessToken({ sub: user.id, email: user.email });
        setCookie(res, ACCESS_TOKEN_COOKIE, token, { ...COOKIE_OPTIONS, maxAge: 15 * 60 });
        return res.json({ success: true });
      } catch (err) {
        console.error('login-for-link error:', err);
        return res.status(500).json({ success: false, message: 'Server error.' });
      }
    }

    // ── POST /api/auth/link-telegram-request ─────────────────────────────
    case 'link-telegram-request': {
      if (req.method !== 'POST') return res.status(405).json({ message: 'Method not allowed.' });
      const authUser = requireAuth(req, res);
      if (!authUser) return;
      try {
        const { telegramChatId } = req.body;
        if (!telegramChatId)
          return res.status(400).json({ success: false, message: 'telegramChatId is required.' });

        const code = Math.floor(100000 + Math.random() * 900000).toString();
        await expireUserOtps(authUser.sub, OTP_TYPES.TELEGRAM_LINK);
        await prisma.otpToken.create({
          data: {
            userId:        authUser.sub,
            token:         `link_${code}`,
            type:          OTP_TYPES.TELEGRAM_LINK,
            expiresAt:     new Date(Date.now() + 5 * 60 * 1000),
            requestDevice: telegramChatId,
          },
        });

        const botName = process.env.TELEGRAM_BOT_NAME || 'TeleAuthBot';
        return res.json({
          success: true,
          message: `Send this code to @${botName} on Telegram: /link ${code}`,
          code,
          chatId: telegramChatId,
        });
      } catch (err) {
        console.error('link-telegram-request error:', err);
        return res.status(500).json({ success: false, message: 'Failed to generate link code.' });
      }
    }

    // ── GET /api/auth/telegram-verify ─────────────────────────────────────
    // Triggered when user clicks the Telegram login button.
    // Deep link URL: /auth/telegram-verify?token=otp_xxx
    // Vercel rewrite: /auth/telegram-verify → /api/auth?action=telegram-verify&:query*
    // So req.query = { action: 'telegram-verify', token: 'otp_xxx' }
    case 'telegram-verify': {
      if (req.method !== 'GET') return res.status(405).json({ message: 'Method not allowed.' });
      const { token } = req.query;
      const confirmedIp = req.headers['x-forwarded-for']?.split(',')[0].trim() || req.socket?.remoteAddress;

      if (!token) return res.status(400).send(renderAuthError('Missing token parameter.'));

      try {
        const otp = await validateOtpToken(token);
        await markOtpUsed(otp.id);

        const sc = await prisma.sessionConfirmation.findFirst({
          where: { otpTokenId: otp.id, status: SESSION_STATUS.PENDING },
        });
        if (sc) await confirmSession(sc.id, confirmedIp);

        await prisma.user.update({
          where: { id: otp.userId },
          data:  { lastLoginAt: new Date(), lastLoginIp: confirmedIp },
        });

        const payload      = { sub: otp.user.id, email: otp.user.email };
        const accessToken  = generateAccessToken(payload);
        const refreshToken = generateRefreshToken(payload);

        const refreshExpiry = new Date();
        refreshExpiry.setDate(refreshExpiry.getDate() + 7);

        await prisma.refreshToken.create({
          data: {
            userId:     otp.user.id,
            token:      refreshToken,
            expiresAt:  refreshExpiry,
            deviceInfo: { ip: confirmedIp, verifiedAt: new Date().toISOString() },
          },
        });

        setCookie(res, ACCESS_TOKEN_COOKIE,  accessToken,  { ...COOKIE_OPTIONS, maxAge: 15 * 60 });
        setCookie(res, REFRESH_TOKEN_COOKIE, refreshToken, { ...COOKIE_OPTIONS, maxAge: 7 * 24 * 60 * 60 });
        return res.redirect(302, '/dashboard');
      } catch (err) {
        console.warn('Telegram verify failed:', err.message);
        return res.status(400).send(renderAuthError(err.message));
      }
    }

    // ── GET /api/auth/session-status?sessionId=xxx ────────────────────────
    case 'session-status': {
      if (req.method !== 'GET') return res.status(405).json({ message: 'Method not allowed.' });
      // Vercel merges query params: req.query = { action: 'session-status', sessionId: 'xxx' }
      const { sessionId } = req.query;
      if (!sessionId) return res.status(400).json({ success: false, message: 'sessionId is required.' });
      try {
        const sc = await getSessionStatus(sessionId);
        if (!sc) return res.status(404).json({ success: false, message: 'Session not found.' });
        return res.json({ success: true, status: sc.status, confirmedAt: sc.confirmedAt });
      } catch (err) {
        console.error('session-status error:', err);
        return res.status(500).json({ success: false, message: 'Failed to check session.' });
      }
    }

    // ── GET /api/auth/me ──────────────────────────────────────────────────
    case 'me': {
      if (req.method !== 'GET') return res.status(405).json({ message: 'Method not allowed.' });
      const authUser = requireAuth(req, res);
      if (!authUser) return;
      try {
        const user = await prisma.user.findUnique({
          where:  { id: authUser.sub },
          select: {
            id: true, email: true, fullName: true,
            telegramUsername: true, telegramLinkedAt: true,
            lastLoginAt: true, createdAt: true,
          },
        });
        if (!user) return res.status(404).json({ success: false, message: 'User not found.' });
        return res.json({ success: true, user });
      } catch (err) {
        console.error('me error:', err);
        return res.status(500).json({ success: false, message: 'Failed to fetch user.' });
      }
    }

    // ── POST /api/auth/refresh-token ──────────────────────────────────────
    case 'refresh-token': {
      if (req.method !== 'POST') return res.status(405).json({ message: 'Method not allowed.' });
      const cookies = parseCookies(req);
      const token   = cookies[REFRESH_TOKEN_COOKIE];
      if (!token) return res.status(401).json({ success: false, message: 'No refresh token.' });
      try {
        const payload = verifyRefreshToken(token);
        const stored  = await prisma.refreshToken.findUnique({ where: { token } });
        if (!stored || stored.revokedAt || new Date() > stored.expiresAt)
          return res.status(401).json({ success: false, message: 'Refresh token invalid or revoked.' });

        const user = await prisma.user.findUnique({ where: { id: payload.sub } });
        if (!user || !user.isActive)
          return res.status(401).json({ success: false, message: 'User not found or inactive.' });

        await prisma.refreshToken.update({ where: { token }, data: { revokedAt: new Date() } });

        const newAccess  = generateAccessToken({ sub: user.id, email: user.email });
        const newRefresh = generateRefreshToken({ sub: user.id, email: user.email });
        const expiry = new Date();
        expiry.setDate(expiry.getDate() + 7);
        await prisma.refreshToken.create({ data: { userId: user.id, token: newRefresh, expiresAt: expiry } });

        setCookie(res, ACCESS_TOKEN_COOKIE,  newAccess,  { ...COOKIE_OPTIONS, maxAge: 15 * 60 });
        setCookie(res, REFRESH_TOKEN_COOKIE, newRefresh, { ...COOKIE_OPTIONS, maxAge: 7 * 24 * 60 * 60 });
        return res.json({ success: true, message: 'Tokens refreshed.' });
      } catch (err) {
        console.error('refresh-token error:', err.message);
        return res.status(401).json({ success: false, message: 'Invalid refresh token.' });
      }
    }

    // ── POST /api/auth/logout ─────────────────────────────────────────────
    case 'logout': {
      if (req.method !== 'POST') return res.status(405).json({ message: 'Method not allowed.' });
      const cookies = parseCookies(req);
      const token   = cookies[REFRESH_TOKEN_COOKIE];
      if (token) {
        await prisma.refreshToken
          .update({ where: { token }, data: { revokedAt: new Date() } })
          .catch(() => {});
      }
      clearCookie(res, ACCESS_TOKEN_COOKIE,  COOKIE_OPTIONS);
      clearCookie(res, REFRESH_TOKEN_COOKIE, COOKIE_OPTIONS);
      return res.json({ success: true, message: 'Logged out.' });
    }

    default:
      return res.status(404).json({ success: false, message: `Auth route not found: "${action}"` });
  }
}

function renderAuthError(message) {
  return `<!DOCTYPE html>
<html lang="en"><head>
  <meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Auth Error — TeleAuth</title>
  <style>
    body{font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;
    min-height:100vh;margin:0;background:#0f1117;color:#e2e8f0}
    .box{background:#1a1d27;border:1px solid #2a2d3e;padding:2rem 2.5rem;border-radius:14px;
    text-align:center;max-width:420px}
    h1{color:#ef4444;margin-bottom:.75rem}p{color:#94a3b8;margin-bottom:1.5rem}
    a{color:#6366f1;text-decoration:none}a:hover{text-decoration:underline}
  </style>
</head><body>
  <div class="box">
    <h1>⚠️ Authentication Failed</h1>
    <p>${message}</p>
    <a href="/login">← Back to Login</a>
  </div>
</body></html>`;
}

// api/bot.js — handles /api/bot/setup and /api/bot/webhook
// Vercel rewrites /api/bot/:action → /api/bot?action=:action
import { prisma } from '../lib/config/prisma.js';
import { applyCors } from '../lib/middleware/cors.js';
import { markOtpUsed } from '../lib/services/otpService.js';
import { sendNotification, registerWebhook, getWebhookInfo } from '../lib/services/telegramService.js';
import { OTP_TYPES } from '../lib/config/constants.js';

export default async function handler(req, res) {
  const action = (req.query.action || '').replace(/\/$/, '');

  switch (action) {

    // ── GET /api/bot/setup?secret=xxx ─────────────────────────────────────
    // Visit once after deploying to register the Telegram webhook.
    case 'setup': {
      if (applyCors(req, res)) return;
      if (req.method !== 'GET') return res.status(405).end();

      const { secret } = req.query;
      if (!secret || secret !== process.env.SETUP_SECRET)
        return res.status(401).json({ error: 'Unauthorized. Provide ?secret=YOUR_SETUP_SECRET' });

      try {
        const appUrl = process.env.APP_URL;
        if (!appUrl) return res.status(500).json({ error: 'APP_URL env var not set.' });

        const ok = await registerWebhook(appUrl);
        if (!ok) return res.status(500).json({ success: false, message: 'Failed to register webhook with Telegram.' });

        const info = await getWebhookInfo();
        return res.json({ success: true, message: 'Webhook registered!', info });
      } catch (err) {
        console.error('Bot setup error:', err);
        return res.status(500).json({ success: false, error: err.message });
      }
    }

    // ── POST /api/bot/webhook ─────────────────────────────────────────────
    // Telegram calls this for every incoming message/command.
    // Never apply CORS here — this is a server-to-server call from Telegram.
    case 'webhook': {
      if (req.method !== 'POST') return res.status(405).end();

      // Verify secret header to prevent spoofing
      const secret = req.headers['x-telegram-bot-api-secret-token'];
      if (process.env.TELEGRAM_WEBHOOK_SECRET && secret !== process.env.TELEGRAM_WEBHOOK_SECRET)
        return res.status(401).end();

      try {
        const update  = req.body;
        const message = update?.message;
        if (!message?.text) return res.status(200).end();

        const chatId   = String(message.chat.id);
        const text     = message.text.trim();
        const username = message.from?.username || message.from?.first_name || 'there';

        // /start
        if (text === '/start' || text.startsWith('/start ')) {
          await sendNotification(chatId,
            `👋 Welcome to *TeleAuth Bot*, ${username}!\n\n` +
            `I send you one-click login links when you sign in.\n\n` +
            `*Commands:*\n` +
            `/link <code> — Link your Telegram account\n` +
            `/unlink — Unlink your account\n` +
            `/status — Check link status\n` +
            `/help — Show commands`
          );
          return res.status(200).end();
        }

        // /help
        if (text === '/help') {
          await sendNotification(chatId,
            `*TeleAuth Bot Commands*\n\n` +
            `/link <code> — Link your account (get code from the web app)\n` +
            `/unlink — Remove your Telegram link\n` +
            `/status — Check if your account is linked`
          );
          return res.status(200).end();
        }

        // /link <code>
        if (text.startsWith('/link')) {
          const code = text.split(' ')[1];
          if (!code) {
            await sendNotification(chatId, '❌ Usage: `/link 123456` — get the code from the web app.');
            return res.status(200).end();
          }

          const otp = await prisma.otpToken.findFirst({
            where: {
              token:     `link_${code}`,
              type:      OTP_TYPES.TELEGRAM_LINK,
              usedAt:    null,
              expiresAt: { gt: new Date() },
            },
            include: { user: true },
          });

          if (!otp) {
            await sendNotification(chatId, '❌ Invalid or expired code. Please request a new one from the web app.');
            return res.status(200).end();
          }

          const existing = await prisma.user.findUnique({ where: { telegramChatId: chatId } });
          if (existing && existing.id !== otp.userId) {
            await sendNotification(chatId, '⚠️ This Telegram account is already linked to another user.');
            return res.status(200).end();
          }

          await markOtpUsed(otp.id);
          await prisma.user.update({
            where: { id: otp.userId },
            data: {
              telegramChatId:   chatId,
              telegramUsername: message.from?.username || null,
              telegramLinkedAt: new Date(),
            },
          });

          await sendNotification(chatId,
            `✅ *Account linked successfully!*\n\nWelcome, *${otp.user.fullName}*! You will now receive login links here.`
          );
          return res.status(200).end();
        }

        // /unlink
        if (text === '/unlink') {
          const user = await prisma.user.findUnique({ where: { telegramChatId: chatId } });
          if (!user) {
            await sendNotification(chatId, 'ℹ️ No account is currently linked to this Telegram chat.');
            return res.status(200).end();
          }
          await prisma.user.update({
            where: { id: user.id },
            data:  { telegramChatId: null, telegramUsername: null, telegramLinkedAt: null },
          });
          await sendNotification(chatId, '✅ Your Telegram account has been unlinked successfully.');
          return res.status(200).end();
        }

        // /status
        if (text === '/status') {
          const user = await prisma.user.findUnique({
            where:  { telegramChatId: chatId },
            select: { email: true, fullName: true, telegramLinkedAt: true },
          });
          if (!user) {
            await sendNotification(chatId, '❌ No account linked.\n\nUse `/link <code>` after getting a code from the web app.');
          } else {
            await sendNotification(chatId,
              `✅ *Account Linked*\n\n` +
              `👤 ${user.fullName}\n` +
              `📧 ${user.email}\n` +
              `🔗 Since: ${user.telegramLinkedAt?.toLocaleDateString() || 'Unknown'}`
            );
          }
          return res.status(200).end();
        }

        // Unknown command
        await sendNotification(chatId, '❓ Unknown command. Type /help to see available commands.');
        return res.status(200).end();

      } catch (err) {
        console.error('Webhook handler error:', err);
        // Always return 200 to Telegram — otherwise it retries indefinitely
        return res.status(200).end();
      }
    }

    default:
      return res.status(404).json({ success: false, message: `Bot route not found: "${action}"` });
  }
}

// api/meta.js — returns public app config (bot name etc.)
import { applyCors } from '../lib/middleware/cors.js';

export default function handler(req, res) {
  if (applyCors(req, res)) return;
  res.json({ botName: process.env.TELEGRAM_BOT_NAME || 'TeleAuthBot' });
}

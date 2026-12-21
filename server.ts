import 'dotenv/config';
import express, { type Request, type Response } from 'express';
import fs from 'fs';
import nodemailer from 'nodemailer';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = path.resolve(__dirname, 'data');
const SETTINGS_FILE = path.resolve(DATA_DIR, 'notification-settings.json');

const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';
const EMAIL_SUBJECT = 'New Medicine Added – MEDICARE';
const GMAIL_SEND_ENDPOINT = 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send';

interface MedicineItemInput {
  name: string;
  dose?: string;
  time12: string;
  time24: string;
  dateAdded: string;
}

interface SendEmailBody {
  to?: unknown;
  accountName?: unknown;
  notificationId?: unknown;
  items?: unknown;
}

// Track sent notification IDs to prevent duplicate emails for the same medicine addition.
const NOTIFICATION_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_SENT_ENTRIES = 5000;
const sentNotifications = new Map<string, number>();

// Lightweight per-IP rate limiting (max 20 requests per 15 minutes).
const RATE_WINDOW_MS = 15 * 60 * 1000;
const RATE_MAX_REQUESTS = 20;
const rateBuckets = new Map<string, number[]>();

function pruneMap(map: Map<string, number>, now: number) {
  for (const [key, timestamp] of map.entries()) {
    if (now - timestamp > NOTIFICATION_TTL_MS) {
      map.delete(key);
    }
  }
  while (map.size > MAX_SENT_ENTRIES) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

function pruneSentNotifications(now: number) {
  pruneMap(sentNotifications, now);
}

function checkRateLimit(buckets: Map<string, number[]>, ip: string): boolean {
  const now = Date.now();
  const timestamps = (buckets.get(ip) ?? []).filter((t) => now - t < RATE_WINDOW_MS);
  if (timestamps.length >= RATE_MAX_REQUESTS) {
    buckets.set(ip, timestamps);
    return true;
  }
  timestamps.push(now);
  buckets.set(ip, timestamps);
  return false;
}

function isRateLimited(ip: string): boolean {
  return checkRateLimit(rateBuckets, ip);
}

function cleanHeader(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

function isValidEmail(email: string): boolean {
  return email.length <= 120 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email);
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function encodeSubjectHeader(subject: string): string {
  const clean = cleanHeader(subject);
  if (/^[\x20-\x7E]*$/.test(clean)) return clean;
  return `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`;
}

function toBase64Url(input: string): string {
  return Buffer.from(input, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function getSmtpConfig() {
  const host = (process.env.SMTP_HOST ?? '').trim();
  const user = (process.env.SMTP_USER ?? '').trim();
  const pass = process.env.SMTP_PASS ?? '';
  const portRaw = Number(process.env.SMTP_PORT || 0);
  const secureEnv = (process.env.SMTP_SECURE ?? '').trim().toLowerCase();
  const port = portRaw > 0 && portRaw <= 65535 ? portRaw : secureEnv === 'true' ? 465 : 587;
  const secure = secureEnv ? secureEnv === 'true' : port === 465;
  const from = cleanHeader((process.env.SMTP_FROM ?? '').trim() || `MEDICARE by ZENVORA <${user}>`);

  const configured = Boolean(host && user && pass);
  return { configured, host, port, secure, user, pass, from };
}

interface StoredUserSettings {
  accountId: string;
  email: string;
  emailNotificationsEnabled: boolean;
  updatedAt: string;
}

function ensureSafeSettingsPath(): string {
  const resolved = path.resolve(SETTINGS_FILE);
  if (!resolved.startsWith(DATA_DIR + path.sep)) {
    throw new Error('Invalid settings path');
  }
  fs.mkdirSync(DATA_DIR, { recursive: true });
  return resolved;
}

function readAllSettings(): Record<string, StoredUserSettings> {
  try {
    const filePath = ensureSafeSettingsPath();
    if (!fs.existsSync(filePath)) return {};
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed as Record<string, StoredUserSettings>;
  } catch {
    return {};
  }
}

function writeAllSettings(map: Record<string, StoredUserSettings>) {
  const filePath = ensureSafeSettingsPath();
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(map, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function isValidAccountId(value: string): boolean {
  return /^[a-zA-Z0-9_-]{1,64}$/.test(value);
}

function buildEmailContent(accountName: string, items: MedicineItemInput[]) {
  const safeAccount = escapeHtml(accountName);
  const isSingle = items.length === 1;
  const headingText = isSingle
    ? 'New Medicine Added'
    : `${items.length} New Medicines Added`;
  const introText = isSingle
    ? `Your new medicine has been saved to the reminder schedule for ${accountName}.`
    : `${items.length} new medicines have been saved to the reminder schedule for ${accountName}.`;

  const rowsHtml = items
    .map(
      (item) => `
        <tr>
          <td style="padding:12px 14px;border-bottom:1px solid #D9E4E2;font-weight:600;color:#0F2428;">${escapeHtml(item.name)}${
            item.dose
              ? `<div style="font-weight:400;font-size:12px;color:#566D72;margin-top:2px;">${escapeHtml(item.dose)}</div>`
              : ''
          }</td>
          <td style="padding:12px 14px;border-bottom:1px solid #D9E4E2;color:#0F2428;white-space:nowrap;">${escapeHtml(item.time12)}<div style="font-size:11px;color:#566D72;">${escapeHtml(item.time24)}</div></td>
          <td style="padding:12px 14px;border-bottom:1px solid #D9E4E2;color:#566D72;white-space:nowrap;">${escapeHtml(item.dateAdded)}</td>
        </tr>`
    )
    .join('');

  const html = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(EMAIL_SUBJECT)}</title></head>
<body style="margin:0;padding:0;background:#F5F8F7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Inter,Arial,sans-serif;color:#0F2428;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#F5F8F7;padding:28px 14px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:580px;background:#FFFFFF;border:1px solid #D9E4E2;border-radius:16px;overflow:hidden;">
          <tr>
            <td style="background:#0B7A70;padding:22px 24px;color:#FFFFFF;">
              <div style="font-size:11px;letter-spacing:0.14em;text-transform:uppercase;opacity:0.9;">MEDICARE by ZENVORA</div>
              <h1 style="margin:8px 0 0;font-size:22px;line-height:1.25;font-weight:700;color:#FFFFFF;">${escapeHtml(headingText)}</h1>
            </td>
          </tr>
          <tr>
            <td style="padding:24px;">
              <p style="margin:0 0 14px;font-size:15px;line-height:1.55;color:#0F2428;">Hello,</p>
              <p style="margin:0 0 18px;font-size:14px;line-height:1.6;color:#566D72;">${escapeHtml(introText)} Here is your confirmation summary:</p>
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border:1px solid #D9E4E2;border-radius:12px;border-collapse:separate;border-spacing:0;overflow:hidden;">
                <thead>
                  <tr style="background:#EAF4F2;">
                    <th align="left" style="padding:10px 14px;font-size:11px;letter-spacing:0.08em;text-transform:uppercase;color:#566D72;border-bottom:1px solid #D9E4E2;">Medicine</th>
                    <th align="left" style="padding:10px 14px;font-size:11px;letter-spacing:0.08em;text-transform:uppercase;color:#566D72;border-bottom:1px solid #D9E4E2;">Time</th>
                    <th align="left" style="padding:10px 14px;font-size:11px;letter-spacing:0.08em;text-transform:uppercase;color:#566D72;border-bottom:1px solid #D9E4E2;">Date Added</th>
                  </tr>
                </thead>
                <tbody>${rowsHtml}</tbody>
              </table>
              <div style="margin-top:20px;padding:12px 14px;background:#DDF3EF;border-radius:10px;font-size:13px;line-height:1.5;color:#0F2428;">
                <strong>Confirmation:</strong> Your reminder alarm is active for ${safeAccount}. Please take each dose on time and press <strong>Stop</strong> on your device to confirm it.
              </div>
              <p style="margin:20px 0 0;font-size:12px;line-height:1.5;color:#566D72;">This is an automated confirmation email from <strong>MEDICARE by ZENVORA</strong>. Demo reminder schedule — not medical advice.</p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  const textLines = items.map(
    (item, index) =>
      `${items.length > 1 ? `${index + 1}. ` : ''}Medicine: ${item.name}${
        item.dose ? ` (${item.dose})` : ''
      } | Time: ${item.time12} (${item.time24}) | Date Added: ${item.dateAdded}`
  );

  const text = [
    'MEDICARE by ZENVORA',
    headingText,
    '',
    'Hello,',
    introText,
    '',
    ...textLines,
    '',
    `Confirmation: Your reminder alarm is active for ${accountName}. Please take each dose on time and press Stop on your device to confirm it.`,
    '',
    '-- MEDICARE by ZENVORA',
  ].join('\r\n');

  return { html, text };
}

function validateAndNormalizeBody(body: SendEmailBody):
  | {
      ok: true;
      to: string;
      accountName: string;
      notificationId: string;
      items: MedicineItemInput[];
    }
  | { ok: false; error: string } {
  const to = cleanHeader(typeof body.to === 'string' ? body.to : '');
  if (!isValidEmail(to)) {
    return { ok: false, error: 'Please provide a valid registered email address.' };
  }

  const accountName = cleanHeader(
    typeof body.accountName === 'string' && body.accountName.trim()
      ? body.accountName.slice(0, 60)
      : 'Patient'
  );

  const notificationId = cleanHeader(
    typeof body.notificationId === 'string' ? body.notificationId.slice(0, 120) : ''
  );
  if (!notificationId || notificationId.length < 4) {
    return { ok: false, error: 'Missing notification ID.' };
  }

  if (!Array.isArray(body.items) || body.items.length === 0 || body.items.length > 50) {
    return { ok: false, error: 'Provide between 1 and 50 medicine entries.' };
  }

  const items: MedicineItemInput[] = [];
  for (const rawItem of body.items) {
    if (!rawItem || typeof rawItem !== 'object') {
      return { ok: false, error: 'Invalid medicine entry.' };
    }
    const candidate = rawItem as Record<string, unknown>;
    const name = cleanHeader(typeof candidate.name === 'string' ? candidate.name.slice(0, 80) : '');
    const dose = cleanHeader(typeof candidate.dose === 'string' ? candidate.dose.slice(0, 120) : '');
    const time12 = cleanHeader(
      typeof candidate.time12 === 'string' ? candidate.time12.slice(0, 20) : ''
    );
    const time24 = cleanHeader(
      typeof candidate.time24 === 'string' ? candidate.time24.slice(0, 10) : ''
    );
    const dateAdded = cleanHeader(
      typeof candidate.dateAdded === 'string' && candidate.dateAdded.trim()
        ? candidate.dateAdded.slice(0, 40)
        : new Date().toLocaleDateString(undefined, {
            day: 'numeric',
            month: 'short',
            year: 'numeric',
          })
    );

    if (!name || !time12 || !time24) {
      return { ok: false, error: 'Each medicine entry must include name and scheduled time.' };
    }
    items.push({ name, dose, time12, time24, dateAdded });
  }

  return { ok: true, to, accountName, notificationId, items };
}

function buildMultipartMime(to: string, subject: string, text: string, html: string): string {
  const boundary = `medicare_boundary_${Date.now().toString(36)}`;
  return [
    `To: ${cleanHeader(to)}`,
    `Subject: ${encodeSubjectHeader(subject)}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: 8bit',
    '',
    text,
    '',
    `--${boundary}`,
    'Content-Type: text/html; charset="UTF-8"',
    'Content-Transfer-Encoding: 8bit',
    '',
    html,
    '',
    `--${boundary}--`,
  ].join('\r\n');
}

async function startServer() {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '64kb' }));

  app.get('/api/mail-status', (_req: Request, res: Response) => {
    const smtp = getSmtpConfig();
    res.json({
      smtpConfigured: smtp.configured,
      provider: smtp.configured ? 'smtp' : 'gmail-oauth',
      subject: EMAIL_SUBJECT,
    });
  });

  app.get('/api/user-settings', (req: Request, res: Response) => {
    const accountId = cleanHeader(typeof req.query.accountId === 'string' ? req.query.accountId : '');
    if (!isValidAccountId(accountId)) {
      res.status(400).json({ ok: false, error: 'Valid accountId is required.' });
      return;
    }
    const all = readAllSettings();
    const record = all[accountId] ?? null;
    if (!record) {
      res.json({ ok: true, settings: null });
      return;
    }
    res.json({
      ok: true,
      settings: {
        accountId: record.accountId,
        email: record.email || '',
        emailNotificationsEnabled: record.emailNotificationsEnabled !== false,
        updatedAt: record.updatedAt,
      },
    });
  });

  app.put('/api/user-settings', (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const accountId = cleanHeader(typeof body.accountId === 'string' ? body.accountId : '');
    if (!isValidAccountId(accountId)) {
      res.status(400).json({ ok: false, error: 'Valid accountId is required.' });
      return;
    }

    const all = readAllSettings();
    const existing: StoredUserSettings = all[accountId] ?? {
      accountId,
      email: '',
      emailNotificationsEnabled: true,
      updatedAt: new Date().toISOString(),
    };

    let email = existing.email;
    if (body.email !== undefined) {
      const candidateEmail = cleanHeader(typeof body.email === 'string' ? body.email : '');
      if (candidateEmail && !isValidEmail(candidateEmail)) {
        res.status(400).json({ ok: false, error: 'Please enter a valid email address.' });
        return;
      }
      email = candidateEmail;
    }

    const emailNotificationsEnabled =
      typeof body.emailNotificationsEnabled === 'boolean'
        ? body.emailNotificationsEnabled
        : existing.emailNotificationsEnabled !== false;

    const updated: StoredUserSettings = {
      accountId,
      email,
      emailNotificationsEnabled,
      updatedAt: new Date().toISOString(),
    };

    all[accountId] = updated;
    try {
      writeAllSettings(all);
    } catch (err) {
      console.error('Failed to persist user settings:', err instanceof Error ? err.message : 'Unknown error');
      res.status(500).json({ ok: false, error: 'Could not save notification settings on the server.' });
      return;
    }

    res.json({ ok: true, settings: updated });
  });

  app.post('/api/send-medicine-email', async (req: Request, res: Response) => {
    const ip = req.ip || 'unknown';
    if (isRateLimited(ip)) {
      res.status(429).json({
        ok: false,
        code: 'RATE_LIMITED',
        error: 'Too many email requests. Please wait a few minutes and try again.',
      });
      return;
    }

    const parsed = validateAndNormalizeBody((req.body ?? {}) as SendEmailBody);
    if (!parsed.ok) {
      res.status(400).json({ ok: false, code: 'INVALID_INPUT', error: parsed.error });
      return;
    }

    const now = Date.now();
    pruneSentNotifications(now);
    if (sentNotifications.has(parsed.notificationId)) {
      res.json({
        ok: true,
        duplicate: true,
        message: 'Email notification was already sent for this medicine.',
      });
      return;
    }

    const { html, text } = buildEmailContent(parsed.accountName, parsed.items);
    const smtp = getSmtpConfig();

    // Path 1: Backend Nodemailer SMTP (automatic delivery using server-side env vars)
    if (smtp.configured) {
      try {
        const transporter = nodemailer.createTransport({
          host: smtp.host,
          port: smtp.port,
          secure: smtp.secure,
          auth: {
            user: smtp.user,
            pass: smtp.pass,
          },
        });
        const info = await transporter.sendMail({
          from: smtp.from,
          to: parsed.to,
          subject: EMAIL_SUBJECT,
          text,
          html,
        });
        sentNotifications.set(parsed.notificationId, Date.now());
        res.json({
          ok: true,
          duplicate: false,
          provider: 'smtp',
          messageId: info.messageId,
        });
        return;
      } catch (err) {
        console.error('SMTP email delivery failed:', err instanceof Error ? err.message : 'Unknown error');
        res.status(502).json({
          ok: false,
          code: 'SMTP_FAILED',
          error: 'Could not deliver the email through the mail server. Check SMTP settings and try again.',
        });
        return;
      }
    }

    // Path 2: Server-side Gmail API proxy using the caller's in-memory OAuth Bearer token
    const authHeader = req.headers.authorization ?? '';
    const bearerMatch = /^Bearer\s+(\S+)$/.exec(authHeader);
    if (!bearerMatch) {
      res.status(503).json({
        ok: false,
        code: 'MAIL_NOT_CONFIGURED',
        error:
          'Email delivery is not configured yet. Set SMTP_HOST, SMTP_USER, and SMTP_PASS in server secrets, or sign in with Google to send via Gmail.',
      });
      return;
    }

    const accessToken = bearerMatch[1];
    try {
      const mime = buildMultipartMime(parsed.to, EMAIL_SUBJECT, text, html);
      const gmailResponse = await fetch(GMAIL_SEND_ENDPOINT, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ raw: toBase64Url(mime) }),
      });

      if (gmailResponse.status === 401) {
        res.status(401).json({
          ok: false,
          code: 'AUTH_REQUIRED',
          error: 'Your Google session expired. Please sign in again to send emails.',
        });
        return;
      }

      if (!gmailResponse.ok) {
        let message = 'Could not deliver email through Gmail.';
        try {
          const data = (await gmailResponse.json()) as { error?: { message?: string } };
          if (data?.error?.message) {
            message = data.error.message;
          }
        } catch {
          // Keep generic message
        }
        res.status(502).json({ ok: false, code: 'GMAIL_FAILED', error: message });
        return;
      }

      const data = (await gmailResponse.json()) as { id?: string };
      sentNotifications.set(parsed.notificationId, Date.now());
      res.json({
        ok: true,
        duplicate: false,
        provider: 'gmail-oauth',
        messageId: data.id ?? null,
      });
    } catch (err) {
      console.error('Gmail API delivery failed:', err instanceof Error ? err.message : 'Unknown error');
      res.status(502).json({
        ok: false,
        code: 'GMAIL_FAILED',
        error: 'Network error while contacting Gmail. Please try again.',
      });
    }
  });

  if (process.env.NODE_ENV === 'production') {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  app.listen(PORT, HOST, () => {
    const smtp = getSmtpConfig();
    console.log(
      `MEDICARE server listening on http://${HOST}:${PORT} (mail: ${
        smtp.configured ? 'smtp' : 'gmail-oauth-ready'
      })`
    );
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});

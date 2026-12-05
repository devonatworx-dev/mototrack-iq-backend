'use strict';

import { google } from 'googleapis';
import { readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  buildUnsubscribeUrl,
  caslFooterHtml,
  listUnsubscribeHeaders,
  mailingAddress,
  signUnsubscribeToken,
} from './casl.js';
import { lookupRiderByEmail, recipientAllowsMarketing } from './db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_DIR = path.join(__dirname, '..', 'config');

const CREDENTIALS_PATH = path.join(CONFIG_DIR, 'credentials.json');
const TOKEN_PATH = path.join(CONFIG_DIR, 'token.json');

// OAuth-authenticated Gmail account that actually performs the send.
// Keep this as the account whose credentials/token live in config/ unless the
// token has been re-authorized against the Workspace mailbox.
const GMAIL_USER = process.env.GMAIL_USER || 'devonatworx@gmail.com';

// Public-facing From/Reply-To identity. For mail to truly send AS this address
// (and pass SPF/DKIM/DMARC), info@mototrackiq.com must either be:
//   (a) a verified "Send mail as" alias on GMAIL_USER's Gmail account, or
//   (b) the account the OAuth token was authorized against.
export const FROM_EMAIL = process.env.FROM_EMAIL || 'info@mototrackiq.com';
const FROM_NAME  = process.env.FROM_NAME  || 'MotoTrackIQ';

// Public-facing portal URL used to build verify / reset links in emails.
// Set FRONTEND_URL on Railway to the production portal (https://mototrackiq.com).
const FRONTEND_URL = (process.env.FRONTEND_URL || 'https://mototrackiq.com').replace(/\/+$/, '');

// Get a fresh authenticated Gmail API client
async function getGmailClient() {
  // OAuth client creds: prefer env (Railway), fall back to config/credentials.json (local dev).
  let client_id = process.env.GOOGLE_CLIENT_ID;
  let client_secret = process.env.GOOGLE_CLIENT_SECRET;
  if (!client_id || !client_secret) {
    const credentials = JSON.parse(readFileSync(CREDENTIALS_PATH, 'utf8'));
    const inst = credentials.installed || credentials.web || credentials;
    client_id = client_id || inst.client_id;
    client_secret = client_secret || inst.client_secret;
  }

  // OAuth token: prefer env refresh token (Railway), fall back to config/token.json (local dev).
  let token;
  if (process.env.GOOGLE_REFRESH_TOKEN) {
    token = { refresh_token: process.env.GOOGLE_REFRESH_TOKEN };
  } else {
    token = JSON.parse(readFileSync(TOKEN_PATH, 'utf8'));
  }

  const oauth2Client = new google.auth.OAuth2(client_id, client_secret, 'http://localhost');
  oauth2Client.setCredentials(token);

  // Refresh access token. Persist to file only when using the local token file
  // (Railway's filesystem is ephemeral; the refresh_token in env is the source of truth).
  const { credentials: fresh } = await oauth2Client.refreshAccessToken();
  if (!process.env.GOOGLE_REFRESH_TOKEN) {
    try { writeFileSync(TOKEN_PATH, JSON.stringify({ ...token, ...fresh }, null, 2)); } catch { /* read-only fs */ }
  }

  return google.gmail({ version: 'v1', auth: oauth2Client });
}

// Escape user-supplied text before injecting into HTML email bodies, so names
// or track labels containing < > & " ' render correctly (and can't break markup).
function esc(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// RFC 2047 encode a header value (Subject, display names) so non-ASCII chars
// (em-dash, emoji, accented names) survive. ASCII-only strings pass through.
function encodeHeader(str) {
  const s = String(str);
  if (/^[\x00-\x7F]*$/.test(s)) return s;
  return `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`;
}

function headerBlock(to, subject, extraHeaders) {
  const lines = [
    `From: "${encodeHeader(FROM_NAME)}" <${FROM_EMAIL}>`,
    `Reply-To: ${FROM_EMAIL}`,
    `To: ${to}`,
    `Subject: ${encodeHeader(subject)}`,
  ];
  for (const header of extraHeaders || []) {
    const line = String(header).replace(/[\r\n]+/g, ' ').trim();
    if (line) lines.push(line);
  }
  lines.push('MIME-Version: 1.0');
  return lines;
}

// Encode an RFC 2822 email message for the Gmail API.
// extraHeaders carries List-Unsubscribe on commercial mail only.
export function encodeMessage(to, subject, htmlBody, extraHeaders = []) {
  const msg = [
    ...headerBlock(to, subject, extraHeaders),
    'Content-Type: text/html; charset=UTF-8',
    '',
    htmlBody
  ].join('\r\n');
  return Buffer.from(msg).toString('base64url');
}

// Encode an RFC 2822 message with a single binary attachment (multipart/mixed)
function encodeMessageWithAttachment(to, subject, htmlBody, attachment, extraHeaders = []) {
  const boundary = 'mtiq_' + Math.random().toString(36).slice(2);
  const { filename, mimeType, content } = attachment; // content: Buffer
  const b64 = content.toString('base64').replace(/(.{76})/g, '$1\r\n');
  const msg = [
    ...headerBlock(to, subject, extraHeaders),
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: 7bit',
    '',
    htmlBody,
    '',
    `--${boundary}`,
    `Content-Type: ${mimeType}; name="${filename}"`,
    `Content-Disposition: attachment; filename="${filename}"`,
    'Content-Transfer-Encoding: base64',
    '',
    b64,
    '',
    `--${boundary}--`,
    ''
  ].join('\r\n');
  return Buffer.from(msg).toString('base64url');
}

// ── Shared HTML wrapper ───────────────────────────────────────────────────────

// Public URL where the brand logo is served. Transparent PNG (black background
// keyed out + cropped to the artwork) so it blends into the dark email header.
const LOGO_URL = process.env.LOGO_URL || `${FRONTEND_URL}/logo-email.png`;

// Dark-themed email shell that mirrors the mototrackiq.com site:
// black background, dark cards, orange (#f97316) accent, blue (#38bdf8) secondary,
// light text (#f9fafb), Inter/system font stack. Uses the site logo in the header.
// Commercial mail passes { commercial: true, unsubscribeUrl } so the CASL
// identification footer is included. Verification, password reset, welcome,
// credentials, and report bodies without the promotional block omit it.
export function htmlWrap(title, bodyContent, opts = {}) {
  const commercial = opts.commercial ? caslFooterHtml(opts.unsubscribeUrl) : '';
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="color-scheme" content="dark">
  <title>${title}</title>
</head>
<body style="margin:0;padding:0;background:#000000;font-family:'Inter',-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
  <div style="max-width:600px;margin:0 auto;padding:24px 12px;">
    <!-- Header -->
    <div style="background:#0d0d0d;padding:34px 30px 30px;text-align:center;border-radius:14px 14px 0 0;border:1px solid #1f1f1f;border-bottom:none;">
      <img src="${LOGO_URL}" alt="MotoTrackIQ" width="300" style="height:auto;max-width:300px;width:100%;display:inline-block;">
      <p style="color:#38bdf8;margin:16px 0 0;font-size:13px;letter-spacing:1px;font-weight:600;">RULE-BASED TRACK DAY ANALYTICS</p>
    </div>
    <!-- Body -->
    <div style="background:#0d0d0d;padding:32px 30px;border-radius:0 0 14px 14px;border:1px solid #1f1f1f;border-top:none;">
      ${bodyContent}
    </div>
    <!-- Footer -->
    <div style="text-align:center;padding:20px 16px;color:#6b7280;font-size:12px;line-height:1.6;">
      <p style="margin:0 0 4px;">&copy; ${new Date().getFullYear()} <span style="color:#f97316;font-weight:600;">MotoTrackIQ</span></p>
      <p style="margin:0;"><a href="${FRONTEND_URL}" style="color:#38bdf8;text-decoration:none;">mototrackiq.com</a></p>
      ${commercial}
    </div>
  </div>
</body>
</html>`;
}

// Commercial sends require an express opt-in. Returns the unsubscribe URL and
// List-Unsubscribe headers, or null when this address must not be mailed.
export function commercialEnvelopeFor(to) {
  const norm = String(to || '').trim().toLowerCase();
  if (!norm || !recipientAllowsMarketing(norm)) return null;
  const rider = lookupRiderByEmail(norm);
  const unsubscribeUrl = buildUnsubscribeUrl(signUnsubscribeToken({
    riderId: rider?.id,
    email: norm,
  }));
  return { unsubscribeUrl, headers: listUnsubscribeHeaders(unsubscribeUrl) };
}

function promotionalSpecials(unsubscribeUrl) {
  const address = String(mailingAddress()).split(/\r?\n/).map((line) => esc(line)).join('<br>');
  return `
      <div style="margin-top:28px;background:#161616;border:1px solid #f97316;border-radius:10px;padding:20px;">
        <div style="font-size:11px;font-weight:700;letter-spacing:1px;color:#f97316;text-transform:uppercase;">Session passes</div>
        <h3 style="color:#f9fafb;margin:6px 0 8px;font-size:1.15rem;">Keep the next session on your account</h3>
        <p style="color:#9ca3af;line-height:1.6;margin:0 0 14px;font-size:14px;">
          A new account includes one session. After that: a Single Report is CA$5.99 (one session),
          an Event Pass is CA$19.99 (6 sessions, any days, plus the end-of-day summary once a day has two sessions),
          and a Season Pass is CA$89.99 (8 event days, 6 sessions a day).
        </p>
        <a href="https://mototrackiq.com" style="display:inline-block;background:linear-gradient(135deg,#f97316,#ea580c);color:#fff;padding:12px 24px;text-decoration:none;border-radius:8px;font-weight:700;font-size:.95rem;">
          See passes &rarr;
        </a>
        <p style="color:#6b7280;font-size:12px;line-height:1.6;margin:16px 0 0;">
          ${esc('MotoTrackIQ')}<br>${address}<br>
          <a href="${esc(unsubscribeUrl)}" style="color:#38bdf8;">Unsubscribe</a>
        </p>
      </div>`;
}

// ── Public email functions ───────────────────────────────────────────────────

// Sent once an account is fully set up (email verified + password set).
// Confirms the account is active and summarizes the account info. No password
// is included — the rider set their own during verification.
export async function sendWelcomeEmail(to, firstName, account = {}) {
  try {
    const gmail = await getGmailClient();
    const loginUrl = `${FRONTEND_URL}/?login=1`;
    const planLabel = ({ free: 'Free', per_event: 'Per-Event', season: 'Season', pro: 'Pro' })[account.plan] || 'Not selected yet';
    const rows = [
      ['Name', `${firstName || ''} ${account.lastName || ''}`.trim() || '—'],
      ['Email', to],
      account.primaryTrack ? ['Home track', account.primaryTrack] : null,
      account.experience ? ['Experience', account.experience] : null,
      ['Membership', planLabel],
    ].filter(Boolean).map(([k, v]) =>
      `<tr><td style="padding:10px 14px;color:#6b7280;width:130px;">${esc(k)}</td><td style="padding:10px 14px;color:#f9fafb;font-weight:600;">${esc(v)}</td></tr>`
    ).join('');
    const html = htmlWrap('Welcome to MotoTrackIQ', `
      <h2 style="color:#f9fafb;margin-bottom:16px;font-size:1.4rem;">You're all set, ${esc(firstName || 'rider')}! 🏍️</h2>
      <p style="color:#9ca3af;line-height:1.7;margin-bottom:18px;">
        Your <strong style="color:#f9fafb;">MotoTrackIQ</strong> account is active and ready to go. Here are your account details:
      </p>
      <table style="width:100%;border-collapse:collapse;font-size:14px;background:#161616;border:1px solid #1f1f1f;border-radius:8px;overflow:hidden;margin-bottom:22px;">
        ${rows}
      </table>
      <p style="color:#9ca3af;line-height:1.7;margin-bottom:22px;">
        Sign in any time to upload your session data and get rule-based lap reports, speed traces, and coaching insights.
      </p>
      <a href="${loginUrl}" style="display:inline-block;background:linear-gradient(135deg,#f97316,#ea580c);color:#fff;padding:14px 28px;text-decoration:none;border-radius:8px;font-weight:700;font-size:1rem;">
        Sign in to MotoTrackIQ &rarr;
      </a>
      <p style="color:#6b7280;font-size:13px;margin-top:24px;">
        If the button doesn't work, copy and paste this into your browser:<br>
        <span style="word-break:break-all;color:#38bdf8;">${loginUrl}</span>
      </p>
      <p style="color:#6b7280;font-size:13px;margin-top:18px;">
        Questions? Just reply to this email — it reaches us at info@mototrackiq.com.
      </p>
    `);
    await gmail.users.messages.send({ userId: 'me', requestBody: { raw: encodeMessage(to, 'Welcome to MotoTrackIQ — your account is ready', html) } });
    return { success: true };
  } catch (err) {
    console.error('sendWelcomeEmail error:', err.message);
    return { success: false, error: err.message };
  }
}

// Sent when an admin promotes a waitlist signup to a full member account.
// Delivers the auto-generated temporary password + a sign-in link, and nudges
// the rider to change their password after first login.
export async function sendCredentialsEmail(to, firstName, tempPassword, account = {}) {
  try {
    const gmail = await getGmailClient();
    const loginUrl = `${FRONTEND_URL}/?login=1`;
    const creditLine = account.credits && account.credits > 0
      ? `<p style="color:#9ca3af;line-height:1.7;margin-bottom:22px;">We've added <strong style="color:#f97316;">${esc(String(account.credits))} free report credit${account.credits > 1 ? 's' : ''}</strong> to get you started \u2014 your first lap report is on us. \ud83c\udfc1</p>`
      : '';
    const html = htmlWrap('Your MotoTrackIQ account is ready', `
      <h2 style="color:#f9fafb;margin-bottom:16px;font-size:1.4rem;">You're in, ${esc(firstName || 'rider')}! \ud83c\udfcd\ufe0f</h2>
      <p style="color:#9ca3af;line-height:1.7;margin-bottom:18px;">
        Your spot on the <strong style="color:#f9fafb;">MotoTrackIQ</strong> waitlist just became a full account. Here are your sign-in details:
      </p>
      <table style="width:100%;border-collapse:collapse;font-size:14px;background:#161616;border:1px solid #1f1f1f;border-radius:8px;overflow:hidden;margin-bottom:22px;">
        <tr><td style="padding:10px 14px;color:#6b7280;width:130px;">Email</td><td style="padding:10px 14px;color:#f9fafb;font-weight:600;">${esc(to)}</td></tr>
        <tr><td style="padding:10px 14px;color:#6b7280;">Temp password</td><td style="padding:10px 14px;color:#f9fafb;font-weight:700;font-family:monospace;letter-spacing:1px;">${esc(tempPassword)}</td></tr>
      </table>
      ${creditLine}
      <p style="color:#9ca3af;line-height:1.7;margin-bottom:22px;">
        Sign in, then head to your account settings to <strong style="color:#f9fafb;">change your password</strong> right away.
      </p>
      <a href="${loginUrl}" style="display:inline-block;background:linear-gradient(135deg,#f97316,#ea580c);color:#fff;padding:14px 28px;text-decoration:none;border-radius:8px;font-weight:700;font-size:1rem;">
        Sign in to MotoTrackIQ &rarr;
      </a>
      <p style="color:#6b7280;font-size:13px;margin-top:24px;">
        If the button doesn't work, copy and paste this into your browser:<br>
        <span style="word-break:break-all;color:#38bdf8;">${loginUrl}</span>
      </p>
      <p style="color:#6b7280;font-size:13px;margin-top:18px;">
        Questions? Just reply to this email \u2014 it reaches us at info@mototrackiq.com.
      </p>
    `);
    await gmail.users.messages.send({ userId: 'me', requestBody: { raw: encodeMessage(to, 'Your MotoTrackIQ account is ready \u2014 sign-in details inside', html) } });
    return { success: true };
  } catch (err) {
    console.error('sendCredentialsEmail error:', err.message);
    return { success: false, error: err.message };
  }
}

export function buildVerifyEmailHtml(firstName, verifyToken, email) {
  const verifyUrl = `${FRONTEND_URL}/?verify=${verifyToken}&email=${encodeURIComponent(email)}`;
  return htmlWrap('Confirm your email — MotoTrackIQ', `
      <h2 style="color:#f9fafb;margin-bottom:16px;font-size:1.4rem;">Almost there${firstName ? `, ${esc(firstName)}` : ''}! 🏁</h2>
      <p style="color:#9ca3af;line-height:1.7;margin-bottom:14px;">
        Thanks for signing up for <strong style="color:#f9fafb;">MotoTrackIQ</strong>. Confirm your email to activate your account and set your password.
      </p>
      <p style="color:#9ca3af;line-height:1.7;margin-bottom:6px;">
        This link expires in <strong style="color:#f9fafb;">48 hours</strong>. Confirming your email does not sign you up for marketing messages.
      </p>
      <p style="color:#6b7280;font-size:13px;margin-bottom:24px;">
        If you didn't sign up, you can safely ignore this email.
      </p>
      <a href="${verifyUrl}" style="display:inline-block;background:linear-gradient(135deg,#f97316,#ea580c);color:#fff;padding:14px 28px;text-decoration:none;border-radius:8px;font-weight:700;font-size:1rem;">
        Confirm Email &amp; Set Password &rarr;
      </a>
      <p style="color:#999;font-size:13px;margin-top:24px;">
        If the button doesn't work, copy and paste this into your browser:<br>
        <span style="word-break:break-all;color:#38bdf8;">${verifyUrl}</span>
      </p>
    `);
}

export async function sendVerifyEmail(to, firstName, verifyToken, email) {
  try {
    const gmail = await getGmailClient();
    const html = buildVerifyEmailHtml(firstName, verifyToken, email);
    await gmail.users.messages.send({ userId: 'me', requestBody: { raw: encodeMessage(to, 'Confirm your email — MotoTrackIQ', html) } });
    return { success: true };
  } catch (err) {
    console.error('sendVerifyEmail error:', err.message);
    return { success: false, error: err.message };
  }
}

export async function sendPasswordResetEmail(to, firstName, resetToken, email) {
  try {
    const gmail = await getGmailClient();
    const resetUrl = `${FRONTEND_URL}/?reset=${resetToken}&email=${encodeURIComponent(email)}`;
    const html = htmlWrap('Reset Your MotoTrackIQ Password', `
      <h2 style="color:#f9fafb;margin-bottom:16px;font-size:1.4rem;">Password Reset, ${esc(firstName)}</h2>
      <p style="color:#9ca3af;line-height:1.7;margin-bottom:14px;">
        We received a request to reset your MotoTrackIQ password. Click the button below to set a new one.
      </p>
      <p style="color:#9ca3af;line-height:1.7;margin-bottom:6px;">
        This link expires in <strong style="color:#f9fafb;">1 hour</strong> and can only be used once.
      </p>
      <p style="color:#6b7280;font-size:13px;margin-bottom:24px;">
        If you didn't request this, you can safely ignore this email — your account is still secure.
      </p>
      <a href="${resetUrl}" style="display:inline-block;background:linear-gradient(135deg,#f97316,#ea580c);color:#fff;padding:14px 28px;text-decoration:none;border-radius:8px;font-weight:700;font-size:1rem;">
        Reset My Password &rarr;
      </a>
      <p style="color:#999;font-size:13px;margin-top:24px;">
        If the button doesn't work, copy and paste this into your browser:<br>
        <span style="word-break:break-all;color:#38bdf8;">${resetUrl}</span>
      </p>
    `);
    await gmail.users.messages.send({ userId: 'me', requestBody: { raw: encodeMessage(to, 'Reset Your MotoTrackIQ Password', html) } });
    return { success: true };
  } catch (err) {
    console.error('sendPasswordResetEmail error:', err.message);
    return { success: false, error: err.message };
  }
}

// ── Track-day report email (with PDF attachment + specials) ──────────────

function fmtLap(t) {
  if (t === null || t === undefined || isNaN(t)) return '—';
  const m = Math.floor(t / 60);
  const s = (t % 60);
  return `${m}:${s.toFixed(3).padStart(6, '0')}`;
}

/**
 * Email a generated PDF track-day report to a rider.
 * @param {string} to recipient email
 * @param {string} riderName
 * @param {Buffer} pdfBuffer the generated report PDF
 * @param {object} analysis the analyzeCSV() result (for the email summary)
 * @param {object} [opts] { specials: bool }
 */
export async function sendReportEmail(to, riderName, pdfBuffer, analysis, opts = {}) {
  try {
    const gmail = await getGmailClient();
    const sum = analysis?.summary || {};
    const stats = analysis?.lapStats || {};
    const metrics = analysis?.metrics || {};
    const track = sum.trackName || 'your session';
    const filename = `MotoTrackIQ-Report-${(track || 'session').replace(/[^a-z0-9]+/gi, '-')}.pdf`;

    // The report itself is transactional. The passes block is a commercial
    // message and is included only for an address with express marketing consent.
    const wantSpecials = opts.specials !== false;
    const envelope = wantSpecials ? commercialEnvelopeFor(to) : null;
    const includeSpecials = Boolean(envelope);
    if (wantSpecials && !includeSpecials) {
      console.warn('[casl] omitted report promotional block; recipient has no marketing consent');
    }
    const specialsBlock = includeSpecials ? promotionalSpecials(envelope.unsubscribeUrl) : '';

    const html = htmlWrap('Your MotoTrackIQ Track Day Report', `
      <h2 style="color:#f9fafb;margin-bottom:8px;font-size:1.4rem;">Your report is ready${riderName ? `, ${esc(riderName)}` : ''} 🏍️</h2>
      <p style="color:#9ca3af;line-height:1.7;margin-bottom:18px;">
        We analyzed your data from <strong style="color:#f9fafb;">${track}</strong>. The full breakdown is attached as a PDF.
        Here's the quick look:
      </p>
      <table style="width:100%;border-collapse:collapse;font-size:14px;background:#161616;border:1px solid #1f1f1f;border-radius:8px;overflow:hidden;">
        <tr><td style="padding:10px 14px;color:#6b7280;width:150px;">Track</td><td style="padding:10px 14px;font-weight:600;color:#f9fafb;">${track}</td></tr>
        <tr><td style="padding:10px 14px;color:#6b7280;">Best Lap</td><td style="padding:10px 14px;font-weight:700;color:#f97316;">${fmtLap(stats.best)}</td></tr>
        <tr><td style="padding:10px 14px;color:#6b7280;">Laps</td><td style="padding:10px 14px;color:#f9fafb;">${stats.count ?? sum.lapCount ?? '—'}</td></tr>
        <tr><td style="padding:10px 14px;color:#6b7280;">Consistency</td><td style="padding:10px 14px;color:#f9fafb;">${stats.consistency || '—'}</td></tr>
        <tr><td style="padding:10px 14px;color:#6b7280;">Top Speed</td><td style="padding:10px 14px;color:#f9fafb;">${metrics.maxSpeed ? metrics.maxSpeed.toFixed(0) + ' km/h' : '—'}</td></tr>
      </table>
      <p style="color:#6b7280;font-size:13px;margin-top:16px;">📎 Full report attached: <strong style="color:#9ca3af;">${filename}</strong></p>
      ${specialsBlock}
      <p style="color:#6b7280;font-size:11px;line-height:1.6;margin-top:20px;border-top:1px solid #1f1f1f;padding-top:12px;">
        <strong style="color:#9ca3af;">Safety &amp; liability notice:</strong> Rule-based insights are general, informational
        observations generated from your data &mdash; not professional riding instruction. A note such as
        &ldquo;brake later&rdquo; describes your data, not an instruction to do so on track. Do not change your riding
        unless you independently judge it safe and within your ability. Acting on any insight is entirely at your own
        risk; MotoTrackIQ is not liable for any resulting injury or loss. See
        <a href="https://mototrackiq.com/terms" style="color:#f97316;">mototrackiq.com/terms</a>.
      </p>
    `, includeSpecials ? { commercial: true, unsubscribeUrl: envelope.unsubscribeUrl } : {});

    await gmail.users.messages.send({
      userId: 'me',
      requestBody: {
        raw: encodeMessageWithAttachment(to, `Your MotoTrackIQ Report — ${track}`, html, {
          filename,
          mimeType: 'application/pdf',
          content: pdfBuffer
        }, includeSpecials ? envelope.headers : [])
      }
    });
    return { success: true };
  } catch (err) {
    console.error('sendReportEmail error:', err.message);
    return { success: false, error: err.message };
  }
}

// ── Rider follow-up / re-engagement ──────────────────────────────────────────
// Added 2026-10-29.
//
// WHY: on 2026-10-23 a rider account was created via the admin "promote"
// endpoint and we emailed the rider a welcome pack. The welcome emails had two
// defects that made them useless, and both are now fixed here:
//
//   1. WRONG PASSWORD PATH. Promoted riders are created with a TEMP PASSWORD
//      and have NO verifyToken (promote nulls it), so the "check your inbox
//      for a link to create your password" instruction pointed at an email
//      that never existed. The correct instruction is: sign in with the temp
//      password from the credentials email, then change it under Settings.
//      This function therefore never mentions a "set your password" link.
//   2. DUPLICATE + GARBLED SENDS. The same account received 7 emails inside
//      40 minutes, several with a mojibake subject ("Ã¢Â€Â”" instead of "—")
//      because they were sent by an ad-hoc script that bypassed
//      encodeHeader(). Everything now goes through encodeMessage(), so the
//      subject is RFC 2047 encoded correctly.
//
// Sign-in link points at ?login=1 (the portal's auth tab) and the body always
// offers the self-serve "Forgot password" route as the fallback, so a rider
// who lost the temp password is never stuck.
export async function sendRiderFollowupEmail(to, firstName, account = {}) {
  try {
    const envelope = commercialEnvelopeFor(to);
    if (!envelope) return { success: false, error: 'marketing_consent_required' };
    const gmail = await getGmailClient();
    const loginUrl = `${FRONTEND_URL}/?login=1`;
    const name = esc(firstName || 'rider');
    const credits = Number.isFinite(account.credits) ? account.credits : null;
    const sessions = Array.isArray(account.sessions) ? account.sessions : [];

    const sessionRows = sessions.length
      ? sessions.map(s => `
        <tr>
          <td style="padding:10px 14px;color:#6b7280;">${esc(s.track || 'Session')}</td>
          <td style="padding:10px 14px;color:#f9fafb;font-weight:600;">${esc(s.date || '')}</td>
          <td style="padding:10px 14px;color:#9ca3af;">${s.laps ? esc(String(s.laps)) + ' laps' : '—'}</td>
          <td style="padding:10px 14px;color:#9ca3af;">${s.bestLap ? esc(String(s.bestLap)) + 's' : '—'}</td>
        </tr>`).join('')
      : '';

    const sessionsBlock = sessions.length ? `
      <p style="color:#9ca3af;font-size:14px;line-height:1.7;margin:0 0 12px;">Your account already has ${sessions.length} session${sessions.length === 1 ? '' : 's'} on file:</p>
      <table style="width:100%;border-collapse:collapse;font-size:14px;background:#161616;border:1px solid #1f1f1f;border-radius:8px;overflow:hidden;margin-bottom:22px;">
        <tr>
          <td style="padding:10px 14px;color:#6b7280;">Track</td>
          <td style="padding:10px 14px;color:#6b7280;">Date</td>
          <td style="padding:10px 14px;color:#6b7280;">Laps</td>
          <td style="padding:10px 14px;color:#6b7280;">Best lap</td>
        </tr>
        ${sessionRows}
      </table>` : '';

    const creditLine = credits !== null
      ? `<p style="color:#9ca3af;font-size:14px;line-height:1.7;margin-bottom:18px;">You have <strong style="color:#f97316;">${credits} report credit${credits === 1 ? '' : 's'}</strong> ready to use.</p>`
      : '';

    // Riders created via the admin "promote" endpoint are given a TEMP PASSWORD
    // and never received a "set your password" link (promote nulls verifyToken).
    // Riders who self-registered chose their own password during setup.
    // Telling either group the wrong thing sends them down a dead end, so pick
    // the instruction that matches how the account was actually created.
    const hasTempPassword = account.hasTempPassword !== false;
    const credentialHint = hasTempPassword
      ? ' and the temporary password from our "sign-in details" email'
      : ' and the password you set when you created your account';
    const changePasswordLine = hasTempPassword
      ? `<p style="color:#9ca3af;font-size:14px;line-height:1.7;margin-bottom:12px;">
        2. Then change it to your own password under <strong style="color:#9ca3af;">Settings</strong>.
      </p>`
      : '';

    const html = htmlWrap('MotoTrackIQ — your account', `
      <h2 style="color:#f9fafb;margin-bottom:16px;font-size:1.4rem;">Hey ${name} — your MotoTrackIQ account is ready 🏍️</h2>
      <p style="color:#9ca3af;font-size:14px;line-height:1.7;margin-bottom:18px;">
        You signed up for MotoTrackIQ and your account is set up. Everything below
        takes about two minutes.
      </p>

      <h3 style="color:#f9fafb;font-size:1rem;margin:0 0 12px;">Getting in</h3>
      <p style="color:#9ca3af;font-size:14px;line-height:1.7;margin-bottom:12px;">
        1. Sign in at <a href="${loginUrl}" style="color:#38bdf8;">${FRONTEND_URL}</a>
        using your email address${credentialHint}.
      </p>
      ${changePasswordLine}
      <p style="color:#9ca3af;font-size:14px;line-height:1.7;margin-bottom:22px;">
        Can't remember your password? On the sign-in screen choose
        <strong style="color:#9ca3af;">Forgot password</strong> and we'll email you a
        reset link — you don't need the old one.
      </p>

      <h3 style="color:#f9fafb;font-size:1rem;margin:0 0 12px;">Getting your report</h3>
      <p style="color:#9ca3af;font-size:14px;line-height:1.7;margin-bottom:12px;">
        3. <strong style="color:#9ca3af;">Sessions → Upload Session</strong> and drop in your
        data logger CSV (AiM, Garmin, RaceCapture, and so on).
      </p>
      <p style="color:#9ca3af;font-size:14px;line-height:1.7;margin-bottom:22px;">
        4. Once it's analysed, hit <strong style="color:#9ca3af;">Generate Report</strong>. Each
        report uses one credit.
      </p>

      ${sessionsBlock}
      ${creditLine}

      <h3 style="color:#f9fafb;font-size:1rem;margin:0 0 12px;">What's in the report</h3>
      <ul style="color:#9ca3af;font-size:14px;line-height:1.9;margin:0 0 22px;padding-left:20px;">
        <li>GPS speed-heat map — your racing line coloured by speed</li>
        <li>Lap-by-lap breakdown — times, top speed, G-force, consistency</li>
        <li>Full speed trace across the session</li>
        <li>Rule-based insights — sector-by-sector analysis and tips</li>
      </ul>

      <p style="color:#9ca3af;font-size:14px;line-height:1.7;margin-bottom:22px;">
        If anything doesn't behave — especially the upload on your phone — just
        reply to this email and tell me what happened. I built this and I want it
        working for you.
      </p>

      <a href="${loginUrl}" style="display:inline-block;background:linear-gradient(135deg,#f97316,#ea580c);color:#fff;padding:14px 28px;text-decoration:none;border-radius:8px;font-weight:700;font-size:1rem;">
        Sign in to MotoTrackIQ →
      </a>
      <p style="color:#6b7280;font-size:13px;margin-top:24px;">
        If the button doesn't work, copy and paste this into your browser:<br>
        <span style="word-break:break-all;color:#38bdf8;">${loginUrl}</span>
      </p>
      <p style="color:#6b7280;font-size:13px;margin-top:18px;">
        Questions? Just reply to this email — it reaches us at ${esc(FROM_EMAIL)}.
      </p>
    `, { commercial: true, unsubscribeUrl: envelope.unsubscribeUrl });

    const subject = account.subject || 'Your MotoTrackIQ account is ready — sign in and get your first report';
    await gmail.users.messages.send({
      userId: 'me',
      requestBody: { raw: encodeMessage(to, subject, html, envelope.headers) }
    });
    return { success: true };
  } catch (err) {
    console.error('sendRiderFollowupEmail error:', err.message);
    return { success: false, error: err.message };
  }
}

// ── Beta invite (waitlist signup reminder) ──────────────────────────────────
// Sent to track-day contacts who were never on the waitlist. There is NO
// account for them: the copy must not claim access exists, must not contain a
// temp password, and must point at the public waitlist form so the rider
// consents by submitting it themselves.
//
// `bodyExtra` is the per-rider paragraph (each rider's lap timer differs, so
// the instructions differ). `subject` is passed through encodeHeader() by
// encodeMessage(), which is what keeps em-dashes and emoji readable.
// Exported separately from the sender so a preflight can assert against the
// REAL html that ships, rather than a reconstruction of it. A preview built
// from the per-rider paragraph alone silently misses the shared template and
// reports false passes/failures.
export function buildBetaInviteHtml(firstName, opts = {}) {
  const name = esc(firstName || 'rider');
  const siteUrl = FRONTEND_URL;
  const bodyExtra = opts.bodyExtra || '';
  const signOff = opts.signOff || 'Hope to see you out there.';

  return htmlWrap('MotoTrackIQ — join the beta', `
      <h2 style="color:#f9fafb;margin-bottom:16px;font-size:1.4rem;">Hey ${name} — picking this back up 🏍️</h2>
      <p style="color:#9ca3af;font-size:14px;line-height:1.7;margin-bottom:18px;">
        Writing back about what we talked about at Shannonville. Back in early October I asked
        you to send over a session file and then went quiet on my end — that's on me, not you.
      </p>
      <p style="color:#9ca3af;font-size:14px;line-height:1.7;margin-bottom:18px;">
        <strong style="color:#f97316;">MotoTrackIQ turns your lap data into a real coaching report</strong>
        — corner-by-corner breakdown, a speed heat map of your racing line, consistency
        scoring, your theoretical best lap, and where you're leaving time on the table. Your first
        report is on me. All I ask in return is your honest take as a rider.
      </p>

      <h3 style="color:#f9fafb;font-size:1rem;margin:0 0 12px;">Getting access is quick</h3>
      <p style="color:#9ca3af;font-size:14px;line-height:1.7;margin-bottom:12px;">
        Sign up for the beta here:
      </p>
      <a href="${siteUrl}" style="display:inline-block;background:linear-gradient(135deg,#f97316,#ea580c);color:#fff;padding:14px 28px;text-decoration:none;border-radius:8px;font-weight:700;font-size:1rem;margin-bottom:12px;">
        Join the MotoTrackIQ beta &rarr;
      </a>
      <p style="color:#9ca3af;font-size:14px;line-height:1.7;margin-bottom:12px;">
        Tap the <strong style="color:#f97316;">Beta 🚀</strong> button at the top (or
        “Join the Waitlist” anywhere on the page), fill in your details and hit submit.
        You'll get a confirmation email — click the link in it to lock in your spot —
        and I'll send your sign-in details shortly after.
      </p>

      <h3 style="color:#f9fafb;font-size:1rem;margin:0 0 12px;">What I need from you</h3>
      ${bodyExtra}

      <p style="color:#9ca3af;font-size:14px;line-height:1.7;margin-bottom:18px;">
        A couple of things worth knowing: MotoTrackIQ is currently available to Ontario
        residents only, so if that's changed, let me know. And if the signup form gives you
        any trouble, just reply to this email — I'll sort it out for you.
      </p>
      <p style="color:#9ca3af;font-size:14px;line-height:1.7;margin-bottom:18px;">
        ${esc(signOff)}
      </p>
      <p style="color:#6b7280;font-size:13px;margin-top:24px;">
        If the button doesn't work, copy and paste this into your browser:<br>
        <span style="word-break:break-all;color:#38bdf8;">${siteUrl}</span>
      </p>
      <p style="color:#6b7280;font-size:13px;margin-top:18px;">
        Questions? Just reply to this email — it reaches us at ${esc(FROM_EMAIL)}.
      </p>
    `, { commercial: true, unsubscribeUrl: opts.unsubscribeUrl || '' });
}

export async function sendBetaInviteEmail(to, firstName, opts = {}) {
  try {
    const envelope = commercialEnvelopeFor(to);
    if (!envelope) return { success: false, error: 'marketing_consent_required' };
    const gmail = await getGmailClient();
    const html = buildBetaInviteHtml(firstName, { ...opts, unsubscribeUrl: envelope.unsubscribeUrl });
    const subject = opts.subject || 'MotoTrackIQ follow-up — your beta access';
    await gmail.users.messages.send({
      userId: 'me',
      requestBody: { raw: encodeMessage(to, subject, html, envelope.headers) }
    });
    return { success: true };
  } catch (err) {
    console.error('sendBetaInviteEmail error:', err.message);
    return { success: false, error: err.message };
  }
}

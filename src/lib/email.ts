import { createHash, randomInt, randomBytes } from 'node:crypto';
import nodemailer from 'nodemailer';
import { appendFile } from 'node:fs/promises';

/**
 * Generate a cryptographically secure 6-digit OTP code as a string (100000 - 999999).
 */
export function generateOtp(): string {
  return String(randomInt(100000, 1000000));
}

/**
 * Hash an OTP code with sha256 to ensure raw OTPs are never stored in the database.
 */
export function hashOtp(otp: string): string {
  return createHash('sha256').update(otp.trim()).digest('hex');
}

/**
 * Generate a cryptographically secure reset authorization token (32 bytes hex).
 */
export function generateResetToken(): string {
  return randomBytes(32).toString('hex');
}

/**
 * Hash a reset authorization token with sha256 before storing/verifying.
 */
export function hashResetToken(token: string): string {
  return createHash('sha256').update(token.trim()).digest('hex');
}

export type SendEmailOptions = {
  to: string;
  subject: string;
  html: string;
  text?: string;
};

let smtpTransporter: ReturnType<typeof nodemailer.createTransport> | null = null;

// Fail fast when the host blocks or cannot reach the mail server (some hosts block outbound SMTP).
// Without these, nodemailer waits about 2 minutes and the user stares at a spinner.
const SMTP_TIMEOUTS = { connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 20_000 } as const;

function getSmtpTransporter() {
  const user = process.env.SMTP_USER;
  const rawPass = process.env.SMTP_PASS;

  if (!user || !rawPass) {
    return null;
  }

  const pass = rawPass.replace(/\s+/g, '');

  if (!smtpTransporter) {
    const host = process.env.SMTP_HOST || 'smtp.gmail.com';
    const isGmail = host.includes('gmail') || user.toLowerCase().endsWith('@gmail.com');

    if (isGmail) {
      smtpTransporter = nodemailer.createTransport({
        service: 'gmail',
        auth: {
          user,
          pass,
        },
        ...SMTP_TIMEOUTS,
      });
    } else {
      const port = Number(process.env.SMTP_PORT || 465);
      const secure = process.env.SMTP_SECURE === 'true' || port === 465;

      smtpTransporter = nodemailer.createTransport({
        host,
        port,
        secure,
        auth: {
          user,
          pass,
        },
        ...SMTP_TIMEOUTS,
      });
    }
  }

  return smtpTransporter;
}

/**
 * Real email dispatcher supporting:
 * 1. Gmail / Custom SMTP (via nodemailer with SMTP_USER & SMTP_PASS)
 * 2. Resend API (via https://api.resend.com/emails with RESEND_API_KEY)
 */
export async function sendEmail({ to, subject, html, text }: SendEmailOptions): Promise<{ id?: string }> {
  const fromEmail = process.env.EMAIL_FROM || (process.env.SMTP_USER ? `INTOP <${process.env.SMTP_USER}>` : 'INTOP <onboarding@resend.dev>');

  // 0. Development/test only: write the email to a file instead of sending it (EMAIL_CAPTURE_FILE).
  //    Lets developers and automated tests read the verification code like an inbox, with no real email
  //    and without ever exposing the code through the API. Ignored in production.
  const captureFile = process.env.EMAIL_CAPTURE_FILE;
  if (captureFile && process.env.NODE_ENV !== 'production') {
    await appendFile(captureFile, JSON.stringify({ to, subject, text: text || html.replace(/<[^>]+>/g, ' '), at: new Date().toISOString() }) + '\n');
    return { id: 'captured' };
  }

  // 1. Prioritize Gmail / SMTP if configured
  const transporter = getSmtpTransporter();
  if (transporter) {
    try {
      const info = await transporter.sendMail({
        from: fromEmail,
        to,
        subject,
        html,
        text: text || html.replace(/<[^>]+>/g, ' '),
      });
      return { id: info.messageId };
    } catch (err) {
      const errorMsg = (err as Error).message || 'SMTP delivery failed';
      throw new Error(`Email provider error (SMTP): ${errorMsg}`);
    }
  }

  // 2. Resend API fallback
  const resendApiKey = process.env.RESEND_API_KEY;
  if (resendApiKey) {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${resendApiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: fromEmail,
        to: [to],
        subject,
        html,
        text: text || html.replace(/<[^>]+>/g, ' '),
      }),
    });

    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      const errorMsg = body?.message || body?.error || `Email delivery failed (status ${res.status})`;
      throw new Error(`Email provider error: ${errorMsg}`);
    }
    return { id: body.id };
  }

  throw new Error('Email service is not configured. Please set SMTP_USER and SMTP_PASS or RESEND_API_KEY in your environment variables.');
}

/**
 * Branded HTML email template for INTOP registration OTP
 */
export function renderRegistrationOtpEmail(otp: string): { subject: string; html: string; text: string } {
  const subject = `Your INTOP Verification Code: ${otp}`;
  const text = `Welcome to INTOP!\n\nYour 6-digit email verification code is: ${otp}\n\nThis code will expire in 10 minutes. If you did not request this, please disregard this email.`;
  const html = `
    <!DOCTYPE html>
    <html>
      <head>
        <meta charset="utf-8">
        <style>
          body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #0c0e14; color: #f4f4f6; margin: 0; padding: 0; }
          .container { max-width: 540px; margin: 40px auto; background: #13161f; border: 1px solid #2a2e3c; border-radius: 16px; padding: 36px 32px; }
          .logo { font-size: 22px; font-weight: 800; color: #ffffff; letter-spacing: -0.05em; margin-bottom: 24px; }
          .logo-dot { color: #a99bfd; }
          h1 { font-size: 20px; font-weight: 700; color: #ffffff; margin-top: 0; margin-bottom: 12px; }
          p { font-size: 14px; line-height: 1.6; color: #9da3b4; margin: 0 0 20px; }
          .code-box { background: #1c202d; border: 1px solid #373b4d; border-radius: 12px; padding: 20px; text-align: center; margin: 28px 0; }
          .code { font-family: 'Courier New', monospace; font-size: 36px; font-weight: 800; letter-spacing: 8px; color: #bca9fc; }
          .warning { font-size: 12px; color: #787e91; line-height: 1.5; margin-top: 24px; border-top: 1px solid #252835; padding-top: 20px; }
        </style>
      </head>
      <body>
        <div class="container">
          <div class="logo">INTOP<span class="logo-dot">.</span></div>
          <h1>Verify your email address</h1>
          <p>Thank you for signing up for INTOP. Use the verification code below to complete your registration:</p>
          <div class="code-box">
            <div class="code">${otp}</div>
          </div>
          <p>This code will expire in <strong>10 minutes</strong>. For your security, never share this code with anyone.</p>
          <div class="warning">
            If you did not request this verification code, you can safely ignore this email.
          </div>
        </div>
      </body>
    </html>
  `;
  return { subject, html, text };
}

/**
 * Branded HTML email template for INTOP password reset OTP
 */
export function renderPasswordResetOtpEmail(otp: string): { subject: string; html: string; text: string } {
  const subject = `Your INTOP Password Reset Code: ${otp}`;
  const text = `Reset your INTOP password\n\nYour 6-digit password reset code is: ${otp}\n\nThis code will expire in 10 minutes. If you did not request a password reset, please ignore this message.`;
  const html = `
    <!DOCTYPE html>
    <html>
      <head>
        <meta charset="utf-8">
        <style>
          body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #0c0e14; color: #f4f4f6; margin: 0; padding: 0; }
          .container { max-width: 540px; margin: 40px auto; background: #13161f; border: 1px solid #2a2e3c; border-radius: 16px; padding: 36px 32px; }
          .logo { font-size: 22px; font-weight: 800; color: #ffffff; letter-spacing: -0.05em; margin-bottom: 24px; }
          .logo-dot { color: #a99bfd; }
          h1 { font-size: 20px; font-weight: 700; color: #ffffff; margin-top: 0; margin-bottom: 12px; }
          p { font-size: 14px; line-height: 1.6; color: #9da3b4; margin: 0 0 20px; }
          .code-box { background: #1c202d; border: 1px solid #373b4d; border-radius: 12px; padding: 20px; text-align: center; margin: 28px 0; }
          .code { font-family: 'Courier New', monospace; font-size: 36px; font-weight: 800; letter-spacing: 8px; color: #bca9fc; }
          .warning { font-size: 12px; color: #787e91; line-height: 1.5; margin-top: 24px; border-top: 1px solid #252835; padding-top: 20px; }
        </style>
      </head>
      <body>
        <div class="container">
          <div class="logo">INTOP<span class="logo-dot">.</span></div>
          <h1>Reset your password</h1>
          <p>We received a request to reset the password for your INTOP account. Enter this code to proceed:</p>
          <div class="code-box">
            <div class="code">${otp}</div>
          </div>
          <p>This code is valid for <strong>10 minutes</strong>. If you did not make this request, your account is secure and you can ignore this email.</p>
          <div class="warning">
            Never share this OTP with anyone. INTOP support will never ask for your recovery code.
          </div>
        </div>
      </body>
    </html>
  `;
  return { subject, html, text };
}

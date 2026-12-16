import nodemailer, { type Transporter } from 'nodemailer';
import { getEnv } from '../config/env.js';

let cachedTransporter: Transporter | null = null;

export function getMailTransporter(): Transporter {
  if (!cachedTransporter) {
    const env = getEnv();
    cachedTransporter = nodemailer.createTransport({
      host: env.SMTP_HOST,
      port: env.SMTP_PORT,
      secure: env.SMTP_SECURE,
      ...(env.SMTP_USER.length > 0
        ? {
            auth: {
              user: env.SMTP_USER,
              pass: env.SMTP_PASS,
            },
          }
        : {}),
      // Local Mailpit (:1025) does not use TLS by default
      ignoreTLS: !env.SMTP_SECURE && env.SMTP_USER.length === 0,
    });
  }
  return cachedTransporter;
}

export interface NotificationEmailPayload {
  to: string[];
  subject: string;
  text: string;
  headers?: Record<string, string>;
}

export async function sendNotificationEmail(
  payload: NotificationEmailPayload,
): Promise<{ messageId: string }> {
  const uniqueRecipients = Array.from(
    new Set(payload.to.map((addr) => addr.trim().toLowerCase()).filter(Boolean)),
  );
  if (uniqueRecipients.length === 0) {
    return { messageId: '' };
  }

  const env = getEnv();
  const transporter = getMailTransporter();
  const info = await transporter.sendMail({
    from: env.SMTP_FROM,
    to: uniqueRecipients,
    subject: payload.subject,
    text: payload.text,
    headers: payload.headers,
  });

  return { messageId: String(info.messageId ?? '') };
}

export async function closeMailer(): Promise<void> {
  if (cachedTransporter) {
    const current = cachedTransporter;
    cachedTransporter = null;
    current.close();
  }
}

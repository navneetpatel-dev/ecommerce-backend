import { randomUUID } from 'node:crypto';

// Load before @config/env freezes settings in the mail test's isolated Node process.
export const mailTestEnv = {
  JWT_SECRET: randomUUID(),
  JWT_REFRESH_SECRET: randomUUID(),
  SMTP_HOST: 'smtp.example.invalid',
  SMTP_USER: 'test-mailer',
  SMTP_PASS: randomUUID(),
};

Object.assign(process.env, mailTestEnv);

import { pgTable, serial, text, integer, timestamp, boolean, uniqueIndex, index, check } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

// Allowed values live in ONE place. The app validates against them and the database enforces them (CHECK constraints),
// so a bug or a manual SQL edit cannot store a value the app does not understand.
export const USER_ROLES = ['user', 'admin'] as const;
export const APPLICATION_STATUSES = ['Saved', 'Applied', 'Assessment', 'Interview', 'Shortlisted', 'Rejected', 'Offer'] as const;
export const OTP_PURPOSES = ['registration', 'password_reset'] as const;
export const CHAT_ROLES = ['user', 'assistant'] as const;
const sqlList = (values: readonly string[]) => sql.raw(values.map((v) => `'${v}'`).join(', '));

export const users = pgTable('users', {
  id: serial('id').primaryKey(),
  name: text('name').notNull(),
  email: text('email').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  role: text('role').notNull().default('user'),
  college: text('college').default(''),
  degree: text('degree').default(''),
  branch: text('branch').default(''),
  graduationYear: integer('graduation_year'),
  desiredRole: text('desired_role').default(''),
  domain: text('domain').default(''),
  skills: text('skills').array().default([]),
  interests: text('interests').array().default([]),
  location: text('location').default(''),
  workMode: text('work_mode').default(''),
  experience: text('experience').default('Fresher'),
  salaryPreference: integer('salary_preference').default(0),
  opportunityTypes: text('opportunity_types').array().default([]),
  resumeName: text('resume_name').default(''),
  onboardingComplete: boolean('onboarding_complete').notNull().default(false),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => [check('users_role_check', sql`${table.role} in (${sqlList(USER_ROLES)})`)]);

export const opportunities = pgTable('opportunities', {
  id: serial('id').primaryKey(),
  title: text('title').notNull(),
  company: text('company').notNull(),
  type: text('type').notNull(),
  description: text('description').notNull(),
  responsibilities: text('responsibilities').notNull().default(''),
  requirements: text('requirements').notNull().default(''),
  eligibility: text('eligibility').notNull().default(''),
  location: text('location').notNull(),
  mode: text('mode').notNull(),
  salary: text('salary').notNull(),
  skills: text('skills').array().notNull().default([]),
  experience: text('experience').notNull().default('Fresher'),
  deadline: timestamp('deadline').notNull(),
  source: text('source').notNull().default('Company careers'),
  applicationUrl: text('application_url').notNull(),
  verified: boolean('verified').notNull().default(true),
  featured: boolean('featured').notNull().default(false),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const savedOpportunities = pgTable('saved_opportunities', {
  id: serial('id').primaryKey(),
  userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  opportunityId: integer('opportunity_id').notNull().references(() => opportunities.id, { onDelete: 'cascade' }),
  notes: text('notes').notNull().default(''),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => [uniqueIndex('saved_user_opportunity_idx').on(table.userId, table.opportunityId)]);

export const applications = pgTable('applications', {
  id: serial('id').primaryKey(),
  userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  opportunityId: integer('opportunity_id').notNull().references(() => opportunities.id, { onDelete: 'cascade' }),
  status: text('status').notNull().default('Applied'),
  notes: text('notes').notNull().default(''),
  appliedAt: timestamp('applied_at').defaultNow().notNull(),
}, (table) => [
  uniqueIndex('application_user_opportunity_idx').on(table.userId, table.opportunityId),
  check('applications_status_check', sql`${table.status} in (${sqlList(APPLICATION_STATUSES)})`),
]);

export const notifications = pgTable('notifications', {
  id: serial('id').primaryKey(),
  userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  title: text('title').notNull(),
  message: text('message').notNull(),
  read: boolean('read').notNull().default(false),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => [index('notifications_user_idx').on(table.userId, table.createdAt)]);

export const emailOtps = pgTable('email_otps', {
  id: serial('id').primaryKey(),
  email: text('email').notNull(),
  purpose: text('purpose').notNull(), // 'registration' | 'password_reset'
  otpHash: text('otp_hash').notNull(),
  expiresAt: timestamp('expires_at').notNull(),
  attempts: integer('attempts').notNull().default(0),
  consumedAt: timestamp('consumed_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => [
  index('email_otps_lookup_idx').on(table.email, table.purpose, table.createdAt),
  check('email_otps_purpose_check', sql`${table.purpose} in (${sqlList(OTP_PURPOSES)})`),
]);

export const passwordResetTokens = pgTable('password_reset_tokens', {
  id: serial('id').primaryKey(),
  userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  tokenHash: text('token_hash').notNull().unique(),
  expiresAt: timestamp('expires_at').notNull(),
  usedAt: timestamp('used_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// One row per chat message, so the assistant remembers the conversation across turns, page reloads and devices.
export const chatMessages = pgTable('chat_messages', {
  id: serial('id').primaryKey(),
  userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  role: text('role').notNull(), // 'user' | 'assistant'
  content: text('content').notNull(),
  opportunityIds: integer('opportunity_ids').array().notNull().default([]), // listings the assistant was shown/mentioned
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => [
  index('chat_messages_user_idx').on(table.userId, table.id),
  check('chat_messages_role_check', sql`${table.role} in (${sqlList(CHAT_ROLES)})`),
  check('chat_messages_content_len_check', sql`char_length(${table.content}) between 1 and 12000`),
]);

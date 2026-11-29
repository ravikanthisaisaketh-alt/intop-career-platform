// In-memory mock store used when remote PostgreSQL/Neon or SMTP is offline/unreachable
import bcrypt from 'bcryptjs';

export interface MockUser {
  id: number;
  name: string;
  email: string;
  passwordHash: string;
  role: string;
  college: string | null;
  degree: string | null;
  branch: string | null;
  graduationYear: number | null;
  desiredRole: string | null;
  domain: string | null;
  skills: string[] | null;
  interests: string[] | null;
  location: string | null;
  workMode: string | null;
  experience: string | null;
  salaryPreference: number | null;
  opportunityTypes: string[] | null;
  resumeName: string | null;
  onboardingComplete: boolean;
  createdAt: Date;
}

export interface MockOtp {
  email: string;
  purpose: string;
  otp: string;
  otpHash: string;
  expiresAt: Date;
  attempts: number;
}

export interface MockSaved {
  id: number;
  userId: number;
  opportunityId: number;
  notes: string;
  createdAt: string;
}

export interface MockApplication {
  id: number;
  userId: number;
  opportunityId: number;
  status: string;
  notes: string;
  appliedAt: string;
}

export interface MockNotification {
  id: number;
  userId: number;
  title: string;
  message: string;
  read: boolean;
  createdAt: string;
}

export interface MockResetToken {
  userId: number;
  token: string;
  tokenHash: string;
  expiresAt: Date;
}

// Global persistence across requests in Next.js development
const globalStore = globalThis as typeof globalThis & {
  __intopMockUsers?: MockUser[];
  __intopMockOtps?: MockOtp[];
  __intopMockSaved?: MockSaved[];
  __intopMockApps?: MockApplication[];
  __intopMockNotes?: MockNotification[];
  __intopMockResetTokens?: MockResetToken[];
};

if (!globalStore.__intopMockUsers) {
  globalStore.__intopMockUsers = [
    {
      id: 1,
      name: 'Surendra Chodiginjala',
      email: 'surendrachodiginjala685@gmail.com',
      passwordHash: bcrypt.hashSync('Password123!', 8),
      role: 'admin',
      college: 'KL University',
      degree: 'B.Tech',
      branch: 'Computer Science and Engineering',
      graduationYear: 2026,
      desiredRole: 'Software Engineer',
      domain: 'Web & AI',
      skills: ['React', 'TypeScript', 'Node.js', 'Python'],
      interests: ['AI/ML', 'Web Development'],
      location: 'Hyderabad, India',
      workMode: 'Hybrid',
      experience: 'Fresher',
      salaryPreference: 600000,
      opportunityTypes: ['Internship', 'Job'],
      resumeName: 'Surendra_Resume.pdf',
      onboardingComplete: true,
      createdAt: new Date(),
    },
  ];
}

if (!globalStore.__intopMockOtps) globalStore.__intopMockOtps = [];
if (!globalStore.__intopMockSaved) globalStore.__intopMockSaved = [];
if (!globalStore.__intopMockApps) globalStore.__intopMockApps = [];
if (!globalStore.__intopMockResetTokens) globalStore.__intopMockResetTokens = [];
if (!globalStore.__intopMockNotes) {
  globalStore.__intopMockNotes = [
    {
      id: 1,
      userId: 1,
      title: 'Welcome to INTOP',
      message: 'Explore curated internships and track your dream roles.',
      read: false,
      createdAt: new Date().toISOString(),
    },
  ];
}

export const mockUsers = globalStore.__intopMockUsers;
export const mockOtps = globalStore.__intopMockOtps;
export const mockSaved = globalStore.__intopMockSaved;
export const mockApps = globalStore.__intopMockApps;
export const mockNotes = globalStore.__intopMockNotes;
export const mockResetTokens = globalStore.__intopMockResetTokens;

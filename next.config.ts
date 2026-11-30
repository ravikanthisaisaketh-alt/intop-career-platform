import type { NextConfig } from 'next';

const securityHeaders = [
  { key: 'X-Content-Type-Options', value: 'nosniff' }, // browsers must not guess file types
  { key: 'X-Frame-Options', value: 'DENY' }, // the app cannot be embedded in another site (clickjacking)
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(), payment=()' },
  // HTTPS-only for two years. Only sent in production: on http://localhost it would be ignored anyway.
  ...(process.env.NODE_ENV === 'production' ? [{ key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains' }] : []),
];

const nextConfig: NextConfig = {
  // Next.js allows ONE dev server per build folder. The automated tests set NEXT_DIST_DIR so their server uses its own folder
  // and can run while you keep `npm run dev` open. Normal use is unchanged (.next).
  distDir: process.env.NEXT_DIST_DIR || '.next',
  poweredByHeader: false, // do not advertise "X-Powered-By: Next.js"
  // pdf-parse / pdfjs-dist are written for plain Node and crash when webpack bundles them (BUG-13: PDF upload failed).
  // Listing them here makes Next load them straight from node_modules.
  serverExternalPackages: ['pdf-parse', 'pdfjs-dist', '@google/genai'],
  async headers() {
    return [{ source: '/:path*', headers: securityHeaders }];
  },
  async rewrites() {
    return [
      { source: '/api/auth/register', destination: '/api/platform?resource=register' },
      { source: '/api/auth/send-otp', destination: '/api/platform?resource=send-otp' },
      { source: '/api/auth/verify-otp', destination: '/api/platform?resource=verify-otp' },
      { source: '/api/auth/forgot-password', destination: '/api/platform?resource=forgot-password' },
      { source: '/api/auth/verify-reset-otp', destination: '/api/platform?resource=verify-reset-otp' },
      { source: '/api/auth/reset-password', destination: '/api/platform?resource=reset-password' },
      { source: '/api/auth/login', destination: '/api/platform?resource=login' },
      { source: '/api/auth/logout', destination: '/api/platform?resource=logout' },
      { source: '/api/auth/google', destination: '/api/platform?resource=google' },
      { source: '/api/auth/google/callback', destination: '/api/platform?resource=google-callback' },
      { source: '/api/auth/me', destination: '/api/platform?resource=me' },
      { source: '/api/opportunities/:id', destination: '/api/platform?resource=opportunities&id=:id' },
      { source: '/api/opportunities', destination: '/api/platform?resource=opportunities' },
      { source: '/api/saved/:id', destination: '/api/platform?resource=saved&id=:id' },
      { source: '/api/saved', destination: '/api/platform?resource=saved' },
      { source: '/api/applications/:id', destination: '/api/platform?resource=applications&id=:id' },
      { source: '/api/applications', destination: '/api/platform?resource=applications' },
      { source: '/api/profile', destination: '/api/platform?resource=profile' },
      { source: '/api/notifications', destination: '/api/platform?resource=notifications' },
    ];
  },
};
export default nextConfig;

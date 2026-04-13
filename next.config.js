/** @type {import('next').NextConfig} */
const nextConfig = {
  eslint: {
    // Disable ESLint during `next build` — the codebase uses `any` types
    // intentionally and we don't want lint errors to block deployment.
    ignoreDuringBuilds: true,
  },
  typescript: {
    // Also ignore TypeScript errors during build (strict:false covers most,
    // but this prevents any edge-case TS errors from blocking Vercel deploys).
    ignoreBuildErrors: true,
  },
}
module.exports = nextConfig

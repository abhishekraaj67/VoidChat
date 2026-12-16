// Playwright smoke config. @playwright/test is intentionally NOT a
// default dependency (heavy browser downloads); install on demand:
//   npm i -D @playwright/test && npx playwright install chromium
//   npm run build && npm run preview   (terminal 1)
//   npm run e2e                        (terminal 2)
export default {
  testDir: './e2e',
  timeout: 30_000,
  use: { baseURL: process.env.E2E_BASE_URL || 'http://localhost:4173' },
};

// Browser tests: npm run test:browser.  They start the server themselves.

import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
    testDir: '.',
    testMatch: '*.spec.mjs',
    outputDir: '../.cache/browser-results',
    timeout: 60_000,
    fullyParallel: true,
    workers: 3,
    reporter: [['list']],
    use: { headless: true, trace: 'retain-on-failure' },
    projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});

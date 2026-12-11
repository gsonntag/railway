import { defineConfig } from '@playwright/test';

const url = 'http://127.0.0.1:4173';
export default defineConfig({
  testDir: './tests',
  testMatch: '**/*.spec.ts',
  use: { baseURL: url, browserName: 'chromium', colorScheme: 'dark', trace: 'retain-on-failure' },
  webServer: { command: 'npm run dev -- --port 4173 --strictPort --bypass-lock', url },
});

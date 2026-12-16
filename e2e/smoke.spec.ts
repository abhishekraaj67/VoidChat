// @ts-nocheck — @playwright/test is installed on demand (see config).
import { test, expect } from '@playwright/test';

test('app shell loads with VoidChat title and no console errors', async ({ page }) => {
  const errors: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto('/');
  await expect(page).toHaveTitle(/VoidChat/i);
  await expect(page.locator('#root')).not.toBeEmpty();
  expect(errors).toEqual([]);
});

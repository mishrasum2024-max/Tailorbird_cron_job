require('dotenv').config();

const path = require('path');
const fs = require('fs');
const { test, expect } = require('@playwright/test');
const data = require('../fixture/organization.json');

/**
 * Runs LAST (file name sorts after every other spec): re-uploads the budget CSV into
 * Property 2's draft budget revision so the budget suite (other repo, TC15_Budget) has data.
 * It reuses the existing draft every run instead of creating a new revision.
 *
 * MCP-verified 2026-11-16 on Test Property 2_The Westerham (propertyId 5759):
 *  - Budget page: "Revise Budgets" is DISABLED while a draft exists ("A draft revision already
 *    exists for this financial year…"). The draft is opened from the version selector (the
 *    2nd textbox, next to the year) -> option "<title> Draft" -> /financials/budget-revision/<id>/editor.
 *  - No draft yet (first run only): Revise Budgets -> "Name this budget revision" (Title) -> Continue.
 *  - Editor: "Upload Budget File" -> "Budget File Upload Guide" -> Continue -> Uploadcare
 *    "From device" -> file chooser -> "1 file uploaded" -> Done, which fires
 *    POST /api/file-upload/bulk and POST /api/budget-revision-detail/import (both 200) and
 *    enables "Submit for Approval".
 *  - Re-importing identical data fails (500 "nothing to commit"), so each run first clicks
 *    "Reset Table" (DELETE /api/budget-revision-detail -> 200) and then imports (200).
 *  - "Save as Draft" keeps it a draft (returns to the Budget page). Nothing is submitted.
 */

const PROPERTY_NAME = process.env.BUDGET_UPLOAD_PROPERTY || 'Test Property 2_The Westerham';
const BUDGET_FILE = path.resolve(process.cwd(), 'files', 'budget_data.csv');

test.use({ storageState: 'sessionState.json' });

test.describe('Budget upload (runs after all cleanup)', () => {
  test('TC279 @cleanup @budget Upload budget CSV into the Property 2 draft revision, verified via import API status 200', async ({ page }) => {
    test.setTimeout(10 * 60 * 1000);
    expect(fs.existsSync(BUDGET_FILE), `Budget file missing: ${BUDGET_FILE}`).toBeTruthy();

    await test.step(`Open Budget and select "${PROPERTY_NAME}"`, async () => {
      const dashboardUrl = process.env.DASHBOARD_URL || data.dashboardUrl;
      const origin = /^https?:\/\//.test(dashboardUrl) ? new URL(dashboardUrl).origin : '';
      await page.goto(`${origin}/financials/budget`, { waitUntil: 'domcontentloaded' });
      if ((page.url() || '').includes('/login') || /authkit/.test(page.url())) {
        throw new Error('sessionState.json is not authenticated. Refresh sessionState once, then rerun this test.');
      }
      // Property picker: "Select a Property" on first visit, otherwise the current property's name.
      const picker = page.getByRole('button', { name: /Select a Property/i })
        .or(page.getByRole('button', { name: PROPERTY_NAME, exact: true })).first();
      await picker.waitFor({ state: 'visible', timeout: 60000 });
      await picker.click();
      const option = page.getByRole('menuitem', { name: new RegExp(PROPERTY_NAME.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) })
        .or(page.getByRole('option', { name: new RegExp(PROPERTY_NAME.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) })).first();
      if (await option.waitFor({ state: 'visible', timeout: 10000 }).then(() => true).catch(() => false)) {
        await option.click();
      } else {
        await page.keyboard.press('Escape'); // already on this property
      }
      await expect(page.getByRole('button', { name: 'Revise Budgets' })).toBeVisible({ timeout: 60000 });
      await page.waitForTimeout(2000); // let the version list / draft state settle
    });

    await test.step('Open the existing draft revision (create it only if none exists)', async () => {
      const revise = page.getByRole('button', { name: 'Revise Budgets' });
      if (await revise.isEnabled().catch(() => false)) {
        console.log('[budget-upload] No draft revision yet — creating the one draft that later runs will reuse.');
        await revise.click();
        const nameDialog = page.getByRole('dialog').filter({ hasText: 'Name this budget revision' }).first();
        await nameDialog.waitFor({ state: 'visible', timeout: 15000 });
        await nameDialog.getByRole('textbox').first().fill(`Automation Budget Upload ${Date.now()}`);
        await nameDialog.getByRole('button', { name: 'Continue' }).click();
      } else {
        console.log('[budget-upload] Draft revision exists — opening it from the version selector.');
        await page.getByRole('textbox').nth(1).click(); // version selector (after the year box)
        const draftOption = page.getByRole('option', { name: /Draft/ }).first();
        await draftOption.waitFor({ state: 'attached', timeout: 15000 });
        await draftOption.scrollIntoViewIfNeeded().catch(() => {});
        console.log(`[budget-upload] Draft: ${((await draftOption.innerText().catch(() => '')) || '').replace(/\s+/g, ' ').trim()}`);
        await draftOption.click();
      }
      await page.waitForURL(/\/budget-revision\/\d+\/editor/, { timeout: 60000 });
      await expect(page.getByRole('button', { name: 'Upload Budget File' })).toBeVisible({ timeout: 60000 });
      console.log(`[budget-upload] Revision editor: ${page.url()}`);
    });

    await test.step('Reset Table so the re-upload is a real change', async () => {
      // Re-importing the same CSV into a draft that already holds it returns
      // 500 "Import Failed — nothing to commit (errno 1105)" (MCP-verified 2026-11-16).
      // "Reset Table" (no confirm dialog) fires DELETE /api/budget-revision-detail -> 200 and
      // returns the draft to the base budget, after which the import returns 200 again.
      const resetResp = page.waitForResponse(
        (r) => r.request().method() === 'DELETE' && r.url().includes('/api/budget-revision-detail'),
        { timeout: 20000 },
      ).catch(() => null);
      await page.getByRole('button', { name: 'Reset Table' }).click();
      const r = await resetResp;
      console.log(`[budget-upload] Reset Table -> ${r ? `HTTP ${r.status()}` : 'no DELETE (draft already at base budget)'}`);
      if (r) expect(r.status(), 'reset API status').toBe(200);
      await page.waitForTimeout(2000);
    });

    await test.step('Upload the budget CSV (import API must return 200)', async () => {
      await page.getByRole('button', { name: 'Upload Budget File' }).click();
      const guide = page.getByRole('dialog').filter({ hasText: 'Budget File Upload Guide' }).first();
      await guide.waitFor({ state: 'visible', timeout: 15000 });
      await guide.getByRole('button', { name: 'Continue' }).click();

      // Two "From device" buttons exist (the Documents tab has one too) — use the visible one.
      const fromDevice = page.getByRole('button', { name: 'From device' }).locator('visible=true').first();
      await fromDevice.waitFor({ state: 'visible', timeout: 30000 });
      const chooserPromise = page.waitForEvent('filechooser', { timeout: 30000 });
      await fromDevice.click();
      const chooser = await chooserPromise;
      await chooser.setFiles(BUDGET_FILE);

      const uploaded = page.getByRole('dialog').filter({ hasText: /file uploaded/i }).first();
      await uploaded.waitFor({ state: 'visible', timeout: 60000 });
      const importResponse = page.waitForResponse(
        (r) => r.request().method() === 'POST' && r.url().includes('/api/budget-revision-detail/import'),
        { timeout: 90000 },
      );
      await uploaded.getByRole('button', { name: 'Done' }).click();
      const resp = await importResponse;
      console.log(`[budget-upload] POST /api/budget-revision-detail/import -> HTTP ${resp.status()}`);
      expect(resp.status(), 'budget import API status').toBe(200);

      // Imported rows are valid when "Submit for Approval" becomes enabled (it is disabled before).
      await expect(page.getByRole('button', { name: 'Submit for Approval' })).toBeEnabled({ timeout: 30000 });
    });

    await test.step('Save as Draft (do not submit — the same draft is reused next run)', async () => {
      await page.getByRole('button', { name: 'Save as Draft' }).click();
      await page.waitForURL(/\/financials\/budget(\?|$)/, { timeout: 60000 }).catch(() => {});
      console.log('[budget-upload] Saved as draft — budget data in place for the budget suite.');
    });
  });
});

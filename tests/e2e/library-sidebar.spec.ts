import { test, expect, type Locator } from '@playwright/test';

test.describe('library footer actions', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 1024, height: 844 } });

  test('the narrow library drawer retains the wide sidebar styling and footer actions', async ({ page, playwright }, testInfo) => {
    test.setTimeout(70_000);
    const { createAccount } = await import('./support/admin');
    const account = await createAccount(playwright, `footer-${testInfo.project.name}`);
    try {
      await page.goto('/signin');
      await page.getByRole('button', { name: 'Decline Non-Essential', exact: true }).tap();
      await page.getByPlaceholder('me@example.com').fill(account.email);
      await page.getByPlaceholder('Password', { exact: true }).fill(account.password);
      await page.getByRole('button', { name: 'Sign in', exact: true }).tap();
      await expect(page).toHaveURL(/\/app$/);
      const privacy = page.getByRole('dialog', { name: 'Privacy & Data Usage', exact: true });
      await privacy.getByRole('checkbox').tap();
      await privacy.getByRole('button', { name: 'Continue', exact: true }).tap();
      await page.getByRole('button', { name: 'Close changelog', exact: true }).tap();
      // Use the existing wide sidebar as the design reference. The drawer
      // must render the same solid surface and line tokens, not larger cards.
      await page.setViewportSize({ width: 1024, height: 844 });
      const wideSidebar = page.getByRole('complementary').filter({ has: page.getByRole('link', { name: 'Settings', exact: true }) });
      await expect(wideSidebar).toBeVisible();
      const sidebarStyles = async (sidebar: Locator) => sidebar.evaluate(element => {
        const settings = element.querySelector('a[aria-label="Settings"]')!;
        const footer = settings.closest('div.border-t')!;
        const upload = element.querySelector('[aria-label="Add Documents"]')!;
        const profile = element.querySelector('[aria-label="Open account settings"]')!;
        const logout = element.querySelector('[aria-label="Sign out"]')!;
        const read = (node: Element) => {
          const style = getComputedStyle(node);
          return {
            borderTopColor: style.borderTopColor,
            borderTopStyle: style.borderTopStyle,
            borderTopWidth: style.borderTopWidth,
            line: style.getPropertyValue('--line-soft').trim(),
            fontSize: style.fontSize,
            paddingTop: style.paddingTop,
            paddingBottom: style.paddingBottom,
          };
        };
        return { footer: read(footer), upload: read(upload), settings: read(settings), profile: read(profile), logout: read(logout) };
      });
      const wideStyles = await sidebarStyles(wideSidebar);
      // The reference must itself have visible borders; comparing two
      // missing outlines is not enough to catch the original regression.
      for (const border of [wideStyles.footer, wideStyles.upload]) {
        expect(Number.parseFloat(border.borderTopWidth)).toBeGreaterThan(0);
        expect(border.borderTopColor).not.toBe('rgba(0, 0, 0, 0)');
        expect(border.line).not.toBe('');
        expect(border.line).not.toBe('transparent');
      }
      expect(wideStyles.footer.borderTopStyle).toBe('solid');
      expect(wideStyles.upload.borderTopStyle).toBe('dashed');
      await wideSidebar.screenshot({ path: testInfo.outputPath('footer-wide.png'), animations: 'disabled' });
      for (const width of [390, 660]) {
        await page.setViewportSize({ width, height: 844 });
        const drawer = page.getByRole('dialog', { name: 'Library', exact: true });
        await page.getByRole('button', { name: 'Toggle sidebar', exact: true }).tap();
        await expect(drawer).toBeVisible();
        const sidebar = drawer.getByRole('complementary');
        const settings = drawer.getByRole('link', { name: 'Settings', exact: true });
        const profile = drawer.getByRole('link', { name: 'Open account settings', exact: true });
        const signOut = drawer.getByRole('button', { name: 'Sign out', exact: true });
        await expect(settings).toBeInViewport({ ratio: 1 });
        await expect(profile).toBeInViewport({ ratio: 1 });
        await expect(signOut).toBeInViewport({ ratio: 1 });
        // Footer safe-area padding can differ; its divider and all rows
        // should otherwise have precisely the same styling as the wide one.
        const mobileStyles = await sidebarStyles(sidebar);
        expect(mobileStyles).toEqual({
          ...wideStyles,
          footer: { ...wideStyles.footer, paddingBottom: mobileStyles.footer.paddingBottom },
        });
        await sidebar.screenshot({ path: testInfo.outputPath(`footer-${width}.png`), animations: 'disabled' });
        await settings.tap();
        await expect(page).toHaveURL(/\/app\/settings(?:\?|$)/);
        await page.getByRole('link', { name: 'Close settings', exact: true }).tap();
        await expect(page).toHaveURL(/\/app$/);
        await page.getByRole('button', { name: 'Toggle sidebar', exact: true }).tap();
        await profile.tap();
        await expect(page).toHaveURL(/section=account/);
        await page.getByRole('link', { name: 'Close settings', exact: true }).tap();
        await expect(page).toHaveURL(/\/app$/);
      }
      await page.getByRole('button', { name: 'Toggle sidebar', exact: true }).tap();
      await page.getByRole('dialog', { name: 'Library', exact: true }).getByRole('button', { name: 'Sign out', exact: true }).tap();
      await expect(page).toHaveURL(/\/signin(?:\?|$)/);
    } finally {
      await account.remove();
    }
  });
});

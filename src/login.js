

// src/login.js
import cfg from '../config.js';

export async function login(page) {
  console.log('[Login] Navigating to login page...');
  await page.goto(cfg.LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: cfg.NAV_TIMEOUT });

  await page.waitForSelector('input[name="username"]', { timeout: 15_000 });
  await page.locator('input[name="username"]').fill(cfg.USERNAME);
  await page.locator('input[name="password"]').fill(cfg.PASSWORD);
  await page.locator('button[type="submit"]').click();

  // Verify redirect away from /login instead of relying solely on a fixed sleep
  await page.waitForURL(url => !url.toString().includes('/login'), {
    timeout: cfg.NAV_TIMEOUT,
  }).catch(() => {});

  await page.waitForTimeout(cfg.WAIT_AFTER_LOGIN || 3000);

  if (page.url().includes('/login')) {
    throw new Error('[Login] Authentication failed — still on /login page. Check credentials or CAPTCHA.');
  }

  await dismissPopup(page);
  console.log('[Login] Login verified. URL:', page.url());
}

export async function reAuthIfNeeded(page) {
  if (!page.url().includes('/login')) return false;
  console.log('[Login] Session expired — re-authenticating...');
  try {
    const userInput = page.locator('input[name="username"]').first();
    if (await userInput.isVisible({ timeout: 3000 }).catch(() => false)) {
      await userInput.fill(cfg.USERNAME);
    }
    await page.waitForSelector('input[name="password"]', { timeout: 8000 });
    await page.locator('input[name="password"]').fill(cfg.PASSWORD);
    await page.locator('button[type="submit"]').click();

    await page.waitForURL(url => !url.toString().includes('/login'), {
      timeout: cfg.NAV_TIMEOUT,
    });
    await page.waitForTimeout(2000);
    await dismissPopup(page);
    console.log('[Login] Re-auth verified.');
    return true;
  } catch (err) {
    console.error('[Login] Re-auth failed:', err.message);
    return false;
  }
}

export async function dismissPopup(page) {
  try {
    const backBtn = page.locator('a.button:has-text("Back"), button:has-text("Back"), a:has-text("Back")').first();
    if (await backBtn.isVisible({ timeout: 3000 }).catch(() => false)) {
      await backBtn.click();
      await page.waitForTimeout(1000);
      console.log('[Login] Popup dismissed (Back).');
      return;
    }
    const closeBtn = page.locator('[role="dialog"] button[aria-label*="close" i], [role="dialog"] button:has(svg)').first();
    if (await closeBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
      await closeBtn.click();
      await page.waitForTimeout(800);
      console.log('[Login] Popup dismissed (Dialog close).');
    }
  } catch { /* no popup */ }
}
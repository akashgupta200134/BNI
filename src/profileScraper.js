// src/profileScraper.js
import cfg            from '../config.js';
import * as fileUtils from './fileUtils.js';
import * as loginMod  from './login.js';

export async function openProfile(context, profileUrl) {
  console.log(`[Profile] Opening: ${profileUrl}`);
  const profilePage = await context.newPage();
  profilePage.setDefaultTimeout(cfg.ACTION_TIMEOUT);
  profilePage.setDefaultNavigationTimeout(cfg.NAV_TIMEOUT);
  await profilePage.goto(profileUrl, { waitUntil: 'domcontentloaded', timeout: cfg.NAV_TIMEOUT });
  return profilePage;
}

export async function scrapeProfilePage(profilePage) {
  console.log('[Profile] Scraping...');

  try {
    await profilePage.waitForLoadState('domcontentloaded', { timeout: cfg.NAV_TIMEOUT });
    await profilePage.waitForTimeout(cfg.WAIT_PROFILE_LOAD || 4000);

    // Session expiry check
    const originalUrl = profilePage.url();
    if (originalUrl.includes('/login')) {
      const wasExpired = await loginMod.reAuthIfNeeded(profilePage);
      if (wasExpired) {
        await profilePage.goto(originalUrl, { waitUntil: 'domcontentloaded', timeout: cfg.NAV_TIMEOUT });
        await profilePage.waitForTimeout(3000);
      }
    }

    await profilePage.waitForSelector('#root', { timeout: 10_000 }).catch(() => {});
    // Wait specifically until BNI's Personal Details / Professional Details card mounts
    await profilePage.waitForSelector('text=/Personal Details|Professional Details/i', {
      timeout: 8000,
    }).catch(() => {});
    await profilePage.waitForTimeout(1000);

    const profileText = await extractProfileText(profilePage);
    fileUtils.writeTextFile(cfg.DATA_TXT, profileText);
    console.log(`[Profile] Got ${profileText.length} chars`);

    const contacts = fileUtils.parseContactDetails(profileText);
    console.log(`  Email:   ${contacts.email}`);
    console.log(`  Email2:  ${contacts.email2 || '—'}`);
    console.log(`  Phone:   ${contacts.phone}`);
    console.log(`  Phone2:  ${contacts.phone2 || '—'}`);
    console.log(`  Website: ${contacts.website}`);
    return contacts;

  } catch (err) {
    console.error('[Profile] Scrape failed:', err.message);
    return { email: 'Not Found', email2: '', phone: 'Not Found', phone2: '', website: 'Not Found', _error: true };
  }
}

async function extractProfileText(page) {
  return await page.evaluate(() => {
    const collected = [];

    const isChromeElement = (el) =>
      Boolean(el.closest('header, nav, footer, [role="navigation"], [role="banner"], [role="contentinfo"]'));

    const mainRoot =
      document.querySelector('main') ||
      document.querySelector('#root > div > div:nth-child(2)') ||
      document.body;

    // 1. Find the exact "Personal Details" card (contains phone, email, website, address)
    const leafNodes = [...mainRoot.querySelectorAll('h1,h2,h3,h4,h5,h6,p,div,span')];
    const personalHeading = leafNodes.find(
      el => el.childElementCount === 0 && /^Personal Details$/i.test(el.textContent.trim())
    );

    let scopeContainer = null;
    if (personalHeading) {
      let parent = personalHeading.parentElement;
      for (let depth = 0; depth < 5; depth++) {
        if (!parent || parent === mainRoot) break;
        const txt = (parent.innerText || '').trim();
        // Stop right before the container expands to include Professional Details or Testimonials
        if (/Professional Details|Testimonials/i.test(txt)) break;
        if (txt.length >= 20) scopeContainer = parent;
        parent = parent.parentElement;
      }
    }

    // Fallback to mainRoot (stripped of header/nav/footer) if Personal Details heading wasn't found
    if (!scopeContainer) {
      scopeContainer = mainRoot.cloneNode(true);
      scopeContainer
        .querySelectorAll('header, nav, footer, [role="navigation"], [role="banner"], [role="contentinfo"]')
        .forEach(el => el.remove());
    }

    // 2. Extract mailto:, tel:, and external website links inside the scoped card
    scopeContainer.querySelectorAll('a[href]').forEach(a => {
      if (isChromeElement(a)) return;
      const href = (a.getAttribute('href') || '').trim();
      if (/^mailto:/i.test(href)) {
        const email = href.replace(/^mailto:/i, '').split('?')[0].trim();
        if (email) collected.push(`Email: ${email}`);
      } else if (/^tel:/i.test(href)) {
        const phone = href.replace(/^tel:/i, '').trim();
        if (phone) collected.push(`Phone: ${phone}`);
      } else if (
        /^https?:\/\//i.test(href) &&
        !href.includes('bniconnectglobal') &&
        !href.includes('bni.com') &&
        !href.includes('bni.in') &&
        !href.includes('facebook.com') &&
        !href.includes('instagram.com') &&
        !href.includes('linkedin.com') &&
        !href.includes('twitter.com') &&
        !href.includes('x.com') &&
        !href.includes('youtube.com')
      ) {
        collected.push(`Website: ${href}`);
      }
    });

    // 3. Extract the card's visible text so plain-text phone numbers (e.g. 8011004512) are captured
    const cardText = (scopeContainer.innerText || '').trim();
    if (cardText && !/Data not found\./i.test(cardText)) {
      collected.push(cardText);
    }

    return collected.join('\n');
  });
}
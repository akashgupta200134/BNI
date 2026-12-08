// src/bot.js
import { chromium }        from 'playwright';
import fs                  from 'fs';
import path                from 'path';
import cfg                 from '../config.js';
import * as excelHelper    from './excelHelper.js';
import * as fileUtils      from './fileUtils.js';
import * as loginMod       from './login.js';
import * as searchMod      from './search.js';
import * as profileScraper from './profileScraper.js';
import * as outputBuilder  from './outputBuilder.js';

const FRESH_RUN  = process.argv.includes('--fresh');
const IS_HEADLESS = process.argv.includes('--headed')
  ? false
  : (process.argv.includes('--headless') ? true : cfg.HEADLESS);

// Mirror all console output to output/BNIPROFILE/bot.log for background monitoring
function setupFileLogger() {
  if (!cfg.LOG_FILE) return;
  fs.mkdirSync(path.dirname(cfg.LOG_FILE), { recursive: true });
  const logStream = fs.createWriteStream(cfg.LOG_FILE, { flags: 'a' });

  const origLog   = console.log.bind(console);
  const origWarn  = console.warn.bind(console);
  const origError = console.error.bind(console);

  const writeLine = (level, args) => {
    const ts  = new Date().toISOString();
    const msg = args.map(a => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
    logStream.write(`[${ts}] [${level}] ${msg}\n`);
  };

  console.log   = (...args) => { origLog(...args);   writeLine('INFO',  args); };
  console.warn  = (...args) => { origWarn(...args);  writeLine('WARN',  args); };
  console.error = (...args) => { origError(...args); writeLine('ERROR', args); };
}

async function main() {
  setupFileLogger();

  console.log('═══════════════════════════════════════════');
  console.log('  BNI BOT  –  Multi-Country Edition');
  console.log(`  Window: ${IS_HEADLESS ? 'BACKGROUND (Headless 1920x1080)' : 'VISIBLE (Headed)'}`);
  console.log(`  Mode:   ${FRESH_RUN ? 'FRESH (archive & restart)' : 'RESUME (preserve existing rows)'}`);
  console.log('═══════════════════════════════════════════\n');

  const countryRows = await excelHelper.readCategoryCountry(cfg.CATEGORY_COUNTRY_XLS);
  if (!countryRows.length) {
    console.error('No data in Category_Country.xlsx');
    process.exit(1);
  }
  console.log(`[Main] ${countryRows.length} countries to process.\n`);

  const launchArgs = [
    '--disable-blink-features=AutomationControlled',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-ipc-flooding-protection',
    IS_HEADLESS ? '--window-size=1920,1080' : '--start-maximized',
  ];

  const launchOpts = { headless: IS_HEADLESS, args: launchArgs };
  if (cfg.BROWSER_CHANNEL) launchOpts.channel = cfg.BROWSER_CHANNEL;

  const browser = await chromium.launch(launchOpts);

  const contextOpts = {
    ignoreHTTPSErrors: true,
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    ...(IS_HEADLESS
      ? { viewport: cfg.VIEWPORT || { width: 1920, height: 1080 }, deviceScaleFactor: 1 }
      : { viewport: null }),
  };

  const context = await browser.newContext(contextOpts);
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
  });

  const page = await context.newPage();
  page.setDefaultTimeout(cfg.ACTION_TIMEOUT);
  page.setDefaultNavigationTimeout(cfg.NAV_TIMEOUT);

  try {
    await loginMod.login(page);

    for (const { country, categories } of countryRows) {
      console.log('\n' + '═'.repeat(60));
      console.log(`[Country] ${country}  (${categories.length} categories)`);
      console.log('═'.repeat(60));

      fileUtils.ensureDir(cfg.PROFILE_DIR);
      fileUtils.ensureDir(cfg.MOVED_DIR);

      const prevOutputPath = outputBuilder.getOutputPath(country);
      if (FRESH_RUN && fs.existsSync(prevOutputPath)) {
        console.log(`[Main] --fresh enabled — archiving ${country}.xlsx...`);
        await fileUtils.cleanAndArchive(`${country}.xlsx`);
      }

      await outputBuilder.createOutputFile(country, categories);

      for (let catIdx = 0; catIdx < categories.length; catIdx++) {
        const categoryName = categories[catIdx];

        console.log('\n' + '─'.repeat(60));
        console.log(`[Category ${catIdx + 1}/${categories.length}] ${categoryName}`);
        console.log('─'.repeat(60));

        let members = [];
        try {
          members = await searchMod.runMemberSearch(page, country, categoryName);
        } catch (err) {
          console.error(`[Category] Search failed: ${err.message}`);
          continue;
        }

        if (!members.length) {
          console.warn(`[Category] No members found for "${categoryName}" — skipping.`);
          continue;
        }
        console.log(`[Category] Found ${members.length} members.`);

        await outputBuilder.appendMembersToSheet(country, categoryName, members);

        let processed = 0, skipped = 0, noData = 0;

        for (let i = 0; i < members.length; i++) {
          const member     = members[i];
          const memberName = member.Name;
          let   profileUrl = member.profileUrl || '';

          const done = await outputBuilder.isAlreadyDone(country, categoryName, memberName, profileUrl);
          if (done) {
            console.log(`  [Skip] Already processed: "${memberName}"`);
            skipped++;
            continue;
          }

          console.log(`\n  [${i + 1}/${members.length}] "${memberName}"`);

          try {
            if (!profileUrl) {
              console.warn('  No profile URL — fallback name search...');
              profileUrl = await findProfileByName(memberName, context) || '';
              if (!profileUrl) {
                await outputBuilder.writeContactToRow(country, categoryName, memberName, null, '');
                noData++;
                continue;
              }
            }

            console.log(`  URL: ${profileUrl}`);
            const profilePage = await profileScraper.openProfile(context, profileUrl);
            const contacts    = await profileScraper.scrapeProfilePage(profilePage);
            await profilePage.close().catch(() => {});

            const wroteData = await outputBuilder.writeContactToRow(
              country, categoryName, memberName, contacts, profileUrl
            );
            if (wroteData) processed++;
            else noData++;

          } catch (err) {
            console.error(`  [Error] "${memberName}": ${err.message}`);
            await outputBuilder.writeContactToRow(
              country, categoryName, memberName, null, profileUrl
            ).catch(() => {});
            noData++;
          }
        }

        console.log(`\n[Category] Done: ${categoryName}`);
        console.log(`  Written: ${processed} | NoData: ${noData} | Skipped: ${skipped} | Total: ${members.length}`);
      }

      console.log(`\n✅ ${country} complete → ${outputBuilder.getOutputPath(country)}`);
    }

    console.log('\n[Main] 🎉 All countries done.');
  } catch (err) {
    console.error('[Main] Fatal error:', err);
  } finally {
    await browser.close();
    console.log('[Main] Browser closed.');
  }
}

async function findProfileByName(memberName, context) {
  const searchPage = await context.newPage();
  try {
    await searchPage.goto(cfg.SEARCH_URL, {
      waitUntil: 'domcontentloaded', timeout: cfg.NAV_TIMEOUT,
    });
    await searchPage.waitForTimeout(3000);

    const searchInput = searchPage.locator(
      'input[placeholder*="Search"], input.MuiInputBase-input'
    ).first();
    if (!await searchInput.isVisible({ timeout: 5000 }).catch(() => false)) return null;

    await searchInput.fill(memberName);
    await searchPage.waitForTimeout(1500);
    await searchPage.getByRole('button', { name: /Search Members/i }).click();
    await searchPage.waitForTimeout(3000);

    const allAnchors = searchPage.locator('a');
    const count      = await allAnchors.count();
    let href         = null;
    for (let i = 0; i < count; i++) {
      const txt = (await allAnchors.nth(i).innerText().catch(() => '')).trim();
      if (txt === memberName.trim()) {
        href = await allAnchors.nth(i).getAttribute('href').catch(() => null);
        break;
      }
    }
    if (!href) return null;
    return href.startsWith('http') ? href : `https://www.bniconnectglobal.com${href}`;
  } catch (err) {
    console.error('[Fallback] Failed:', err.message);
    return null;
  } finally {
    await searchPage.close().catch(() => {});
  }
}

main().catch(err => { console.error(err); process.exit(1); });
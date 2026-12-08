// src/search.js
import fs   from 'fs';
import path from 'path';
import cfg  from '../config.js';

export async function runMemberSearch(page, countryName, categoryName) {
  console.log(`[Search] Country="${countryName}"  Category="${categoryName}"`);

  // Hard reload to reset React filter state between categories
  await page.goto(cfg.SEARCH_URL, {
    waitUntil: 'domcontentloaded',
    timeout:   cfg.NAV_TIMEOUT,
  });

  // Wait for React #root and interactive buttons to mount
  await page.waitForFunction(() => {
    const root = document.querySelector('#root');
    return root && root.children.length > 0 && document.querySelectorAll('button').length > 0;
  }, { timeout: 30_000 }).catch(() => console.warn('[Search] React mount check timed out'));

  await page.waitForTimeout(1500);

  // Open Filter panel
  const filterClicked = await clickFilterButton(page);
  if (!filterClicked) {
    await saveDebugScreenshot(page, 'filter_fail');
    throw new Error('Could not click Filter button');
  }
  await page.waitForTimeout(1000);

  // Set Country (handles both <input> autocomplete and <div role="combobox"> MUI Select)
  console.log(`[Search] Setting Country = ${countryName}`);
  await setComboBoxOrSelect(page, 'Select Country', countryName.trim(), true);
  await page.waitForTimeout(800);

  // Select Category using the exact parent + sub-category from Category_Country.xlsx
  console.log(`[Search] Setting Category = ${categoryName}`);
  const catClicked = await selectCategoryFromExcel(page, categoryName);
  if (!catClicked) {
    await saveDebugScreenshot(page, `cat_fail_${sanitizeFile(categoryName)}`);
    throw new Error(
      `[Search] Could not find/select category option for "${categoryName}" — aborting category.`
    );
  }
  await page.waitForTimeout(800);

  // Click Search Members
  await clickSearchMembersButton(page);
  console.log('[Search] Waiting for results...');

  await page.waitForSelector('text=/Search Results/i', { timeout: 30_000 })
    .catch(() => console.warn('[Search] "Search Results" header not found — continuing anyway'));
  await page.waitForTimeout(cfg.WAIT_AFTER_SEARCH || 4000);

  // Scroll AND harvest incrementally so virtualized rows (>20) are never lost
  const members = await scrollAndHarvestMembers(page);
  console.log(`[Search] Total unique members harvested: ${members.length}`);
  return members;
}

// ─────────────────────────────────────────────────────────────────────────────
//  Parse Excel category "Parent (SubCategory)" and match BNI's 2-line option
// ─────────────────────────────────────────────────────────────────────────────
function parseExcelCategory(categoryName) {
  const match = categoryName.match(/^(.*?)\s*\(([^)]+)\)\s*$/);
  if (match) {
    return {
      parent: match[1].trim(),
      child:  match[2].trim(),
    };
  }
  return {
    parent: '',
    child:  categoryName.trim(),
  };
}

async function selectCategoryFromExcel(page, categoryName) {
  const { parent, child } = parseExcelCategory(categoryName);

  // Attempt 1: Type the exact sub-category from Excel (e.g. "Event Planner", "Hotel", "Gifts")
  await setComboBoxOrSelect(page, 'Search Category', child, false);
  await page.waitForTimeout(1200);

  if (await matchAndClickTwoLineOption(page, parent, child, categoryName)) {
    return true;
  }

  // Attempt 2: If sub-category search returned no match and parent exists, search by parent
  if (parent) {
    console.log(`[Search] Retrying category lookup using parent: "${parent}"`);
    await setComboBoxOrSelect(page, 'Search Category', parent, false);
    await page.waitForTimeout(1200);

    if (await matchAndClickTwoLineOption(page, parent, child, categoryName)) {
      return true;
    }
  }

  return false;
}

async function matchAndClickTwoLineOption(page, excelParent, excelChild, fullCategoryName) {
  const optionLocator = page.locator('[role="listbox"] [role="option"], .MuiAutocomplete-listbox li, [role="option"]');
  const count = await optionLocator.count();

  if (count === 0) {
    console.warn('[Search] No dropdown options rendered.');
    return false;
  }

  // Read innerText of every visible option (preserves newline between Parent & Child lines)
  const rawOptions = [];
  for (let i = 0; i < count; i++) {
    const txt = await optionLocator.nth(i).innerText().catch(() => '');
    rawOptions.push(txt.trim());
  }

  const normalize = s => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const targetParent = normalize(excelParent);
  const targetChild  = normalize(excelChild);
  const targetFull   = normalize(fullCategoryName);

  let bestIndex = -1;
  let bestScore = 0;

  for (let i = 0; i < rawOptions.length; i++) {
    const raw = rawOptions[i];
    if (!raw) continue;

    // BNI renders options as two lines:
    //   Line 1: "Event & Business Service"
    //   Line 2: "Event Planner"
    const lines = raw.split(/\r?\n|>/).map(l => l.trim()).filter(Boolean);
    const optParent = lines.length >= 2 ? normalize(lines[0]) : '';
    const optChild  = normalize(lines[lines.length - 1]);
    const optFull   = normalize(lines.join(' '));

    let score = 0;
    if (targetParent && optParent === targetParent && optChild === targetChild) {
      score = 1000; // Exact match on BOTH parent and sub-category
    } else if (optChild === targetChild) {
      score = 900;  // Exact match on sub-category ("events" !== "corporate events")
    } else if (optFull === targetFull) {
      score = 850;
    } else if (optChild.includes(targetChild) && targetChild.length > 4) {
      score = 700;
    }

    if (score > bestScore) {
      bestScore = score;
      bestIndex = i;
    }
  }

  if (bestIndex === -1 || bestScore < 700) {
    console.warn(
      `[Search] No confident option match for "${fullCategoryName}". Visible options:`,
      rawOptions.map(o => o.replace(/\r?\n/g, ' > '))
    );
    return false;
  }

  const chosenLabel = rawOptions[bestIndex].replace(/\r?\n/g, ' > ');
  await optionLocator.nth(bestIndex).click({ timeout: 5000 });
  console.log(`[Search] Selected option [${bestIndex}]: "${chosenLabel}" (score=${bestScore})`);
  return true;
}

// ─────────────────────────────────────────────────────────────────────────────
//  Click Filter button
// ─────────────────────────────────────────────────────────────────────────────
async function clickFilterButton(page) {
  const alreadyOpen = await page.locator('[role="combobox"]').first()
    .isVisible({ timeout: 1000 }).catch(() => false);
  if (alreadyOpen) return true;

  const strategies = [
    async () => {
      const btn = page.getByRole('button', { name: /filter/i }).first();
      await btn.waitFor({ state: 'visible', timeout: 6000 });
      await btn.click();
      return true;
    },
    async () => {
      const btn = page.locator('button:has-text("Filter"), button[aria-label*="Filter" i]').first();
      await btn.waitFor({ state: 'visible', timeout: 5000 });
      await btn.click();
      return true;
    },
    async () => {
      return await page.evaluate(() => {
        const btn = [...document.querySelectorAll('button')].find(b =>
          b.textContent.toLowerCase().includes('filter') ||
          b.getAttribute('aria-label')?.toLowerCase().includes('filter')
        );
        if (btn) { btn.click(); return true; }
        return false;
      });
    },
  ];

  for (let i = 0; i < strategies.length; i++) {
    try {
      if (await strategies[i]()) {
        await page.waitForTimeout(600);
        const comboReady = await page.locator('[role="combobox"], input[placeholder*="Country" i], input[placeholder*="Category" i]')
          .first().isVisible({ timeout: 3000 }).catch(() => false);
        if (comboReady) {
          console.log(`[Search] Filter opened via strategy ${i + 1}`);
          return true;
        }
      }
    } catch (err) {
      console.warn(`[Search] Filter strategy ${i + 1} failed: ${err.message.split('\n')[0]}`);
    }
  }
  return false;
}

// ─────────────────────────────────────────────────────────────────────────────
//  Handles BOTH <input> (MuiAutocomplete) and <div role="combobox"> (MuiSelect)
// ─────────────────────────────────────────────────────────────────────────────
async function setComboBoxOrSelect(page, labelText, value, autoSelectOption = false) {
  const selectors = [
    `[role="combobox"][aria-label*="${labelText}" i]`,
    `input[aria-label*="${labelText}" i]`,
    `input[placeholder*="${labelText}" i]`,
    `label:has-text("${labelText}") ~ div [role="combobox"]`,
    `label:has-text("${labelText}") ~ div input`,
  ];

  let target = null;
  for (const sel of selectors) {
    const el = page.locator(sel).first();
    if (await el.isVisible({ timeout: 2500 }).catch(() => false)) {
      target = el;
      break;
    }
  }

  if (!target) {
    target = page.getByRole('combobox', { name: new RegExp(labelText, 'i') }).first();
    await target.waitFor({ state: 'visible', timeout: 5000 });
  }

  await target.click();
  await page.waitForTimeout(400);

  const isTextInput = await target.evaluate(el =>
    el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable
  );

  if (isTextInput) {
    await target.fill('');
    await target.fill(value);
    await page.waitForTimeout(700);
  }

  if (autoSelectOption) {
    await clickExactOrBestOption(page, value);
  }
}

async function clickExactOrBestOption(page, targetText) {
  const clean = targetText.trim();
  const exact = page.getByRole('option', { name: clean, exact: true }).first();
  if (await exact.isVisible({ timeout: 4000 }).catch(() => false)) {
    await exact.click();
    return;
  }

  const options = page.locator('[role="option"]');
  const count   = await options.count();
  for (let i = 0; i < count; i++) {
    const txt = (await options.nth(i).innerText().catch(() => '')).trim();
    if (txt.toLowerCase() === clean.toLowerCase()) {
      await options.nth(i).click();
      return;
    }
  }

  throw new Error(`[Search] Option "${clean}" not found in dropdown`);
}

// ─────────────────────────────────────────────────────────────────────────────
//  Click Search Members button
// ─────────────────────────────────────────────────────────────────────────────
async function clickSearchMembersButton(page) {
  const strategies = [
    () => page.getByRole('button', { name: /Search Members/i }).first().click({ timeout: 8000 }),
    () => page.locator('button:has-text("Search Members")').first().click({ timeout: 5000 }),
    () => page.evaluate(() => {
      const btn = [...document.querySelectorAll('button')]
        .find(b => b.textContent.toLowerCase().includes('search members'));
      if (!btn) throw new Error('Button not found');
      btn.click();
    }),
  ];

  for (const strategy of strategies) {
    try {
      await strategy();
      return;
    } catch { /* try next */ }
  }
  throw new Error('Could not click Search Members button');
}

// ─────────────────────────────────────────────────────────────────────────────
//  Scroll AND incrementally harvest visible rows at every step (>20 rows)
// ─────────────────────────────────────────────────────────────────────────────
async function scrollAndHarvestMembers(page) {
  const harvested = new Map();

  const harvestNow = async () => {
    const batch = await extractVisibleMembers(page);
    let newlyAdded = 0;
    for (const m of batch) {
      const key = m.profileUrl
        ? m.profileUrl.toLowerCase()
        : `${m.Name.toLowerCase()}|${m.Chapter.toLowerCase()}|${m.Company.toLowerCase()}`;
      if (!harvested.has(key)) {
        harvested.set(key, m);
        newlyAdded++;
      }
    }
    return newlyAdded;
  };

  const expectedTotal = await page.evaluate(() => {
    const text = document.body?.innerText || '';
    const m = text.match(/Search Results\s*\((\d+)\)/i) || text.match(/\b\d+\s*[-–]\s*\d+\s+of\s+(\d+)/i);
    return m ? parseInt(m[1], 10) : null;
  });
  if (expectedTotal) {
    console.log(`[Search] UI reports ${expectedTotal} total results.`);
  }

  await harvestNow();
  console.log(`[Scroll] Initial visible members harvested: ${harvested.size}`);

  const resultsBox = await page.locator('text=/Search Results/i').first()
    .boundingBox().catch(() => null);
  const wheelX = resultsBox ? resultsBox.x + Math.max(200, resultsBox.width / 2) : 640;
  const wheelY = resultsBox ? Math.min(resultsBox.y + 180, 500) : 400;
  await page.mouse.move(wheelX, wheelY);

  let staleRounds = 0;
  let step        = 0;
  const MAX_STEPS = 400;
  const MAX_STALE = 6;

  while (staleRounds < MAX_STALE && step < MAX_STEPS) {
    step++;

    if (expectedTotal && harvested.size >= expectedTotal) {
      console.log(`[Scroll] Reached expected total (${harvested.size}/${expectedTotal}).`);
      break;
    }

    const loadMoreBtn = page.locator(
      'button:has-text("Load More"), button:has-text("Show More"), button:has-text("View More")'
    ).first();
    if (await loadMoreBtn.isVisible({ timeout: 300 }).catch(() => false)) {
      await loadMoreBtn.click().catch(() => {});
      await page.waitForTimeout(1500);
      const added = await harvestNow();
      console.log(`[Scroll] Clicked Load More → total harvested: ${harvested.size} (+${added})`);
      staleRounds = added > 0 ? 0 : staleRounds + 1;
      continue;
    }

    const scrollState = await page.evaluate(() => {
      const candidates = [...document.querySelectorAll('*')].filter(el => {
        if (el.scrollHeight <= el.clientHeight + 20) return false;
        const style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden') return false;
        return el.querySelectorAll('a, [role="row"], tr').length >= 3;
      });

      candidates.sort((a, b) => (b.scrollHeight - b.clientHeight) - (a.scrollHeight - a.clientHeight));

      let movedContainer = false;
      for (const el of candidates.slice(0, 3)) {
        const before = el.scrollTop;
        const delta  = Math.max(350, Math.floor(el.clientHeight * 0.7));
        el.scrollTop = before + delta;
        el.dispatchEvent(new Event('scroll', { bubbles: true }));
        if (el.scrollTop > before) movedContainer = true;
      }

      const doc = document.scrollingElement || document.documentElement;
      const winBefore = doc.scrollTop;
      window.scrollBy(0, 500);
      const movedWindow = doc.scrollTop > winBefore;

      return { moved: movedContainer || movedWindow };
    });

    await page.mouse.wheel(0, 450);
    await page.waitForTimeout(900);

    const newlyAdded = await harvestNow();

    if (newlyAdded > 0 || scrollState.moved) {
      staleRounds = 0;
      if (newlyAdded > 0 || step % 5 === 0) {
        console.log(
          `[Scroll] Step ${step} | Harvested: ${harvested.size}` +
          `${expectedTotal ? `/${expectedTotal}` : ''} (+${newlyAdded})`
        );
      }
    } else {
      staleRounds++;
      console.log(`[Scroll] Step ${step} — no new rows or scroll movement (${staleRounds}/${MAX_STALE})`);

      if (staleRounds === 3) {
        await page.mouse.wheel(0, -300);
        await page.waitForTimeout(500);
        await page.mouse.wheel(0, 800);
        await page.waitForTimeout(2500);
        const nudgeAdded = await harvestNow();
        if (nudgeAdded > 0) {
          staleRounds = 0;
          console.log(`[Scroll] Nudge unlocked +${nudgeAdded} rows (total: ${harvested.size})`);
        }
      }
    }
  }

  await page.waitForTimeout(1000);
  await harvestNow();

  return [...harvested.values()];
}

// ─────────────────────────────────────────────────────────────────────────────
//  Extract currently rendered member rows from DOM
// ─────────────────────────────────────────────────────────────────────────────
async function extractVisibleMembers(page) {
  const BASE = 'https://www.bniconnectglobal.com';

  return await page.evaluate((base) => {
    const results = [];
    const seen    = new Set();
    const NAV_EXACT = new Set([
      'help', 'home', 'search', 'filter', 'back', 'sign in',
      'connect', 'my bni', 'dashboard', 'settings', 'support', 'bni connect',
    ]);

    const isNavText = (txt) => {
      const low = txt.trim().toLowerCase();
      return NAV_EXACT.has(low) || low.includes('zendesk');
    };

    let searchSection = null;
    for (const el of document.querySelectorAll('h1,h2,h3,h4,h5,h6,p,div,span')) {
      if (el.childElementCount === 0 && /^Search Results/i.test(el.textContent.trim())) {
        let parent = el.parentElement;
        for (let d = 0; d < 6; d++) {
          if (parent && parent.querySelectorAll('a, [role="row"], tr').length >= 2) {
            searchSection = parent;
            break;
          }
          parent = parent?.parentElement;
        }
        if (searchSection) break;
      }
    }
    const scope = searchSection || document.body;

    // Strategy 1: Standard HTML <table> rows
    scope.querySelectorAll('tr').forEach(row => {
      const cells    = row.querySelectorAll('td');
      if (cells.length < 4) return;
      const nameLink = cells[0].querySelector('a');
      if (!nameLink) return;
      const name = nameLink.innerText.trim();
      if (!name || isNavText(name)) return;
      const href = nameLink.getAttribute('href') || '';
      const key  = `${name}|${href}`;
      if (seen.has(key)) return;
      seen.add(key);

      results.push({
        Name:                   name,
        Chapter:                cells[1]?.innerText.trim() || '',
        Company:                cells[2]?.innerText.trim() || '',
        City:                   cells[3]?.innerText.trim() || '',
        IndustryClassification: cells[4]?.innerText.trim() || '',
        profileUrl: href ? (href.startsWith('http') ? href : base + href) : '',
      });
    });
    if (results.length > 0) return results;

    // Strategy 2: ARIA grid rows ([role="row"])
    scope.querySelectorAll('[role="row"]').forEach(row => {
      const cells = [...row.querySelectorAll('[role="cell"], [role="gridcell"]')];
      if (cells.length < 3) return;
      const nameLink = cells[0].querySelector('a') || row.querySelector('a');
      const name     = (nameLink ? nameLink.innerText : cells[0].innerText).trim();
      if (!name || isNavText(name) || name.toLowerCase() === 'name') return;
      const href = nameLink?.getAttribute('href') || '';
      const key  = `${name}|${href}`;
      if (seen.has(key)) return;
      seen.add(key);

      results.push({
        Name:                   name,
        Chapter:                cells[1]?.innerText.trim() || '',
        Company:                cells[2]?.innerText.trim() || '',
        City:                   cells[3]?.innerText.trim() || '',
        IndustryClassification: cells[4]?.innerText.trim() || '',
        profileUrl: href ? (href.startsWith('http') ? href : base + href) : '',
      });
    });
    if (results.length > 0) return results;

    // Strategy 3: React div/card-based rows
    scope.querySelectorAll('a').forEach(anchor => {
      const name = anchor.innerText.trim();
      if (!name || name.length > 80 || isNavText(name)) return;
      if (!/[a-zA-Z]/.test(name)) return;

      const href = anchor.getAttribute('href') || '';
      const key  = `${name}|${href}`;
      if (seen.has(key)) return;

      let rowContainer = anchor.parentElement;
      for (let d = 0; d < 6; d++) {
        if (!rowContainer) break;
        const leafTexts = getLeafTexts(rowContainer, name);
        if (leafTexts.length >= 2 && leafTexts.length <= 10) break;
        rowContainer = rowContainer.parentElement;
      }
      if (!rowContainer) return;

      const cols = getLeafTexts(rowContainer, name);
      if (cols.length === 0) return;

      let chapter = '', company = '', city = '', industry = '';
      const remaining = [];

      for (const text of cols) {
        if (text.includes(' > ')) {
          if (!industry) industry = text;
        } else {
          remaining.push(text);
        }
      }

      if (remaining.length >= 3) {
        chapter = remaining[0] || '';
        company = remaining[1] || '';
        city    = remaining[2] || '';
      } else if (remaining.length === 2) {
        const looksLikeCity = (t) =>
          t.length < 30 && /^[A-Za-z][A-Za-z\s.,'-]*$/.test(t) && t.split(' ').length <= 4;

        if (industry && looksLikeCity(remaining[1])) {
          chapter = remaining[0] || '';
          city    = remaining[1] || '';
        } else {
          chapter = remaining[0] || '';
          company = remaining[1] || '';
        }
      } else if (remaining.length === 1) {
        chapter = remaining[0] || '';
      }

      seen.add(key);
      results.push({
        Name:                   name,
        Chapter:                chapter,
        Company:                company,
        City:                   city,
        IndustryClassification: industry,
        profileUrl: href ? (href.startsWith('http') ? href : base + href) : '',
      });
    });

    function getLeafTexts(container, excludeName) {
      const texts = [];
      const seenT = new Set();
      container.querySelectorAll('p, span, td, div').forEach(el => {
        if (el.children.length > 0) return;
        const t = (el.innerText || '').trim();
        if (!t || t === excludeName || t.length <= 1) return;
        if (/^[A-Z]{1,3}$/.test(t) || t === '+') return;
        if (!seenT.has(t)) {
          seenT.add(t);
          texts.push(t);
        }
      });
      return texts;
    }

    return results;
  }, BASE);
}

function sanitizeFile(s) {
  return s.replace(/[^a-z0-9]+/gi, '_').substring(0, 40);
}

async function saveDebugScreenshot(page, prefix) {
  try {
    const dir = path.join(cfg.PROFILE_DIR, 'debug');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${prefix}_${Date.now()}.png`);
    await page.screenshot({ path: file, fullPage: false });
    console.log(`[Debug] Screenshot saved → ${file}`);
  } catch { /* ignore */ }
}
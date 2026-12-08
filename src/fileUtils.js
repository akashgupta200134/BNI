
// src/fileUtils.js
import fs      from 'fs';
import path    from 'path';
import ExcelJS from 'exceljs';
import cfg     from '../config.js';
import { COL } from './excelHelper.js';

// Valid Indian/international phone: 7-15 digits, not a date or 6-digit PIN code
export function isValidPhone(raw) {
  if (!raw || typeof raw !== 'string') return false;
  const p = raw.trim();

  // Reject date patterns: dd.mm.yyyy, dd-mm-yy, dd/mm/yyyy
  if (/^\d{1,2}[.\-/]\d{1,2}[.\-/]\d{2,4}\.?$/.test(p)) return false;
  if (/^\d+\.$/.test(p)) return false;

  const digits = p.replace(/[\s\-().+]/g, '');
  if (digits.length < 7 || digits.length > 15) return false;
  if (!/^\d+$/.test(digits)) return false;

  // Reject 6-digit Indian PIN codes (e.g. 781007)
  if (/^\d{6}$/.test(digits)) return false;

  return true;
}

// Valid email: standard format, excluding BNI internal addresses & logged-in user
export function isValidEmail(raw) {
  if (!raw || typeof raw !== 'string') return false;
  const e = raw.trim().toLowerCase();
  if (!/^[a-z0-9._+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(e)) return false;
  if (e.includes('bniconnect') || e.includes('@bni.')) return false;
  if (cfg.USERNAME && e === cfg.USERNAME.trim().toLowerCase()) return false;
  return true;
}

// Valid website: supports modern TLDs (.consulting, .solutions, etc.) & schemeless www.
export function isValidWebsite(raw) {
  if (!raw || typeof raw !== 'string') return false;
  let url = raw.trim().toLowerCase();
  if (/^www\./i.test(url)) url = `https://${url}`;

  try {
    const parsed   = new URL(url);
    const hostname = parsed.hostname;
    const parts    = hostname.split('.');
    if (parts.length < 2) return false;

    const tld = parts[parts.length - 1];
    if (!/^[a-z]{2,15}$/.test(tld)) return false;

    const blocked = [
      'bniconnectglobal', 'bni.com', 'bni.in', 'bnifoundation',
      'comingsoon', 'zendesk',
    ];
    if (blocked.some(b => hostname.includes(b))) return false;
    return true;
  } catch {
    return false;
  }
}

export function parseContactDetails(text) {
  // ── Email ─────────────────────────────────────────────────────────────────
  const emailRx   = /[a-zA-Z0-9._+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
  const allEmails = [...new Set(text.match(emailRx) || [])].filter(isValidEmail);

  // ── Phone ─────────────────────────────────────────────────────────────────
  // 1. Explicit tel: links
  const telLinks = [...text.matchAll(/Phone:\s*([^\n]+)/g)]
    .map(m => m[1].trim())
    .filter(isValidPhone);

  // 2. Standalone phone lines inside Personal Details (handles 8011004512, +91 9822177793, 0484-2345678)
  const linePhones = text
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => /^\+?\d[\d\s\-()]{6,16}\d$/.test(line))
    .filter(isValidPhone);

  // 3. Inline regex fallback (mobile + STD landlines starting with 0)
  const phoneRx = /(?:^|[\s:;,(])((?:\+91[\s-]?)?[6-9]\d{9}|0\d{2,4}[\s-]?\d{6,8}|\+\d[\d\s\-()]{6,14}\d)(?=$|[\s,;.)])/gm;
  const regexPhones = [...text.matchAll(phoneRx)]
    .map(m => m[1].trim())
    .filter(isValidPhone);

  // Deduplicate by digit-only string so 8011004512 listed twice isn't copied into Phone2
  const seenDigits   = new Set();
  const uniquePhones = [...telLinks, ...linePhones, ...regexPhones].filter(p => {
    const d = p.replace(/\D/g, '');
    if (seenDigits.has(d)) return false;
    seenDigits.add(d);
    return true;
  });

  // Website 
  const siteLines = [...text.matchAll(/Website:\s*(https?:\/\/[^\n\s]+)/gi)]
    .map(m => m[1].trim())
    .filter(isValidWebsite);

  const urlRx      = /\b(?:https?:\/\/|www\.)[a-zA-Z0-9-]+\.[a-zA-Z]{2,}(?:\/[^\s<"')]*)?/gi;
  const regexSites = [...new Set(text.match(urlRx) || [])]
    .map(u => (/^www\./i.test(u) ? `https://${u}` : u))
    .filter(isValidWebsite);

  const uniqueWebsites = [...new Set([...siteLines, ...regexSites])];

  return {
    email:   allEmails[0]      || 'Not Found',
    email2:  allEmails[1]      || '',
    phone:   uniquePhones[0]   || 'Not Found',
    phone2:  uniquePhones[1]   || '',
    website: uniqueWebsites[0] || 'Not Found',
  };
}



// Archive only the specified file (or all .xlsx if targetFileName is omitted)
export async function cleanAndArchive(targetFileName = null) {
  fs.mkdirSync(cfg.PROFILE_DIR, { recursive: true });
  fs.mkdirSync(cfg.MOVED_DIR,   { recursive: true });

  const files = targetFileName
    ? (fs.existsSync(path.join(cfg.PROFILE_DIR, targetFileName)) ? [targetFileName] : [])
    : fs.readdirSync(cfg.PROFILE_DIR).filter(f => f.endsWith('.xlsx'));

  if (!files.length) {
    console.log('[Archive] Nothing to archive.');
    return;
  }

  const stamp = formatTimestamp(new Date());

  for (const file of files) {
    const srcPath = path.join(cfg.PROFILE_DIR, file);
    console.log(`\n[Clean] Processing: ${file}`);

    try {
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.readFile(srcPath);
      let totalFixed = 0;

      for (const ws of wb.worksheets) {
        if (ws.name === '_CategoryMap') continue;
        const headerRow = ws.getRow(1);
        const colIdx    = {};
        headerRow.eachCell((cell, colNum) => {
          colIdx[String(cell.value ?? '').trim()] = colNum;
        });

        const emailCol   = colIdx['Email']   || COL.Email;
        const email2Col  = colIdx['Email2']  || COL.Email2;
        const phoneCol   = colIdx['PhoneNo'] || COL.Phone;
        const phone2Col  = colIdx['Phone2']  || COL.Phone2;
        const websiteCol = colIdx['Website'] || COL.Website;

        let sheetFixed = 0;
        ws.eachRow({ includeEmpty: false }, (row, rowNum) => {
          if (rowNum === 1) return;

          const rawEmail   = String(row.getCell(emailCol).value   ?? '');
          const rawEmail2  = String(row.getCell(email2Col).value  ?? '');
          const rawPhone   = String(row.getCell(phoneCol).value   ?? '');
          const rawPhone2  = String(row.getCell(phone2Col).value  ?? '');
          const rawWebsite = String(row.getCell(websiteCol).value ?? '');

          const cleanedEmail   = cleanEmailValue(rawEmail);
          const cleanedEmail2  = cleanEmailValue(rawEmail2);
          const cleanedPhone   = cleanPhoneValue(rawPhone);
          const cleanedPhone2  = cleanPhoneValue(rawPhone2);
          const cleanedWebsite = cleanWebsiteValue(rawWebsite);

          if (cleanedEmail   !== rawEmail   ||
              cleanedEmail2  !== rawEmail2  ||
              cleanedPhone   !== rawPhone   ||
              cleanedPhone2  !== rawPhone2  ||
              cleanedWebsite !== rawWebsite) {
            row.getCell(emailCol).value   = cleanedEmail;
            row.getCell(email2Col).value  = cleanedEmail2;
            row.getCell(phoneCol).value   = cleanedPhone;
            row.getCell(phone2Col).value  = cleanedPhone2;
            row.getCell(websiteCol).value = cleanedWebsite;
            sheetFixed++;
          }
        });

        if (sheetFixed > 0) {
          console.log(`  [Clean] Sheet "${ws.name}": fixed ${sheetFixed} rows`);
          totalFixed += sheetFixed;
        }
      }

      console.log(`[Clean] Total fixed: ${totalFixed} rows`);
      await wb.xlsx.writeFile(srcPath);
    } catch (err) {
      console.error(`[Clean] Error processing ${file}: ${err.message}`);
    }

    const base     = path.basename(file, '.xlsx');
    const destPath = path.join(cfg.MOVED_DIR, `${base}-${stamp}.xlsx`);
    fs.renameSync(srcPath, destPath);
    console.log(`[Archive] Moved → MOVED_FILES/${base}-${stamp}.xlsx`);
  }
}

function cleanEmailValue(raw) {
  if (!raw || ['Not Found', 'ERROR', 'No URL', 'None', ''].includes(raw.trim())) return raw;
  const parts = raw.split(/[,;\n]+/).map(e => e.trim().toLowerCase()).filter(Boolean);
  const valid = parts.filter(isValidEmail);
  return valid.length ? valid.join(', ') : 'Not Found';
}

function cleanPhoneValue(raw) {
  if (!raw || ['Not Found', 'ERROR', 'No URL', 'None', ''].includes(raw.trim())) return raw;
  const parts  = raw.split(/\n+/).map(p => p.trim()).filter(Boolean);
  const unique = [...new Set(parts)];
  const valid  = unique.filter(isValidPhone);

  if (valid.length > 0) {
    valid.sort((a, b) => b.replace(/\D/g, '').length - a.replace(/\D/g, '').length);
    return valid[0];
  }
  const joined = parts.join('').replace(/\s/g, '');
  return isValidPhone(joined) ? joined : 'Not Found';
}

function cleanWebsiteValue(raw) {
  if (!raw || ['Not Found', 'ERROR', 'No URL', 'None', ''].includes(raw.trim())) return raw;
  const url = raw.trim().toLowerCase();
  return isValidWebsite(url) ? url : 'Not Found';
}

export function writeTextFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

export function readTextFile(filePath) {
  return fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
}

export function formatTimestamp(date) {
  const p = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}_${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}
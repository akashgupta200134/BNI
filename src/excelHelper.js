// src/excelHelper.js
import ExcelJS from 'exceljs';
import fs      from 'fs';

// 12 columns: includes ProfileURL so members with identical names never collide
export const HEADERS = [
  'Name', 'Chapter', 'Company', 'City', 'Industry and Classification',
  'Email', 'Email2', 'PhoneNo', 'Phone2', 'Website', 'Status', 'ProfileURL'
];

export const COL = {
  Name: 1, Chapter: 2, Company: 3, City: 4, Industry: 5,
  Email: 6, Email2: 7, Phone: 8, Phone2: 9, Website: 10, Status: 11, ProfileURL: 12,
};

const MAP_SHEET_NAME  = '_CategoryMap';
const _memoryRegistry = new Map();

function sanitizeBase(cat) {
  return cat
    .replace(/[*?:\\/\[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .substring(0, 31)
    .trim();
}

function isValidNonEmptyFile(filePath) {
  try {
    return fs.existsSync(filePath) && fs.statSync(filePath).size > 0;
  } catch {
    return false;
  }
}

// Atomic write with retry for Windows / OneDrive file-sync locks
async function atomicWriteWorkbook(wb, filePath) {
  const tmpPath = `${filePath}.tmp`;
  await wb.xlsx.writeFile(tmpPath);

  for (let attempt = 1; attempt <= 6; attempt++) {
    try {
      fs.renameSync(tmpPath, filePath);
      return;
    } catch (err) {
      if ((err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES') && attempt < 6) {
        await new Promise(r => setTimeout(r, 250 * attempt));
        continue;
      }
      throw err;
    }
  }
}

async function loadPersistedRegistry(filePath) {
  if (!isValidNonEmptyFile(filePath)) return new Map();
  try {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(filePath);
    const mapSheet = wb.getWorksheet(MAP_SHEET_NAME);
    const map = new Map();
    if (mapSheet) {
      mapSheet.eachRow({ includeEmpty: false }, (row, rowNum) => {
        if (rowNum === 1) return;
        const full = String(row.getCell(1).value ?? '').trim();
        const safe = String(row.getCell(2).value ?? '').trim();
        if (full && safe) map.set(full, safe);
      });
    }
    return map;
  } catch (err) {
    console.warn(`[Excel] Could not load persisted category map: ${err.message}`);
    return new Map();
  }
}

export async function registerCategories(filePath, categories) {
  const registry  = await loadPersistedRegistry(filePath);
  const usedNames = new Set([...registry.values()].map(v => v.toLowerCase()));

  for (const cat of categories) {
    if (registry.has(cat)) continue;

    let safe = sanitizeBase(cat);
    if (usedNames.has(safe.toLowerCase())) {
      let counter   = 2;
      const base    = safe.substring(0, 28).trim();
      let candidate = `${base} ${counter}`;
      while (usedNames.has(candidate.toLowerCase())) {
        counter++;
        candidate = `${base} ${counter}`;
      }
      safe = candidate;
    }

    usedNames.add(safe.toLowerCase());
    registry.set(cat, safe);
  }

  _memoryRegistry.set(filePath, registry);
  return registry;
}

function writeRegistryToWorkbook(wb, filePath) {
  const registry = _memoryRegistry.get(filePath);
  if (!registry || registry.size === 0) return;

  let mapSheet = wb.getWorksheet(MAP_SHEET_NAME);
  if (mapSheet) wb.removeWorksheet(mapSheet.id);
  mapSheet = wb.addWorksheet(MAP_SHEET_NAME);
  mapSheet.state = 'veryHidden';
  mapSheet.addRow(['FullCategoryName', 'SheetName']);
  for (const [full, safe] of registry.entries()) {
    mapSheet.addRow([full, safe]);
  }
}

export function sanitizeSheetName(catName, filePath = null) {
  if (filePath) {
    const reg = _memoryRegistry.get(filePath);
    if (reg && reg.has(catName)) return reg.get(catName);
  }
  return sanitizeBase(catName);
}

async function resolveSheetName(filePath, catName) {
  const reg = _memoryRegistry.get(filePath);
  if (reg && reg.has(catName)) return reg.get(catName);

  const persisted = await loadPersistedRegistry(filePath);
  if (persisted.has(catName)) {
    _memoryRegistry.set(filePath, persisted);
    return persisted.get(catName);
  }
  return sanitizeBase(catName);
}

// Self-healing: reuses valid existing workbook on resume, or quarantines 0-byte/corrupt files
export async function ensureMultiSheetWorkbook(filePath, categories) {
  await registerCategories(filePath, categories);

  let wb = new ExcelJS.Workbook();

  if (fs.existsSync(filePath)) {
    if (!isValidNonEmptyFile(filePath)) {
      console.warn(`[Excel] Removing empty 0-byte file: ${filePath}`);
      fs.unlinkSync(filePath);
    } else {
      try {
        await wb.xlsx.readFile(filePath);
      } catch (err) {
        const corruptBackup = `${filePath}.corrupt_${Date.now()}`;
        console.warn(`[Excel] Corrupted workbook detected (${err.message}). Moving to ${corruptBackup}`);
        fs.renameSync(filePath, corruptBackup);
        wb = new ExcelJS.Workbook();
      }
    }
  }

  for (const cat of categories) {
    const safeName = sanitizeSheetName(cat, filePath);
    if (!wb.getWorksheet(safeName)) {
      const ws = wb.addWorksheet(safeName);
      const headerRow = ws.addRow(HEADERS);
      headerRow.font = { bold: true };
      headerRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9E1F2' } };
      ws.columns = [
        { width: 25 }, { width: 20 }, { width: 25 }, { width: 15 }, { width: 35 },
        { width: 30 }, { width: 30 }, { width: 18 }, { width: 18 }, { width: 30 },
        { width: 10 }, { width: 45 },
      ];
    }
  }

  writeRegistryToWorkbook(wb, filePath);
  await atomicWriteWorkbook(wb, filePath);
  console.log(`[Excel] Ready ${categories.length}-sheet workbook: ${filePath}`);
}

export async function readCategoryCountry(filePath) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(filePath);
  const ws = wb.worksheets[0];

  const headers = [];
  ws.getRow(1).eachCell({ includeEmpty: true }, (cell, colNum) => {
    headers[colNum] = String(cell.value ?? '').trim();
  });

  const results = [];
  ws.eachRow({ includeEmpty: false }, (row, rowNum) => {
    if (rowNum === 1) return;
    const country    = String(row.getCell(1).value ?? '').trim();
    const categories = [];
    for (let col = 2; col <= headers.length; col++) {
      const val = String(row.getCell(col).value ?? '').trim();
      if (val) categories.push(val);
    }
    if (country) results.push({ country, categories });
  });
  return results;
}

function buildMemberKey(name, profileUrl = '', chapter = '') {
  const url = (profileUrl || '').trim().toLowerCase();
  if (url) return `url:${url}`;
  return `name:${(name || '').trim().toLowerCase()}|${(chapter || '').trim().toLowerCase()}`;
}

export async function appendRowsToSheet(filePath, sheetName, members) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(filePath);

  const safeName = await resolveSheetName(filePath, sheetName);
  let ws = wb.getWorksheet(safeName);
  if (!ws) {
    ws = wb.addWorksheet(safeName);
    ws.addRow(HEADERS);
  }

  const existingKeys = new Set();
  ws.eachRow({ includeEmpty: false }, (row, rowNum) => {
    if (rowNum === 1) return;
    const name    = String(row.getCell(COL.Name).value ?? '');
    const chapter = String(row.getCell(COL.Chapter).value ?? '');
    const url     = String(row.getCell(COL.ProfileURL).value ?? '');
    if (name.trim()) existingKeys.add(buildMemberKey(name, url, chapter));
  });

  let added = 0, dupes = 0;
  for (const m of members) {
    if (!(m.Name || '').trim()) continue;
    const key = buildMemberKey(m.Name, m.profileUrl, m.Chapter);
    if (existingKeys.has(key)) {
      dupes++;
      continue;
    }
    existingKeys.add(key);
    ws.addRow([
      m.Name || '', m.Chapter || '', m.Company || '',
      m.City || '', m.IndustryClassification || '',
      '', '', '', '', '', '', m.profileUrl || '',
    ]);
    added++;
  }

  await atomicWriteWorkbook(wb, filePath);
  console.log(`[Excel] Sheet "${safeName}": ${added} added, ${dupes} duplicates skipped`);
}

export async function writeCellInSheet(filePath, sheetName, memberName, contacts, profileUrl = '') {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(filePath);

  const safeName = await resolveSheetName(filePath, sheetName);
  const ws = wb.getWorksheet(safeName);
  if (!ws) return;

  const targetUrl  = (profileUrl || '').trim().toLowerCase();
  const targetName = memberName.trim().toLowerCase();

  let targetRow = -1;
  ws.eachRow({ includeEmpty: false }, (row, rowNum) => {
    if (rowNum === 1 || targetRow !== -1) return;
    const rowUrl  = String(row.getCell(COL.ProfileURL).value ?? '').trim().toLowerCase();
    const rowName = String(row.getCell(COL.Name).value ?? '').trim().toLowerCase();

    if (targetUrl && rowUrl && rowUrl === targetUrl) {
      targetRow = rowNum;
    } else if (!targetUrl && rowName === targetName) {
      targetRow = rowNum;
    }
  });

  if (targetRow === -1) {
    ws.eachRow({ includeEmpty: false }, (row, rowNum) => {
      if (rowNum === 1 || targetRow !== -1) return;
      if (String(row.getCell(COL.Name).value ?? '').trim().toLowerCase() === targetName) {
        targetRow = rowNum;
      }
    });
  }

  if (targetRow === -1) {
    console.warn(`[Excel] Row not found for "${memberName}" in "${safeName}"`);
    return;
  }

  if (targetUrl && !ws.getCell(targetRow, COL.ProfileURL).value) {
    ws.getCell(targetRow, COL.ProfileURL).value = profileUrl;
  }

  if (!contacts) {
    ws.getCell(targetRow, COL.Status).value = 'NoData';
    await atomicWriteWorkbook(wb, filePath);
    return;
  }

  ws.getCell(targetRow, COL.Email).value   = contacts.email   || '';
  ws.getCell(targetRow, COL.Email2).value  = contacts.email2  || '';
  ws.getCell(targetRow, COL.Phone).value   = contacts.phone   || '';
  ws.getCell(targetRow, COL.Phone2).value  = contacts.phone2  || '';
  ws.getCell(targetRow, COL.Website).value = contacts.website || '';
  ws.getCell(targetRow, COL.Status).value  = 'DONE';

  await atomicWriteWorkbook(wb, filePath);
  console.log(`[Excel] Row ${targetRow} → DONE in "${safeName}"`);
}

export async function isRowDoneInSheet(filePath, sheetName, memberName, profileUrl = '') {
  try {
    if (!isValidNonEmptyFile(filePath)) return false;
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(filePath);
    const ws = wb.getWorksheet(await resolveSheetName(filePath, sheetName));
    if (!ws) return false;

    const targetUrl  = (profileUrl || '').trim().toLowerCase();
    const targetName = memberName.trim().toLowerCase();

    let done = false;
    ws.eachRow({ includeEmpty: false }, (row, rowNum) => {
      if (rowNum === 1 || done) return;
      const rowUrl  = String(row.getCell(COL.ProfileURL).value ?? '').trim().toLowerCase();
      const rowName = String(row.getCell(COL.Name).value ?? '').trim().toLowerCase();
      const status  = String(row.getCell(COL.Status).value ?? '').trim().toUpperCase();

      const matched = (targetUrl && rowUrl) ? (rowUrl === targetUrl) : (rowName === targetName);
      if (matched && (status === 'DONE' || status === 'NODATA')) {
        done = true;
      }
    });
    return done;
  } catch {
    return false;
  }
}
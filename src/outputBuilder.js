
// src/outputBuilder.js
import path             from 'path';
import cfg              from '../config.js';
import * as excelHelper from './excelHelper.js';
import * as fileUtils   from './fileUtils.js';

export function getOutputPath(countryName) {
  fileUtils.ensureDir(cfg.PROFILE_DIR);
  return path.join(cfg.PROFILE_DIR, `${countryName}.xlsx`);
}

export async function createOutputFile(countryName, categories) {
  const filePath = getOutputPath(countryName);
  await excelHelper.ensureMultiSheetWorkbook(filePath, categories);
  return filePath;
}

export async function appendMembersToSheet(countryName, categoryName, members) {
  const filePath = getOutputPath(countryName);
  console.log(`[Output] Writing ${members.length} members to sheet "${categoryName.substring(0, 31)}"`);
  await excelHelper.appendRowsToSheet(filePath, categoryName, members);
}

export async function writeContactToRow(countryName, categoryName, memberName, contacts, profileUrl = '') {
  const filePath = getOutputPath(countryName);

  const hasEmail   = contacts?.email   && contacts.email   !== 'Not Found';
  const hasEmail2  = contacts?.email2  && contacts.email2  !== '';
  const hasPhone   = contacts?.phone   && contacts.phone   !== 'Not Found';
  const hasPhone2  = contacts?.phone2  && contacts.phone2  !== '';
  const hasWebsite = contacts?.website && contacts.website !== 'Not Found';

  if (!hasEmail && !hasEmail2 && !hasPhone && !hasPhone2 && !hasWebsite) {
    console.log(`  [NoData] No contact info for "${memberName}" — row marked NoData`);
    await excelHelper.writeCellInSheet(filePath, categoryName, memberName, null, profileUrl);
    return false;
  }

  const cleaned = {
    email:   hasEmail   ? contacts.email   : '',
    email2:  hasEmail2  ? contacts.email2  : '',
    phone:   hasPhone   ? contacts.phone   : '',
    phone2:  hasPhone2  ? contacts.phone2  : '',
    website: hasWebsite ? contacts.website : '',
  };

  await excelHelper.writeCellInSheet(filePath, categoryName, memberName, cleaned, profileUrl);
  return true;
}

export async function isAlreadyDone(countryName, categoryName, memberName, profileUrl = '') {
  const filePath = getOutputPath(countryName);
  return excelHelper.isRowDoneInSheet(filePath, categoryName, memberName, profileUrl);
}
import fs from 'node:fs';
import path from 'node:path';
import { readSheet } from 'read-excel-file/node';
import writeXlsxFile from 'write-excel-file/node';
import { INPUT_FILE, OUTPUT_FILE } from './paths.js';

const OUTPUT_HEADERS = [
  '路线名称',
  '开始时间',
  '结束时间',
  '相册名称',
  '摄影师邀请码',
  '状态',
  '错误信息',
  '处理时间'
];

export async function readAlbumRows(inputFile = INPUT_FILE) {
  if (!fs.existsSync(inputFile)) {
    throw new Error(`找不到输入文件：${inputFile}`);
  }

  const matrix = await readSheet(inputFile, { sheet: '销转表' })
    .catch(async () => readSheet(inputFile, { sheet: 1 }));

  if (matrix.length < 3) {
    throw new Error('输入表至少需要 3 行：分组标题、字段名、数据');
  }

  const headers = matrix[1].map((value) => String(value).trim());
  const routeIndex = headers.indexOf('路线名称');
  const startIndex = headers.indexOf('开始时间');
  const endIndex = headers.indexOf('结束时间');

  if (routeIndex === -1 || startIndex === -1 || endIndex === -1) {
    throw new Error(`输入表字段必须包含：路线名称、开始时间、结束时间。当前字段：${headers.join(', ')}`);
  }

  return matrix.slice(2)
    .map((row, index) => {
      const routeName = String(row[routeIndex] ?? '').trim();
      const startDate = parseDate(row[startIndex], `第 ${index + 3} 行开始时间`);
      const endDate = parseDate(row[endIndex], `第 ${index + 3} 行结束时间`);
      return {
        sourceRow: index + 3,
        routeName,
        startDate,
        endDate,
        startText: formatDate(startDate),
        endText: formatDate(endDate),
        albumName: `${formatAlbumDate(startDate)}${routeName}`
      };
    })
    .filter((row) => row.routeName);
}

export async function readExistingResults(outputFile = OUTPUT_FILE) {
  if (!fs.existsSync(outputFile)) return [];
  const matrix = await readSheet(outputFile, { sheet: 1 });
  if (matrix.length < 2) return [];
  const headers = matrix[0].map((value) => String(value ?? '').trim());
  return matrix.slice(1).map((row) => {
    const object = {};
    headers.forEach((header, index) => {
      object[header] = row[index] ?? '';
    });
    return object;
  });
}

export async function writeResults(results, outputFile = OUTPUT_FILE) {
  fs.mkdirSync(path.dirname(outputFile), { recursive: true });
  const data = [
    OUTPUT_HEADERS.map((header) => ({ value: header, fontWeight: 'bold' })),
    ...results.map((row) => OUTPUT_HEADERS.map((header) => ({ value: row[header] ?? '' })))
  ];
  await writeXlsxFile(data, {
    filePath: outputFile,
    sheet: '邀请码',
    columns: OUTPUT_HEADERS.map(() => ({ width: 22 }))
  }).toFile(outputFile);
}

export function resultFromInput(row, status, inviteCode = '', errorMessage = '') {
  return {
    '路线名称': row.routeName,
    '开始时间': row.startText,
    '结束时间': row.endText,
    '相册名称': row.albumName,
    '摄影师邀请码': inviteCode,
    '状态': status,
    '错误信息': errorMessage,
    '处理时间': new Date().toLocaleString('zh-CN', { hour12: false })
  };
}

function parseDate(value, label) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return new Date(value.getFullYear(), value.getMonth(), value.getDate());
  }

  const text = String(value ?? '').trim();
  const match = text.match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/);
  if (match) {
    return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  }

  throw new Error(`${label} 不是可识别日期：${text || '(空)'}`);
}

function formatAlbumDate(date) {
  return `${String(date.getFullYear()).slice(2)}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
}

function formatDate(date) {
  return `${date.getFullYear()}/${pad(date.getMonth() + 1)}/${pad(date.getDate())}`;
}

function pad(value) {
  return String(value).padStart(2, '0');
}

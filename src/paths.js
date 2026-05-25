import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const INPUT_FILE = path.join(ROOT_DIR, 'input', '喔图相册创建表.xlsx');
export const OUTPUT_FILE = path.join(ROOT_DIR, 'output', '喔图相册邀请码.xlsx');
export const AUTH_FILE = path.join(ROOT_DIR, '.auth', 'alltuu-state.json');
export const LOG_DIR = path.join(ROOT_DIR, 'logs');


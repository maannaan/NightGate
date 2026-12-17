import * as fs from 'fs';
import * as path from 'path';

export interface AllowlistConfig {
  allowlist: string[];
}

export function loadAllowlist(configPath = 'config/allowlist.json'): string[] {
  try {
    const fullPath = path.resolve(configPath);
    if (!fs.existsSync(fullPath)) {
      return [];
    }
    const data = JSON.parse(fs.readFileSync(fullPath, 'utf8')) as AllowlistConfig;
    return data.allowlist || [];
  } catch (err) {
    console.error('Failed to load allowlist:', err);
    return [];
  }
}

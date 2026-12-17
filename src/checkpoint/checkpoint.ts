import * as fs from 'fs';
import * as path from 'path';

export interface StateRecord {
  completedIssueKeys: string[];
  failedIssueKeys: string[];
  skippedIssueKeys: string[];
  lastRunTimestamp: string;
}

export class CheckpointStore {
  private filePath: string;

  constructor(stateDir = 'runs') {
    if (!fs.existsSync(stateDir)) {
      fs.mkdirSync(stateDir, { recursive: true });
    }
    this.filePath = path.join(stateDir, 'state.json');
  }

  loadState(): StateRecord {
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = fs.readFileSync(this.filePath, 'utf8');
        return JSON.parse(raw) as StateRecord;
      }
    } catch (err) {
      console.error('Error loading checkpoint state, starting fresh:', err);
    }
    return {
      completedIssueKeys: [],
      failedIssueKeys: [],
      skippedIssueKeys: [],
      lastRunTimestamp: new Date().toISOString()
    };
  }

  saveState(state: StateRecord): void {
    const tempPath = `${this.filePath}.tmp`;
    const data = JSON.stringify(state, null, 2);
    fs.writeFileSync(tempPath, data, 'utf8');
    fs.renameSync(tempPath, this.filePath);
  }
}

export function logEvent(message: string, logDir = 'runs'): void {
  if (!fs.existsSync(logDir)) {
    fs.mkdirSync(logDir, { recursive: true });
  }
  const dateStr = new Date().toISOString().split('T')[0];
  const logFile = path.join(logDir, `nightgate-${dateStr}.log`);
  const timestamp = new Date().toISOString();
  const line = `[${timestamp}] ${message}\n`;
  fs.appendFileSync(logFile, line, 'utf8');
}

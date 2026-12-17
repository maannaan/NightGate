import { SonarClient, SonarIssue } from './sonarClient.js';
import { loadAllowlist } from './allowlist.js';

export interface TriageResult {
  safeIssues: SonarIssue[];
  skippedIssues: Array<{ issue: SonarIssue; reason: string }>;
}

export async function triageIssues(sonarClient: SonarClient, allowlistPath = 'config/allowlist.json'): Promise<TriageResult> {
  const allowedRules = loadAllowlist(allowlistPath);
  const issues = await sonarClient.fetchOpenIssues();

  const safeIssues: SonarIssue[] = [];
  const skippedIssues: Array<{ issue: SonarIssue; reason: string }> = [];

  for (const issue of issues) {
    if (allowedRules.includes(issue.rule)) {
      safeIssues.push(issue);
    } else {
      skippedIssues.push({
        issue,
        reason: `Rule key "${issue.rule}" is not present in allowlist (${allowlistPath}).`
      });
    }
  }

  return { safeIssues, skippedIssues };
}

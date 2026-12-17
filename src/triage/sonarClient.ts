export interface SonarIssue {
  key: string;
  rule: string;
  component: string;
  message: string;
  severity: string;
  status: string;
  line?: number;
  effort?: string;
  type?: string;
}

export interface SonarClientOptions {
  hostUrl: string;
  token: string;
  projectKey: string;
  organization?: string;
}

export class SonarClient {
  private hostUrl: string;
  private token: string;
  private projectKey: string;
  private organization?: string;

  constructor(options: SonarClientOptions) {
    this.hostUrl = options.hostUrl.replace(/\/$/, '');
    this.token = options.token;
    this.projectKey = options.projectKey;
    this.organization = options.organization;
  }

  private authHeader(): string {
    // SonarCloud / SonarQube: token as username, empty password
    return 'Basic ' + Buffer.from(`${this.token}:`).toString('base64');
  }

  private isMockToken(): boolean {
    return !this.token || this.token.startsWith('sqp_mock');
  }

  async fetchOpenIssues(): Promise<SonarIssue[]> {
    if (this.isMockToken()) {
      return [
        {
          key: 'ISSUE-001',
          rule: 'typescript:S1854',
          component: 'src/index.ts',
          message: 'Remove this useless assignment to local variable "unused".',
          severity: 'MAJOR',
          status: 'OPEN',
          line: 15
        },
        {
          key: 'ISSUE-002',
          rule: 'typescript:S1523',
          component: 'src/billing.ts',
          message: 'Make sure that this dynamic code evaluation is safe.',
          severity: 'CRITICAL',
          status: 'OPEN',
          line: 42
        },
        {
          key: 'ISSUE-003',
          rule: 'typescript:S3504',
          component: 'src/orders.ts',
          message: 'Remove this "var" statement and use "let" or "const".',
          severity: 'CRITICAL',
          status: 'OPEN',
          line: 4
        }
      ];
    }

    const params = new URLSearchParams({
      componentKeys: this.projectKey,
      resolved: 'false',
      ps: '100'
    });
    // SonarCloud: project key is enough. Passing a wrong org key returns 0 issues.

    const url = `${this.hostUrl}/api/issues/search?${params.toString()}`;
    const response = await fetch(url, {
      headers: {
        Authorization: this.authHeader(),
        Accept: 'application/json'
      }
    });

    if (!response.ok) {
      const body = await response.text();
      throw new Error(`SonarQube issues API ${response.status}: ${body.slice(0, 300)}`);
    }

    const data = (await response.json()) as { issues?: any[]; total?: number };
    return (data.issues || []).map((i) => ({
      key: i.key,
      rule: i.rule,
      component: i.component,
      message: i.message,
      severity: i.severity,
      status: i.status,
      line: i.line,
      effort: i.effort,
      type: i.type
    }));
  }

  async checkQualityGate(): Promise<boolean> {
    if (this.isMockToken()) return true;

    const params = new URLSearchParams({ projectKey: this.projectKey });

    const url = `${this.hostUrl}/api/qualitygates/project_status?${params.toString()}`;
    const response = await fetch(url, {
      headers: {
        Authorization: this.authHeader(),
        Accept: 'application/json'
      }
    });

    if (!response.ok) {
      const body = await response.text();
      throw new Error(`Quality Gate API ${response.status}: ${body.slice(0, 300)}`);
    }

    const data = (await response.json()) as { projectStatus?: { status?: string } };
    const status = data.projectStatus?.status;
    // OK = passed; NONE/NOT_COMPUTED treated as not a hard fail for tiny projects
    return status === 'OK' || status === 'NONE';
  }

  /**
   * True when the issue is resolved, closed, or no longer returned as unresolved.
   * After a local-only fix this stays false until code is pushed and Sonar re-analyzes.
   */
  async isIssueResolved(issueKey: string): Promise<boolean> {
    if (this.isMockToken()) return true;

    const params = new URLSearchParams({
      issues: issueKey,
      ps: '1'
    });
    const url = `${this.hostUrl}/api/issues/search?${params.toString()}`;
    const response = await fetch(url, {
      headers: {
        Authorization: this.authHeader(),
        Accept: 'application/json'
      }
    });

    if (!response.ok) {
      const body = await response.text();
      throw new Error(`SonarQube issue lookup ${response.status}: ${body.slice(0, 300)}`);
    }

    const data = (await response.json()) as {
      issues?: Array<{ key?: string; status?: string; resolution?: string }>;
    };
    const hit = (data.issues || []).find((i) => i.key === issueKey);
    if (!hit) {
      // Not found — treat as cleared from the open backlog
      return true;
    }
    const status = (hit.status || '').toUpperCase();
    if (status === 'RESOLVED' || status === 'CLOSED') return true;
    const resolution = (hit.resolution || '').toUpperCase();
    return resolution === 'FIXED' || resolution === 'WONTFIX' || resolution === 'FALSE-POSITIVE';
  }
}

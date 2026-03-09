import { config } from '../config.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface PRFileChange {
  filename: string;
  status: 'added' | 'removed' | 'modified' | 'renamed';
  additions: number;
  deletions: number;
  patch: string;
}

export interface ReportFile {
  path: string;
  content: string; // JSON string
  sha?: string;    // for updates
}

export interface GitHubUser {
  login: string;
  avatarUrl: string;
}

export interface ReportPR {
  number: number;
  title: string;
  state: 'open' | 'closed' | 'merged';
  headBranch: string;
  createdAt: string;
  updatedAt: string;
  companyId: string;
  period: string;
  reportType: string;
  labels: string[];
  body: string;
  author: GitHubUser;
  mergedBy: GitHubUser | null;
}

export interface PRCommit {
  sha: string;
  message: string;
  author: GitHubUser;
  date: string;
}

export interface PRReview {
  user: GitHubUser;
  state: string;
  submittedAt: string;
  body: string;
}

export interface ReportIndex {
  reports: ReportIndexEntry[];
}

export interface ReportIndexEntry {
  companyId: string;
  period: string;
  reportType: string;
  generatedAt: string;
  publishedAt: string;
  pdfUrl: string;        // pre-signed S3 URL (populated at query time)
  pdfKey: string;         // S3 object key
  jsonPath: string;       // path in git repo
  prNumber: number;
  metadata?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// GitHub API helpers
// ---------------------------------------------------------------------------

const API_BASE = 'https://api.github.com';

function headers(): Record<string, string> {
  return {
    Authorization: `Bearer ${config.github.token}`,
    Accept: 'application/vnd.github.v3+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
}

function repoUrl(path: string): string {
  return `${API_BASE}/repos/${config.github.owner}/${config.github.repo}${path}`;
}

async function githubFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...init,
    headers: { ...headers(), ...init?.headers },
  });
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`GitHub API ${response.status}: ${body}`);
  }
  return response.json() as Promise<T>;
}

// ---------------------------------------------------------------------------
// File operations
// ---------------------------------------------------------------------------

/** Get file content from the repo (from a specific branch or default). */
export async function getFileContent(
  path: string,
  ref?: string,
): Promise<{ content: string; sha: string } | null> {
  const url = repoUrl(`/contents/${path}${ref ? `?ref=${ref}` : ''}`);
  try {
    const data = await githubFetch<{ content: string; sha: string; encoding: string }>(url);
    const content = Buffer.from(data.content, 'base64').toString('utf-8');
    return { content, sha: data.sha };
  } catch (err) {
    if (err instanceof Error && err.message.includes('404')) return null;
    throw err;
  }
}

/** Create or update a file on a branch. */
export async function putFileContent(
  path: string,
  content: string,
  message: string,
  branch: string,
  sha?: string,
): Promise<void> {
  const url = repoUrl(`/contents/${path}`);
  const body: Record<string, unknown> = {
    message,
    content: Buffer.from(content).toString('base64'),
    branch,
  };
  if (sha) body.sha = sha;

  await githubFetch(url, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

// ---------------------------------------------------------------------------
// Branch operations
// ---------------------------------------------------------------------------

/** Create a new branch from the base branch. */
export async function createBranch(branchName: string): Promise<void> {
  // Get the SHA of the base branch
  const baseRef = await githubFetch<{ object: { sha: string } }>(
    repoUrl(`/git/ref/heads/${config.github.baseBranch}`),
  );

  await githubFetch(repoUrl('/git/refs'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ref: `refs/heads/${branchName}`,
      sha: baseRef.object.sha,
    }),
  });
}

/** Delete a branch. */
export async function deleteBranch(branchName: string): Promise<void> {
  await fetch(repoUrl(`/git/refs/heads/${branchName}`), {
    method: 'DELETE',
    headers: headers(),
  });
}

// ---------------------------------------------------------------------------
// Pull Request operations
// ---------------------------------------------------------------------------

/** Create a pull request for a report. */
export async function createReportPR(opts: {
  companyId: string;
  period: string;
  reportType: string;
  branch: string;
  body?: string;
}): Promise<ReportPR> {
  const title = `[Report] ${opts.companyId} — ${opts.reportType} — ${opts.period}`;
  const labels = ['report', `company:${opts.companyId}`, `type:${opts.reportType}`];

  const pr = await githubFetch<{
    number: number;
    title: string;
    state: string;
    head: { ref: string };
    created_at: string;
    updated_at: string;
    labels: Array<{ name: string }>;
    body: string;
    user: GHUserPayload;
  }>(repoUrl('/pulls'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title,
      head: opts.branch,
      base: config.github.baseBranch,
      body: opts.body ?? `Auto-generated report for **${opts.companyId}** (${opts.period}).\n\nReport type: \`${opts.reportType}\`\n\nReview the JSON data and LLM-generated sections, then merge to publish.`,
    }),
  });

  // Add labels (best-effort)
  try {
    await githubFetch(repoUrl(`/issues/${pr.number}/labels`), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ labels }),
    });
  } catch {
    // Labels may not exist yet, not critical
  }

  return parsePR(pr);
}

/** List report PRs, optionally filtered by company. Fetches all states. */
export async function listReportPRs(companyId?: string): Promise<ReportPR[]> {
  // Fetch open and closed/merged PRs in parallel
  const [openPRs, closedPRs] = await Promise.all([
    githubFetch<GHPullItem[]>(repoUrl('/pulls?state=open&per_page=100')),
    githubFetch<GHPullItem[]>(repoUrl('/pulls?state=closed&per_page=100')),
  ]);

  // Closed PRs need merged status resolved
  const allPRs = [
    ...openPRs,
    ...closedPRs.map((pr) => ({
      ...pr,
      // GitHub returns merged_at for merged PRs
      state: pr.merged_at ? 'merged' : pr.state,
    })),
  ];

  const reportPRs = allPRs
    .filter((pr) => pr.title.startsWith('[Report]'))
    .map(parsePR);

  if (companyId) {
    return reportPRs.filter((pr) => pr.companyId === companyId);
  }
  return reportPRs;
}

type GHUserPayload = { login: string; avatar_url: string } | null;

type GHPullItem = {
  number: number;
  title: string;
  state: string;
  merged_at?: string | null;
  head: { ref: string };
  created_at: string;
  updated_at: string;
  labels: Array<{ name: string }>;
  body: string;
  user: GHUserPayload;
  merged_by?: GHUserPayload;
};

/** Get a specific PR by number. */
export async function getReportPR(prNumber: number): Promise<ReportPR> {
  const pr = await githubFetch<{
    number: number;
    title: string;
    state: string;
    merged: boolean;
    head: { ref: string };
    created_at: string;
    updated_at: string;
    labels: Array<{ name: string }>;
    body: string;
    user: GHUserPayload;
    merged_by?: GHUserPayload;
  }>(repoUrl(`/pulls/${prNumber}`));

  return parsePR({ ...pr, state: pr.merged ? 'merged' : pr.state });
}

/** Get the report JSON content from a PR's branch. */
export async function getPRReportContent(prNumber: number): Promise<{
  report: Record<string, unknown>;
  path: string;
  sha: string;
} | null> {
  const pr = await getReportPR(prNumber);
  // Report files follow: reports/{companyId}/{period}/{reportType}.json
  const path = `reports/${pr.companyId}/${pr.period}/${pr.reportType}.json`;
  const file = await getFileContent(path, pr.headBranch);
  if (!file) return null;
  return {
    report: JSON.parse(file.content),
    path,
    sha: file.sha,
  };
}

/** Update report JSON on a PR's branch. */
export async function updatePRReport(
  prNumber: number,
  updatedContent: string,
  commitMessage: string,
): Promise<void> {
  const pr = await getReportPR(prNumber);
  const path = `reports/${pr.companyId}/${pr.period}/${pr.reportType}.json`;
  const existing = await getFileContent(path, pr.headBranch);

  await putFileContent(
    path,
    updatedContent,
    commitMessage,
    pr.headBranch,
    existing?.sha,
  );
}

/** Merge a report PR (publish the report). */
export async function mergeReportPR(prNumber: number): Promise<void> {
  await githubFetch(repoUrl(`/pulls/${prNumber}/merge`), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      merge_method: 'squash',
      commit_title: `Publish report from PR #${prNumber}`,
    }),
  });
}

/** Close a report PR without merging. */
export async function closeReportPR(prNumber: number): Promise<void> {
  await githubFetch(repoUrl(`/pulls/${prNumber}`), {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ state: 'closed' }),
  });
}

// ---------------------------------------------------------------------------
// Report index (tracks published reports on main branch)
// ---------------------------------------------------------------------------

/** Read the report index from the main branch. */
export async function getReportIndex(): Promise<ReportIndex> {
  const file = await getFileContent('reports/index.json');
  if (!file) return { reports: [] };
  return JSON.parse(file.content) as ReportIndex;
}

/** Get published reports for a specific company. */
export async function getPublishedReports(companyId: string): Promise<ReportIndexEntry[]> {
  const index = await getReportIndex();
  return index.reports.filter((r) => r.companyId === companyId);
}

/** Get the list of changed files in a PR. */
export async function getPRFiles(prNumber: number): Promise<PRFileChange[]> {
  const url = repoUrl(`/pulls/${prNumber}/files`);
  const files = await githubFetch<Array<{
    filename: string;
    status: string;
    additions: number;
    deletions: number;
    patch?: string;
  }>>(url);

  return files.map((f) => ({
    filename: f.filename,
    status: f.status as PRFileChange['status'],
    additions: f.additions,
    deletions: f.deletions,
    patch: f.patch ?? '',
  }));
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function parseUser(user: GHUserPayload): GitHubUser {
  return {
    login: user?.login ?? 'unknown',
    avatarUrl: user?.avatar_url ?? '',
  };
}

function parsePR(pr: {
  number: number;
  title: string;
  state: string;
  head?: { ref: string };
  created_at: string;
  updated_at: string;
  labels: Array<{ name: string }>;
  body: string;
  user?: GHUserPayload;
  merged_by?: GHUserPayload;
}): ReportPR {
  // Parse title: [Report] CompanyId — report-type — 2026-02
  // Supports both em dash (—) and spaced hyphen ( - ) separators
  const titleMatch = pr.title.match(/\[Report\]\s*(.+?)\s+[-—]\s+(.+?)\s+[-—]\s+(.+)/);
  return {
    number: pr.number,
    title: pr.title,
    state: pr.state as ReportPR['state'],
    headBranch: pr.head?.ref ?? '',
    createdAt: pr.created_at,
    updatedAt: pr.updated_at,
    companyId: titleMatch?.[1]?.toLowerCase() ?? '',
    reportType: titleMatch?.[2] ?? '',
    period: titleMatch?.[3]?.trim() ?? '',
    labels: pr.labels.map((l) => l.name),
    body: pr.body ?? '',
    author: parseUser(pr.user ?? null),
    mergedBy: pr.merged_by ? parseUser(pr.merged_by) : null,
  };
}

/** Get commits for a PR. */
export async function getPRCommits(prNumber: number): Promise<PRCommit[]> {
  const commits = await githubFetch<Array<{
    sha: string;
    commit: { message: string; author: { date: string } };
    author: GHUserPayload;
  }>>(repoUrl(`/pulls/${prNumber}/commits?per_page=100`));

  return commits.map((c) => ({
    sha: c.sha,
    message: c.commit.message,
    author: parseUser(c.author),
    date: c.commit.author.date,
  }));
}

/** Get reviews for a PR. */
export async function getPRReviews(prNumber: number): Promise<PRReview[]> {
  const reviews = await githubFetch<Array<{
    user: GHUserPayload;
    state: string;
    submitted_at: string;
    body: string;
  }>>(repoUrl(`/pulls/${prNumber}/reviews`));

  return reviews.map((r) => ({
    user: parseUser(r.user),
    state: r.state,
    submittedAt: r.submitted_at,
    body: r.body ?? '',
  }));
}

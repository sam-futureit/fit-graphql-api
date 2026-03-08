import { GraphQLError } from 'graphql';
import { builder } from '../builder.js';
import { Scopes } from '../auth/token.js';
import { requireTenantAccess } from '../context.js';
import {
  listReportPRs,
  getReportPR,
  getPRReportContent,
  updatePRReport,
  mergeReportPR,
  closeReportPR,
  getPublishedReports,
  getPRFiles,
  getPRCommits,
  getPRReviews,
  type ReportPR as ReportPRShape,
  type ReportIndexEntry as ReportIndexEntryShape,
  type PRFileChange as PRFileChangeShape,
  type GitHubUser as GitHubUserShape,
  type PRCommit as PRCommitShape,
  type PRReview as PRReviewShape,
} from '../services/github.js';
import {
  regenerateSection,
  type LlmUsage as LlmUsageShape,
} from '../services/openrouter.js';
import { getPresignedUrl } from '../services/storage.js';
import { validateReport, validateLlmResponse } from '../services/report-schema.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

// Published report (visible to clients)
const PublishedReport = builder.objectRef<ReportIndexEntryShape>('PublishedReport');

PublishedReport.implement({
  fields: (t) => ({
    companyId: t.exposeString('companyId'),
    period: t.exposeString('period'),
    reportType: t.exposeString('reportType'),
    generatedAt: t.exposeString('generatedAt'),
    publishedAt: t.exposeString('publishedAt'),
    pdfUrl: t.string({
      resolve: async (parent) => {
        if (!parent.pdfKey) return '';
        return getPresignedUrl(parent.pdfKey);
      },
    }),
  }),
});

// GitHub user (author, reviewer, merger)
const GitHubUser = builder.objectRef<GitHubUserShape>('GitHubUser');

GitHubUser.implement({
  fields: (t) => ({
    login: t.exposeString('login'),
    avatarUrl: t.exposeString('avatarUrl'),
  }),
});

// PR commit
const PRCommit = builder.objectRef<PRCommitShape>('PRCommit');

PRCommit.implement({
  fields: (t) => ({
    sha: t.exposeString('sha'),
    message: t.exposeString('message'),
    author: t.field({ type: GitHubUser, resolve: (p) => p.author }),
    date: t.exposeString('date'),
  }),
});

// PR review
const PRReview = builder.objectRef<PRReviewShape>('PRReview');

PRReview.implement({
  fields: (t) => ({
    user: t.field({ type: GitHubUser, resolve: (p) => p.user }),
    state: t.exposeString('state'),
    submittedAt: t.exposeString('submittedAt'),
    body: t.exposeString('body'),
  }),
});

// Draft report PR (visible to admins)
const ReportDraft = builder.objectRef<ReportPRShape>('ReportDraft');

ReportDraft.implement({
  fields: (t) => ({
    prNumber: t.exposeInt('number'),
    title: t.exposeString('title'),
    state: t.exposeString('state'),
    companyId: t.exposeString('companyId'),
    period: t.exposeString('period'),
    reportType: t.exposeString('reportType'),
    createdAt: t.exposeString('createdAt'),
    updatedAt: t.exposeString('updatedAt'),
    labels: t.exposeStringList('labels'),
    body: t.exposeString('body'),
    author: t.field({ type: GitHubUser, resolve: (p) => p.author }),
    mergedBy: t.field({ type: GitHubUser, nullable: true, resolve: (p) => p.mergedBy }),
  }),
});

// Report content (the full JSON from a PR branch)
interface ReportContentShape {
  prNumber: number;
  path: string;
  sha: string;
  reportJson: string; // full JSON as string for client-side parsing
}

const ReportContent = builder.objectRef<ReportContentShape>('ReportContent');

ReportContent.implement({
  fields: (t) => ({
    prNumber: t.exposeInt('prNumber'),
    path: t.exposeString('path'),
    sha: t.exposeString('sha'),
    reportJson: t.exposeString('reportJson'),
  }),
});

// LLM usage info
const LlmUsage = builder.objectRef<LlmUsageShape>('LlmUsage');

LlmUsage.implement({
  fields: (t) => ({
    promptTokens: t.exposeInt('promptTokens'),
    completionTokens: t.exposeInt('completionTokens'),
    totalTokens: t.exposeInt('totalTokens'),
    model: t.exposeString('model'),
  }),
});

// Result of regenerating a section
interface RegenerateSectionResultShape {
  updatedJson: string;
  sectionPath: string;
  usage: LlmUsageShape;
}

const RegenerateSectionResult = builder.objectRef<RegenerateSectionResultShape>('RegenerateSectionResult');

RegenerateSectionResult.implement({
  fields: (t) => ({
    updatedJson: t.exposeString('updatedJson'),
    sectionPath: t.exposeString('sectionPath'),
    usage: t.field({ type: LlmUsage, resolve: (p) => p.usage }),
  }),
});

// Simple success result
interface SuccessResultShape {
  success: boolean;
  message: string;
}

const SuccessResult = builder.objectRef<SuccessResultShape>('SuccessResult');

SuccessResult.implement({
  fields: (t) => ({
    success: t.exposeBoolean('success'),
    message: t.exposeString('message'),
  }),
});

// PR file changes (diff view)
const PRFileChange = builder.objectRef<PRFileChangeShape>('PRFileChange');

PRFileChange.implement({
  fields: (t) => ({
    filename: t.exposeString('filename'),
    status: t.exposeString('status'),
    additions: t.exposeInt('additions'),
    deletions: t.exposeInt('deletions'),
    patch: t.exposeString('patch'),
  }),
});

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

builder.queryFields((t) => ({
  // Client-facing: list published reports for their company
  publishedReports: t.field({
    type: [PublishedReport],
    authScopes: { hasScope: Scopes.REPORTS_READ },
    args: {
      connectWiseCompanyId: t.arg.string({ required: true }),
    },
    resolve: async (_root, args, context) => {
      requireTenantAccess(context, args.connectWiseCompanyId);
      return getPublishedReports(args.connectWiseCompanyId);
    },
  }),

  // Admin-facing: list all draft report PRs
  reportDrafts: t.field({
    type: [ReportDraft],
    authScopes: { hasScope: Scopes.REPORTS_WRITE },
    args: {
      companyId: t.arg.string({ required: false }),
    },
    resolve: async (_root, args) => {
      return listReportPRs(args.companyId ?? undefined);
    },
  }),

  // Admin-facing: get a specific draft PR
  reportDraft: t.field({
    type: ReportDraft,
    authScopes: { hasScope: Scopes.REPORTS_WRITE },
    args: {
      prNumber: t.arg.int({ required: true }),
    },
    resolve: async (_root, args) => {
      return getReportPR(args.prNumber);
    },
  }),

  // Admin-facing: get the full report JSON from a PR
  reportDraftContent: t.field({
    type: ReportContent,
    nullable: true,
    authScopes: { hasScope: Scopes.REPORTS_WRITE },
    args: {
      prNumber: t.arg.int({ required: true }),
    },
    resolve: async (_root, args) => {
      const result = await getPRReportContent(args.prNumber);
      if (!result) return null;
      return {
        prNumber: args.prNumber,
        path: result.path,
        sha: result.sha,
        reportJson: JSON.stringify(result.report),
      };
    },
  }),
  // Admin-facing: get the file diff for a PR
  reportDraftChanges: t.field({
    type: [PRFileChange],
    authScopes: { hasScope: Scopes.REPORTS_WRITE },
    args: {
      prNumber: t.arg.int({ required: true }),
    },
    resolve: async (_root, args) => {
      return getPRFiles(args.prNumber);
    },
  }),

  // Admin-facing: get commits for a PR
  reportDraftCommits: t.field({
    type: [PRCommit],
    authScopes: { hasScope: Scopes.REPORTS_WRITE },
    args: {
      prNumber: t.arg.int({ required: true }),
    },
    resolve: async (_root, args) => {
      return getPRCommits(args.prNumber);
    },
  }),

  // Admin-facing: get reviews for a PR
  reportDraftReviews: t.field({
    type: [PRReview],
    authScopes: { hasScope: Scopes.REPORTS_WRITE },
    args: {
      prNumber: t.arg.int({ required: true }),
    },
    resolve: async (_root, args) => {
      return getPRReviews(args.prNumber);
    },
  }),
}));

// ---------------------------------------------------------------------------
// Mutations
// ---------------------------------------------------------------------------

builder.mutationFields((t) => ({
  // Admin: update the report JSON on a PR branch (manual edits)
  updateReportDraft: t.field({
    type: SuccessResult,
    authScopes: { hasScope: Scopes.REPORTS_WRITE },
    args: {
      prNumber: t.arg.int({ required: true }),
      reportJson: t.arg.string({ required: true }),
      commitMessage: t.arg.string({ required: false }),
    },
    resolve: async (_root, args) => {
      // Validate it's parseable JSON
      let parsed: unknown;
      try {
        parsed = JSON.parse(args.reportJson);
      } catch {
        throw new GraphQLError('Invalid JSON content');
      }

      // Validate against report schema
      const validation = validateReport(parsed);
      if (!validation.valid) {
        throw new GraphQLError(
          `Report validation failed: ${validation.errors.join('; ')}`,
        );
      }

      const message = args.commitMessage ?? 'Update report (admin edit)';
      await updatePRReport(args.prNumber, args.reportJson, message);
      return { success: true, message: `PR #${args.prNumber} updated` };
    },
  }),

  // Admin: regenerate an LLM section within a draft report
  regenerateReportSection: t.field({
    type: RegenerateSectionResult,
    authScopes: { hasScope: Scopes.REPORTS_WRITE },
    args: {
      prNumber: t.arg.int({ required: true }),
      sectionPath: t.arg.string({ required: true }),
      customPrompt: t.arg.string({ required: false }),
      model: t.arg.string({ required: false }),
    },
    resolve: async (_root, args) => {
      // Get current report content
      const prContent = await getPRReportContent(args.prNumber);
      if (!prContent) {
        throw new GraphQLError(`No report content found for PR #${args.prNumber}`);
      }

      // Regenerate the section via OpenRouter
      const { section, usage } = await regenerateSection(
        prContent.report,
        args.sectionPath,
        args.customPrompt ?? undefined,
        args.model ?? undefined,
      );

      // Validate the LLM response against schema
      const llmValidation = validateLlmResponse(section);
      if (!llmValidation.valid) {
        throw new GraphQLError(
          `LLM response validation failed: ${llmValidation.errors.join('; ')}`,
        );
      }

      // Apply the updated section to the report
      const report = prContent.report as Record<string, Record<string, unknown>>;
      const pathParts = args.sectionPath.split('.');
      let target: Record<string, unknown> = report;
      for (let i = 0; i < pathParts.length - 1; i++) {
        target = target[pathParts[i]] as Record<string, unknown>;
        if (!target) throw new GraphQLError(`Invalid section path: ${args.sectionPath}`);
      }
      target[pathParts[pathParts.length - 1]] = section;

      // Validate full report before pushing
      const reportValidation = validateReport(report);
      if (!reportValidation.valid) {
        throw new GraphQLError(
          `Report validation failed after update: ${reportValidation.errors.join('; ')}`,
        );
      }

      // Push updated report to PR
      const updatedJson = JSON.stringify(report, null, 2);
      await updatePRReport(
        args.prNumber,
        updatedJson,
        `Regenerate ${args.sectionPath} via LLM`,
      );

      return {
        updatedJson,
        sectionPath: args.sectionPath,
        usage,
      };
    },
  }),

  // Admin: publish a report (merge the PR)
  publishReport: t.field({
    type: SuccessResult,
    authScopes: { hasScope: Scopes.REPORTS_PUBLISH },
    args: {
      prNumber: t.arg.int({ required: true }),
    },
    resolve: async (_root, args) => {
      // Validate report before publishing
      const prContent = await getPRReportContent(args.prNumber);
      if (!prContent) {
        throw new GraphQLError(`No report content found for PR #${args.prNumber}`);
      }
      const validation = validateReport(prContent.report);
      if (!validation.valid) {
        throw new GraphQLError(
          `Report validation failed — cannot publish: ${validation.errors.join('; ')}`,
        );
      }

      await mergeReportPR(args.prNumber);
      return { success: true, message: `Report PR #${args.prNumber} published` };
    },
  }),

  // Admin: close/reject a report PR
  rejectReport: t.field({
    type: SuccessResult,
    authScopes: { hasScope: Scopes.REPORTS_WRITE },
    args: {
      prNumber: t.arg.int({ required: true }),
    },
    resolve: async (_root, args) => {
      await closeReportPR(args.prNumber);
      return { success: true, message: `Report PR #${args.prNumber} closed` };
    },
  }),
}));

import { GraphQLError } from 'graphql';
import { builder } from '../builder.js';
import { Scopes } from '../auth/token.js';
import { getFileContent, putFileContent } from '../services/github.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface TemplateGlobalConfig {
  defaultModel: string;
  maxTokens: number;
  temperature: number;
  systemPrompt: string;
  reportTypes: string[];
}

interface TemplateSectionConfig {
  label: string;
  dataSections: string[];
  model: string | null;
}

interface ReportTypeConfig {
  reportType: string;
  label: string;
  typstTemplate: string;
  typstContent: string;
  sections: TemplateSectionShape[];
}

interface TemplateSectionShape {
  key: string;
  label: string;
  dataSections: string[];
  model: string;
  promptContent: string;
}

// ---------------------------------------------------------------------------
// GraphQL object types
// ---------------------------------------------------------------------------

const TemplateGlobalConfigType = builder.objectRef<TemplateGlobalConfig>('TemplateGlobalConfig');

TemplateGlobalConfigType.implement({
  fields: (t) => ({
    defaultModel: t.exposeString('defaultModel'),
    maxTokens: t.exposeInt('maxTokens'),
    temperature: t.exposeFloat('temperature'),
    systemPrompt: t.exposeString('systemPrompt'),
    reportTypes: t.exposeStringList('reportTypes'),
  }),
});

const TemplateSectionType = builder.objectRef<TemplateSectionShape>('TemplateSection');

TemplateSectionType.implement({
  fields: (t) => ({
    key: t.exposeString('key'),
    label: t.exposeString('label'),
    dataSections: t.exposeStringList('dataSections'),
    model: t.exposeString('model'),
    promptContent: t.exposeString('promptContent'),
  }),
});

const ReportTypeConfigType = builder.objectRef<ReportTypeConfig>('ReportTypeConfig');

ReportTypeConfigType.implement({
  fields: (t) => ({
    reportType: t.exposeString('reportType'),
    label: t.exposeString('label'),
    typstTemplate: t.exposeString('typstTemplate'),
    typstContent: t.exposeString('typstContent'),
    sections: t.field({
      type: [TemplateSectionType],
      resolve: (parent) => parent.sections,
    }),
  }),
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const TEMPLATES_BASE = 'templates';

async function readTemplateFile(path: string): Promise<string | null> {
  const file = await getFileContent(`${TEMPLATES_BASE}/${path}`);
  return file?.content ?? null;
}

async function readTemplateJson<T>(path: string): Promise<T | null> {
  const content = await readTemplateFile(path);
  if (!content) return null;
  return JSON.parse(content) as T;
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

builder.queryFields((t) => ({
  templateGlobalConfig: t.field({
    type: TemplateGlobalConfigType,
    authScopes: { hasScope: Scopes.ADMIN },
    resolve: async () => {
      const config = await readTemplateJson<TemplateGlobalConfig>('config.json');
      if (!config) throw new GraphQLError('Global template config not found');
      return config;
    },
  }),

  reportTypeConfigs: t.field({
    type: [ReportTypeConfigType],
    authScopes: { hasScope: Scopes.ADMIN },
    resolve: async () => {
      const globalConfig = await readTemplateJson<TemplateGlobalConfig>('config.json');
      if (!globalConfig) throw new GraphQLError('Global template config not found');

      const results: ReportTypeConfig[] = [];

      for (const reportType of globalConfig.reportTypes) {
        const typeConfig = await readTemplateJson<{
          label: string;
          typstTemplate?: string;
          sections: Record<string, TemplateSectionConfig>;
        }>(`${reportType}/config.json`);
        if (!typeConfig) continue;

        const typstFilename = typeConfig.typstTemplate ?? 'report.typ';
        const typstContent = await readTemplateFile(`${reportType}/${typstFilename}`) ?? '';

        const sections: TemplateSectionShape[] = [];
        for (const [key, section] of Object.entries(typeConfig.sections)) {
          const promptContent = await readTemplateFile(`${reportType}/${key}.md`) ?? '';
          sections.push({
            key,
            label: section.label,
            dataSections: section.dataSections,
            model: section.model ?? globalConfig.defaultModel,
            promptContent,
          });
        }

        results.push({
          reportType,
          label: typeConfig.label,
          typstTemplate: typstFilename,
          typstContent,
          sections,
        });
      }

      return results;
    },
  }),
}));

// ---------------------------------------------------------------------------
// Mutations
// ---------------------------------------------------------------------------

interface SuccessResultShape {
  success: boolean;
  message: string;
}

// Re-use the SuccessResult type from reports schema if possible.
// Since Pothos doesn't allow duplicate ref names, we define a local one.
const TemplateSuccessResult = builder.objectRef<SuccessResultShape>('TemplateSuccessResult');

TemplateSuccessResult.implement({
  fields: (t) => ({
    success: t.exposeBoolean('success'),
    message: t.exposeString('message'),
  }),
});

builder.mutationFields((t) => ({
  updateTemplateGlobalConfig: t.field({
    type: TemplateSuccessResult,
    authScopes: { hasScope: Scopes.ADMIN },
    args: {
      configJson: t.arg.string({ required: true }),
    },
    resolve: async (_root, args) => {
      let parsed: TemplateGlobalConfig;
      try {
        parsed = JSON.parse(args.configJson);
      } catch {
        throw new GraphQLError('Invalid JSON');
      }

      if (!parsed.defaultModel || !parsed.systemPrompt) {
        throw new GraphQLError('defaultModel and systemPrompt are required');
      }

      const existing = await getFileContent(`${TEMPLATES_BASE}/config.json`);
      const formatted = JSON.stringify(parsed, null, 2) + '\n';
      await putFileContent(
        `${TEMPLATES_BASE}/config.json`,
        formatted,
        'Update global template config',
        'main',
        existing?.sha,
      );

      return { success: true, message: 'Global config updated' };
    },
  }),

  updateTemplateSectionPrompt: t.field({
    type: TemplateSuccessResult,
    authScopes: { hasScope: Scopes.ADMIN },
    args: {
      reportType: t.arg.string({ required: true }),
      sectionKey: t.arg.string({ required: true }),
      promptContent: t.arg.string({ required: true }),
    },
    resolve: async (_root, args) => {
      const path = `${TEMPLATES_BASE}/${args.reportType}/${args.sectionKey}.md`;
      const existing = await getFileContent(path);
      if (!existing) {
        throw new GraphQLError(`Template not found: ${args.reportType}/${args.sectionKey}.md`);
      }

      await putFileContent(
        path,
        args.promptContent,
        `Update ${args.reportType}/${args.sectionKey} prompt template`,
        'main',
        existing.sha,
      );

      return { success: true, message: `Template ${args.sectionKey} updated` };
    },
  }),

  updateTypstTemplate: t.field({
    type: TemplateSuccessResult,
    authScopes: { hasScope: Scopes.ADMIN },
    args: {
      reportType: t.arg.string({ required: true }),
      typstContent: t.arg.string({ required: true }),
    },
    resolve: async (_root, args) => {
      // Read report type config to get the typst filename
      const typeConfig = await readTemplateJson<{ typstTemplate?: string }>(
        `${args.reportType}/config.json`,
      );
      if (!typeConfig) {
        throw new GraphQLError(`Report type config not found: ${args.reportType}`);
      }

      const typstFilename = typeConfig.typstTemplate ?? 'report.typ';
      const path = `${TEMPLATES_BASE}/${args.reportType}/${typstFilename}`;
      const existing = await getFileContent(path);

      await putFileContent(
        path,
        args.typstContent,
        `Update ${args.reportType} Typst template`,
        'main',
        existing?.sha,
      );

      return { success: true, message: `Typst template for ${args.reportType} updated` };
    },
  }),

  updateReportTypeConfig: t.field({
    type: TemplateSuccessResult,
    authScopes: { hasScope: Scopes.ADMIN },
    args: {
      reportType: t.arg.string({ required: true }),
      configJson: t.arg.string({ required: true }),
    },
    resolve: async (_root, args) => {
      try {
        JSON.parse(args.configJson);
      } catch {
        throw new GraphQLError('Invalid JSON');
      }

      const path = `${TEMPLATES_BASE}/${args.reportType}/config.json`;
      const existing = await getFileContent(path);
      if (!existing) {
        throw new GraphQLError(`Report type config not found: ${args.reportType}`);
      }

      const formatted = JSON.stringify(JSON.parse(args.configJson), null, 2) + '\n';
      await putFileContent(
        path,
        formatted,
        `Update ${args.reportType} config`,
        'main',
        existing.sha,
      );

      return { success: true, message: `${args.reportType} config updated` };
    },
  }),
}));

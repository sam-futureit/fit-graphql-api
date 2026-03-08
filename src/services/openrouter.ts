import { config } from '../config.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface LlmSection {
  items: string[];
  reasoning: string;
}

export interface SectionNarrative {
  narrative: string;
  keyInsight: string;
}

export interface LlmCompletionOptions {
  /** System prompt providing context and instructions. */
  systemPrompt: string;
  /** User prompt with the data/metrics to analyse. */
  userPrompt: string;
  /** If true, request JSON mode output. Default: true. */
  jsonMode?: boolean;
  /** Override model for this request. */
  model?: string;
  /** Override max tokens. */
  maxTokens?: number;
  /** Override temperature. */
  temperature?: number;
}

export interface LlmUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  model: string;
}

// ---------------------------------------------------------------------------
// OpenRouter client
// ---------------------------------------------------------------------------

const API_URL = 'https://openrouter.ai/api/v1/chat/completions';

/**
 * Call OpenRouter for a chat completion. Returns the parsed response.
 */
export async function complete(opts: LlmCompletionOptions): Promise<{
  content: string;
  usage: LlmUsage;
}> {
  const model = opts.model ?? config.openRouter.model;

  const body = {
    model,
    messages: [
      { role: 'system' as const, content: opts.systemPrompt },
      { role: 'user' as const, content: opts.userPrompt },
    ],
    max_tokens: opts.maxTokens ?? config.openRouter.maxTokens,
    temperature: opts.temperature ?? config.openRouter.temperature,
    ...(opts.jsonMode !== false && {
      response_format: { type: 'json_object' },
    }),
  };

  const response = await fetch(API_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.openRouter.apiKey}`,
      'Content-Type': 'application/json',
      'HTTP-Referer': 'https://portal.futureit.co.nz',
      'X-Title': 'FIT Report Generator',
    },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`OpenRouter ${response.status}: ${errorText}`);
  }

  const data = await response.json() as {
    choices: Array<{ message: { content: string } }>;
    usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
    model: string;
  };

  const content = data.choices[0]?.message?.content ?? '';

  return {
    content,
    usage: {
      promptTokens: data.usage.prompt_tokens,
      completionTokens: data.usage.completion_tokens,
      totalTokens: data.usage.total_tokens,
      model: data.model,
    },
  };
}

/**
 * Call OpenRouter and parse the JSON response into a typed object.
 */
export async function completeJson<T>(opts: LlmCompletionOptions): Promise<{
  data: T;
  usage: LlmUsage;
}> {
  const result = await complete({ ...opts, jsonMode: true });
  const data = JSON.parse(result.content) as T;
  return { data, usage: result.usage };
}

// ---------------------------------------------------------------------------
// Report-specific prompts
// ---------------------------------------------------------------------------

const REPORT_SYSTEM_PROMPT = `You are an expert IT services analyst writing report sections for business stakeholders.

Rules:
- Write in plain business language, NO technical jargon
- Never reference ticket numbers, API names, or internal tool names
- Frame everything in terms of business value: uptime, productivity, security, compliance
- Frame risks constructively ("proactively identified", "monitoring detected")
- Frame recommendations as partnership improvements, not fixes
- Be warm, professional, and concise
- Each item should be 1-2 sentences maximum`;

/**
 * Generate an LLM analysis section for a report.
 * The prompt should describe the section type and include relevant metrics.
 */
export async function generateReportSection(
  sectionType: string,
  metricsContext: string,
  additionalInstructions?: string,
): Promise<{ section: LlmSection; usage: LlmUsage }> {
  const userPrompt = `Generate a "${sectionType}" section for this IT service report.

Metrics and data:
${metricsContext}

${additionalInstructions ?? ''}

Respond with JSON:
{
  "items": ["item 1", "item 2", "item 3"],
  "reasoning": "brief internal explanation of your analysis"
}

Produce 3-5 items. Each item should be 1-2 sentences.`;

  const { data, usage } = await completeJson<LlmSection>({
    systemPrompt: REPORT_SYSTEM_PROMPT,
    userPrompt,
  });

  return { section: data, usage };
}

/**
 * Generate a narrative for a specific report section.
 */
export async function generateNarrative(
  sectionName: string,
  metricsContext: string,
): Promise<{ narrative: SectionNarrative; usage: LlmUsage }> {
  const userPrompt = `Write a narrative for the "${sectionName}" section of this IT service report.

Metrics and data:
${metricsContext}

Respond with JSON:
{
  "narrative": "2-3 sentence interpretation of the data for a business audience",
  "keyInsight": "One sentence key takeaway"
}`;

  const { data, usage } = await completeJson<SectionNarrative>({
    systemPrompt: REPORT_SYSTEM_PROMPT,
    userPrompt,
  });

  return { narrative: data, usage };
}

/**
 * Regenerate a single LLM section within an existing report.
 * Uses the report's llmConfig for prompt/model if available.
 * Returns the updated section content.
 */
export async function regenerateSection(
  report: Record<string, unknown>,
  sectionPath: string,
  customPrompt?: string,
  model?: string,
): Promise<{ section: LlmSection | SectionNarrative; usage: LlmUsage }> {
  const sections = report.sections as Record<string, unknown>;
  const sectionKey = sectionPath.split('.').pop()!;
  const llmConfig = (report.llmConfig ?? {}) as Record<string, {
    prompt?: string;
    model?: string;
    dataSections?: string[];
  }>;
  const sectionConfig = llmConfig[sectionKey];

  // Build data context from llmConfig.dataSections or fall back to full sections
  let dataContext: string;
  if (sectionConfig?.dataSections?.length) {
    dataContext = sectionConfig.dataSections
      .map((key) => sections[key] ? `${key}: ${JSON.stringify(sections[key], null, 2)}` : '')
      .filter(Boolean)
      .join('\n\n');
  } else {
    dataContext = JSON.stringify(sections, null, 2);
  }

  // Prompt priority: customPrompt > llmConfig.prompt > generic fallback
  let userPrompt: string;
  if (customPrompt) {
    userPrompt = `${customPrompt}\n\nData:\n${dataContext}\n\nRespond with JSON matching the section structure.`;
  } else if (sectionConfig?.prompt) {
    userPrompt = `${sectionConfig.prompt}\n\nData:\n${dataContext}`;
  } else {
    userPrompt = `Regenerate the "${sectionPath}" section based on the report data below.\n\nFull report data:\n${dataContext}\n\nRespond with JSON matching the original section structure.`;
  }

  // Model priority: explicit param > llmConfig.model > server default
  const useModel = model || sectionConfig?.model || undefined;

  const result = await complete({
    systemPrompt: REPORT_SYSTEM_PROMPT,
    userPrompt,
    model: useModel,
  });

  const data = JSON.parse(result.content);
  return { section: data, usage: result.usage };
}

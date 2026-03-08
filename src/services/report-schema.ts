import { z } from 'zod';

// ---------------------------------------------------------------------------
// LLM section schemas (what the LLM must return)
// ---------------------------------------------------------------------------

export const llmSectionSchema = z.object({
  items: z.array(z.string()).min(1, 'Must have at least 1 item'),
  reasoning: z.string(),
});

export const narrativeSectionSchema = z.object({
  narrative: z.string().min(1),
  keyInsight: z.string().min(1),
});

// An LLM response is one or the other
export const llmResponseSchema = z.union([llmSectionSchema, narrativeSectionSchema]);

// ---------------------------------------------------------------------------
// LLM config schema (per-section prompt/model configuration)
// ---------------------------------------------------------------------------

const llmConfigEntrySchema = z.object({
  prompt: z.string().optional(),
  model: z.string().optional(),
  dataSections: z.array(z.string()).optional(),
});

const llmConfigSchema = z.record(z.string(), llmConfigEntrySchema);

// ---------------------------------------------------------------------------
// Report section schemas (per report type)
// ---------------------------------------------------------------------------

const executiveSummarySections = z.object({
  serviceHealth: z.object({
    totalTickets: z.number(),
    openTickets: z.number(),
    closedTickets: z.number(),
    byPriority: z.record(z.string(), z.number()),
    byBoard: z.record(z.string(), z.number()),
    totalHoursWorked: z.number(),
  }),
  securityPosture: z.object({
    totalAssets: z.number(),
    compliantDevices: z.number(),
    nonCompliantDevices: z.number(),
    warningCount: z.number(),
  }),
  topWins: llmSectionSchema.or(z.object({ items: z.array(z.string()), reasoning: z.string() })).optional(),
  topRisks: llmSectionSchema.or(z.object({ items: z.array(z.string()), reasoning: z.string() })).optional(),
  recommendedActions: llmSectionSchema.or(z.object({ items: z.array(z.string()), reasoning: z.string() })).optional(),
  sectionNarratives: z.record(z.string(), z.unknown()).optional(),
});

const serviceFulfillmentSections = z.object({
  requestsCompleted: z.object({
    total: z.number(),
    completed: z.number(),
    open: z.number(),
    totalHours: z.number(),
    byType: z.record(z.string(), z.number()),
  }),
  fulfillmentPerformance: z.object({
    completionRate: z.union([z.string(), z.number()]),
  }),
  backlogAging: z.object({
    totalBacklog: z.number(),
    tickets: z.array(z.object({
      id: z.number(),
      summary: z.string(),
      priority: z.string(),
      dateEntered: z.string(),
      daysSinceCreated: z.number(),
    })),
  }),
  observations: llmSectionSchema.or(z.object({ items: z.array(z.string()), reasoning: z.string() })).optional(),
  recommendations: llmSectionSchema.or(z.object({ items: z.array(z.string()), reasoning: z.string() })).optional(),
  sectionNarratives: z.record(z.string(), z.unknown()).optional(),
});

const securityPostureSections = z.object({
  overallStatus: z.string(),
  deviceCompliance: z.object({
    total: z.number(),
    compliant: z.number(),
    nonCompliant: z.number(),
    complianceRate: z.union([z.string(), z.number()]),
    byOS: z.record(z.string(), z.number()),
  }),
  warnings: z.array(z.object({
    code: z.string(),
    severity: z.string(),
    message: z.string(),
    deviceName: z.string(),
  })),
  overallSummary: llmSectionSchema.or(z.object({ items: z.array(z.string()), reasoning: z.string() })).optional(),
  recommendations: llmSectionSchema.or(z.object({ items: z.array(z.string()), reasoning: z.string() })).optional(),
  layerNarratives: z.record(z.string(), z.unknown()).optional(),
});

const assetsComplianceSections = z.object({
  deviceInventory: z.object({
    total: z.number(),
    byManufacturer: z.record(z.string(), z.number()),
    byType: z.record(z.string(), z.number()),
    bySource: z.object({
      intune: z.number(),
      cwm: z.number(),
      both: z.number(),
    }),
  }),
  deviceAssignment: z.record(z.string(), z.array(z.object({
    name: z.string(),
    type: z.string(),
    os: z.string(),
  }))),
  peopleDirectory: z.object({
    total: z.number(),
    contacts: z.array(z.object({
      name: z.string(),
      title: z.string(),
      email: z.string(),
      department: z.string(),
      site: z.string(),
    })),
  }),
  observations: llmSectionSchema.or(z.object({ items: z.array(z.string()), reasoning: z.string() })).optional(),
  recommendations: llmSectionSchema.or(z.object({ items: z.array(z.string()), reasoning: z.string() })).optional(),
});

const SECTION_SCHEMAS: Record<string, z.ZodType> = {
  'executive-summary': executiveSummarySections,
  'service-fulfillment': serviceFulfillmentSections,
  'security-posture': securityPostureSections,
  'assets-compliance': assetsComplianceSections,
};

// ---------------------------------------------------------------------------
// Full report schema
// ---------------------------------------------------------------------------

const reportBaseSchema = z.object({
  reportType: z.string(),
  companyId: z.string(),
  generatedAt: z.string(),
  dateRange: z.object({
    from: z.string(),
    to: z.string(),
  }),
  metadata: z.object({
    ticketCount: z.number(),
    contactCount: z.number(),
    assetCount: z.number(),
    generatedBy: z.string(),
  }).passthrough(), // allow llmModel, llmTokensUsed, etc.
  sections: z.record(z.string(), z.unknown()),
  llmConfig: llmConfigSchema.optional(),
});

// ---------------------------------------------------------------------------
// Validation functions
// ---------------------------------------------------------------------------

export interface ValidationResult {
  valid: boolean;
  errors: string[];
}

/** Validate a full report JSON object. */
export function validateReport(report: unknown): ValidationResult {
  // Validate base structure
  const baseResult = reportBaseSchema.safeParse(report);
  if (!baseResult.success) {
    return {
      valid: false,
      errors: baseResult.error.issues.map(
        (i) => `${i.path.join('.')}: ${i.message}`,
      ),
    };
  }

  // Validate sections against report-type-specific schema
  const reportType = (report as { reportType: string }).reportType;
  const sectionsSchema = SECTION_SCHEMAS[reportType];
  if (sectionsSchema) {
    const sectionsResult = sectionsSchema.safeParse(
      (report as { sections: unknown }).sections,
    );
    if (!sectionsResult.success) {
      return {
        valid: false,
        errors: sectionsResult.error.issues.map(
          (i) => `sections.${i.path.join('.')}: ${i.message}`,
        ),
      };
    }
  }

  return { valid: true, errors: [] };
}

/** Validate an LLM section response. */
export function validateLlmResponse(data: unknown): ValidationResult {
  const result = llmResponseSchema.safeParse(data);
  if (!result.success) {
    return {
      valid: false,
      errors: result.error.issues.map(
        (i) => `${i.path.join('.')}: ${i.message}`,
      ),
    };
  }
  return { valid: true, errors: [] };
}

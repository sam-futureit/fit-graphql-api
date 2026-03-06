import type { UnifiedAsset } from './assets.js';

export type WarningSeverity = 'info' | 'warning' | 'critical';

export interface AssetWarning {
  code: string;
  severity: WarningSeverity;
  message: string;
}

export interface WarningRule {
  code: string;
  severity: WarningSeverity;
  message: string | ((asset: UnifiedAsset) => string);
  test: (asset: UnifiedAsset) => boolean;
}

// Default warning rules — these can be overridden or extended via config/env
// in the future (e.g. loaded from a JSON file, database, or admin API).
const defaultRules: WarningRule[] = [
  {
    code: 'NON_COMPLIANT',
    severity: 'critical',
    message: 'Device is out of compliance',
    test: (a) => a.complianceState === 'noncompliant',
  },
  {
    code: 'WARRANTY_EXPIRED',
    severity: 'warning',
    message: (a) => `Warranty expired ${a.warrantyExpiry}`,
    test: (a) => !!a.warrantyExpiry && new Date(a.warrantyExpiry) < new Date(),
  },
  {
    code: 'NOT_SYNCED_30D',
    severity: 'warning',
    message: 'Has not contacted in over 30 days',
    test: (a) => {
      if (!a.lastContactedDateTime) return false;
      const ms = Date.now() - new Date(a.lastContactedDateTime).getTime();
      return ms > 30 * 24 * 60 * 60 * 1000;
    },
  },
  {
    code: 'UNSUPPORTED_OS',
    severity: 'critical',
    message: (a) => `Unsupported OS: ${a.operatingSystem} ${a.osVersion}`,
    test: (a) => {
      const os = a.operatingSystem.toLowerCase();
      const ver = a.osVersion.toLowerCase();
      // Windows 10 is end-of-support Oct 2025
      if (os.includes('windows') && ver.startsWith('10.0.1')) return true;
      // macOS < 14 (Sonoma) is unsupported
      if (os.includes('macos') || os.includes('mac os')) {
        const major = parseInt(ver.match(/(\d+)/)?.[1] ?? '99', 10);
        if (major > 0 && major < 14) return true;
      }
      return false;
    },
  },
];

let activeRules: WarningRule[] = [...defaultRules];

export function setWarningRules(rules: WarningRule[]) {
  activeRules = rules;
}

export function addWarningRule(rule: WarningRule) {
  activeRules.push(rule);
}

export function evaluateWarnings(asset: UnifiedAsset): AssetWarning[] {
  const warnings: AssetWarning[] = [];
  for (const rule of activeRules) {
    if (rule.test(asset)) {
      warnings.push({
        code: rule.code,
        severity: rule.severity,
        message: typeof rule.message === 'function' ? rule.message(asset) : rule.message,
      });
    }
  }
  return warnings;
}

import { getManagedDevices, type CippManagedDevice } from './cipp.js';
import {
  getConfigurations,
  type ConnectWiseConfiguration,
} from './connectwise.js';
import type { AssetWarning } from './asset-warnings.js';

export interface UnifiedAsset {
  id: string;
  source: 'intune' | 'cwm' | 'both';
  name: string;
  deviceType: string;
  operatingSystem: string;
  osVersion: string;
  serialNumber: string;
  manufacturer: string;
  model: string;
  // Contacts / ownership
  userPrincipalName: string;
  userDisplayName: string;
  assignedContact: string;
  siteName: string;
  // Dates
  lastContactedDateTime: string;
  enrolledDateTime: string;
  warrantyExpiry: string;
  installDate: string;
  purchaseDate: string;
  // Source-specific raw fields (not displayed as columns but available)
  complianceState: string;
  cwmId: number;
  cwmStatus: string;
  // Evaluated warnings
  warnings: AssetWarning[];
}

/**
 * Merge Intune managed devices (via CIPP) with ConnectWise configurations
 * into a single unified asset list. Matches by serial number.
 */
export async function getUnifiedAssets(
  cippDefaultDomainName: string,
  connectWiseCompanyId: string,
): Promise<UnifiedAsset[]> {
  // Fetch both sources in parallel
  const [intuneDevices, cwmConfigs] = await Promise.all([
    getManagedDevices(cippDefaultDomainName).catch((err) => {
      console.warn(`[assets] Failed to fetch Intune devices: ${err.message}`);
      return [] as CippManagedDevice[];
    }),
    getConfigurations(connectWiseCompanyId).catch((err) => {
      console.warn(`[assets] Failed to fetch CWM configurations: ${err.message}`);
      return [] as ConnectWiseConfiguration[];
    }),
  ]);

  // Index CWM configs by serial number for matching
  const cwmBySerial = new Map<string, ConnectWiseConfiguration>();
  const unmatchedCwm = new Map<number, ConnectWiseConfiguration>();

  for (const cfg of cwmConfigs) {
    if (cfg.serialNumber) {
      cwmBySerial.set(cfg.serialNumber.toLowerCase().trim(), cfg);
    }
    unmatchedCwm.set(cfg.id, cfg);
  }

  const assets: UnifiedAsset[] = [];

  // Process Intune devices, merging with CWM where serial matches
  for (const device of intuneDevices) {
    const serial = (device.serialNumber ?? '').toLowerCase().trim();
    const cwm = serial ? cwmBySerial.get(serial) : undefined;

    if (cwm) {
      unmatchedCwm.delete(cwm.id);
    }

    assets.push({
      id: device.id,
      source: cwm ? 'both' : 'intune',
      name: device.deviceName || cwm?.name || '',
      deviceType: device.deviceType || cwm?.type?.name || '',
      operatingSystem: device.operatingSystem || cwm?.osType || '',
      osVersion: device.osVersion || cwm?.osInfo || '',
      complianceState: device.complianceState || '',
      lastContactedDateTime: device.lastSyncDateTime || '',
      enrolledDateTime: device.enrolledDateTime || '',
      userPrincipalName: device.userPrincipalName || cwm?.lastLoginName || '',
      userDisplayName: device.userDisplayName || cwm?.contact?.name || '',
      manufacturer: device.manufacturer || cwm?.manufacturer?.name || '',
      model: device.model || cwm?.model || '',
      serialNumber: device.serialNumber || cwm?.serialNumber || '',
      cwmId: cwm?.id ?? 0,
      cwmStatus: cwm?.status?.name ?? '',
      warrantyExpiry: cwm?.warrantyExpirationDate ?? '',
      installDate: cwm?.installationDate ?? '',
      purchaseDate: cwm?.purchaseDate ?? '',
      assignedContact: cwm?.contact?.name ?? '',
      siteName: cwm?.site?.name ?? '',
      warnings: [],
    });
  }

  // Add remaining CWM-only configs (not matched to any Intune device)
  for (const cfg of unmatchedCwm.values()) {
    assets.push({
      id: `cwm-${cfg.id}`,
      source: 'cwm',
      name: cfg.name || '',
      deviceType: cfg.type?.name || '',
      operatingSystem: cfg.osType || '',
      osVersion: cfg.osInfo || '',
      complianceState: '',
      lastContactedDateTime: '',
      enrolledDateTime: '',
      userPrincipalName: cfg.lastLoginName || '',
      userDisplayName: cfg.contact?.name || '',
      manufacturer: cfg.manufacturer?.name || '',
      model: cfg.model || '',
      serialNumber: cfg.serialNumber || '',
      cwmId: cfg.id,
      cwmStatus: cfg.status?.name ?? '',
      warrantyExpiry: cfg.warrantyExpirationDate ?? '',
      installDate: cfg.installationDate ?? '',
      purchaseDate: cfg.purchaseDate ?? '',
      assignedContact: cfg.contact?.name ?? '',
      siteName: cfg.site?.name ?? '',
      warnings: [],
    });
  }

  // TODO: warnings will be populated from a separate source
  // (e.g. a rules engine, external API, or admin-configured criteria)

  console.log(
    `[assets] Merged: ${intuneDevices.length} Intune + ${cwmConfigs.length} CWM → ${assets.length} unified (${assets.filter(a => a.source === 'both').length} matched)`,
  );

  return assets;
}

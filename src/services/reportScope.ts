import { buildReport, mergeReports, type ReportQuery, type ReportTable, type ReportType } from "./reports.service.js";
import { listOrgsWithVehicles } from "./vehicle.service.js";

export type ScopedQuery = Omit<ReportQuery, "orgId"> & {
  orgId: string;
  /** One of OneSystec's people on their own overview: every client's vehicles. */
  everyone: boolean;
};

/**
 * The report over what a person sees: their own organization, or for OneSystec's overview every client's vehicles under the client's
 * name (its "fleet" filter then picks one client). `orgId` is the one that owns the vehicle when a single one is asked.
 */
export async function buildScopedReport(type: ReportType, { everyone, orgId, fleetGroup, ...query }: ScopedQuery): Promise<ReportTable> {
  const build = (org: string, group: string | undefined) => buildReport(type, { ...query, orgId: org, fleetGroup: group });
  if (everyone && !query.vehicleId) {
    const clients = (await listOrgsWithVehicles()).filter((org) => !fleetGroup || org.name === fleetGroup);
    const parts: Array<{ client: string; report: ReportTable }> = [];
    // One client at a time: each report already reads several vehicles at once.
    for (const org of clients) parts.push({ client: org.name, report: await build(org.id, undefined) });
    return parts.length ? mergeReports(parts, query.language ?? "it") : build(orgId, fleetGroup);
  }
  return build(orgId, everyone ? undefined : fleetGroup);
}

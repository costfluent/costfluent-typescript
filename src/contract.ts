// Generated from the Public API document. Do not edit.

/** SHA-256 of the Public API document this package was generated from. */
export const CONTRACT_SHA256 = "81156f7a04ba253032b59bb3da87c0a9abc09843adebf355574b23c8460a209c";

/** The creates that take an Idempotency-Key; createClient sends a fresh one with each. */
export const IDEMPOTENT_CREATES: ReadonlySet<string> = new Set([
  "/v1/allocation/lookups",
  "/v1/allocation/rules",
  "/v1/annotations",
  "/v1/apps",
  "/v1/budgets",
  "/v1/business-metrics",
  "/v1/cost-alerts",
  "/v1/cost-alerts/{alertId}/duplicate",
  "/v1/cost-estimates",
  "/v1/cost-report-subscriptions",
  "/v1/cost-report-subscriptions/{subscriptionId}/duplicate",
  "/v1/cost-reports",
  "/v1/custom-providers/{providerId}/costs",
  "/v1/dashboards",
  "/v1/dashboards/{dashboardId}/widgets",
  "/v1/folders",
  "/v1/providers",
  "/v1/saved-filters",
  "/v1/savings-views",
  "/v1/segments",
  "/v1/teams",
  "/v1/users",
  "/v1/virtual-tags",
  "/v1/workspace-providers",
  "/v1/workspaces",
]);

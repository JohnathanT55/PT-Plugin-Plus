/** Values live only inside the extension; MCP receives these short-lived handles. */
export const mcpReferenceKinds = ["downloader-config", "site-config", "site-download-profile", "default-downloader", "search-solutions", "backup", "legacy-backup", "backup-server", "secret", "output"] as const;
export type TMcpReferenceKind = typeof mcpReferenceKinds[number];
export interface IMcpLocalReference {
  ref: string;
  kind: TMcpReferenceKind;
  createdAt: number;
  expiresAt: number;
  targetId?: string;
}
export interface IMcpReferenceStage {
  kind: TMcpReferenceKind;
  value: unknown;
  targetId?: string;
}
export interface IMcpLocalOutput { text: string; mimeType: string; filename: string }

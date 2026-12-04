// Minimal types for the vendored Makers Blob SDK (pinned in `zc build`, not installed in the repo).
declare module '@edgeone/pages-blob' {
  export function getStore(name: string): {
    get(key: string, opts: { type: 'text'; consistency: 'strong' }): Promise<string | null | undefined>;
    set(key: string, value: string): Promise<unknown>;
  };
}

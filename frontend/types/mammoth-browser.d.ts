// mammoth ships browser types only for the root 'mammoth' entry (Node-oriented);
// the browser bundle is imported by subpath and has no bundled declarations.
declare module 'mammoth/mammoth.browser' {
  export function convertToHtml(input: { arrayBuffer: ArrayBuffer }): Promise<{ value: string; messages: unknown[] }>;
  export function extractRawText(input: { arrayBuffer: ArrayBuffer }): Promise<{ value: string; messages: unknown[] }>;
}

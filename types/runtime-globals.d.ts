// Minimal runtime globals shared across Node.js, Deno, Bun, browsers, and edge runtimes.
// Kept outside src/ so these ambient declarations are never emitted into dist/types/.

declare class TextEncoder {
  encode(input?: string): Uint8Array<ArrayBuffer>;
}

declare class TextDecoder {
  constructor(
    label?: string,
    options?: { readonly fatal?: boolean; readonly ignoreBOM?: boolean },
  );
  decode(input?: ArrayBufferView | ArrayBuffer): string;
}

declare const console: {
  warn(...data: unknown[]): void;
};

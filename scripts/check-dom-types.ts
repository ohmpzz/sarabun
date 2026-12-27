// Type-level verification that built dist/types declarations work seamlessly
// with TypeScript 5.7+ / 7 strict DOM types (Response, Blob, WebCrypto, ArrayBuffer).
import { createSnippet, highlight } from "../dist/types/highlight.js";
import { createIndex } from "../dist/types/index.js";
import { loadIndex } from "../dist/types/search.js";

async function verifyDomConsumerTypes(): Promise<void> {
  const index = createIndex({ fields: ["title", "body"] })
    .add({ id: "1", title: "Hello", body: "World" })
    .build();

  const bytes: Uint8Array<ArrayBuffer> = index.toBytes();
  const response = new Response(bytes);
  const blob = new Blob([bytes]);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const loadedFromBuffer = loadIndex(await response.arrayBuffer(), {
    fields: ["title", "body"],
  });
  const loadedFromBytes = loadIndex(bytes);
  const hits = loadedFromBytes.search("hello");
  const hl = hits[0] ? highlight("Hello", hits[0]) : "";
  const snip = hits[0] ? createSnippet("Hello World", hits[0]) : "";

  void blob;
  void digest;
  void loadedFromBuffer;
  void hl;
  void snip;
}

void verifyDomConsumerTypes;

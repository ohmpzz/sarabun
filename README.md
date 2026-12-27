# saraban

[![npm version](https://img.shields.io/npm/v/saraban.svg)](https://www.npmjs.com/package/saraban)
[![CI](https://github.com/ohmpzz/sarabun/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/ohmpzz/sarabun/actions/workflows/ci.yml)
[![license](https://img.shields.io/npm/l/saraban.svg)](./LICENSE)

Full-text search for English and Thai in TypeScript, with no dependencies.

You give saraban your documents and it builds a compact binary index. That index loads in browsers, Node.js, Deno, Bun, and edge runtimes, so you can search tens of thousands of documents without running a search server such as Elasticsearch, Meilisearch, or Algolia. It tolerates typos, ranks results with BM25, and highlights matches.

The name is the Thai word สารบัญ ("table of contents"), pronounced roughly "sah-ra-ban".

> **ภาษาไทย:** saraban มาจากคำว่า "สารบัญ" เป็นไลบรารีค้นหาข้อความ (full-text search) สำหรับภาษาไทยและอังกฤษ เขียนด้วย TypeScript ค้นเจอแม้พิมพ์ผิด และใช้งานได้โดยไม่ต้องตั้ง search server

- [Where it fits](#where-it-fits)
- [Install](#install)
- [Quick start](#quick-start)
- [Build an index](#build-an-index)
- [Search](#search)
- [Autocomplete](#autocomplete)
- [Highlight matches](#highlight-matches)
- [Save and load an index](#save-and-load-an-index)
- [Inspect an index](#inspect-an-index)
- [Text helpers](#text-helpers)
- [Recipes](#recipes)
- [Thai text](#thai-text)
- [Limitations](#limitations)
- [API reference](#api-reference)
- [Benchmarks](#benchmarks)

## Where it fits

| Use                                  | How                                                                               |
| ------------------------------------ | --------------------------------------------------------------------------------- |
| Documentation sites and blogs        | Build the index in CI or during site generation, then fetch it in the browser     |
| Admin tables and catalogs            | Search across columns with field boosts, and filter by status, category, or owner |
| Offline apps                         | Save the index in IndexedDB or OPFS and search without a network connection       |
| Edge workers (Cloudflare, Deno, Bun) | Load a small index file from R2, KV, or static assets                             |

## Install

```bash
npm install saraban
# or: pnpm add saraban / yarn add saraban / bun add saraban
```

```js
// ES modules
import { createIndex } from "saraban";

// CommonJS
const { createIndex } = require("saraban");
```

Without a bundler, load the UMD build and use the global `saraban`:

```html
<script src="https://unpkg.com/saraban/dist/index.umd.js"></script>
<script>
  const index = saraban
    .createIndex({ fields: ["title", "body"] })
    .add({ id: "1", title: "Hello", body: "Full-text search in the browser" })
    .build();

  console.log(index.search("serach")); // finds "search" despite the typo
</script>
```

saraban needs `Intl.Segmenter`, which is available in Node.js 22+, Chrome 87+, Edge 87+, Safari 14.1+, Firefox 125+, Deno, Bun, and Cloudflare Workers. TypeScript declarations are included and need TypeScript 5.7 or later, because `toBytes()` returns `Uint8Array<ArrayBuffer>`.

The package is tree-shakeable (`"sideEffects": false`) and also exposes subpath entry points so you only ship what you use:

- `saraban` — full API (`createIndex`, `loadIndex`, `highlight`, `createSnippet`, text helpers)
- `saraban/search` — read-only runtime (`loadIndex`, `SearchIndex`) without builder or highlight code
- `saraban/highlight` — standalone `highlight`, `createSnippet`, and `findMatchRanges`
- `saraban/umd` and `saraban/global` — browser builds for `<script>` tags only; in Node.js or a bundler, import `saraban`

## Quick start

```ts
import { createIndex } from "saraban";

const books = [
  {
    id: "atlas",
    title: "The Coffee Atlas",
    body: "A guide to coffee beans, roasting, and brewing around the world.",
    tags: ["coffee", "travel"],
  },
  {
    id: "bread",
    title: "Bread at Home",
    body: "Simple recipes for sourdough bread. Best served with fresh coffee.",
    tags: ["baking"],
  },
  {
    id: "tea",
    title: "Tea and Travel",
    body: "Stories about tea farms, mountain trains, and slow travel.",
    tags: ["tea", "travel"],
  },
];

const index = createIndex({
  fields: ["title", "body", "tags"],
  boost: { title: 3, tags: 2 },
})
  .addAll(books)
  .build();

index.search("sourdoguh"); // typo for "sourdough"
// => [{ id: "bread", score: 0.69, terms: ["sourdough"] }]
```

Each hit has the document `id`, a relevance `score`, and the indexed `terms` that matched. saraban does not store your documents, so use the `id` to look up the original.

The examples from here through [Inspect an index](#inspect-an-index) reuse this `index`. Scores in comments are rounded. Where only the order matters, this helper keeps the output short:

```ts
const ids = (hits: { id: string }[]) => hits.map((hit) => hit.id);

ids(index.search("coffee"));
// => ["atlas", "bread"]
```

## Build an index

### `createIndex(options)`

Only `fields` is required. This example sets every option except `normalize` and `tokenize`, which have [their own recipes](#match-accented-and-unaccented-words).

```ts
const tuned = createIndex({
  fields: ["title", "body"],
  boost: { title: 3 }, // a title match counts 3x; other fields default to 1
  bm25: { k1: 1.2, b: 0.75 }, // ranking parameters (these are the defaults)
  stopwords: ["the", "and", "of"], // words to leave out of the index
  minTokenLength: 2, // skip one-character words
  maxTokenLength: 64, // truncate very long words
})
  .add({ id: "1", title: "The Art of a Meal" })
  .build();

tuned.search("the"); // a stopword, so nothing matches
// => []
```

### `add(doc)`

Adds one document. Every document needs a unique, non-empty string `id`, so convert numeric IDs with `String(id)`. IDs with unpaired UTF-16 surrogates are rejected. A field can be a string, an array of strings, `null`, or missing. Properties not listed in `fields` are ignored.

```ts
const builder = createIndex({ fields: ["title", "tags"] });

builder
  .add({ id: "1", title: "Green tea", tags: ["drink", "hot"] })
  .add({ id: "2", title: "Iced tea", tags: null })
  .add({ id: "3", title: "Teapot", price: 25 }); // price is not indexed
```

If a custom `normalize` or `tokenize` function throws, that document is not added.

### `addAll(docs)`

Adds every document from an array or any other iterable, such as a generator or `Map.values()`.

```ts
const drinks = new Map([
  ["4", { id: "4", title: "Espresso" }],
  ["5", { id: "5", title: "Flat white" }],
]);

builder.addAll(drinks.values());
```

### `build()`

Compiles the documents into a read-only `SearchIndex`.

```ts
const drinkIndex = builder.build();

ids(drinkIndex.search("espresso"));
// => ["4"]
```

## Search

### `search(query, options?)`

By default, a document matches if it contains any of the query words. Results are ordered by BM25 relevance score (with an IDF-weighted bonus for exact matches), then by `id`.

```ts
ids(index.search("coffee travel"));
// => ["atlas", "tea", "bread"]
```

### Require every word

```ts
ids(index.search("coffee travel", { operator: "and" }));
// => ["atlas"]
```

### Control typo tolerance

`maxEditDistance` is the number of typos allowed per word. A typo is an inserted, deleted, or replaced letter, or two adjacent letters swapped.

```ts
ids(index.search("cofefe")); // "auto" by default
// => ["atlas", "bread"]

ids(index.search("cofefe", { maxEditDistance: 1 })); // at most 1 typo
// => ["atlas", "bread"]

ids(index.search("cofefe", { maxEditDistance: 0 })); // exact words only
// => []
```

`"auto"` allows more typos in longer words:

| Typos allowed | English and other scripts | Thai              |
| ------------- | ------------------------- | ----------------- |
| 0             | 1 to 2 characters         | 1 to 5 characters |
| 1             | 3 to 5 characters         | 6 to 9 characters |
| 2             | 6 or more                 | 10 or more        |

Numbers such as `2567`, `1,000`, or `3.14` must match exactly under `"auto"`, because one changed digit is a different value. Set `maxEditDistance` to `1` or `2` to allow typos in them.

### Match the start of a word

Use `prefix: true` to treat every query word as a prefix, or `prefix: "last"` for only the final word. `"last"` suits search-as-you-type, where the user is still typing that word.

```ts
ids(index.search("roast", { prefix: true, maxEditDistance: 0 })); // finds "roasting"
// => ["atlas"]

ids(index.search("fresh cof", { prefix: "last", maxEditDistance: 0 }));
// => ["bread", "atlas"]
```

In the second search, "bread" comes first because it matches both "fresh" and "coffee". Exact matches receive an IDF-weighted bonus over prefix and typo matches.

### Search only some fields

```ts
ids(index.search("coffee", { fields: ["title"] }));
// => ["atlas"]
```

### Change field weights for one query

`boost` overrides the weights set in `createIndex`. A weight of `0` ignores the field.

```ts
ids(index.search("coffee", { boost: { title: 0, tags: 0 } }));
// => ["bread", "atlas"]
```

### Filter results

`filter` receives each document `id` and returns whether to keep it.

```ts
ids(index.search("coffee", { filter: (id) => id !== "atlas" }));
// => ["bread"]
```

> **Security:** `filter` is not access control. `suggest()` and `hasTerm()` can still reveal words from documents you filter out.

### Limit results

`limit` defaults to 10. `minScore` drops hits that score below a threshold.

```ts
ids(index.search("travel", { limit: 1 }));
// => ["tea"]

ids(index.search("coffee", { minScore: 1 }));
// => ["atlas"]
```

Score ranges depend on your documents and boosts, so choose `minScore` by looking at real results.

### Lower the score of inexact matches

`weights.fuzzy` multiplies the score once per typo, and `weights.prefix` multiplies the score of prefix matches. Both range from 0 to 1.

```ts
index.search("sourdoguh", { weights: { fuzzy: 0.3, prefix: 0.5 } });
// => [{ id: "bread", score: 0.29, terms: ["sourdough"] }]
```

## Autocomplete

### `suggest(prefix, options?)`

Returns indexed words that complete the input. Closer spellings come first, then words found in more documents, then alphabetical order.

```ts
index.suggest("tra");
// => [
//   { text: "travel", documentFrequency: 2, distance: 0 },
//   { text: "trains", documentFrequency: 1, distance: 0 },
// ]
```

With several words, it completes the last one and keeps the rest:

```ts
index.suggest("fresh cof");
// => [{ text: "fresh coffee", documentFrequency: 2, distance: 0 }]
```

Typo tolerance is off by default. Allow up to 2 typos with `maxEditDistance`:

```ts
index.suggest("cofe", { maxEditDistance: 1, limit: 5 });
// => [{ text: "coffee", documentFrequency: 2, distance: 1 }]
```

> **Security:** `text` can contain what the user typed. Render it with `textContent`, never `innerHTML`. See the [search box recipe](#build-a-search-box).

## Highlight matches

Highlighting functions are standalone so bundlers can tree-shake them out when you only need search (you can also import them directly from `saraban/highlight`).

### `highlight(text, hitOrTerms, options?)`

Wraps matched words in `<mark>`. Pass a hit from `search()`, or an array of terms.

```ts
import { highlight } from "saraban"; // or "saraban/highlight"

const [hit] = index.search("coffee");

highlight("The Coffee Atlas", hit);
// => "The <mark>Coffee</mark> Atlas"

highlight("Fresh coffee", ["coffee"], {
  openTag: '<b class="hit">',
  closeTag: "</b>",
});
// => 'Fresh <b class="hit">coffee</b>'

highlight("Tea & coffee", ["coffee"], {
  openTag: "[",
  closeTag: "]",
  escapeHtml: false, // for plain-text output such as a terminal
});
// => "Tea & [coffee]"

// Matches "é" whether it is stored as one character or as "e" plus an accent
highlight("Cafe\u0301 menu", ["café"]);
// => "<mark>Cafe\u0301</mark> menu"
```

### `createSnippet(text, hitOrTerms, options?)`

Cuts a long text down to the part with the most matches, then highlights it. `maxLength` is approximate and defaults to 160 characters.

```ts
import { createSnippet } from "saraban"; // or "saraban/highlight"

const story =
  "Our story starts in a small village in the mountains. " +
  "The farmers there grow coffee on steep hills, and every coffee cherry " +
  "is picked by hand. The harvest lasts three months.";

createSnippet(story, hit, { maxLength: 80 });
// => "... farmers there grow <mark>coffee</mark> on steep hills, and every <mark>coffee</mark> cherry is picked by ..."

createSnippet(story, ["coffee"], { maxLength: 60, ellipsis: "[more]" });
// => "[more] there grow <mark>coffee</mark> on steep hills, and every <mark>coffee</mark> [more]"
```

If your index uses a custom `normalize` or `tokenize`, pass the same functions in `options`.

> **Security:** Document text is HTML-escaped by default. `openTag`, `closeTag`, and `ellipsis` are inserted as is, so never fill them with user input. If you set `escapeHtml: false`, do not pass the result to `innerHTML`.

### `findMatchRanges(text, terms, normalize?, tokenize?)`

Returns the position of each match in the original text, for when you want to render highlights yourself. Adjacent matches are merged.

```ts
import { findMatchRanges } from "saraban";

const text = "Coffee, then more coffee.";
const ranges = findMatchRanges(text, ["coffee"]);

ranges;
// => [{ start: 0, end: 6 }, { start: 18, end: 24 }]

ranges.map(({ start, end }) => text.slice(start, end));
// => ["Coffee", "coffee"]
```

## Save and load an index

### `toBytes()` and `loadIndex(bytes, options?)`

`toBytes()` returns a copy of the whole index as a `Uint8Array`, which you can pass directly to `new Response()`, `new Blob()`, or `crypto.subtle.digest()`. Store it in a file, IndexedDB, or object storage, then open it with `loadIndex()`, which accepts a `Uint8Array`, a Node.js `Buffer`, or an `ArrayBuffer`.

```ts
import { loadIndex } from "saraban";

const bytes = index.toBytes();
const loaded = loadIndex(bytes);

ids(loaded.search("tea"));
// => ["tea"]
```

Boosts, stopwords, and token length limits are saved with the index. Two more options catch problems at load time:

```ts
const checked = loadIndex(bytes, {
  // Throw if the file has different fields. Also gives you typed field names.
  fields: ["title", "body", "tags"],
  // "warn" (default), "ignore", or "throw" if this runtime splits words
  // differently from the one that built the index.
  onSegmenterMismatch: "warn",
});

ids(checked.search("bread", { fields: ["title"] }));
// => ["bread"]
```

`loadIndex()` copies the bytes, checks the header, format version, and checksum, and then reads the dictionary and document lists in place without expanding them into JavaScript objects.

Functions cannot be saved. If you built the index with a custom `normalize` or `tokenize`, pass the same function to `loadIndex()`, or it throws.

> **Security:** Only load index files you trust. The built-in CRC-32 checksum detects accidental corruption, not tampering.

## Inspect an index

### `hasTerm(term)`

Checks whether a single word is in the index. Case does not matter, and typos and prefixes do not count.

```ts
index.hasTerm("Coffee");
// => true

index.hasTerm("cof");
// => false
```

### `stats()`

```ts
index.stats();
// => {
//   documentCount: 3,
//   termCount: 32,
//   fields: ["title", "body", "tags"],
//   byteLength: 668,
//   fstByteLength: 366,
//   postingsByteLength: 146,
//   segmenterMatch: true,
// }
```

`byteLength` is the total size, `fstByteLength` is the word dictionary, and `postingsByteLength` is the lists of matching documents. `segmenterMatch` is `false` if this runtime splits words differently from the one that built the index. This mostly affects Thai; see [Thai text](#thai-text).

## Text helpers

saraban runs these two functions on documents and queries. You can call them to see how a text will be indexed, or build on them in a custom pipeline.

### `normalizeText(input)`

Lowercases text, applies Unicode NFC, removes invisible characters, and unifies Thai spelling variants.

```ts
import { normalizeText } from "saraban";

normalizeText("Hello WORLD");
// => "hello world"
```

### `tokenizeText(normalizedText, options?)`

Splits normalized text into words and drops punctuation. Here `stopwords` must be a `Set`.

```ts
import { tokenizeText } from "saraban";

tokenizeText("full-text search, in v1.2.3!");
// => ["full", "text", "search", "in", "v1.2.3"]

tokenizeText(normalizeText("The Quick Brown Fox"), {
  stopwords: new Set(["the"]),
  minTokenLength: 4,
  maxTokenLength: 64,
});
// => ["quick", "brown"]
```

## Recipes

### Search a static site

Build the index once at build time and ship it as a static file:

```ts
import { writeFileSync } from "node:fs";
import { createIndex } from "saraban";

const posts = await loadAllMarkdownPosts(); // your own loader

const index = createIndex({
  fields: ["title", "body", "tags"],
  boost: { title: 3, tags: 2 },
})
  .addAll(
    posts.map((post) => ({
      id: String(post.id),
      title: post.title,
      body: post.plainText,
      tags: post.tags,
    })),
  )
  .build();

writeFileSync("public/search.idx", index.toBytes());
```

Then load it in the browser:

```ts
import { loadIndex } from "saraban";

const response = await fetch("/search.idx");
const siteIndex = loadIndex(await response.arrayBuffer(), {
  fields: ["title", "body", "tags"],
});

const hits = siteIndex.search("cloudflare workers", { limit: 10 });
```

### Build a search box

This uses `siteIndex` from the previous recipe and shows suggestions as the user types:

```ts
const input = document.querySelector<HTMLInputElement>("#search")!;
const list = document.querySelector<HTMLUListElement>("#suggestions")!;

input.addEventListener("input", () => {
  const items = siteIndex.suggest(input.value, { limit: 5 }).map(({ text }) => {
    const item = document.createElement("li");
    item.textContent = text; // safe: not innerHTML
    return item;
  });
  list.replaceChildren(...items);
});
```

To update full results on each keystroke instead, call `search(input.value, { prefix: "last" })`.

### Search in a Cloudflare Worker

Load the index once and keep it in module scope, so later requests reuse it. This example reads it from Workers Static Assets:

```ts
import { loadIndex, type SearchIndex } from "saraban";

type Fields = "title" | "body" | "tags";
let cachedIndex: Promise<SearchIndex<Fields>> | undefined;

function getIndex(env: Env, requestUrl: string): Promise<SearchIndex<Fields>> {
  cachedIndex ??= (async () => {
    // Workers need an absolute URL here
    const response = await env.ASSETS.fetch(new URL("/search.idx", requestUrl));
    if (!response.ok) {
      throw new Error(`Failed to load index: ${response.status}`);
    }
    return loadIndex(await response.arrayBuffer(), {
      fields: ["title", "body", "tags"],
    });
  })().catch((error) => {
    cachedIndex = undefined; // do not cache a failure; let the next request retry
    throw error;
  });
  return cachedIndex;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const query = new URL(request.url).searchParams.get("q") ?? "";
    const index = await getIndex(env, request.url);
    return Response.json(index.search(query, { limit: 10 }));
  },
};
```

The index can also come from R2 (`env.BUCKET.get("search.idx")`) or KV (`env.KV.get("search.idx", "arrayBuffer")`).

On a cold start, `Intl.Segmenter` takes about 7 ms to initialize and `loadIndex()` takes about 2 to 3 ms per MB to copy the file, verify its checksum, and read the document table. The Workers Free plan allows 10 ms of CPU time per request, so keep the index under about 1 MB there or use a paid plan.

### Filter a product table

Keep your rows in a `Map` so you can filter by any column and turn hits back into rows:

```ts
import { createIndex } from "saraban";

const products = [
  { id: "P1", name: "Coffee kettle", category: "gear", inStock: true },
  { id: "P2", name: "Dark roast coffee", category: "drink", inStock: false },
  { id: "P3", name: "Light roast coffee", category: "drink", inStock: true },
];

const byId = new Map(products.map((product) => [product.id, product]));
const index = createIndex({ fields: ["name"] })
  .addAll(products)
  .build();

const hits = index.search("coffee", {
  filter: (id) => {
    const product = byId.get(id);
    return product?.category === "drink" && product.inStock;
  },
});

hits.map((hit) => byId.get(hit.id));
// => [{ id: "P3", name: "Light roast coffee", category: "drink", inStock: true }]
```

### Match accented and unaccented words

By default, `cafe` and `café` are different words. A custom `normalize` function can remove Latin accents from both documents and queries:

```ts
import { createIndex, loadIndex, normalizeText } from "saraban";

const removeAccents = (text: string) =>
  normalizeText(text)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .normalize("NFC");

const index = createIndex({ fields: ["name"], normalize: removeAccents })
  .add({ id: "1", name: "Café Zoë" })
  .build();

const [hit] = index.search("cafe zoe", { maxEditDistance: 0 });

hit?.terms;
// => ["cafe", "zoe"]

// Pass the same function when loading
const loaded = loadIndex(index.toBytes(), { normalize: removeAccents });
```

### Search product codes

The default tokenizer splits `AB-100/X` into several words. A custom `tokenize` function can keep codes whole. It receives normalized text, which is already lowercase.

```ts
import { createIndex, loadIndex } from "saraban";

const splitCodes = (text: string) => text.split(/[\s,]+/).filter(Boolean);

const index = createIndex({ fields: ["codes"], tokenize: splitCodes })
  .add({ id: "1", codes: "AB-100/X, CD-200" })
  .build();

// Turn off typo tolerance so AB-100 does not match AB-101
index.search("ab-100/x", { maxEditDistance: 0 }).map((hit) => hit.id);
// => ["1"]

// Pass the same function when loading
const loaded = loadIndex(index.toBytes(), { tokenize: splitCodes });
```

## Thai text

Thai is written without spaces between words. saraban splits it with `Intl.Segmenter`, so it needs no extra setup, and Thai and English can share an index.

```ts
import { createIndex, normalizeText, tokenizeText } from "saraban";

// "Thai language search system"
tokenizeText("ระบบค้นหาภาษาไทย");
// => ["ระบบ", "ค้นหา", "ภาษา", "ไทย"]

// Thai digits become ASCII digits
normalizeText("๒๕๖๗");
// => "2567"

// Two "เ" characters typed in place of "แ" are corrected
normalizeText("เเบบ");
// => "แบบ"
```

The same visible Thai word can be stored as different character sequences. saraban matches these variants and still highlights the right part of the original text:

```ts
// "Chili paste recipe 2567", with a nonstandard spelling of "น้ำ"
const title = "สูตรน\u0E4D\u0E49าพริกอ่อง ๒๕๖๗";

const index = createIndex({ fields: ["title"] })
  .add({ id: "recipe", title })
  .build();

const [hit] = index.search("น้ำพริก 2567");

hit?.terms;
// => ["น้ำ", "พริก", "2567"]

highlight(title, hit ?? []);
// => "สูตร<mark>น\u0E4D\u0E49าพริก</mark>อ่อง <mark>๒๕๖๗</mark>"
```

Some limits to know about:

- Compounds that `Intl.Segmenter` treats as one word are not split. For example, searching for `กรุงเทพ` (Bangkok, short form) does not match `กรุงเทพมหานคร` (Bangkok, full form) unless you use `prefix`. Likewise, `ไทย` (Thai) does not match `ประเทศไทย` (Thailand).
- A typo inside unspaced Thai text can change where the words are split.
- Firefox can split Thai words differently from other runtimes. It uses ICU4X with an LSTM model, while Node.js, Bun, Deno, Cloudflare Workers, Chrome, Edge, and Safari use the ICU4C dictionary. saraban already evens out how they split `.` and `:`. If you build an index in Node.js and load it in Firefox, some Thai searches may miss. Check `index.stats().segmenterMatch` or set `onSegmenterMismatch`, or supply your own `tokenize` function if you need identical results everywhere.
- Thai words of 5 characters or fewer must match exactly by default, because a one-character change often makes a different word, such as `ข้าว` (rice) and `ข่าว` (news), or `หมา` (dog) and `หมู` (pig).

## Limitations

- A built index is read-only. Rebuild it when your data changes, or hide deleted documents with `filter`.
- saraban stores document IDs, not document text. Keep the originals in JSON, IndexedDB, or a `Map`.
- There are no phrase queries. `"quick brown"` finds documents with either word, or both words in any order with `operator: "and"`.
- There is no stemming, so `running` is not reduced to `run`. Accents matter unless you [remove them](#match-accented-and-unaccented-words).
- Search matches spelling, not meaning. `car` does not find `automobile`.
- saraban is built for English and Thai. Other languages are split by `Intl.Segmenter` too, but are not specifically tuned.
- To compare two short names directly, as in spreadsheet deduplication, use a string matcher such as [`simila`](https://github.com/ohmpzz/simila).

## API reference

### Functions

| Function                                                                         | Returns        | Purpose                          |
| -------------------------------------------------------------------------------- | -------------- | -------------------------------- |
| [`createIndex(options)`](#createindexoptions)                                    | `IndexBuilder` | Start a new index                |
| [`loadIndex(bytes, options?)`](#save-and-load-an-index)                          | `SearchIndex`  | Open a saved index               |
| [`highlight(text, hitOrTerms, options?)`](#highlight-matches)                    | `string`       | Wrap matches in tags             |
| [`createSnippet(text, hitOrTerms, options?)`](#highlight-matches)                | `string`       | Extract and highlight an excerpt |
| [`findMatchRanges(text, hitOrTerms, normalize?, tokenize?)`](#highlight-matches) | `MatchRange[]` | Get match positions              |
| [`normalizeText(input)`](#text-helpers)                                          | `string`       | Apply the built-in normalizer    |
| [`tokenizeText(normalizedText, options?)`](#text-helpers)                        | `string[]`     | Split normalized text into words |

### `IndexBuilder`

Returned by `createIndex()`.

| Method         | Returns        |
| -------------- | -------------- |
| `add(doc)`     | `IndexBuilder` |
| `addAll(docs)` | `IndexBuilder` |
| `build()`      | `SearchIndex`  |

### `SearchIndex`

Returned by `build()` and `loadIndex()`.

| Method                      | Returns                   |
| --------------------------- | ------------------------- |
| `search(query, options?)`   | `SearchHit[]`             |
| `suggest(prefix, options?)` | `SuggestHit[]`            |
| `hasTerm(term)`             | `boolean`                 |
| `stats()`                   | `IndexStats`              |
| `toBytes()`                 | `Uint8Array<ArrayBuffer>` |

### Options

Lengths for tokens are counted in Unicode code points.

```ts
interface IndexOptions {
  fields: string[]; // required, unique names
  boost?: Record<string, number>; // default 1 per field
  bm25?: { k1?: number; b?: number }; // default { k1: 1.2, b: 0.75 }
  stopwords?: string[] | Set<string>;
  minTokenLength?: number; // default 1
  maxTokenLength?: number; // default 128, longer words are truncated
  normalize?: (text: string) => string;
  tokenize?: (normalizedText: string) => string[];
}

interface LoadIndexOptions {
  fields?: string[]; // throw if the saved fields differ
  onSegmenterMismatch?: "ignore" | "warn" | "throw"; // default "warn"
  stopwords?: string[] | Set<string>; // default: saved value
  minTokenLength?: number; // default: saved value
  maxTokenLength?: number; // default: saved value
  normalize?: (text: string) => string; // required if used at build time
  tokenize?: (normalizedText: string) => string[]; // required if used at build time
}

interface SearchOptions {
  limit?: number; // default 10
  maxEditDistance?: 0 | 1 | 2 | "auto"; // default "auto"
  prefix?: boolean | "last"; // default false
  operator?: "and" | "or"; // default "or"
  fields?: string[]; // default: all fields
  boost?: Record<string, number>; // default: boosts from createIndex
  weights?: { fuzzy?: number; prefix?: number }; // default { fuzzy: 0.7, prefix: 0.8 }
  minScore?: number; // default 0
  filter?: (id: string) => boolean;
}

interface SuggestOptions {
  limit?: number; // default 10
  maxEditDistance?: 0 | 1 | 2; // default 0
}

interface HighlightOptions {
  openTag?: string; // default "<mark>"
  closeTag?: string; // default "</mark>"
  escapeHtml?: boolean; // default true
  normalize?: (text: string) => string;
  tokenize?: (normalizedText: string) => string[];
}

interface SnippetOptions extends HighlightOptions {
  maxLength?: number; // default 160
  ellipsis?: string; // default "..."
}

interface TokenizeOptions {
  stopwords?: Set<string>;
  minTokenLength?: number; // default 1
  maxTokenLength?: number; // default 128
}
```

The interfaces above are simplified. The published types also check field names against the `fields` you pass. All of them can be imported from `"saraban"`, along with the result types `SearchHit`, `SuggestHit`, `IndexStats`, and `MatchRange`.

### Errors and limits

Invalid input throws. This includes unknown field names, duplicate or empty document IDs, out-of-range options, and corrupted index files.

A search query is cut to 1,024 UTF-16 code units and 32 unique words. Each query also has a fixed work budget, so a very broad search over a large index may return incomplete results. In prefix searches and suggestions, words of 1 or 2 characters never match with typos.

## Benchmarks

Measured on December 27, 2026 with Node.js 24.21.0 on 5,000 Zipfian Thai and English articles (16,093 unique indexed terms, median latency across repeated runs):

| Engine       | Build (ms) | Index Raw (KB) | Index Gzip (KB) |  EN Exact | EN Fuzzy d=1 (swap) |   Thai Fuzzy d=1 |
| ------------ | ---------: | -------------: | --------------: | --------: | ------------------: | ---------------: |
| `saraban`    |      331.9 |          935.7 |           344.5 |   0.24 ms |             0.31 ms |          0.80 ms |
| `MiniSearch` |      162.0 |        2,472.9 |           619.5 |   0.19 ms |    0 hits (no swap) |          0.24 ms |
| `Fuse.js`    |        7.1 |        4,857.6 |           785.9 | 297.33 ms |           328.78 ms |        330.46 ms |
| `lunr`       |      289.0 |        3,737.0 |           781.7 |   1.25 ms |             0.95 ms | 0 hits (no Thai) |

Notes on the numbers:

- `MiniSearch` builds faster and is slightly faster on exact lookups because it keeps an uncompressed JavaScript object index in memory. On this 16k-term corpus, `saraban`'s binary snapshot is 2.6x smaller raw and 1.8x smaller gzipped, reads in place from a `Uint8Array`, and supports adjacent letter swaps (`trasnducer` vs. `transducer`) at distance 1.
- `lunr` does not segment Thai words without external plugins, so Thai queries return 0 hits.
- `Fuse.js` scans every document on each query, so latency grows linearly with article length and document count.

Run the benchmarks yourself:

```bash
pnpm run bench
pnpm --dir bench install && pnpm run bench:compare
```

## Interactive demo

Build the browser bundle and open `demo/index.html` to try Thai and English search, typos, snippets, and a live 5,000-article dataset:

```bash
pnpm run demo:prepare
```

## How it works

1. Text pipeline (`src/text.ts`): strips zero-width characters, converts Thai digits to ASCII, unifies Thai vowel and tone mark variants, and caps runs of combining marks before Unicode NFC and lowercasing. It then splits words with `Intl.Segmenter("th", { granularity: "word" })`, which also handles English.
2. Term dictionary (`src/fst.ts`): sorts unique terms by Unicode code points and compiles them into a minimal acyclic finite state transducer. Shared prefixes and suffixes collapse into the same nodes, and each accepting path outputs the byte offset of its posting list. Nodes are written bottom-up into a `Uint8Array` with relative child offsets and delta-encoded code-point labels, so queries read the FST in place from the buffer.
3. Fuzzy matching (`src/levenshtein.ts`): evaluates Optimal String Alignment (OSA) edit distance (insert, delete, substitute, and adjacent transposition) incrementally over the FST with a shared step budget and depth cap. Any FST branch whose minimum possible edit distance exceeds `maxEditDistance` is pruned immediately.
4. Posting lists and ranking (`src/postings.ts`, `src/builder.ts`, `src/search.ts`): appends sorted document IDs as delta-encoded Varints with per-document field bitmasks and term frequencies directly into compact byte buffers, packaged inside a sequential CRC-32 verified binary format (`src/format.ts`). Matches are scored by summing per-field BM25 (using field-length averages computed over documents containing each field and one shared IDF per query term), scaled by `weights.fuzzy ** distance` and `weights.prefix`, and exact query-term matches receive an IDF-weighted bonus over fuzzy and prefix matches.

## License

[MIT](./LICENSE) © [Ohm Piromrak](https://github.com/ohmpzz)

## References

- Daciuk, J., Mihov, S., Watson, B. W., & Watson, R. E. (2000). [Incremental construction of minimal acyclic finite-state automata](https://aclanthology.org/J00-1002/). _Computational Linguistics_, 26(1), 3-16.
- Schulz, K. U., & Mihov, S. (2002). Fast string correction with Levenshtein automata. _International Journal on Document Analysis and Recognition_, 5(1), 67-85.
- Robertson, S., & Zaragoza, H. (2009). [The probabilistic relevance framework: BM25 and beyond](https://doi.org/10.1561/1500000019). _Foundations and Trends in Information Retrieval_, 3(4), 333-389.
- Unicode Consortium. [UAX #15: Unicode normalization forms](https://www.unicode.org/reports/tr15/).

#!/usr/bin/env node
/**
 * Generate assets/css/basecoat-slim.css: the subset of basecoat-css this site actually uses.
 *
 * basecoat-css ships one structural file per component (dist/components/<name>.css) but a
 * single monolithic style pack (dist/styles/vega.css), so importing `basecoat-css` whole
 * pulls in the looks of every component. The generated file instead
 *   - imports the structural files of the components in KEEP, and
 *   - copies the matching sections of the style pack, verbatim, into one @layer components block.
 * assets/css/app.css imports the generated file in place of `basecoat-css`.
 *
 * Usage:
 *   bun scripts/basecoat-slice.mjs            rewrite assets/css/basecoat-slim.css
 *   bun scripts/basecoat-slice.mjs --check    exit 1 when the committed file is out of date
 *
 * Re-run after upgrading basecoat-css or editing KEEP, then commit the result.
 */

import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PKG = resolve(ROOT, "node_modules", "basecoat-css");
const OUT = resolve(ROOT, "assets", "css", "basecoat-slim.css");

/** The look this site uses: dist/basecoat.css imports basecoat-<STYLE_PACK>.css. */
const STYLE_PACK = "vega";

/** Components this site uses. Add a name here when markup starts using a new component. */
const KEEP = [
  "alert",
  "badge",
  "button",
  "card",
  "collapsible",
  "dropdown-menu",
  "input",
  "label",
  "native-select",
  "popover",
  "switch",
  "tabs",
  "textarea",
];

/** Kept components that legitimately have no section in the style pack. */
const NO_STYLE_SECTION = ["collapsible"];

/** Style-pack section titles that differ from the component's file name. */
const SECTION_OF = { Slider: "range" };

function fail(message) {
  console.error(`basecoat-slice: ${message}`);
  process.exit(1);
}

/** Index just past the string, comment or parenthesised group starting at css[i]. */
function skip(css, i) {
  const c = css[i];
  if (c === "/" && css[i + 1] === "*") {
    const end = css.indexOf("*/", i + 2);
    return end < 0 ? css.length : end + 2;
  }
  if (c === '"' || c === "'") {
    for (let j = i + 1; j < css.length; j++) {
      if (css[j] === "\\") j++;
      else if (css[j] === c) return j + 1;
    }
    return css.length;
  }
  let depth = 1;
  for (let j = i + 1; j < css.length; j++) {
    const d = css[j];
    if (css.startsWith("/*", j) || d === '"' || d === "'" || d === "(") j = skip(css, j) - 1;
    else if (d === ")") depth--;
    else if (d === "\\") j++;
    if (depth === 0) return j + 1;
  }
  return css.length;
}

/** Split css[lo..hi) into the statements of one nesting level. */
function parseLevel(css, lo, hi) {
  const out = [];
  let start = lo;
  let depth = 0;
  let bodyLo = 0;
  for (let i = lo; i < hi; ) {
    const c = css[i];
    if (c === "/" && css[i + 1] === "*") {
      if (depth === 0) {
        if (css.slice(start, i).trim()) out.push({ kind: "stmt", start, end: i });
        const end = skip(css, i);
        out.push({ kind: "comment", start: i, end });
        i = start = end;
        continue;
      }
      i = skip(css, i);
    } else if (c === '"' || c === "'" || c === "(") {
      i = skip(css, i);
    } else if (c === "{") {
      if (depth === 0) bodyLo = i + 1;
      depth++;
      i++;
    } else if (c === "}") {
      depth--;
      if (depth === 0) {
        out.push({ kind: "rule", start, end: i + 1, bodyLo, bodyHi: i });
        i = start = i + 1;
        continue;
      }
      i++;
    } else if (c === ";" && depth === 0) {
      out.push({ kind: "stmt", start, end: i + 1 });
      i = start = i + 1;
      continue;
    } else {
      i++;
    }
  }
  if (css.slice(start, hi).trim()) out.push({ kind: "stmt", start, end: hi });
  return out;
}

const pkgPath = resolve(PKG, "package.json");
let pkg;
try {
  pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
} catch (error) {
  fail(`cannot read ${pkgPath} (${error.message}); is basecoat-css installed? Run: bun install`);
}
const componentsDir = resolve(PKG, "dist", "components");
const components = readdirSync(componentsDir)
  .filter((f) => f.endsWith(".css"))
  .map((f) => f.slice(0, -4));
for (const name of KEEP) {
  if (!components.includes(name)) {
    fail(`KEEP lists "${name}", but basecoat-css@${pkg.version} has no dist/components/${name}.css`);
  }
}

const titleCase = (name) =>
  name
    .split("-")
    .map((word) => word[0].toUpperCase() + word.slice(1))
    .join(" ");
/** Section title (lower-cased) -> component name. */
const sectionComponent = new Map(components.map((name) => [titleCase(name).toLowerCase(), name]));
for (const [title, name] of Object.entries(SECTION_OF)) sectionComponent.set(title.toLowerCase(), name);
const keepTitles = new Set(KEEP.map((name) => titleCase(name).toLowerCase()));
for (const [title, name] of Object.entries(SECTION_OF)) {
  if (KEEP.includes(name)) keepTitles.add(title.toLowerCase());
}

const packPath = resolve(PKG, "dist", "styles", `${STYLE_PACK}.css`);
if (!existsSync(packPath)) fail(`basecoat-css@${pkg.version} has no dist/styles/${STYLE_PACK}.css`);
const css = readFileSync(packPath, "utf8");

const kept = [];
const dropped = [];
const keptImports = [];
const unexpected = [];
let section; // { title, start, end } being accumulated
let layerBlocks = 0;
const preludeOf = (st) => css.slice(st.start, st.bodyLo - 1).trim();

function walk(lo, hi) {
  for (const st of parseLevel(css, lo, hi)) {
    if (st.kind === "comment") {
      const title = css.slice(st.start + 2, st.end - 2).replace(/\s+/g, " ").trim();
      if (!sectionComponent.has(title.toLowerCase())) {
        // Not a component header: an ordinary comment, stays with the surrounding section.
        if (section) section.end = st.end;
        continue;
      }
      section = { title, start: st.start, end: st.end };
      (keepTitles.has(title.toLowerCase()) ? kept : dropped).push(section);
    } else if (st.kind === "rule" && /^@layer\s+components$/.test(preludeOf(st))) {
      layerBlocks++;
      walk(st.bodyLo, st.bodyHi);
    } else if (section) {
      section.end = st.end;
    } else {
      // Before the first section header: the pack's own imports.
      const text = css.slice(st.start, st.end).trim();
      const importPath = /^@import\s+["']\.\/(.+?)(?:\.css)?["']\s*;?$/.exec(text);
      if (!importPath) {
        unexpected.push(text);
      } else if (KEEP.includes(importPath[1].split("/").pop())) {
        keptImports.push(`@import "basecoat-css/styles/${importPath[1]}";`);
      }
      // Imports of components we do not keep are dropped.
    }
  }
}
walk(0, css.length);
if (layerBlocks !== 1) fail(`expected one "@layer components" block in dist/styles/${STYLE_PACK}.css, found ${layerBlocks}`);

const withoutSection = KEEP.filter(
  (name) => !kept.some((s) => sectionComponent.get(s.title.toLowerCase()) === name),
);
// A missing section means the pack renamed or merged it; fail loudly instead of shipping a component without its look.
const unexpectedMissing = withoutSection.filter((name) => !NO_STYLE_SECTION.includes(name));
if (unexpectedMissing.length) {
  fail(`no style section found in dist/styles/${STYLE_PACK}.css for: ${unexpectedMissing.join(", ")}`);
}

const out = [
  `/* Generated by scripts/basecoat-slice.mjs from basecoat-css@${pkg.version} — do not edit by hand.`,
  `   Keeps only the components this site uses; re-run the script after upgrading basecoat-css. */`,
  `@import "basecoat-css/base/base.css";`,
  ...KEEP.map((name) => `@import "basecoat-css/components/${name}.css";`),
  ...keptImports,
  ...unexpected,
  ``,
  `@layer components {`,
  ...kept.map((s) => css.slice(s.start, s.end).trimEnd()),
  `}`,
  ``,
].join("\n");

const rel = OUT.slice(ROOT.length + 1);
if (process.argv.includes("--check")) {
  const current = existsSync(OUT) ? readFileSync(OUT, "utf8") : "";
  if (current !== out) {
    console.error(`${rel} is out of date with basecoat-css@${pkg.version}; run: bun run css:basecoat`);
    process.exit(1);
  }
  console.log(`${rel} is up to date (basecoat-css@${pkg.version})`);
} else {
  writeFileSync(OUT, out);
  console.log(`wrote ${rel}: ${out.length} bytes from basecoat-css@${pkg.version}`);
}
console.log(`  components: ${KEEP.join(", ")}`);
console.log(`  style sections kept: ${kept.map((s) => s.title).join(", ")}`);
if (withoutSection.length) console.log(`  no style section for: ${withoutSection.join(", ")}`);
console.log(`  style sections dropped: ${dropped.map((s) => s.title).join(", ")}`);
if (unexpected.length) console.warn(`  WARNING: unexpected statements outside sections: ${unexpected.join(" | ")}`);

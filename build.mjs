// Darkberry build.
//   node build.mjs [path/to/palette.json]
// Layer 1  src/palette.json            what each colour is
// Layer 2  src/roles.json              what each colour means (shared by every port)
// Layer 3  src/overrides/<port>.json   rare, logged, port-only exceptions
// Templates in src/ports/ reference roles (or palette names for
// structural chrome) inside {braces}. Literal hex values are a build error.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { rgb, toHsl, fromHsl, toOklch, contrast, deltaE } from "./lib/color.mjs";
import { indexRoles, flavourContext } from "./lib/resolve.mjs";
import { fillSettled, FILL_ON_BACKGROUND, TEXT_ON_FILL } from "./lib/derive.mjs";
import { Canvas } from "./lib/png.mjs";
import { loadTints, NON_ACCENT } from "./lib/tints.mjs";
import { makeColors } from "./vendor/claude-mod/make-colors.mjs";

const root = path.dirname(new URL(import.meta.url).pathname);
const read = (rel) => fs.readFileSync(path.resolve(root, rel), "utf8");
const readJson = (rel) => JSON.parse(read(rel));
// `node build.mjs --check [palette]` runs every check and writes nothing, so a tint
// can be verified without overwriting ports/, docs/ and palette.json with its output.
const CHECK_ONLY = process.argv.includes("--check");
const argPalette = process.argv.slice(2).find((a) => !a.startsWith("--"));
const out = (rel, data) => {
  if (CHECK_ONLY) return;
  const target = route(rel); if (!target) return;
  const f = path.join(root, target);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, typeof data === "string" || Buffer.isBuffer(data) ? data : JSON.stringify(data, null, 2) + "\n");
};

const P = readJson(argPalette || "src/palette.json");
const errors = [], warnings = [];
// ---------- tints ----------
// src/tints.json lists the default palette and the variants in src/variants/. A variant
// palette (it carries a `variant` block) builds under its own id and name, so
// cloudberry-mire.conf sits beside darkberry-mire.conf, into each port's <tint>/ subfolder.
// The default build runs every variant after itself; --no-tints skips that.
const TINTS = readJson("src/tints.json"); delete TINTS.$comment;
const TINT = P.variant ? P.variant.name : null;
if (TINT && !TINTS[TINT]) { console.error(`error: ${argPalette} is the variant "${TINT}", which src/tints.json does not list`); process.exit(1); }
if (TINT) { P.id = TINT; P.name = TINTS[TINT].name; }
const TINT_LIST = loadTints().map((t) => {
  if (t.id !== "darkberry" && t.pal.variant?.name !== t.id) errors.push(`src/variants/${t.id}.json is the variant "${t.pal.variant?.name}", not "${t.id}"`);
  return { ...t, colour: t.pal.flavours.mire.colors[t.swatch] || t.pal.flavours.mire.colors.tint };
});
// Where a tint's output goes. Ports keep each tint in a subfolder, except the two whose
// format holds every tint at once: VS Code's with-tints extension and the GIMP palette file.
// Everything outside ports/ (docs, assets, palette.json, README.md) belongs to the default build.
function route(rel) {
  if (!TINT) return rel;
  const m = rel.match(/^ports\/([^/]+)\/(.*)$/); if (!m) return null;
  const [, key, rest] = m;
  if (key === "vscode") return rest.startsWith("themes/") ? `ports/vscode/with-tints/${rest}` : null;
  if (key === "gpl") return rest === `${P.id}.gpl` ? rel : null;
  return `ports/${key}/${TINT}/${rest}`;
}
// Who the listings name (docs/COPY.md): the author is the palette's `author`; the publisher is
// the Marketplace and Open VSX account the VS Code extensions ship under, and its site.
const PUBLISHER = "Slacklab";
const PUBLISHER_URL = "https://www.slacklab.ca";
const words = (n) => ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen", "twenty"][n] ?? String(n); // listing copy spells small counts (docs/COPY.md)
const ROLES = readJson("src/roles.json");
const HEX_LITERAL = /#[0-9a-fA-F]{6}\b|#[0-9a-fA-F]{3}\b/;

// ---------- roles ----------
const roleIndex = indexRoles(ROLES);
const whyOf = (r) => { const w = r.why; return w && w.includes(".$why") ? ROLES[w.split(".")[0]]["$why"] : w; };
for (const [name, r] of Object.entries(roleIndex)) {
  if (r.catppuccin && r.catppuccin !== "=" && !whyOf(r)) errors.push(`role ${name} deviates from Catppuccin without a 'why'`);
  if (HEX_LITERAL.test(JSON.stringify(r.value))) errors.push(`role ${name} uses a literal hex value`);
}

// ---------- the fill equation (lib/derive.mjs) ----------
for (const [id, f] of Object.entries(P.flavours))
  if (!fillSettled(f.colors)) errors.push(`${f.name}: jam/onjam are not settled (jam ${FILL_ON_BACKGROUND}:1 on base, onjam ${TEXT_ON_FILL}:1 on jam); run node tools/settle.mjs`);
// ---------- per-flavour resolution (lib/resolve.mjs) ----------
const ctxs = Object.entries(P.flavours).map(([id, f]) => flavourContext(id, f, ROLES, roleIndex));
const usageRef = ctxs.find((x) => x.id === "mire") || ctxs.find((x) => x.f.dark) || ctxs[0];

// ---------- template filling ----------
const usage = {}; // palette colour -> { roles:Set, ports:{port:count} }
const vsThemes = {}; // slug -> the VS Code theme object, for the with-tints edition
const note = (port, trace) => {
  for (const p of trace.palette) {
    usage[p] ??= { roles: new Set(), ports: {} };
    trace.roles.forEach((r) => usage[p].roles.add(r));
    usage[p].ports[port] = (usage[p].ports[port] || 0) + 1;
  }
};
const meta = (ctx) => ({
  FULL: `${P.name} ${ctx.f.name}`, NAME: P.name, NOTE: ctx.f.note, VERSION: P.version,
  // The public line (docs/COPY.md): the flavour's catalogue sentence, then Darkberry's own
  // image for the default tint or the tint's sentence for a tint, which repaints what the image names.
  DESCRIPTION: `${ctx.f.description} ${TINT ? TINTS[TINT].note : ctx.f.tagline}`,
  AUTHOR: P.author, PUBLISHER, PUBLISHER_URL, REPOSITORY: P.repository,
  SLUG: `${P.id}-${ctx.id}`, ID: P.id, SCHEME: ctx.f.dark ? "dark" : "light",
  FLAVOUR: ctx.f.name,
  HOMEPAGE: P.homepage,
  // Store-listing name and summary (addons.mozilla.org): "Cloudberry - Blackwater (A Darkberry
  // Tint)" and "Cloudberry tint of Darkberry - Blackwater: dark, neutrals leaned toward
  // cloudberry"; the default edition is "Darkberry - Blackwater" with the flavour's note.
  LISTING: TINT ? `${P.name} - ${ctx.f.name} (A ${TINTS.darkberry.name} Tint)` : `${P.name} - ${ctx.f.name}`,
  SUMMARY: TINT ? `${P.name} tint of ${TINTS.darkberry.name} - ${ctx.f.name}: ${tintNoteBody(ctx.f.note)}` : `${P.name} - ${ctx.f.name}: ${ctx.f.note}`,
  ISDARK: ctx.f.dark ? "true" : "false",
  ADWAITA: ctx.f.dark ? "-dark" : "", // Adwaita's dark and light stylesheets differ by this suffix
  ...accentHsl(ctx),
});
// A tint's flavour note reads "<Tint> tint of <Flavour>: <body> (base #hex)." (tools/variants.mjs
// writes it); the listing summary wants only the body.
const tintNoteBody = (n) => (n.match(/^\w+ tint of \w+: (.*?)(?: \(base #[0-9a-fA-F]{6}\))?\.?$/) || [, n])[1];
// Obsidian builds --color-accent and its hover shades out of these three, so a hex is not enough.
function accentHsl(ctx) {
  const [H, S, L] = toHsl(ctx.resolve("ui.accent")[0]);
  return { ACCENT_H: Math.round(H), ACCENT_S: `${Math.round(S * 100)}%`, ACCENT_L: `${Math.round(L * 100)}%` };
}
function fill(ctx, text, port) {
  if (HEX_LITERAL.test(text.replace(/%\w+%/g, ""))) errors.push(`${port}: template contains a literal hex value`);
  const M = meta(ctx);
  return text
    .replace(/%(\w+)%/g, (_, k) => M[k] ?? `%${k}%`)
    .replace(/\{([^{}"\s]+)\}([0-9a-f]{2})?/g, (_, expr, alpha) => {
      try { const [hex, trace] = ctx.resolve(expr); if (ctx.id === usageRef.id) note(port, trace); return hex + (alpha || ""); }
      catch (e) { errors.push(`${port}: ${e.message}`); return "#000000"; }
    });
}
// A port with no src/overrides/<port>.json has no overrides.
const overridesOf = (port) => { const rel = `src/overrides/${port}.json`; return fs.existsSync(path.join(root, rel)) ? readJson(rel).overrides || [] : []; };
function applyOverrides(port, kind, content, ctx) {
  const list = overridesOf(port);
  for (const o of list) {
    if (!o.why) errors.push(`override ${port}/${o.key} has no 'why'`);
    if (HEX_LITERAL.test(o.value)) errors.push(`override ${port}/${o.key} uses a literal hex value`);
    const v = fill(ctx, o.value, port);
    if (kind === "lines") {
      const re = new RegExp(`^(${o.key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*=?\\s*).*$`, "m");
      if (!re.test(content)) errors.push(`override ${port}/${o.key}: key not found`);
      content = content.replace(re, (_, lead) => lead + v);
    } else if (kind === "plist") {
      // A tmTheme key is `lineHighlight` for the settings block, or `<rule name>/foreground`
      // for one of the scope rules; the value replaces the <string> that follows the key.
      const [rule, key] = o.key.includes("/") ? o.key.split("/") : [null, o.key];
      const start = rule ? content.indexOf(`<string>${rule}</string>`) : 0;
      const re = new RegExp(`(<key>${key}</key>\\s*<string>)[^<]*(</string>)`);
      const m = start >= 0 ? re.exec(content.slice(start)) : null;
      if (!m) errors.push(`override ${port}/${o.key}: key not found`);
      else content = content.slice(0, start) + content.slice(start).replace(re, `$1${v}$2`);
    } else content[o.key] = v;
  }
  return content;
}

// ---------- ports ----------
const kittyT = read("src/ports/kitty.conf"), ghosttyT = read("src/ports/ghostty"), firefoxT = read("src/ports/firefox.json");
const alacrittyT = read("src/ports/alacritty.toml");
const obsidianT = read("src/ports/obsidian.css"), obsidianManifestT = read("src/ports/obsidian.json");
const kdeT = read("src/ports/kde.colors"), konsoleT = read("src/ports/konsole.colorscheme");
const nimbalystT = read("src/ports/nimbalyst.json"), microT = read("src/ports/micro.micro");
const claudeCodeT = read("src/ports/claude-code.json");
const claudeAppT = read("src/ports/claude-app.json"), claudeAppJs = read("src/ports/claude-app.js");
const t3codeT = read("src/ports/t3code.json"), thunderbirdT = read("src/ports/thunderbird.json"), thunderbirdCss = read("src/ports/thunderbird.css");
const darkReaderT = read("src/ports/dark-reader.txt");
const kateT = read("src/ports/kate.theme"), chromeT = read("src/ports/chrome.json");
const nppT = read("src/ports/notepadpp.xml"), batT = read("src/ports/bat.tmTheme");
const neovimT = read("src/ports/neovim.lua");
const starshipT = read("src/ports/starship.toml"), lsdT = read("src/ports/lsd.yaml"), bordersT = read("src/ports/borders.sh");
// JankyBorders takes 0xAARRGGBB, so the filled hex gets an opaque alpha prefix.
const toArgb = (text) => text.replace(/#([0-9a-f]{6})\b/g, (_, h) => `0xff${h}`);
const lsColorsT = read("src/ports/ls-colors.txt");
const tmuxT = read("src/ports/tmux.conf");
const tinted8T = read("src/ports/tinted8.yaml"), base24T = read("src/ports/base24.yaml");
const gtk3T = read("src/ports/gtk-3.0.scss"), gtk4T = read("src/ports/gtk-4.0.scss"), darktableT = read("src/ports/darktable.css"), gimpT = read("src/ports/gimp.css");
const btopT = read("src/ports/btop.theme");
// Union (KDE Plasma 6.8+): Breeze's own Union style from vendor/union-breeze/, made
// independent of the active colour scheme. Every custom-color("kcolorscheme", ...) lookup
// becomes a var(--kcs-...) that the template defines, and UNION_REWRITES makes the few
// changes a variable cannot. The vendored text is the same for every flavour, so it is
// transformed once; only darkberry.css (the filled template) differs per flavour.
const unionT = read("src/ports/union.css");
const UNION_VENDOR = "vendor/union-breeze/contents";
const UNION_REWRITES = [
  // [file, pattern, replacement, places it must change, why]
  ["css/style.css", /^@import "variables\.css";$/m, '@import "darkberry.css";\n\n@import "variables.css";', 1,
    "the --kcs-* variables have to exist before Breeze's own variables read them"],
  ["css/tabs.css", /^(\s*border-(?:top|bottom|left|right)-color: )var\(--highlight-color\);$/gm, "$1var(--tab-indicator-color);", 4,
    "the active tab's stripe is the tab indicator in every Darkberry port, not the selection fill"],
  ["css/tabs.css", /^(\s*--tab-highlight-border: var\(--tab-highlight-size\) solid )var\(--highlight-color\);$/m, "$1var(--tab-indicator-color);", 1,
    "the same stripe on Qt Widgets tab bars"],
  ["css/*", /(outline: \d+px solid |--focus-outline: 2px solid |--button-focus: 2px solid )var\(--(?:button-active-)?focus-color\);/g, "$1var(--focus-ring-color);", 5,
    "Breeze draws focus rings at 30% of the focus colour, under the 3:1 that ui.focus has to reach"],
];
const unionVendor = (() => {
  const files = {}, base = path.join(root, UNION_VENDOR);
  const walkDir = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) walkDir(f); else files[path.relative(base, f)] = fs.readFileSync(f); } };
  walkDir(base);
  const defined = new Set([...unionT.matchAll(/^\s*(--kcs-[\w-]+):/gm)].map((m) => m[1])), used = new Set();
  for (const [f, buf] of Object.entries(files)) {
    if (!f.endsWith(".css")) continue;
    files[f] = buf.toString("utf8").replace(/custom-color\(\s*"kcolorscheme"\s*,\s*"(\w+)"\s*,\s*"(\w+)"\s*,\s*"(\w+)"\s*,\s*"(\w+)"\s*\)/g, (_, ...parts) => {
      const name = `--kcs-${parts.slice(0, 4).join("-")}`; used.add(name);
      if (!defined.has(name)) errors.push(`union: ${f} looks up ${name.slice(6)} in the colour scheme, and src/ports/union.css does not define ${name}`);
      return `var(${name})`;
    });
    if (/custom-color\(/.test(files[f])) errors.push(`union: ${f} has a custom-color() lookup build.mjs does not recognise`);
  }
  for (const name of defined) if (!used.has(name)) errors.push(`union: src/ports/union.css defines ${name}, which Breeze no longer looks up`);
  for (const [glob, re, to, want, why] of UNION_REWRITES) {
    let n = 0;
    for (const f of Object.keys(files).filter((f) => glob.endsWith("*") ? f.startsWith(glob.slice(0, -1)) && f.endsWith(".css") : f === glob))
      files[f] = files[f].replace(re, (...m) => { n++; return to.replace(/\$(\d)/g, (_, i) => m[i]); });
    if (n !== want) errors.push(`union: the rewrite in ${glob} (${why}) changed ${n} places, not ${want}; Breeze has changed, so check the rewrite against vendor/union-breeze/`);
  }
  return files;
})();
// Union 6.8's CSS parser (cxx-rust-cssparser 1.1.0) keeps one table of custom properties per
// process, and the first style to define a name wins. So an app that loads two Darkberry
// styles, such as the Application Style page drawing its previews, paints them all in one
// flavour. Prefixing every custom property a style defines with the style's id keeps the
// twenty styles apart. Upstream scopes them per stylesheet from cxx-rust-cssparser 8556191,
// after 1.1.0; this can go once Plasma ships a release with it.
const scopeUnionVars = (id, files) => {
  const css = Object.entries(files).filter(([f]) => f.endsWith(".css")).map(([f, d]) => [f, Buffer.isBuffer(d) ? d.toString("utf8") : d]);
  const defined = new Set();
  for (const [, text] of css) for (const m of text.matchAll(/(?:@property\s+|(?:^|[{;])\s*)(--[a-z][\w-]*)\s*(?=[:{])/gm)) defined.add(m[1]);
  const scoped = { ...files };
  for (const [f, text] of css) {
    scoped[f] = text.replace(/(?<![\w-])--[a-z][\w-]*(?![\w-])/g, (name) => defined.has(name) ? `--${id}-${name.slice(2)}` : name);
    const code = scoped[f].replace(/\/\*[\s\S]*?\*\//g, "");
    for (const m of code.matchAll(new RegExp(`(?<![\\w-])--(?!${id}-)[a-z][\\w-]*`, "g"))) errors.push(`union: ${f} uses ${m[0]}, which no file in the ${id} style defines`);
  }
  return scoped;
};
// KDE and Konsole take decimal triplets, not hex, so the filled text is converted at the end.
const to256 = (text) => text.replace(/"#([0-9a-f]{6})"/g, (_, h) => {
  const [r, g, b] = rgb("#" + h).map((v) => v * 255), steps = [0, 95, 135, 175, 215, 255];
  const near = (v) => steps.reduce((best, s, i) => Math.abs(s - v) < Math.abs(steps[best] - v) ? i : best, 0);
  const cube = [near(r), near(g), near(b)], cubeRgb = cube.map((i) => steps[i]);
  const grey = Math.round(Math.min(23, Math.max(0, ((r + g + b) / 3 - 8) / 10))), greyV = 8 + grey * 10;
  const dist = (x) => (x[0] - r) ** 2 + (x[1] - g) ** 2 + (x[2] - b) ** 2;
  return String(dist([greyV, greyV, greyV]) < dist(cubeRgb) ? 232 + grey : 16 + 36 * cube[0] + 6 * cube[1] + cube[2]);
});
const toBareHex = (text) => text.replace(/"#([0-9a-f]{6})"/g, (_, h) => `"${h.toUpperCase()}"`);
const toRgbArrays = (text) => text.replace(/"#([0-9a-f]{6})"/g, (_, h) => "[" + rgb("#" + h).map((v) => Math.round(v * 255)).join(", ") + "]");
// LS_COLORS is one colon-joined string, so its port is a table (patterns, value,
// optional trailing note) that gets compiled rather than written out as-is. By the
// time this runs fill() has turned every {role} into a hex, which SGR cannot take.
const sgr = (hex) => "38;2;" + rgb(hex).map((v) => Math.round(v * 255)).join(";");
const WRAP = 96;
// The GTK templates are whole SCSS stylesheets over GTK's own Adwaita partials in
// vendor/adwaita-gtk3 and vendor/adwaita-gtk4, compiled with sassc and the flags GTK's
// build uses, so an unchanged template reproduces GTK's stylesheet byte for byte. Dart
// Sass does not: it drops @extend selectors and writes colours GTK 3 cannot parse.
// --check fills the templates (so their checks run) but compiles nothing.
function compileGtk(scss, version) {
  if (CHECK_ONLY) return null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "darkberry-gtk-")), entry = path.join(dir, "gtk.scss");
  try {
    fs.writeFileSync(entry, scss);
    const css = execFileSync("sassc", ["-M", "-t", "compact", "-I", path.join(root, `vendor/adwaita-gtk${version}`), entry], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return css.replace(/^\/\*[\s\S]*?\*\//, scss.match(/^\/\*[\s\S]*?\*\//)[0]); // compact style folds the header onto one line
  } catch (e) {
    errors.push(e.code === "ENOENT" ? "gtk: sassc is not installed (brew install sassc, apt install sassc); the GTK port is compiled with it"
      : `gtk: sassc failed on gtk-${version}.0: ${String(e.stderr || e.message).trim()}`);
    return null;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
// GTK draws the knob of a scale with marks (and GTK 4 the touch text handles) from PNGs
// in Adwaita's greys. Each is a fill, a one-pixel edge and a black drop shadow, and its
// states shift those shades a little. Every pixel keeps its place on the line from
// Default's edge grey to its fill grey, drawn again from `edge` to `fill`, and may run a
// quarter of the way past either end (a hover a shade lighter, a pressed edge a shade
// darker); a coloured pixel (GTK 3's blue pressed edge) is edge; the shadow passes through. A disabled knob is drawn at half opacity, as GTK
// fades disabled widgets. The shapes and the margins GTK sizes for them stay as drawn.
const GTK_KNOB_REF = { 3: { dark: ["#131314", "#343435"], light: ["#c5c0ba", "#fcfcfc"] }, 4: { dark: ["#202020", "#393939"], light: ["#b9b1a9", "#f4f4f4"] } };
function recolourKnob(buf, version, dark, edge, fill, disabled) {
  const cv = Canvas.decode(buf), lum = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const [e0, f0] = GTK_KNOB_REF[version][dark ? "dark" : "light"].map((h) => lum(...Canvas.hex(h)));
  const E = Canvas.hex(edge), F = Canvas.hex(fill), p = cv.px;
  for (let i = 0; i < p.length; i += 4) {
    if (!p[i + 3] || (p[i + 3] < 128 && Math.max(p[i], p[i + 1], p[i + 2]) < 8)) continue; // empty, or shadow
    const coloured = Math.max(p[i], p[i + 1], p[i + 2]) - Math.min(p[i], p[i + 1], p[i + 2]) > 40;
    const t = coloured ? 0 : Math.max(-0.25, Math.min(1.25, (lum(p[i], p[i + 1], p[i + 2]) - e0) / (f0 - e0)));
    for (let k = 0; k < 3; k++) p[i + k] = Math.max(0, Math.min(255, Math.round(E[k] + (F[k] - E[k]) * t)));
    if (disabled) p[i + 3] = Math.round(p[i + 3] / 2);
  }
  return cv.png();
}
function toLsColors(text) {
  const lines = [];
  let first = true;
  for (const raw of text.split("\n")) {
    const t = raw.trim();
    if (!t || t.startsWith("#")) { lines.push(raw.trimEnd()); continue; }
    const toks = t.split(/\s+/);
    const vi = toks.findIndex((x) => /#[0-9a-f]{6}/.test(x));
    const value = toks[vi].replace(/#([0-9a-f]{6})/, (_, h) => sgr("#" + h));
    const note = toks.slice(vi + 1).join(" ");
    const entries = toks.slice(0, vi).map((p) => `${p}=${value}`);
    // A continuation inside double quotes swallows the newline but keeps every
    // space after it, so wrapped lines have to start hard against the margin.
    // ${LS_COLORS}, never $LS_COLORS: zsh reads `$LS_COLORS:st=` as the :s history
    // modifier and dies with "bad substitution". Six of the type keys start with a
    // modifier letter, so the braces are load-bearing.
    let body = first ? "LS_COLORS=\"" : "LS_COLORS=\"${LS_COLORS}:";
    const parts = [];
    for (const e of entries) {
      if (body.length + e.length + 1 > WRAP && !body.endsWith(":") && !body.endsWith("\"")) { parts.push(body + ":\\"); body = ""; }
      body += (body === "" || body.endsWith(":") || body.endsWith("\"") ? "" : ":") + e;
    }
    parts.push(body + "\"" + (note ? `  # ${note}` : ""));
    lines.push(parts.join("\n"));
    first = false;
  }
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n\nexport LS_COLORS\n";
}
// The two Tinted Theming schemes carry a trailing note on some lines. Aligning
// it here rather than in the template is the only way it lands straight: a role
// name and the hex it resolves to are different lengths.
const alignYamlNotes = (text) => {
  const lines = [], block = [];
  const flush = () => {
    const w = Math.max(0, ...block.map(([code]) => code.length));
    for (const [code, note] of block.splice(0)) lines.push(code.padEnd(w) + "  " + note);
  };
  for (const line of text.split("\n")) {
    const m = /^(\s*[\w.-]+: "#[0-9a-f]{6}")\s+(#.*)$/.exec(line);
    if (m) block.push([m[1], m[2]]); else { flush(); lines.push(line); }
  }
  flush();
  return lines.join("\n");
};
const toTriplets = (text) => text.replace(/#([0-9a-f]{6})/g, (_, h) => rgb("#" + h).map((v) => Math.round(v * 255)).join(","));
const vscodeT = read("src/ports/vscode.json");

// VS Code lint: syntax colours and key UI colours must go through roles
const VS = JSON.parse(vscodeT);
const mustBeRole = ["editor.background", "editorCursor.foreground", "terminalCursor.foreground", "focusBorder", "textLink.foreground",
  "badge.background", "badge.foreground", "button.foreground", "editorError.foreground", "editorWarning.foreground", "editorInfo.foreground",
  "gitDecoration.addedResourceForeground", "terminal.background", "terminal.selectionBackground", ...Object.keys(VS.colors).filter((k) => k.startsWith("terminal.ansi"))];
for (const k of mustBeRole) if (!/^\{(ui|syntax|ansi)\./.test(VS.colors[k] || "")) errors.push(`vscode: ${k} must reference a role`);
// One meaning, one role, in every port. These keys carry a shared meaning
// (selection, current line, fill, focus, emphasis, text on an error fill), so a
// port that reaches past the role for a palette mix is a drift, not a style.
const mustBe = (port, text, key, want, re) => { if (!re.test(text)) errors.push(`${port}: ${key} must be ${want}`); };
mustBe("vscode", VS.colors["editor.selectionBackground"], "editor.selectionBackground", "{ui.selection}", /^\{ui\.selection\}/);
mustBe("vscode", VS.colors["selection.background"], "selection.background", "{ui.selection}", /^\{ui\.selection\}/);
mustBe("vscode", VS.colors["editor.lineHighlightBackground"], "editor.lineHighlightBackground", "{ui.line.current}", /^\{ui\.line\.current\}/);
mustBe("vscode", VS.colors["button.background"], "button.background", "{ui.fill}", /^\{ui\.fill\}/);
mustBe("vscode", VS.colors["tab.activeBorderTop"], "tab.activeBorderTop", "an opaque {ui.tab.indicator}", /^\{ui\.tab\.indicator\}$/);
mustBe("konsole", konsoleT, "[ForegroundIntense]", "{ui.text} (Konsole draws bold with it)", /\[ForegroundIntense\]\nColor=\{ui\.text\}/);
mustBe("alacritty", alacrittyT, "[colors.selection]", "{ui.selection} under {ui.text}", /\[colors\.selection\]\ntext = "\{ui\.text\}"\nbackground = "\{ui\.selection\}"/);
mustBe("alacritty", alacrittyT, "[colors.cursor]", "{ui.cursor} over {ui.cursor.text}", /\[colors\.cursor\]\ntext = "\{ui\.cursor\.text\}"\ncursor = "\{ui\.cursor\}"/);
mustBe("alacritty", alacrittyT, "[colors.search.focused_match]", "{ui.mark1} under {ui.mark.text}", /\[colors\.search\.focused_match\]\nforeground = "\{ui\.mark\.text\}"\nbackground = "\{ui\.mark1\}"/);
mustBe("alacritty", alacrittyT, "bright_foreground", "{ui.text} (Alacritty draws bold with it)", /^bright_foreground = "\{ui\.text\}"$/m);
mustBe("alacritty", alacrittyT, "[colors.footer_bar]", "{ui.text} on {ui.pane.secondary} (a status bar)", /\[colors\.footer_bar\]\nforeground = "\{ui\.text\}"\nbackground = "\{ui\.pane\.secondary\}"/);
mustBe("kde", kdeT, "DecorationFocus", "{ui.focus}", /^DecorationFocus=\{ui\.focus\}$/m);
mustBe("kde", kdeT, "DecorationHover", "{ui.accent}", /^DecorationHover=\{ui\.accent\}$/m);
mustBe("alacritty", alacrittyT, "[colors.search.matches]", "{ui.search.matches} under {ui.text}", /\[colors\.search\.matches\]\nforeground = "\{ui\.text\}"\nbackground = "\{ui\.search\.matches\}"/);
mustBe("tmux", tmuxT, "copy-mode-match-style", "{ui.search.matches}", /^set -g copy-mode-match-style "bg=\{ui\.search\.matches\}"/m);
mustBe("kate", kateT, "SearchHighlight", "{ui.search.matches}", /"SearchHighlight": "\{ui\.search\.matches\}"/);
mustBe("kate", kateT, "BracketMatching", "{ui.line.current}", /"BracketMatching": "\{ui\.line\.current\}"/);
mustBe("micro", microT, "hlsearch", "{ui.text} on {ui.search.matches}", /^color-link hlsearch "\{ui\.text\},\{ui\.search\.matches\}"/m);
mustBe("micro", microT, "match-brace", "{ui.accent} on {ui.line.current}", /^color-link match-brace "\{ui\.accent\},\{ui\.line\.current\}"/m);
mustBe("neovim", neovimT, "MatchParen", "{ui.accent} bold on {ui.line.current}", /^H\.MatchParen = \{ fg = "\{ui\.accent\}", bg = "\{ui\.line\.current\}", bold = true \}/m);
mustBe("kate", kateT, "CurrentLine", "{ui.line.current}", /"CurrentLine": "\{ui\.line\.current\}"/);
mustBe("micro", microT, "error", "{ui.on.error} on {ui.error}", /^color-link error "\{ui\.on\.error\},\{ui\.error\}"/m);
mustBe("micro", microT, "error-message", "{ui.on.error} on {ui.error}", /^color-link error-message "\{ui\.on\.error\},\{ui\.error\}"/m);
mustBe("neovim", neovimT, "Visual", "{ui.selection}", /^H\.Visual = \{ bg = "\{ui\.selection\}" \}$/m);
mustBe("neovim", neovimT, "CursorLine", "{ui.line.current}", /^H\.CursorLine = \{ bg = "\{ui\.line\.current\}" \}$/m);
mustBe("neovim", neovimT, "CurSearch", "{ui.mark.text} on {ui.mark1}", /^H\.CurSearch = \{ fg = "\{ui\.mark\.text\}", bg = "\{ui\.mark1\}" \}$/m);
mustBe("neovim", neovimT, "PmenuSel", "{ui.on.fill} on {ui.fill}", /^H\.PmenuSel = \{ fg = "\{ui\.on\.fill\}", bg = "\{ui\.fill\}" \}$/m);
mustBe("neovim", neovimT, "ErrorMsg", "{ui.on.error} on {ui.error}", /^H\.ErrorMsg = \{ fg = "\{ui\.on\.error\}", bg = "\{ui\.error\}"/m);
mustBe("neovim", neovimT, "TabLineSel", "{ui.tab.active} underlined in {ui.tab.indicator}", /^H\.TabLineSel = \{ fg = "\{ui\.text\}", bg = "\{ui\.tab\.active\}", underline = true, sp = "\{ui\.tab\.indicator\}" \}$/m);
mustBe("neovim", neovimT, "Cursor", "{ui.cursor.text} on {ui.cursor}", /^H\.Cursor = \{ fg = "\{ui\.cursor\.text\}", bg = "\{ui\.cursor\}" \}$/m);
mustBe("dark-reader", darkReaderT, "Selection", "{ui.selection}", /^Selection = \{ui\.selection\}$/m);
mustBe("dark-reader", darkReaderT, "Background and Text", "{ui.background} and {ui.text}", /^Background = \{ui\.background\}\nText = \{ui\.text\}$/m);
mustBe("t3code", t3codeT, "terminalSelection", "{ui.selection}", /"terminalSelection": "\{ui\.selection\}"/);
mustBe("t3code", t3codeT, "sidebarRowSelected", "{ui.selection} (the sidebar paints its own text over it)", /"sidebarRowSelected": "\{ui\.selection\}"/);
mustBe("t3code", t3codeT, "messageAction", "{ui.fill} under {ui.on.fill}", /"messageAction": "\{ui\.fill\}",\n\s*"messageActionForeground": "\{ui\.on\.fill\}"/);
mustBe("t3code", t3codeT, "focus", "{ui.focus}", /"focus": "\{ui\.focus\}"/);
mustBe("t3code", t3codeT, "terminalCursor", "{ui.cursor}", /"terminalCursor": "\{ui\.cursor\}"/);
mustBe("t3code", t3codeT, "errorForeground", "{ui.error} on {ui.error.surface}", /"errorForeground": "\{ui\.error\}",\n\s*"errorSurface": "\{ui\.error\.surface\}"/);
mustBe("claude-code", claudeCodeT, "text", "{ui.text}", /"text": "\{ui\.text\}"/);
mustBe("claude-code", claudeCodeT, "selectionBg", "{ui.selection}", /"selectionBg": "\{ui\.selection\}"/);
mustBe("claude-code", claudeCodeT, "status", "{ui.success}, {ui.error}, {ui.warning}", /"success": "\{ui\.success\}",\n\s*"error": "\{ui\.error\}",\n\s*"warning": "\{ui\.warning\}"/);
mustBe("claude-code", claudeCodeT, "diff lines", "{ui.diff.added} and {ui.diff.removed}", /"diffAdded": "\{ui\.diff\.added\}",\n\s*"diffRemoved": "\{ui\.diff\.removed\}"/);
mustBe("claude-code", claudeCodeT, "inverseText", "{ui.on.error} (text on any status fill)", /"inverseText": "\{ui\.on\.error\}"/);
mustBe("claude-code", claudeCodeT, "promptBorder", "{ui.border.inactive}", /"promptBorder": "\{ui\.border\.inactive\}"/);
mustBe("claude-app", claudeAppT, "page", "{ui.background}, or {ui.pane.secondary} on Wisp", /"dark": \{ "surface-0": "\{ui\.background\}".*\n\s*"light": \{ "surface-0": "\{ui\.pane\.secondary\}", "surface-1": "\{ui\.background\}"/);
mustBe("claude-app", claudeAppT, "text", "{ui.text}", /"text-primary": "\{ui\.text\}"/);
mustBe("claude-app", claudeAppT, "status", "{ui.error}, {ui.success}, {ui.warning}", /"danger": "\{ui\.error\}",\n\s*"success": "\{ui\.success\}",\n\s*"warning": "\{ui\.warning\}"/);
mustBe("claude-app", claudeAppT, "diff marks", "{ui.success}, {syntax.diff.removed}, {ui.warning}", /"added": "\{ui\.success\}",\n\s*"removed": "\{syntax\.diff\.removed\}",\n\s*"modified": "\{ui\.warning\}"/);
mustBe("thunderbird", thunderbirdT, "sidebar_highlight", "{ui.fill} under {ui.on.fill} (Thunderbird's row selection and primary buttons)", /"sidebar_highlight": "\{ui\.fill\}",\n\s*"sidebar_highlight_text": "\{ui\.on\.fill\}"/);
mustBe("thunderbird", thunderbirdT, "popup_highlight", "{ui.fill} under {ui.on.fill}", /"popup_highlight": "\{ui\.fill\}",\n\s*"popup_highlight_text": "\{ui\.on\.fill\}"/);
mustBe("thunderbird", thunderbirdT, "toolbar_field_highlight", "{ui.selection} under {ui.text}", /"toolbar_field_highlight": "\{ui\.selection\}",\n\s*"toolbar_field_highlight_text": "\{ui\.text\}"/);
mustBe("thunderbird", thunderbirdT, "toolbar_field_border_focus", "{ui.focus} (Thunderbird's focus outline)", /"toolbar_field_border_focus": "\{ui\.focus\}"/);
mustBe("thunderbird", thunderbirdT, "tab_line", "an opaque {ui.tab.indicator}", /"tab_line": "\{ui\.tab\.indicator\}"/);
mustBe("thunderbird", thunderbirdT, "link_color", "{ui.link}", /"link_color": "\{ui\.link\}"/);
mustBe("t3code", t3codeT, "accent", "{ui.accent} under {ui.on.accent}", /"accent": "\{ui\.accent\}",\n\s*"accentForeground": "\{ui\.on\.accent\}"/);
for (const [v, t] of [[3, gtk3T], [4, gtk4T]]) {
  mustBe(`gtk-${v}.0`, t, "$selected_bg_color", "{ui.fill} under {ui.on.fill} (rows, buttons, progress bars)", /^\$selected_fg_color: \{ui\.on\.fill\};\n\$selected_bg_color: \{ui\.fill\};$/m);
  mustBe(`gtk-${v}.0`, t, "$checkradio_bg_color", "{ui.accent} under {ui.on.accent}", /^\$checkradio_bg_color: \{ui\.accent\};\n\$checkradio_fg_color: \{ui\.on\.accent\};$/m);
  mustBe(`gtk-${v}.0`, t, "$tab_indicator_color", "an opaque {ui.tab.indicator}", /^\$tab_indicator_color: \{ui\.tab\.indicator\};$/m);
  mustBe(`gtk-${v}.0`, t, "$link_color", "{ui.link}", /^\$link_color: \{ui\.link\};$/m);
}
mustBe("gtk-3.0", gtk3T, "$text_selection_bg_color", "{ui.selection} under {ui.text}", /^\$text_selection_bg_color: \{ui\.selection\};\n\$text_selection_fg_color: \{ui\.text\};$/m);
for (const [v, t] of [[3, gtk3T], [4, gtk4T]]) mustBe(`gtk-${v}.0`, t, "$control_edge_color", "{ui.accent} (build.mjs edges the PNG knobs with the same role)", /^\$control_edge_color: \{ui\.accent\};$/m);
mustBe("gtk-3.0", gtk3T, "$focus_color", "{ui.focus}", /^\$focus_color: \{ui\.focus\};$/m);
mustBe("gtk-4.0", gtk4T, "$selected_text_bg_color", "{ui.selection}", /^\$selected_text_bg_color: \{ui\.selection\};$/m);
mustBe("gtk-4.0", gtk4T, "$focus_border_color", "{ui.focus}", /^\$focus_border_color: \{ui\.focus\};$/m);
mustBe("neovim", neovimT, "Underlined", "{ui.link}", /^H\.Underlined = \{ fg = "\{ui\.link\}", underline = true \}$/m);
mustBe("neovim", neovimT, "DiffAdd", "{ui.diff.added}", /^H\.DiffAdd = \{ bg = "\{ui\.diff\.added\}" \}$/m);
mustBe("neovim", neovimT, "DiffDelete", "{syntax.diff.removed} on {ui.diff.removed}", /^H\.DiffDelete = \{ fg = "\{syntax\.diff\.removed\}", bg = "\{ui\.diff\.removed\}" \}$/m);
mustBe("neovim", neovimT, "terminal_color_*", "{ansi.N}, as kitty", /^vim\.g\.terminal_color_(\d+) = "\{ansi\.\1\}"$/m);
mustBe("lsd", to256(fill(ctxs[0], lsdT, "lsd-check")), "256 companion", "free of hex strings", /^(?![\s\S]*"#[0-9a-f]{6}")/);
mustBe("btop", btopT, "main_bg", "{ui.background}", /^theme\[main_bg\]="\{ui\.background\}"$/m);
mustBe("btop", btopT, "main_fg", "{ui.text}", /^theme\[main_fg\]="\{ui\.text\}"$/m);
mustBe("btop", btopT, "selected_bg", "{ui.fill} (a row selection)", /^theme\[selected_bg\]="\{ui\.fill\}"$/m);
mustBe("btop", btopT, "selected_fg", "{ui.on.fill}", /^theme\[selected_fg\]="\{ui\.on\.fill\}"$/m);
mustBe("btop", btopT, "followed_bg", "{ui.mark1}", /^theme\[followed_bg\]="\{ui\.mark1\}"$/m);
mustBe("btop", btopT, "followed_fg", "{ui.mark.text}", /^theme\[followed_fg\]="\{ui\.mark\.text\}"$/m);
mustBe("btop", btopT, "temp gradient", "{ui.success} > {ui.warning} > {ui.error}", /^theme\[temp_start\]="\{ui\.success\}"\ntheme\[temp_mid\]="\{ui\.warning\}"\ntheme\[temp_end\]="\{ui\.error\}"$/m);
mustBe("btop", btopT, "proc_banner_fg", "{ui.on.error} (text on the status fills)", /^theme\[proc_banner_fg\]="\{ui\.on\.error\}"$/m);
mustBe("btop", btopT, "div_line", "{ui.border.inactive}", /^theme\[div_line\]="\{ui\.border\.inactive\}"$/m);
// bat reads only foreground, gutterForeground and lineHighlight from the settings block;
// the rest is for the other syntect hosts (delta, Sublime), and must not drift either.
const batSetting = (k, want) => mustBe("bat", batT, k, want, new RegExp(`<key>${k}</key>\\s*<string>${want.replace(/[.{}]/g, "\\$&")}</string>`));
batSetting("selection", "{ui.selection}");
batSetting("lineHighlight", "{ui.line.current}");
batSetting("caret", "{ui.cursor}");
batSetting("findHighlight", "{ui.mark1}");
batSetting("findHighlightForeground", "{ui.mark.text}");
batSetting("gutterForeground", "{ui.text.subtle}");
batSetting("gutter", "{ui.pane.secondary}");
const batRule = (name, want) => mustBe("bat", batT, name, want, new RegExp(`<string>${name}</string>[\\s\\S]*?<key>foreground</key>\\s*<string>${want.replace(/[.{}]/g, "\\$&")}</string>`));
batRule("Markup links", "{syntax.link}");
batRule("Diff inserted", "{ui.success}");
batRule("Diff deleted", "{syntax.diff.removed}");
batRule("Diff changed", "{ui.warning}");
batRule("Invalid", "{syntax.error}");
mustBe("darktable", darktableT, "@import", "free of chunk-fonts.css (unreleased file; a missing @import drops the whole theme on 4.6 to 5.2)", /^(?![\s\S]*@import[^\n]*chunk-fonts)/);
mustBe("tmux", tmuxT, "mode-style", "{ui.selection} under {ui.text}", /^set -g mode-style "fg=\{ui\.text\},bg=\{ui\.selection\}"$/m);
mustBe("tmux", tmuxT, "window-status-current-style", "{ui.on.tab.indicator} on an opaque {ui.tab.indicator}", /^set -g window-status-current-style "fg=\{ui\.on\.tab\.indicator\},bg=\{ui\.tab\.indicator\}(,\w+)*"$/m);
mustBe("tmux", tmuxT, "status-left", "{ui.on.fill} on {ui.fill} (the session badge)", /^set -g status-left "#\[fg=\{ui\.on\.fill\},bg=\{ui\.fill\}/m);
mustBe("tmux", tmuxT, "menu-selected-style", "{ui.on.fill} on {ui.fill}", /^set -gq? menu-selected-style "fg=\{ui\.on\.fill\},bg=\{ui\.fill\}"$/m);
mustBe("tmux", tmuxT, "pane-active-border-style", "{ui.border.active}", /^set -g pane-active-border-style "fg=\{ui\.border\.active\}"$/m);
mustBe("tmux", tmuxT, "pane-border-style", "{ui.border.inactive}", /^set -g pane-border-style "fg=\{ui\.border\.inactive\}"$/m);
mustBe("union", unionT, "--kcs-active-selection-*", "{ui.fill} under {ui.on.fill} (Breeze's highlight: selected rows, pressed and checked controls)", /^\s*--kcs-active-selection-background-normal: \{ui\.fill\};\n\s*--kcs-active-selection-foreground-text: \{ui\.on\.fill\};$/m);
mustBe("union", unionT, "--kcs-active-view-background-normal", "{ui.background}", /^\s*--kcs-active-view-background-normal: \{ui\.background\};$/m);
mustBe("union", unionT, "--kcs-active-view-background-alternate", "{ui.row.alternate}", /^\s*--kcs-active-view-background-alternate: \{ui\.row\.alternate\};$/m);
mustBe("kde", kdeT, "[Colors:View] BackgroundAlternate", "{ui.row.alternate}", /\[Colors:View\]\nBackgroundAlternate=\{ui\.row\.alternate\}$/m);
mustBe("union", unionT, "--kcs-active-view-foreground-text", "{ui.text}", /^\s*--kcs-active-view-foreground-text: \{ui\.text\};$/m);
mustBe("union", unionT, "--kcs-active-*-decoration-focus", "{ui.focus}", /^(?![\s\S]*decoration-focus: (?!\{ui\.focus\};))/);
mustBe("union", unionT, "--focus-ring-color", "{ui.focus}", /^\s*--focus-ring-color: \{ui\.focus\};$/m);
mustBe("union", unionT, "--tab-indicator-color", "an opaque {ui.tab.indicator}", /^\s*--tab-indicator-color: \{ui\.tab\.indicator\};$/m);
mustBe("union", unionT, "status foregrounds and backgrounds", "{ui.success}/{ui.warning}/{ui.error} on their .surface roles", /--kcs-active-view-foreground-positive: \{ui\.success\};\n\s*--kcs-active-view-foreground-neutral: \{ui\.warning\};\n\s*--kcs-active-view-foreground-negative: \{ui\.error\};\n\s*--kcs-active-view-background-positive: \{ui\.success\.surface\};\n\s*--kcs-active-view-background-neutral: \{ui\.warning\.surface\};\n\s*--kcs-active-view-background-negative: \{ui\.error\.surface\};/);
mustBe("tmux", tmuxT, "copy-mode-current-match-style", "{ui.mark.text} on {ui.mark1}", /^set -g copy-mode-current-match-style "fg=\{ui\.mark\.text\},bg=\{ui\.mark1\}"$/m);

for (const t of VS.tokenColors) for (const v of [t.settings.foreground, t.settings.background].filter(Boolean))
  if (!/^\{syntax\./.test(v)) errors.push(`vscode: token rule "${t.name}" must use a syntax.* role (found ${v})`);

for (const ctx of ctxs) {
  const slug = `${P.id}-${ctx.id}`, full = `${P.name} ${ctx.f.name}`;
  out(`ports/kitty/${slug}.conf`, applyOverrides("kitty", "lines", fill(ctx, kittyT, "kitty"), ctx));
  out(`ports/tmux/${slug}.conf`, applyOverrides("tmux", "lines", fill(ctx, tmuxT, "tmux"), ctx));
  out(`ports/ghostty/${full}`, applyOverrides("ghostty", "lines", fill(ctx, ghosttyT, "ghostty"), ctx));
  out(`ports/alacritty/${slug}.toml`, applyOverrides("alacritty", "lines", fill(ctx, alacrittyT, "alacritty"), ctx));
  const ff = JSON.parse(fill(ctx, firefoxT, "firefox"));
  ff.theme.colors = applyOverrides("firefox", "json", ff.theme.colors, ctx);
  out(`ports/firefox/${ctx.id}/manifest.json`, ff);
  // A theme manifest is validated against a closed schema, where an unknown key such as
  // $comment fails the install as "corrupt"; the header stays in the template only.
  const tb = JSON.parse(fill(ctx, thunderbirdT, "thunderbird"));
  delete tb.$comment;
  tb.theme.colors = applyOverrides("thunderbird", "json", tb.theme.colors, ctx);
  out(`ports/thunderbird/${ctx.id}/manifest.json`, tb);
  out(`ports/thunderbird/${ctx.id}/theme.css`, fill(ctx, thunderbirdCss, "thunderbird"));
  const nb = JSON.parse(fill(ctx, nimbalystT, "nimbalyst"));
  nb.colors = applyOverrides("nimbalyst", "json", nb.colors, ctx);
  out(`ports/nimbalyst/${full}/theme.json`, nb);
  // T3 Code reads the id from the file name, so the slug is the name the reader keeps.
  // One file per dark flavour; the light flavour rides along as each file's `variants.light`,
  // because a T3 Code theme is picked once and shows a half per appearance.
  if (ctx.f.dark) {
    const t3 = JSON.parse(fill(ctx, t3codeT, "t3code"));
    t3.colors = applyOverrides("t3code", "json", t3.colors, ctx);
    const light = ctxs.find((c) => !c.f.dark);
    const lightColors = applyOverrides("t3code", "json", JSON.parse(fill(light, t3codeT, "t3code")).colors, light);
    out(`ports/t3code/${slug}.json`, { ...t3, variants: { light: lightColors } });
  }
  // Claude Code stores the file name as the theme's slug (custom:<slug>), so the slug is the name.
  const cc = JSON.parse(fill(ctx, claudeCodeT, "claude-code"));
  cc.overrides = applyOverrides("claude-code", "json", cc.overrides, ctx);
  out(`ports/claude-code/${slug}.json`, cc);
  // The Claude app: a Claude Code mod per dark flavour, with Wisp as its light half, as T3 Code.
  // The app's design system has about a hundred colour names; its own generator derives them
  // from the few the template sets, and says when the app would ignore the result.
  if (ctx.f.dark) {
    const { surfaces, text, roles, git } = JSON.parse(claudeAppT);
    const half = (c) => {
      const t = JSON.parse(fill(c, JSON.stringify({ anchors: { ...surfaces[c.f.dark ? "dark" : "light"], ...text }, roles, git }), "claude-app"));
      return { gray: { anchors: t.anchors }, roles: t.roles, git: t.git };
    };
    const { theme, problems } = makeColors({ label: full, light: half(ctxs.find((c) => !c.f.dark)), dark: half(ctx) });
    for (const p of problems) if (p.startsWith("Desktop won't paint")) errors.push(`claude-app: ${full}: ${p}`);
    out(`ports/claude-app/${slug}/.claude-plugin/plugin.json`, {
      name: slug, version: P.version, description: meta(ctx).DESCRIPTION, author: { name: P.author },
      homepage: P.homepage, repository: P.repository, license: "MIT",
    });
    out(`ports/claude-app/${slug}/hooks/hooks.json`, { modules: ["./register.js"] });
    out(`ports/claude-app/${slug}/hooks/register.js`, fill(ctx, claudeAppJs, "claude-app").replace("%COLORS%", () => JSON.stringify(theme, null, 2)));
  }
  // Dark Reader: dark flavours only, one settings sheet each, named as its Color Scheme list names them.
  // With a custom Selection it paints selected text white under HSL lightness 0.5 and black above,
  // whatever Text is, so the selection has to stay dark enough for white in every flavour and tint.
  if (ctx.f.dark) {
    const dr = applyOverrides("dark-reader", "lines", fill(ctx, darkReaderT, "dark-reader"), ctx);
    out(`ports/dark-reader/${full}.txt`, dr);
    const sel = /^Selection = (#[0-9a-f]{6})$/m.exec(dr)?.[1] || "#ffffff";
    if (toHsl(sel)[2] >= 0.5 || contrast("#ffffff", sel) < 4.5) errors.push(`dark-reader: ${full} Selection ${sel} must take white selected text at 4.5:1 or better (Dark Reader picks white or black by lightness)`);
  }
  out(`ports/micro/${slug}.micro`, applyOverrides("micro", "lines", fill(ctx, microT, "micro"), ctx));
  const kt = JSON.parse(fill(ctx, kateT, "kate"));
  kt["editor-colors"] = applyOverrides("kate", "json", kt["editor-colors"], ctx);
  out(`ports/kate/${slug}.theme`, kt);
  const cm = JSON.parse(fill(ctx, chromeT, "chrome"));
  cm.theme.colors = applyOverrides("chrome", "json", cm.theme.colors, ctx);
  out(`ports/chrome/${full}/manifest.json`, toRgbArrays(JSON.stringify(cm, null, 2) + "\n"));
  const lsdOut = applyOverrides("lsd", "lines", fill(ctx, lsdT, "lsd"), ctx);
  out(`ports/lsd/${slug}.yaml`, lsdOut);
  // lsd below 1.1 rejects hex strings and then drops the whole theme without a word
  // (Ubuntu 24.04 ships 1.0.0), so a companion file carries the nearest xterm-256 index.
  out(`ports/lsd/${slug}.256.yaml`, to256(lsdOut).replace(/^attributes:\n(?:[ #].*\n)+/m, "") // the attributes block is lsd 1.1+ too
    .replace("Install with:", "lsd 1.0 companion (nearest xterm-256 colours). Install with:").replace(`${slug}.yaml`, `${slug}.256.yaml`).replace(/# Needs lsd 1\.1 or newer[\s\S]*?indices\.\n/, `# This is the lsd 1.0 companion: the same theme as xterm-256 indices, for releases that\n# reject hex strings (Ubuntu 24.04 ships 1.0.0). On lsd 1.1 or newer use ${slug}.yaml.\n`));
  out(`ports/ls-colors/${slug}.sh`, toLsColors(applyOverrides("ls-colors", "lines", fill(ctx, lsColorsT, "ls-colors"), ctx)));
  out(`ports/starship/${slug}.toml`, applyOverrides("starship", "lines", fill(ctx, starshipT, "starship"), ctx));
  out(`ports/borders/${slug}.sh`, toArgb(applyOverrides("borders", "lines", fill(ctx, bordersT, "borders"), ctx)));
  out(`ports/tinted8/${slug}.yaml`, alignYamlNotes(applyOverrides("tinted8", "lines", fill(ctx, tinted8T, "tinted8"), ctx)));
  out(`ports/base24/${slug}.yaml`, alignYamlNotes(applyOverrides("base24", "lines", fill(ctx, base24T, "base24"), ctx)));
  for (const [v, t] of [[3, gtk3T], [4, gtk4T]]) {
    const css = compileGtk(applyOverrides("gtk", "lines", fill(ctx, t, "gtk"), ctx), v);
    if (css !== null) out(`ports/gtk/${full}/gtk-${v}.0/gtk.css`, css);
    // A flavour ships only the assets its stylesheet names (Adwaita writes the names in
    // interpolated url()s, so they are read from the compiled CSS): the dark or the light
    // set, not both. The PNG knobs match the CSS ones: edged in $control_edge_color
    // (ui.accent) and filled with Adwaita's button colour, lighten($bg_color, 2%).
    const [H, S, L] = toHsl(ctx.resolve("ui.background")[0]), knobFill = fromHsl(H, S, L + 0.02), knobEdge = ctx.resolve("ui.accent")[0];
    for (const a of new Set([...(css || "").matchAll(/url\(["']assets\/([^"']+)["']\)/g)].map((m) => m[1]))) {
      const f = path.join(root, `vendor/adwaita-gtk${v}/assets`, a);
      if (!fs.existsSync(f)) { errors.push(`gtk-${v}.0: the stylesheet uses assets/${a}, which vendor/adwaita-gtk${v}/assets does not have`); continue; }
      const knob = /^(slider|text-select)-.*\.png$/.test(a);
      out(`ports/gtk/${full}/gtk-${v}.0/assets/${a}`, knob ? recolourKnob(fs.readFileSync(f), v, ctx.f.dark, knobEdge, knobFill, a.includes("-insensitive")) : fs.readFileSync(f));
    }
  }
  out(`ports/darktable/${slug}.css`, applyOverrides("darktable", "lines", fill(ctx, darktableT, "darktable"), ctx));
  out(`ports/gimp/${slug}.css`, applyOverrides("gimp", "lines", fill(ctx, gimpT, "gimp"), ctx));
  out(`ports/btop/${slug}.theme`, applyOverrides("btop", "lines", fill(ctx, btopT, "btop"), ctx));
  out(`ports/bat/${full}.tmTheme`, applyOverrides("bat", "plist", fill(ctx, batT, "bat"), ctx));
  out(`ports/neovim/${slug}.lua`, applyOverrides("neovim", "lines", fill(ctx, neovimT, "neovim"), ctx));
  out(`ports/notepadpp/${full}.xml`, toBareHex(applyOverrides("notepadpp", "lines", fill(ctx, nppT, "notepadpp"), ctx)));
  const kdeColors = toTriplets(applyOverrides("kde", "lines", fill(ctx, kdeT, "kde"), ctx));
  out(`ports/kde/${full}.colors`, kdeColors);
  // Kate's window takes a KDE colour scheme and its editor a syntax theme; the port ships
  // both, so Kate is themed whole without changing the desktop's colours.
  out(`ports/kate/${full}.colors`, kdeColors);
  // A Union style is a folder named by its id: metadata.json, then contents/ with the CSS
  // and images. The id is what kdeglobals' unionStyle and UNION_STYLE_NAME take.
  out(`ports/union/${slug}/metadata.json`, {
    "input-type": "css", "input-version": 1, name: full, description: meta(ctx).DESCRIPTION, version: P.version,
    license: "MIT AND BSD-2-Clause", url: P.homepage, authors: [P.author, "Arjen Hiemstra (Breeze)", "Akseli Lahtinen (Breeze)"],
  });
  const unionCss = scopeUnionVars(slug, { "css/darkberry.css": applyOverrides("union", "lines", fill(ctx, unionT, "union"), ctx), ...unionVendor });
  for (const [f, data] of Object.entries(unionCss)) out(`ports/union/${slug}/contents/${f}`, data);
  out(`ports/union/${slug}/LICENSE.Breeze`, fs.readFileSync(path.join(root, "vendor/union-breeze/LICENSE")));
  // The edition's drawn logo, in the folder Union's docs name for a style's images. Union 6.8's
  // metadata.json has no icon key yet, so nothing shows it; it travels with the style for when one does.
  // SVG only: Qt reads it, and the 390 KB PNG copied into twenty styles would add 8 MB to ports/.
  for (const ext of ["svg"]) {
    const logo = path.join(root, `assets/logos/${P.id}-logo.${ext}`);
    if (!fs.existsSync(logo)) errors.push(`union: assets/logos/${P.id}-logo.${ext} is missing (node tools/logo.mjs draws it)`);
    else out(`ports/union/${slug}/contents/images/${P.id}-logo.${ext}`, fs.readFileSync(logo));
  }
  out(`ports/konsole/${full}.colorscheme`,toTriplets(applyOverrides("konsole", "lines", fill(ctx, konsoleT, "konsole"), ctx)));
  out(`ports/obsidian/${full}/theme.css`, applyOverrides("obsidian", "lines", fill(ctx, obsidianT, "obsidian"), ctx));
  out(`ports/obsidian/${full}/manifest.json`, JSON.parse(fill(ctx, obsidianManifestT, "obsidian")));
  const vs = JSON.parse(fill(ctx, vscodeT, "vscode"));
  vs.colors = applyOverrides("vscode", "json", vs.colors, ctx);
  vsThemes[slug] = { name: full, type: ctx.f.dark ? "dark" : "light", ...vs };
  out(`ports/vscode/themes/${slug}-color-theme.json`, vsThemes[slug]);
}
// GIMP palette (.gpl): the format GIMP, Inkscape, Krita, MyPaint and Aseprite all import.
// One file per flavour, and one with every flavour so a picker can hold the whole theme.
const gpl = (name, rows) => `GIMP Palette\nName: ${name}\nColumns: 8\n# ${P.name} ${P.version}, ${P.homepage}\n` +
  rows.map(([hex, label]) => rgb(hex).map((v) => String(Math.round(v * 255)).padStart(3)).join(" ") + "\t" + label).join("\n") + "\n";
const label = (k) => k[0].toUpperCase() + k.slice(1);
const gplOrder = [...P.accentOrder, ...P.neutralOrder];
for (const ctx of ctxs)
  out(`ports/gpl/${P.id}-${ctx.id}.gpl`, gpl(`${P.name} ${ctx.f.name}`, gplOrder.map((k) => [ctx.f.colors[k], label(k)])));
out(`ports/gpl/${P.id}.gpl`, gpl(P.name, ctxs.flatMap((ctx) => gplOrder.map((k) => [ctx.f.colors[k], `${ctx.f.name} ${label(k)}`]))));

out("ports/vscode/package.json", {
  name: `${P.id}-theme`, displayName: P.name, description: P.description, version: P.version,
  publisher: PUBLISHER, license: "MIT", engines: { vscode: "^1.70.0" }, icon: "icon.png",
  homepage: P.homepage, repository: { type: "git", url: P.repository },
  categories: ["Themes"], keywords: ["theme", "dark", "light", "berry", "plum", "wine"],
  contributes: { themes: ctxs.map((x) => ({ label: `${P.name} ${x.f.name}`, uiTheme: x.f.dark ? "vs-dark" : "vs", path: `./themes/${P.id}-${x.id}-color-theme.json` })) },
});
if (!TINT) {
  // Claude Code installs a plugin from a marketplace file at a repository's root, so this one
  // lists the Claude app port's mods, every edition's, and the repository needs no mirror.
  out(".claude-plugin/marketplace.json", {
    name: P.id, owner: { name: P.author },
    plugins: TINT_LIST.flatMap((e) => Object.entries(e.pal.flavours).filter(([, f]) => f.dark).map(([fid, f]) => ({
      name: `${e.id}-${fid}`, source: `./ports/claude-app/${e.id === "darkberry" ? "" : `${e.id}/`}${e.id}-${fid}`,
      description: `${e.name} ${f.name} for the Claude app, with Wisp in light mode.`,
    }))),
  });
  // The two formats that hold every tint in one unit: a second VS Code extension with all
  // twenty themes (each tint build adds its four under with-tints/themes/), and one GIMP
  // palette file with every tint's colours.
  const tintNames = TINT_LIST.filter((e) => e.id !== "darkberry").map((e) => e.name);
  out("ports/vscode/with-tints/package.json", {
    name: `${P.id}-with-tints-theme`, displayName: `${P.name} with tints`,
    description: `${P.name}'s four flavours in ${words(TINT_LIST.length)} tints: ${TINT_LIST.map((e) => e.name).slice(0, -1).join(", ")} and ${TINT_LIST.at(-1).name}. ${words(TINT_LIST.length * ctxs.length)[0].toUpperCase()}${words(TINT_LIST.length * ctxs.length).slice(1)} themes.`, version: P.version,
    publisher: PUBLISHER, license: "MIT", engines: { vscode: "^1.70.0" }, icon: "icon.png",
    homepage: P.homepage, repository: { type: "git", url: P.repository },
    categories: ["Themes"], keywords: ["theme", "dark", "light", "berry", "plum", "wine"],
    contributes: { themes: TINT_LIST.flatMap((e) => Object.entries(e.pal.flavours).map(([fid, f]) => ({ label: `${e.name} ${f.name}`, uiTheme: f.dark ? "vs-dark" : "vs", path: `./themes/${e.id}-${fid}-color-theme.json` }))) },
  });
  for (const ctx of ctxs) out(`ports/vscode/with-tints/themes/${P.id}-${ctx.id}-color-theme.json`, vsThemes[`${P.id}-${ctx.id}`]);
  out(`ports/gpl/${P.id}-with-tints.gpl`, gpl(`${P.name} with tints`, TINT_LIST.flatMap((e) => Object.entries(e.pal.flavours).flatMap(([, f]) => gplOrder.map((k) => [f.colors[k], `${e.name} ${f.name} ${label(k)}`])))));
}

// ---------- ports/<key>/README.md, assets/ and the README port list ----------
// The layout follows catppuccin/catppuccin's port conventions (docs/PORT_CREATION.md):
// every ports/<key>/ carries a README written from template/README.md, an assets/ folder
// for its previews, and an entry in src/ports.json with a category from src/categories.json.
// assets/ at the root holds the drawn logos (assets/logos/, kept in git), the generated footer
// and the fallback palette previews.
const REG = readJson("src/ports.json"), CATS = readJson("src/categories.json");
const outBin = (rel, buf) => { if (CHECK_ONLY || !route(rel)) return; const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, buf); };
const exists = (rel) => fs.existsSync(path.join(root, rel));
if (!TINT) {
  const cols = [...P.neutralOrder, ...P.accentOrder], W = 1200, H = 120;
  const strip = (cv, f, y) => {
    cv.rect(0, y, W, H, f.colors.base);
    const w = Math.floor((W - 40) / cols.length);
    cols.forEach((k, i) => cv.rect(20 + i * w + 2, y + 20, w - 4, H - 40, f.colors[k]));
  };
  // Palette strips per flavour and all four together, for the default and for every tint
  // (a tint's go under assets/previews/<tint>/), the fallback when a port has no screenshot.
  for (const e of TINT_LIST) {
    const dir = e.id === "darkberry" ? "assets/previews" : `assets/previews/${e.id}`, fls = Object.entries(e.pal.flavours);
    const all = new Canvas(W, H * fls.length);
    fls.forEach(([fid, f], i) => { strip(all, f, i * H); const one = new Canvas(W, H); strip(one, f, 0); outBin(`${dir}/${fid}.png`, one.png()); });
    outBin(`${dir}/preview.png`, all.png());
  }
  // Footer: a hairline with one dot per flavour, in a mid tone that shows on light and dark pages.
  const foot = new Canvas(W, 40);
  foot.rect(0, 19, W, 2, usageRef.f.colors.overlay0);
  ctxs.forEach((ctx, i) => { foot.circle(W / 2 + (i - (ctxs.length - 1) / 2) * 44, 20, 12, usageRef.f.colors.base); foot.circle(W / 2 + (i - (ctxs.length - 1) / 2) * 44, 20, 9, ctx.f.colors.jam); });
  outBin("assets/footers/darkberry_on_line.png", foot.png());
  outBin("assets/misc/transparent.png", new Canvas(1, 1).png());
  // The Marketplace takes the extension icon only as a PNG inside the extension, so both
  // extensions carry a copy of the drawn logo. (The with-tints edition is still Darkberry.)
  for (const dir of ["ports/vscode", "ports/vscode/with-tints"]) outBin(`${dir}/icon.png`, fs.readFileSync(path.join(root, "assets/logos/darkberry-logo.png")));
}
{
  const tpl = read("template/README.md");
  if (HEX_LITERAL.test(tpl)) errors.push("template/README.md contains a literal hex value; badge colours come from the palette through %C_*% placeholders");
  const repoPath = new URL(P.repository).pathname.replace(/^\/|\/$/g, ""), owner = repoPath.split("/")[0];
  const hexOf = (role) => usageRef.resolve(role)[0].slice(1);
  const known = new Set(REG.ports.map((p) => p.key));
  if (!TINT) {
    for (const d of fs.readdirSync(path.join(root, "ports"))) if (!d.startsWith(".") && !known.has(d)) errors.push(`ports/${d}/ is not registered in src/ports.json`);
    for (const port of REG.ports) {
      if (!exists(`ports/${port.key}`)) errors.push(`src/ports.json: ${port.key} has no ports/${port.key}/ output`);
      if (!exists(`src/usage/${port.key}.md`)) errors.push(`src/ports.json: ${port.key} has no src/usage/${port.key}.md`);
      for (const c of port.categories) if (!CATS.some((x) => x.key === c)) errors.push(`src/ports.json: ${port.key} has an unknown category "${c}"`);
      if (!port.categories.length) errors.push(`src/ports.json: ${port.key} needs at least one category`);
    }
  }
  // The tint bar under the badges: one coloured badge per edition, linked to where that
  // edition lives for this port; the edition the README is about is left unlinked.
  const badge = (e) => `<img src="https://img.shields.io/badge/${encodeURIComponent(e.name)}-${e.colour.slice(1)}?style=for-the-badge" alt="${e.name}"/>`;
  const tintBar = (hrefOf) => `<p align="center">\n${TINT_LIST.map((e) => { const h = hrefOf(e); return h ? `\t<a href="${h}">${badge(e)}</a>` : `\t${badge(e)}`; }).join("\n")}\n</p>`;
  // Every README's Usage opens with where the port is published, or with the folder its files
  // are in when it is not published anywhere yet; the hand-install steps from src/usage/ follow.
  // A tinted edition links the listing's tints URL when that is a separate item.
  const branch = readJson("src/site/config.json").branch;
  const lead = (port, folder, tinted) => {
    const l = port.listing, url = l && (tinted ? l.tints || l.url : l.url);
    return url ? `Get it from [${l.name}](${url}), which is where updates come from. Or install it by hand:`
      : `Not on a theme store yet. The files are in [${folder}](${P.repository}/tree/${branch}/${folder}); install them by hand:`;
  };
  // dir: the folder the README sits in, relative to ports/<key>/; depth: how far that is below the repo root
  const writeReadme = (port, dir, depth, hrefOf, usage) => {
    // out() routes a tint build into its subfolder itself, so the written path omits it
    const base = `ports/${port.key}${dir ? `/${dir}` : ""}`, outBase = TINT ? `ports/${port.key}` : base, up = "../".repeat(depth), own = (f) => exists(`${base}/assets/${f}`);
    usage = `${lead(port, base, Boolean(TINT || dir))}\n\n${usage}`;
    const previews = TINT ? `${up}assets/previews/${TINT}` : `${up}assets/previews`;
    const vars = {
      NAME: P.name, APP: port.name, APP_URL: port.url || P.homepage, ROOT: up.slice(0, -1),
      REPO: P.repository, REPO_PATH: repoPath, OWNER: owner, YEAR: "2026",
      // The edition's drawn logo. The SVG everywhere GitHub renders the README; the VS Code
      // READMEs become Marketplace pages, which refuse SVG images other than approved badges.
      LOGO: `${up}assets/logos/${TINT || "darkberry"}-logo.${port.key === "vscode" ? "png" : "svg"}`,
      C_BG: usageRef.f.colors.surface0.slice(1), C_TEXT: usageRef.f.colors.text.slice(1),
      C_STARS: hexOf("ui.accent"), C_ISSUES: hexOf("ui.warning"), C_CONTRIBUTORS: hexOf("ui.success"),
      TINTS: tintBar(hrefOf),
      PREVIEW: own("preview.webp") ? "assets/preview.webp" : `${previews}/preview.png`,
      PREVIEWS: ctxs.filter((ctx) => ctx.f.dark || !port.darkOnly).map((ctx) => `<details>\n<summary>${ctx.f.emoji} ${ctx.f.name}</summary>\n<img src="${own(`${ctx.id}.webp`) ? `assets/${ctx.id}.webp` : `${previews}/${ctx.id}.png`}"/>\n</details>`).join("\n"),
      USAGE: usage,
      THANKS: [...(port.maintainers || []), ...REG.maintainers].filter((m, i, a) => a.indexOf(m) === i).map((m) => `- [${m}](https://github.com/${m})`).join("\n"),
    };
    out(`${outBase}/README.md`, tpl.replace(/%(\w+)%/g, (_, k) => { if (k in vars) return vars[k]; errors.push(`template/README.md: unknown placeholder %${k}%`); return ""; }));
    if (!exists(`${base}/assets`)) out(`${outBase}/assets/.gitkeep`, "");
  };
  for (const port of REG.ports) {
    if (!exists(`src/usage/${port.key}.md`)) continue;
    const usage = read(`src/usage/${port.key}.md`).trim();
    const allInOne = port.key === "vscode" || port.key === "gpl"; // these carry every tint in one unit
    if (!TINT) {
      writeReadme(port, "", 2, (e) => e.id === "darkberry" ? null : port.key === "vscode" ? "with-tints/" : port.key === "gpl" ? `${e.id}.gpl` : `${e.id}/`, usage);
      if (port.key === "vscode") {
        const note = `This extension carries every tint: ${TINT_LIST.map((e) => e.name).join(", ")}, four flavours each. Install it instead of the plain ${P.name} extension, not beside it, or the ${P.name} themes are listed twice. The packaged file is \`${P.id}-with-tints-theme-<version>.vsix\`.`;
        // route() sends tint builds' themes here, so this README and package.json are the default build's
        const vsWithTints = { ...port, name: `${port.name} (with tints)` };
        writeReadme(vsWithTints, "with-tints", 3, (e) => e.id === "darkberry" ? "../" : null, `${note}\n\n${usage}`);
        out("ports/vscode/.vscodeignore", "assets/**\ndist/**\nwith-tints/**\n"); // screenshots belong to the README on GitHub, and dist/ holds the built .vsix files
        out("ports/vscode/with-tints/.vscodeignore", "assets/**\n");
      }
    } else if (!allInOne) {
      writeReadme(port, TINT, 3, (e) => e.id === TINT ? null : e.id === "darkberry" ? "../" : `../${e.id}/`, usage);
    }
  }
  // The port list in README.md, between the markers, grouped by each port's first category.
  const begin = "<!-- ports:begin -->", end = "<!-- ports:end -->", readme = read("README.md");
  if (!TINT && (!readme.includes(begin) || !readme.includes(end))) errors.push(`README.md needs the ${begin} and ${end} markers`);
  else if (!TINT) {
    const groups = CATS.map((c) => [c, REG.ports.filter((p) => p.categories[0] === c.key)]).filter(([, ps]) => ps.length);
    const block = groups.map(([c, ps]) => `### ${c.name}\n\n${ps.map((p) => `- [${p.name}](ports/${p.key}#readme)${p.listing ? ` · [${p.listing.name}](${p.listing.url})` : ""}`).join("\n")}`).join("\n\n");
    const next = readme.replace(readme.slice(readme.indexOf(begin), readme.indexOf(end) + end.length),
      `${begin}\n<!-- Written by build.mjs from src/ports.json; edit that file, not this list. -->\n\n${block}\n\n${end}`);
    if (next !== readme) out("README.md", next);
  }
}

// ---------- docs/trace.json (what drives every themed key) ----------
const trace = [];
const traceExpr = (port, key, raw) => {
  for (const m of String(raw).matchAll(/\{([^{}"\s]+)\}([0-9a-f]{2})?/g)) {
    const [, chain] = usageRef.resolve(m[1]);
    trace.push({ port, key, expr: m[0], roles: chain.roles.filter((r) => !r.startsWith("ansi.")).concat(chain.roles.filter((r) => r.startsWith("ansi."))), palette: [...chain.palette],
      hex: Object.fromEntries(ctxs.map((x) => [x.id, x.resolve(m[1])[0] + (m[2] || "")])) });
  }
};
const walk = (port, o, pre = "") => { if (typeof o === "string") return traceExpr(port, pre, o);
  if (Array.isArray(o)) return o.forEach((v, i) => walk(port, v, `${pre}[${v?.name ? JSON.stringify(v.name) : i}]`));
  if (o && typeof o === "object") for (const [k, v] of Object.entries(o)) walk(port, v, pre ? (pre === "colors" || pre.endsWith("colors") ? `${k}` : `${pre}.${k}`) : k); };
for (const [port, text] of [["kitty", kittyT], ["ghostty", ghosttyT], ["alacritty", alacrittyT], ["obsidian", obsidianT], ["kde", kdeT], ["konsole", konsoleT], ["micro", microT], ["notepadpp", nppT], ["starship", starshipT], ["borders", bordersT], ["lsd", lsdT], ["tinted8", tinted8T], ["base24", base24T], ["darktable", darktableT], ["gimp", gimpT], ["dark-reader", darkReaderT]])
  for (const line of text.split("\n")) { const m = /^([\w.-]+(?:\s*=\s*\d+)?)\s*=?\s*(.*\{.*)$/.exec(line.trim()); if (m && !line.startsWith("#")) traceExpr(port, m[1].replace(/\s+/g, " "), m[2]); }
// The GTK templates are SCSS: `$name: {role};`, traced under the GTK version and variable name.
for (const [v, t] of [[3, gtk3T], [4, gtk4T]])
  for (const line of t.split("\n")) { const m = /^\$(\w+):\s*(.*\{.*);/.exec(line); if (m) traceExpr("gtk", `gtk-${v}.0 $${m[1]}`, m[2]); }
// The Union template is one CSS :root block: `--name: {role};`, traced under the variable name.
for (const line of unionT.split("\n")) { const m = /^\s*(--[\w-]+):\s*(.*\{.*?);/.exec(line); if (m) traceExpr("union", m[1], m[2]); }
// Neovim's template is Lua: H.Group = { ... } and H["@capture"] = { ... } lines, and
// the vim.g.terminal_color_N assignments; the key is the group or capture name.
for (const line of neovimT.split("\n")) { const m = /^(?:H\.|H\[")?([@\w.]+)(?:"\])?\s*=\s*(.*\{.*)$/.exec(line.trim()); if (m && !line.startsWith("--")) traceExpr("neovim", m[1], m[2]); }
for (const raw of lsColorsT.split("\n")) {
  const t = raw.trim();
  if (!t || t.startsWith("#")) continue;
  const toks = t.split(/\s+/), vi = toks.findIndex((x) => x.includes("{"));
  if (vi > 0) traceExpr("ls-colors", toks.slice(0, vi).join(" "), toks[vi]);
}
// tmux lines are `set -g <option> <value>`, so the generic `key = value` loop above would name every key "set".
for (const raw of tmuxT.split("\n")) { const m = /^set\s+-\S+\s+(\S+)\s+(.*\{.*)$/.exec(raw.trim()); if (m) traceExpr("tmux", m[1], m[2]); }
// btop spells its keys theme[name]="..."; the line regex above would record every one as "theme".
for (const line of btopT.split("\n")) { const m = /^theme\[(\w+)\]="(.*)"$/.exec(line); if (m) traceExpr("btop", m[1], m[2]); }
// The tmTheme is a plist: every <key>k</key><string>{role}</string> pair is traced under
// the rule name it sits in (the first, unnamed block is the editor settings).
{
  let rule = "settings";
  for (const m of batT.matchAll(/<key>(\w+)<\/key>\s*<string>([^<]*)<\/string>/g)) {
    if (m[1] === "name" && !m[2].startsWith("%")) rule = m[2]; // the first name is the theme's own
    else if (m[2].includes("{")) traceExpr("bat", rule === "settings" ? m[1] : `${rule} ${m[1]}`, m[2]);
  }
}
walk("firefox", JSON.parse(firefoxT).theme.colors, "colors");
walk("thunderbird", JSON.parse(thunderbirdT).theme.colors, "colors");
walk("chrome", JSON.parse(chromeT).theme.colors, "colors");
walk("nimbalyst", JSON.parse(nimbalystT.replace(/%ISDARK%/, "true")).colors, "colors");
walk("t3code", JSON.parse(t3codeT).colors, "colors");
walk("claude-code", JSON.parse(claudeCodeT).overrides, "overrides");
{ const { $comment, ...keys } = JSON.parse(claudeAppT); walk("claude-app", keys); }
walk("kate", JSON.parse(kateT));
walk("vscode", VS.colors, "colors");
walk("vscode", { tokenColors: VS.tokenColors.map((t) => ({ name: t.name, ...t.settings })) });
for (const { key: port } of REG.ports) for (const o of overridesOf(port)) traceExpr(port, `${o.key} (override)`, o.value);
out("docs/trace.json", trace);

// ---------- docs/studio.html (interactive editor, regenerated with current data) ----------
{
  // The tab line the VS Code theme ends up with: the template's value, unless an override replaces it.
  // A value ending in 00 is fully transparent, so that line is off.
  const tab = { ...VS.colors, ...Object.fromEntries(overridesOf("vscode").map((o) => [o.key, o.value])) };
  const lineOn = (k) => tab[k] && !/\}00$/.test(tab[k]);
  const tl = lineOn("tab.activeBorderTop") ? "top" : lineOn("tab.activeBorder") ? "bottom" : "none";
  const data = { version: P.version, palette: P, roles: ROLES, tabLine: tl, bindings: trace.map((t) => [t.port, t.key, t.expr]) };
  const lib = read("lib/color.mjs").replace(/^export /gm, "");
  out("docs/studio.html", read("src/studio/studio.html").replace("__DATA__", () => JSON.stringify(data)).replace("__COLOR_LIB__", () => lib));
}

// ---------- palette.json (Catppuccin palette schema, plus jam and onjam) ----------
const entry = (name, hex, extra) => {
  const [r, g, b] = rgb(hex).map((v) => Math.round(v * 255)); const [h, s, l] = toHsl(hex); const [L, C, H] = toOklch(hex);
  return { name, ...extra, hex, rgb: { r, g, b }, hsl: { h, s, l }, oklch: { l: L, c: C, h: ((H * 180) / Math.PI + 360) % 360 } };
};
const order = [...P.accentOrder, ...P.neutralOrder];
const ansiNames = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"];
out("palette.json", {
  version: P.version,
  ...Object.fromEntries(ctxs.map((x, fi) => [x.id, {
    name: x.f.name, emoji: x.f.emoji, order: fi, dark: x.f.dark,
    colors: Object.fromEntries(order.map((k, i) => [k, entry(k[0].toUpperCase() + k.slice(1), x.c[k], { order: i, accent: P.accentOrder.includes(k) && !NON_ACCENT.includes(k) })])),
    ansiColors: Object.fromEntries(ansiNames.map((n, i) => { const N = n[0].toUpperCase() + n.slice(1); return [n, {
      name: N, order: i,
      normal: { ...entry(N, x.ansi[i]), code: i },
      bright: { ...entry(`Bright ${N}`, x.ansi[i + 8]), code: i + 8 },
    }]; })),
  }])),
});

// ---------- checks ----------
const syntaxRoles = Object.entries(ROLES.syntax).filter(([k]) => !k.startsWith("$"));
const keyRoles = syntaxRoles.filter(([, r]) => r.key).map(([k]) => k);
let checks = `# Checks\n\nGenerated by \`build.mjs\`. The build fails on any ✗.\n\n## Contrast on \`ui.background\`\n\nEach role's minimum is set in \`src/roles.json\` (4.5 for text you read, 3.0 for structural glue).\n\n`;
checks += `| Role | Min | ${ctxs.map((x) => x.f.name).join(" | ")} |\n|---|---:|${ctxs.map(() => "---:").join("|")}|\n`;
const cRows = [...syntaxRoles.map(([k, r]) => [`syntax.${k}`, r.minContrast ?? 4.5]), ["ui.text", 4.5], ["ui.text.muted", 4.5], ["ui.link", 4.5]];
for (const [role, min] of cRows) {
  checks += `| ${role} | ${min} | ` + ctxs.map((x) => { const v = contrast(x.resolve(role)[0], x.resolve("ui.background")[0]); if (v < min) errors.push(`${x.f.name}: ${role} contrast ${v.toFixed(2)} < ${min}`); return v.toFixed(2) + (v < min ? " ✗" : ""); }).join(" | ") + " |\n";
}
// The same text lands on sidebars, panels, title and status bars in every port, so
// each text role must reach its own minimum on the two pane colours as well.
for (const bgRole of ["ui.pane.secondary", "ui.pane.tertiary"]) {
  checks += `| *on ${bgRole}* | | ${ctxs.map(() => "").join(" | ")} |\n`;
  for (const [role, min] of cRows) {
    checks += `| ${role} on ${bgRole} | ${min} | ` + ctxs.map((x) => { const v = contrast(x.resolve(role)[0], x.resolve(bgRole)[0]); if (v < min) errors.push(`${x.f.name}: ${role} on ${bgRole} contrast ${v.toFixed(2)} < ${min}`); return v.toFixed(2) + (v < min ? " ✗" : ""); }).join(" | ") + " |\n";
  }
}
checks += `| ui.on.fill on ui.fill | 4.5 | ` + ctxs.map((x) => { const v = contrast(x.resolve("ui.on.fill")[0], x.resolve("ui.fill")[0]); if (v < 4.5) errors.push(`${x.f.name}: on.fill contrast ${v.toFixed(2)}`); return v.toFixed(2) + (v < 4.5 ? " ✗" : ""); }).join(" | ") + " |\n";
// Backgrounds that code is drawn on. Syntax colours keep their own foreground on
// these, so each one has to preserve a share of every syntax role's declared minimum.
// A flat number cannot work here: in the light flavours syntax already sits near its
// 4.5 on the plain background, so any tint pushes something under.
for (const [name, r] of Object.entries(roleIndex)) if (r.carriesCode) {
  const share = r.carriesCode;
  checks += `| syntax on ${name} | ${(share * 100).toFixed(0)}% of each role\u2019s own minimum | ` + ctxs.map((x) => {
    const bg = x.resolve(name)[0];
    let worst = Infinity, who = "";
    for (const [k, sr] of syntaxRoles) {
      const need = (sr.minContrast ?? 4.5) * share;
      const v = contrast(x.resolve(`syntax.${k}`)[0], bg);
      if (v < need && (worst === Infinity || v / need < worst)) { worst = v / need; who = k; }
    }
    if (worst !== Infinity) errors.push(`${x.f.name}: syntax.${who} on ${name} is ${(worst * 100).toFixed(0)}% of its minimum`);
    return worst === Infinity ? "ok" : `${who} ${(worst * 100).toFixed(0)}% \u2717`;
  }).join(" | ") + " |\n";
}
// Non-text UI: borders, focus rings, cursors and the accent itself must be visible
// against the background at 3:1 (WCAG 1.4.11), the minimum each role declares.
const uiRows = Object.entries(roleIndex).filter(([n, r]) => n.startsWith("ui.") && r.minContrast).map(([n, r]) => [n, r.minContrast]);
checks += `| *non-text UI on ui.background* | | ${ctxs.map(() => "").join(" | ")} |\n`;
for (const [role, min] of uiRows) {
  checks += `| ${role} | ${min} | ` + ctxs.map((x) => { const v = contrast(x.resolve(role)[0], x.resolve("ui.background")[0]); if (v < min) errors.push(`${x.f.name}: ${role} on ui.background ${v.toFixed(2)} < ${min}`); return v.toFixed(2) + (v < min ? " ✗" : ""); }).join(" | ") + " |\n";
}
for (const [name, r] of Object.entries(roleIndex)) if (r.minContrastWith) {
  const [fg, min] = r.minContrastWith;
  checks += `| ${fg} on ${name} | ${min} | ` + ctxs.map((x) => { const v = contrast(x.resolve(fg)[0], x.resolve(name)[0]); if (v < min) errors.push(`${x.f.name}: ${fg} on ${name} contrast ${v.toFixed(2)} < ${min}`); return v.toFixed(2) + (v < min ? " ✗" : ""); }).join(" | ") + " |\n";
}
checks += `\n## Distinctness of syntax roles\n\nOKLab distance ×100 between every pair of syntax roles (an alias such as deprecated is checked through its target). Calibrated against Catppuccin, whose closest core pair is 5.7 (Frappé). Under 5 fails; under 7 between two key roles is a warning. Closest pairs per flavour:\n\n`;
for (const x of ctxs) {
  const pairs = [];
  // Every syntax role, not only the key ones: a role that cannot be told from its
  // neighbour is a role in name only.
  // A role whose value is another syntax role is an alias: the distinction is a
  // font style (strikethrough, italics), so it is checked through its target.
  const all = syntaxRoles.filter(([, r]) => !(typeof r.value === "string" && r.value.startsWith("syntax."))).map(([k]) => k);
  for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++)
    pairs.push([all[i], all[j], deltaE(x.resolve(`syntax.${all[i]}`)[0], x.resolve(`syntax.${all[j]}`)[0])]);
  pairs.sort((a, b) => a[2] - b[2]);
  for (const [a, b, d] of pairs) { if (d < 5) errors.push(`${x.f.name}: syntax.${a} and syntax.${b} too close (${d.toFixed(1)})`); else if (d < 7 && keyRoles.includes(a) && keyRoles.includes(b)) warnings.push(`${x.f.name}: syntax.${a} / syntax.${b} ${d.toFixed(1)}`); }
  checks += `- **${x.f.name}:** ` + pairs.slice(0, 4).map(([a, b, d]) => `${a}/${b} ${d.toFixed(1)}${d < 5 ? " ✗" : d < 7 ? " ~" : ""}`).join(", ") + "\n";
}
out("docs/CHECKS.md", checks);

// ---------- docs/ROLES.md (roles, values, Catppuccin comparison) ----------
let rolesMd = `# Roles\n\nGenerated from \`src/roles.json\`. Every port references these names.\n\n| Role | Value | ${ctxs.map((x) => x.f.name).join(" | ")} | Catppuccin |\n|---|---|${ctxs.map(() => "---").join("|")}|---|\n`;
for (const [name, r] of Object.entries(roleIndex)) {
  const v = typeof r.value === "object" ? Object.entries(r.value).map(([k, x]) => `${k}: ${x}`).join(", ") : r.value;
  rolesMd += `| \`${name}\` | \`${v}\` | ${ctxs.map((x) => `\`${x.resolve(name)[0]}\``).join(" | ")} | ${r.catppuccin === "=" ? "same" : r.catppuccin || ""} |\n`;
}
rolesMd += `\n## Deviations from Catppuccin\n\n| Role | Darkberry | Catppuccin | Why |\n|---|---|---|---|\n`;
for (const [name, r] of Object.entries(roleIndex)) if (r.catppuccin && r.catppuccin !== "=")
  rolesMd += `| \`${name}\` | \`${typeof r.value === "object" ? JSON.stringify(r.value) : r.value}\` | ${r.catppuccin} | ${whyOf(r)} |\n`;
rolesMd += `\nAligned with Catppuccin: ANSI mapping and bright formula, all background, text and status roles, cursor text, inactive borders, marks, and extended terminal colours 16 and 17.\n`;
out("docs/ROLES.md", rolesMd);

// ---------- docs/USAGE.md (blast radius of each palette colour) ----------
const usageCols = REG.ports.filter((p) => Object.values(usage).some((u) => u.ports[p.key]));
let usageMd = `# Usage\n\nGenerated by \`build.mjs\`. Before changing a palette colour, check who uses it. Counts are template keys per port, measured on ${usageRef.f.name}; ANSI black and white and cursor text swap neutrals in the light flavour.\n\n| Palette colour | Through roles | ${usageCols.map((p) => p.name).join(" | ")} |
|---|---|${usageCols.map(() => "---:").join("|")}|
`;
for (const k of order) {
  const u = usage[k];
  usageMd += `| \`${k}\` | ${u ? [...u.roles].filter((r) => !r.startsWith("ansi")).map((r) => `\`${r}\``).join(", ") || "direct only" : "unused"} | ${usageCols.map((p) => u?.ports[p.key] || "").join(" | ")} |\n`;
}
usageMd += `\nANSI colours (\`ansi.0\` to \`ansi.15\`) come from the palette via \`roles.json\` → \`ansi\`, the same way for every terminal.\n`;
out("docs/USAGE.md", usageMd);

// ---------- docs/specimen.html (all ports, all flavours, one page) ----------
const card = (x) => {
  const R = (e) => x.resolve(e)[0], a = x.ansi, s = (role, t, st = "") => `<span style="color:${R(role)};${st}">${t}</span>`;
  const code = [
    s("syntax.comment", "// every role in one place", "font-style:italic"),
    `${s("syntax.keyword", "import")} ${s("syntax.punctuation", "*")} ${s("syntax.keyword", "as")} ${s("syntax.namespace", "Orchard")} ${s("syntax.keyword", "from")} ${s("syntax.string", '"orchard"')}${s("syntax.punctuation", ";")}`,
    `${s("syntax.keyword", "export function")} ${s("syntax.function", "sealJar")}${s("syntax.punctuation", "(")}${s("syntax.variable", "jam")}${s("syntax.punctuation", ":")} ${s("syntax.type", "Preserve")}${s("syntax.punctuation", "):")} ${s("syntax.type", "Jar")} ${s("syntax.punctuation", "{")}`,
    `  ${s("syntax.keyword", "const")} ${s("syntax.variable", "lid")} ${s("syntax.operator", "=")} ${s("syntax.namespace", "Orchard")}${s("syntax.punctuation", ".")}${s("syntax.function", "findLid")}${s("syntax.punctuation", "(")}${s("syntax.variable", "jam")}${s("syntax.punctuation", ".")}${s("syntax.property", "size")}${s("syntax.punctuation", ");")}`,
    `  ${s("syntax.keyword", "if")} ${s("syntax.punctuation", "(!")}${s("syntax.variable", "lid")}${s("syntax.punctuation", ")")} ${s("syntax.error", "throw")} ${s("syntax.type", "PantryError")}${s("syntax.punctuation", "(")}${s("syntax.string", '"no lid"')}${s("syntax.punctuation", ");")}`,
    `  ${s("syntax.keyword", "return")} ${s("syntax.variable", "jam")}${s("syntax.punctuation", ".")}${s("syntax.function", "replace")}${s("syntax.punctuation", "(")}${s("syntax.regex", "/ber+y/g")}${s("syntax.punctuation", ",")} ${s("syntax.constant", "MAX")}${s("syntax.punctuation", ",")} ${s("syntax.number", "0.72")}${s("syntax.punctuation", ");")}`,
    `${s("syntax.punctuation", "}")}  ${s("syntax.link", "https://jam.dev")}`,
  ].join("\n");
  const ansiRow = (from) => a.slice(from, from + 8).map((c) => `<i style="background:${c}"></i>`).join("");
  return `<section style="background:${R("ui.pane.tertiary")};color:${R("ui.text")}">
<h2>${x.f.emoji} ${P.name} ${x.f.name}</h2>
<div class="ff" style="background:${R("ui.pane.tertiary")}"><span class="tab" style="background:${R("ui.background")};border-top:2px solid ${R("ui.accent")}">Jam recipes</span><span class="tab" style="color:${R("ui.text.muted")}">Pantry</span></div>
<div class="bar" style="background:${R("ui.background")}"><span class="url" style="background:${R("surface0")};border:1px solid ${R("ui.accent")};color:${R("ui.text")}">https://jam.dev/<span style="background:${R("ui.selection")}">recipes</span></span><span class="badge" style="background:${R("ui.fill")};color:${R("ui.on.fill")}">3</span></div>
<pre class="ed" style="background:${R("ui.background")};color:${R("syntax.text")}">${code}<span class="cur" style="background:${R("ui.cursor")}"> </span></pre>
<pre class="term" style="background:${R("ui.background")};color:${R("ui.text")};border:1px solid ${R("ui.border.active")}"><span style="color:${a[2]}">➜</span> <span style="color:${a[4]}">~/jam</span> <span style="color:${a[5]}">git:(main)</span> ls\n<span style="color:${a[12]}">recipes</span>  <span style="color:${a[10]}">seal.sh</span>  notes.md  <span style="color:${a[1]}">broken.lnk</span>  <span style="color:${a[3]}">todo</span>\n<span style="color:${R("ui.link")};text-decoration:underline">https://jam.dev</span>  <span style="background:${R("ui.selection")}">selected text</span>\n<span class="ansi">${ansiRow(0)}</span>\n<span class="ansi">${ansiRow(8)}</span></pre>
</section>`;
};
out("docs/specimen.html", `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${P.name} specimen</title>
<style>body{margin:0;font-family:system-ui,sans-serif;background:#111}main{display:grid;grid-template-columns:repeat(auto-fit,minmax(520px,1fr))}section{padding:18px}h2{font-size:15px;font-weight:500;margin:0 0 10px}
.ff{display:flex;gap:2px;padding:6px 6px 0}.tab{padding:6px 14px;font-size:12px;border-radius:6px 6px 0 0}.bar{display:flex;gap:8px;align-items:center;padding:6px}.url{flex:1;padding:4px 10px;border-radius:6px;font-size:12px}.badge{font-size:11px;padding:2px 7px;border-radius:9px}
pre{margin:10px 0 0;padding:10px 12px;border-radius:8px;font:12.5px/1.6 ui-monospace,monospace;overflow-x:auto}.cur{display:inline-block;width:.6em}.ansi{display:flex;gap:3px;margin-top:4px}.ansi i{display:block;width:22px;height:14px;border-radius:3px}</style></head>
<body><main>${ctxs.map(card).join("\n")}</main></body></html>\n`);

// ---------- result ----------
if (!TINT) for (const w of new Set(warnings)) console.warn("warning:", w);
const uniq = [...new Set(errors)];
if (uniq.length) { for (const e of uniq) console.error("error:", e); console.error(`Build failed with ${uniq.length} error(s).`); process.exit(1); }
console.log(CHECK_ONLY ? `Checked ${path.basename(argPalette || "src/palette.json", ".json")} (${ctxs.length} flavours): 0 errors, ${warnings.length} warning(s). Nothing written.`
  : TINT ? `Built ${P.name} (${ctxs.length} flavours) into ports/*/${TINT}/. ${warnings.length} warning(s).`
  : `Built ${ctxs.length} flavours. ${warnings.length} warning(s). See docs/CHECKS.md, docs/ROLES.md, docs/USAGE.md, docs/specimen.html.`);
if (!TINT && !CHECK_ONLY && !process.argv.includes("--no-tints"))
  for (const e of TINT_LIST) if (e.id !== "darkberry") execFileSync(process.execPath, [path.join(root, "build.mjs"), `src/variants/${e.id}.json`], { stdio: "inherit", cwd: root });

/**
 * pi-fff (custom-contract fork): FFF-powered file search extension for pi
 *
 * Registers `fff_find_files` and `fff_grep` with an explicit agent contract
 * (required `literal`, multi-pattern OR, hard scope filters, base_path
 * output) and adds FFF-backed @-mention autocomplete to the editor.
 */

import nodePath from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  type AutocompleteItem,
  type AutocompleteProvider,
  Text,
} from "@earendil-works/pi-tui";
import type {
  FileFinderApi,
  GrepCursor,
  GrepMode,
  GrepResult,
  MixedItem,
  SearchResult,
} from "@ff-labs/fff-node";
import { Type } from "@sinclair/typebox";
import { AuxFinderPool, routePathConstraint } from "./aux-finders";
import { normalizeExcludes, normalizePathConstraint } from "./query";
import { loadSdk, SCAN_TIMEOUT_MS } from "./sdk";

export { SCAN_TIMEOUT_MS } from "./sdk";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DEFAULT_GREP_LIMIT = 20;
const DEFAULT_FIND_LIMIT = 30;
const GREP_MAX_LINE_LENGTH = 500;
const MENTION_MAX_RESULTS = 20;

const GREP_TOOL_NAME = "fff_grep";
const FIND_TOOL_NAME = "fff_find_files";

// ---------------------------------------------------------------------------
// Cursor store — simple bounded Map for pagination cursors
// ---------------------------------------------------------------------------

const cursorCache = new Map<string, GrepCursor>();
let cursorCounter = 0;

function storeCursor(cursor: GrepCursor): string {
  const id = `fff_c${++cursorCounter}`;
  cursorCache.set(id, cursor);
  if (cursorCache.size > 200) {
    const first = cursorCache.keys().next().value;
    if (first) cursorCache.delete(first);
  }
  return id;
}

function getCursor(id: string): GrepCursor | undefined {
  return cursorCache.get(id);
}

// Find pagination uses a page-index cursor: native `fileSearch` takes
// pageIndex/pageSize, so the cursor is just the next page index paired with
// the query+limit that produced it. Stored tokens are opaque IDs to the agent.
interface FindCursor {
  query: string;
  pattern: string;
  pageSize: number;
  nextPageIndex: number;
  auxRoot?: string;
}

const findCursorCache = new Map<string, FindCursor>();
let findCursorCounter = 0;

function storeFindCursor(cursor: FindCursor): string {
  const id = `${++findCursorCounter}`;
  findCursorCache.set(id, cursor);
  if (findCursorCache.size > 200) {
    const first = findCursorCache.keys().next().value;
    if (first) findCursorCache.delete(first);
  }
  return id;
}

function getFindCursor(id: string): FindCursor | undefined {
  return findCursorCache.get(id);
}

// ---------------------------------------------------------------------------
// Output formatting helpers
// ---------------------------------------------------------------------------

function truncateLine(line: string, max = GREP_MAX_LINE_LENGTH): string {
  const trimmed = line.trim();
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max)}...`;
}

const HOT_FRECENCY = 25;
const WARM_FRECENCY = 20;

// Shared annotation helper for both find-output paths and grep-output file
// headers. Returns at most ONE tag so output stays scannable. Priority:
// git-dirty (most actionable — file is changing right now) beats frecency
// (historically often-touched). Keeping one function ensures the two tools
// never drift in how they surface git/frecency signal.
export function fffFileAnnotation(item: {
  gitStatus?: string;
  totalFrecencyScore?: number;
  accessFrecencyScore?: number;
}): string {
  const git = item.gitStatus;
  if (git && git !== "clean" && git !== "unknown" && git !== "") {
    return `  [${git} in git]`;
  }

  const frecency = item.totalFrecencyScore ?? item.accessFrecencyScore ?? 0;
  if (frecency >= HOT_FRECENCY) return "  [VERY often touched file]";
  if (frecency >= WARM_FRECENCY) return "  [often touched file]";

  return "";
}

// fff-core native definition classifier (byte-level scanner in Rust) is enabled
// via GrepOptions.classifyDefinitions. Each GrepMatch carries isDefinition for
// downstream consumers; pi-fff does NOT use it to re-sort.
//
// Ordering policy: NO CUSTOM SORTING. The engine already returns items in
// frecency order (most-accessed files first). pi-fff only groups consecutive
// matches into per-file blocks and preserves whatever order the engine
// provided — inside a file we keep matches in source-line order because the
// engine emits them that way.

function formatGrepOutput(result: GrepResult): string {
  if (result.items.length === 0) return "No matches found";

  // Build file-grouped output in the order files first appear in the result.
  // This preserves native frecency ordering across files without re-sorting.
  const lines: string[] = [];
  let currentFile = "";
  let shown = 0;

  for (const match of result.items) {
    if (match.relativePath !== currentFile) {
      if (lines.length > 0) lines.push("");
      currentFile = match.relativePath;
      lines.push(`${currentFile}${fffFileAnnotation(match)}`);
    }

    match.contextBefore?.forEach((line: string, i: number) => {
      const lineNum = match.lineNumber - match.contextBefore!.length + i;
      lines.push(` ${lineNum}- ${truncateLine(line)}`);
    });

    lines.push(` ${match.lineNumber}: ${truncateLine(match.lineContent)}`);
    shown++;

    match.contextAfter?.forEach((line: string, i: number) => {
      const lineNum = match.lineNumber + 1 + i;
      lines.push(` ${lineNum}- ${truncateLine(line)}`);
    });
  }

  return lines.join("\n");
}

// Weak-match threshold is derived from the query length, following the
// scoring formula in crates/fff-core/src/score.rs. Results below 50% of a
// perfect score are flagged as scattered fuzzy noise. Unlike upstream, weak
// results are NOT truncated — the caller's limit is honored and a notice is
// attached instead, so the agent decides what to do with weak matches.
function weakScoreThreshold(pattern: string): number {
  const perfect = pattern.length * 12;
  return Math.floor((perfect * 50) / 100);
}

interface FormattedFind {
  output: string;
  weak: boolean;
  shownCount: number;
}

function formatFindOutput(
  result: SearchResult,
  limit: number,
  pattern: string,
): FormattedFind {
  if (result.items.length === 0) {
    return {
      output: "No files found matching pattern",
      weak: false,
      shownCount: 0,
    };
  }

  // NO CUSTOM SORTING — trust native frecency order from the engine.
  const reordered = result.items.map((item) => ({ item }));

  // Peek at the top native score to decide whether results are scattered
  // fuzzy noise (query length-scaled threshold from score.rs).
  const topScore = result.scores[0]?.total ?? 0;
  const weak = topScore < weakScoreThreshold(pattern);
  const shown = reordered.slice(0, limit);

  return {
    output: shown
      .map((p) => `${p.item.relativePath}${fffFileAnnotation(p.item)}`)
      .join("\n"),
    weak,
    shownCount: shown.length,
  };
}

// ---------------------------------------------------------------------------
// Mention autocomplete helpers
// ---------------------------------------------------------------------------

function extractAtPrefix(textBeforeCursor: string): string | null {
  const match = textBeforeCursor.match(/(?:^|[ \t])(@(?:"[^"]*|[^\s]*))$/);
  return match?.[1] ?? null;
}

function buildAtCompletionValue(path: string): string {
  return path.includes(" ") ? `@"${path}"` : `@${path}`;
}

function createFffMentionProvider(
  getItems: (query: string, signal: AbortSignal) => Promise<AutocompleteItem[]>,
): AutocompleteProvider {
  return {
    async getSuggestions(lines, cursorLine, cursorCol, options) {
      const currentLine = lines[cursorLine] || "";
      const prefix = extractAtPrefix(currentLine.slice(0, cursorCol));
      if (!prefix || options.signal.aborted) return null;

      const query = prefix.startsWith('@"') ? prefix.slice(2) : prefix.slice(1);
      const items = await getItems(query, options.signal);
      return options.signal.aborted || items.length === 0
        ? null
        : { items, prefix };
    },
    applyCompletion(_lines, cursorLine, cursorCol, item, prefix) {
      const currentLine = _lines[cursorLine] || "";
      const before = currentLine.slice(0, cursorCol - prefix.length);
      const after = currentLine.slice(cursorCol);
      const newLine = before + item.value + after;
      const newCursorCol = cursorCol - prefix.length + item.value.length;
      return {
        lines: [
          ..._lines.slice(0, cursorLine),
          newLine,
          ..._lines.slice(cursorLine + 1),
        ],
        cursorLine,
        cursorCol: newCursorCol,
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

export default function fffExtension(pi: ExtensionAPI) {
  let mainFinder: FileFinderApi | null = null;
  let finderCwd: string | null = null;
  // Concurrent ensureFinder() callers share the same in-flight promise so
  // FileFinder.create() (which takes native DB locks) runs at most once per
  // base path at a time — otherwise parallel tool calls would race and
  // deadlock at the native layer (issue #403).
  let finderPromise: Promise<FileFinderApi> | null = null;
  let activeCwd = process.cwd();

  // DB path resolution: flag > env > undefined (use fff-node defaults)
  const frecencyDbPath =
    (pi.getFlag("fff-frecency-db") as string | undefined) ??
    process.env.FFF_FRECENCY_DB ??
    undefined;
  const historyDbPath =
    (pi.getFlag("fff-history-db") as string | undefined) ??
    process.env.FFF_HISTORY_DB ??
    undefined;

  // Root/home scanning opt-in: flag (boolean) > env ("1"/"true") > false.
  // FFF refuses to init at / or $HOME unless explicitly permitted. Indexing
  // the whole home tree is a scope/privacy hazard, so it is opt-in here.
  function resolveBoolOpt(flagName: string, envName: string): boolean {
    const flag = pi.getFlag(flagName);
    if (typeof flag === "boolean") return flag;
    if (typeof flag === "string") return flag === "true" || flag === "1";
    const env = process.env[envName];
    return env === "1" || env === "true";
  }
  const enableFsRootScanning = resolveBoolOpt(
    "fff-enable-root-scan",
    "FFF_ENABLE_ROOT_SCAN",
  );
  const enableHomeDirScanning = resolveBoolOpt(
    "fff-enable-home-scan",
    "FFF_ENABLE_HOME_SCAN",
  );

  let auxPool = new AuxFinderPool({
    frecencyDbPath,
    historyDbPath,
    enableFsRootScanning,
    enableHomeDirScanning,
  });

  // in case cwd changes we need to figure this out
  function ensureFinder(cwd: string): Promise<FileFinderApi> {
    if (mainFinder && !mainFinder.isDestroyed && finderCwd === cwd)
      return Promise.resolve(mainFinder);

    if (finderPromise) return finderPromise;

    finderPromise = (async () => {
      if (mainFinder && !mainFinder.isDestroyed) {
        mainFinder.destroy();
        mainFinder = null;
        finderCwd = null;
      }

      const { FileFinder } = await loadSdk();
      const result = FileFinder.create({
        basePath: cwd,
        frecencyDbPath,
        historyDbPath,
        aiMode: true,
        enableHomeDirScanning,
        enableFsRootScanning,
      });

      if (!result.ok)
        throw new Error(`Failed to create FFF file finder: ${result.error}`);

      mainFinder = result.value;
      finderCwd = cwd;
      await mainFinder.waitForScan(SCAN_TIMEOUT_MS);
      return mainFinder;
    })().finally(() => {
      finderPromise = null;
    });

    return finderPromise;
  }

  function destroyFinder() {
    if (mainFinder && !mainFinder.isDestroyed) {
      mainFinder.destroy();
      mainFinder = null;
      finderCwd = null;
    }

    if (auxPool) {
      auxPool.destroy();
    }
  }

  // Resolve which finder serves a `within` scope. External paths (absolute,
  // ~/, ../) route to an aux finder; workspace-relative paths stay on the
  // main finder. Returns the finder, its root (for base_path output), and the
  // path constraint rebased to that root.
  async function resolveScope(
    within: string | undefined,
  ): Promise<{ finder: FileFinderApi; root: string; pathConstraint?: string }> {
    const route = routePathConstraint(within, activeCwd);
    if (!route) {
      const finder = await ensureFinder(activeCwd);
      return { finder, root: activeCwd, pathConstraint: within };
    }
    const aux = await auxPool.acquire(route.root);
    // A broader covering picker may have been reused; rebase the suffix so the
    // constraint stays relative to the picker's actual root.
    const rebase = nodePath
      .relative(aux.root, route.root)
      .replaceAll(nodePath.sep, "/");
    const suffix = [rebase, route.suffix].filter(Boolean).join("/");
    return {
      finder: aux.finder,
      root: aux.root,
      pathConstraint: suffix || undefined,
    };
  }

  // Build the constraint token list shared by grep and find: within-suffix,
  // glob, extensions, and exclude_paths all become fff query-parser tokens.
  function buildConstraintTokens(
    params: {
      pathConstraint?: string;
      glob?: string;
      extensions?: string[];
      exclude_paths?: string[];
    },
    cwd: string,
  ): string[] {
    const tokens: string[] = [];
    if (params.pathConstraint) {
      const c = normalizePathConstraint(params.pathConstraint, cwd);
      if (c) tokens.push(c);
    }
    if (params.glob) {
      const g = normalizePathConstraint(params.glob, cwd);
      if (g) tokens.push(g);
    }
    if (params.extensions && params.extensions.length > 0) {
      const exts = params.extensions.map((e) => e.replace(/^\./, ""));
      tokens.push(exts.length === 1 ? `*.${exts[0]}` : `*.{${exts.join(",")}}`);
    }
    tokens.push(...normalizeExcludes(params.exclude_paths, cwd));
    return tokens;
  }

  async function getMentionItems(
    query: string,
    signal: AbortSignal,
  ): Promise<AutocompleteItem[]> {
    if (signal.aborted) return [];
    const f = await ensureFinder(activeCwd);
    if (signal.aborted) return [];

    const result = f.mixedSearch(query, { pageSize: MENTION_MAX_RESULTS });
    if (!result.ok) return [];

    return result.value.items
      .slice(0, MENTION_MAX_RESULTS)
      .map((mixed: MixedItem) => {
        if (mixed.type === "directory") {
          return {
            value: buildAtCompletionValue(mixed.item.relativePath),
            label: mixed.item.dirName,
            description: mixed.item.relativePath,
          };
        }
        return {
          value: buildAtCompletionValue(mixed.item.relativePath),
          label: mixed.item.fileName,
          description: mixed.item.relativePath,
        };
      });
  }

  function registerAutocompleteProvider(ctx: {
    ui: {
      addAutocompleteProvider?: (
        factory: (current: AutocompleteProvider) => AutocompleteProvider,
      ) => void;
    };
  }) {
    // pi forks (e.g. omp) may not expose addAutocompleteProvider; skip UI wiring
    // and let tools continue to work instead of failing session_start.
    if (typeof ctx.ui.addAutocompleteProvider !== "function") return;

    ctx.ui.addAutocompleteProvider((current) => {
      const mentionProvider = createFffMentionProvider(getMentionItems);

      return {
        async getSuggestions(lines, cursorLine, cursorCol, options) {
          try {
            const mentionResult = await mentionProvider.getSuggestions(
              lines,
              cursorLine,
              cursorCol,
              options,
            );
            if (mentionResult) return mentionResult;
          } catch {
            // Delegate when FFF lookup is unavailable.
          }

          return current.getSuggestions(lines, cursorLine, cursorCol, options);
        },
        applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
          return current.applyCompletion(
            lines,
            cursorLine,
            cursorCol,
            item,
            prefix,
          );
        },
        shouldTriggerFileCompletion(lines, cursorLine, cursorCol) {
          return (
            current.shouldTriggerFileCompletion?.(
              lines,
              cursorLine,
              cursorCol,
            ) ?? true
          );
        },
      };
    });
  }

  // --- Flags / lifecycle ---

  pi.registerFlag("fff-frecency-db", {
    description:
      "Path to the frecency database (overrides FFF_FRECENCY_DB env)",
    type: "string",
  });

  pi.registerFlag("fff-history-db", {
    description:
      "Path to the query history database (overrides FFF_HISTORY_DB env)",
    type: "string",
  });

  pi.registerFlag("fff-enable-root-scan", {
    description:
      "Allow indexing when launched from the filesystem root (also: FFF_ENABLE_ROOT_SCAN env)",
    type: "boolean",
  });

  pi.registerFlag("fff-enable-home-scan", {
    description:
      "Allow indexing when the search root is the home directory (also: FFF_ENABLE_HOME_SCAN env)",
    type: "boolean",
  });

  pi.on("session_start", async (_event, ctx) => {
    try {
      activeCwd = ctx.cwd;
      registerAutocompleteProvider(ctx);
      await ensureFinder(activeCwd);
    } catch (e: unknown) {
      ctx.ui.notify(
        `FFF init failed: ${e instanceof Error ? e.message : String(e)}`,
        "error",
      );
    }
  });

  pi.on("session_shutdown", async () => {
    destroyFinder();
  });

  // --- Shared render helpers ---

  const renderTextResult = (
    result: { content?: { type: string; text?: string }[] },
    options: { expanded?: boolean },
    theme: any,
    context: any,
    maxLines = 15,
  ) => {
    const text =
      (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
    const output =
      result.content?.find((c) => c.type === "text")?.text?.trim() ?? "";
    if (!output) {
      text.setText(theme.fg("muted", "No output"));
      return text;
    }

    const lines = output.split("\n");
    const displayLines = lines.slice(
      0,
      options.expanded ? lines.length : maxLines,
    );
    let content = `\n${displayLines.map((line: string) => theme.fg("toolOutput", line)).join("\n")}`;
    if (lines.length > displayLines.length) {
      content += theme.fg(
        "muted",
        `\n... (${lines.length - displayLines.length} more lines)`,
      );
    }
    text.setText(content);
    return text;
  };

  // --- fff_grep tool ---

  const grepSchema = Type.Object({
    patterns: Type.Array(Type.String(), {
      minItems: 1,
      description:
        "One or more search patterns. Multiple patterns use OR semantics (a line matches if it contains any pattern). Include naming variants (snake_case/camelCase/PascalCase) in one call.",
    }),
    literal: Type.Boolean({
      description:
        "Required. true = match patterns as literal text (safe for code, quotes, whitespace, and regex metacharacters like . [ ] ( ) ? + *). false = patterns are regex (anchors, classes, quantifiers, alternation). This tool never guesses; set it explicitly.",
    }),
    within: Type.Optional(
      Type.String({
        description:
          "Scope to search. Workspace-relative directory prefix (src/ or src/foo/), or an absolute, ~/, or ../ path outside the workspace (searched with a separate index).",
      }),
    ),
    glob: Type.Optional(
      Type.String({
        description:
          "Glob filter applied to the full relative path, e.g. '*.ts', 'src/**/*.cc', '{src,lib}/**'.",
      }),
    ),
    case_sensitive: Type.Optional(
      Type.Boolean({
        description:
          "Force case-sensitive matching. Default is smart-case (case-insensitive when patterns are all lowercase).",
      }),
    ),
    extensions: Type.Optional(
      Type.Array(Type.String(), {
        description: "File extensions to include, e.g. ['ts','tsx'].",
      }),
    ),
    exclude_paths: Type.Optional(
      Type.Array(Type.String(), {
        description:
          "Paths to exclude: directory prefix ('test/'), filename ('config.json'), or glob ('*.min.js').",
      }),
    ),
    context_lines: Type.Optional(
      Type.Number({ description: "Context lines before+after each match" }),
    ),
    limit: Type.Optional(
      Type.Number({
        description: `Max matches (default ${DEFAULT_GREP_LIMIT})`,
      }),
    ),
    cursor: Type.Optional(
      Type.String({ description: "Pagination cursor from previous result" }),
    ),
  });

  // Wildcard-only regex ('.*' etc.) matches everything; reject with guidance
  // instead of wasting a search. Only meaningful in regex mode — a literal
  // '.*' is a real two-character search string.
  function isWildcardOnlyRegex(pattern: string): boolean {
    const p = pattern.trim();
    return /^(?:[.^$]*(?:[.][*+?]|\*|\+)[.^$]*|[.^$\s]*|\.\*\??|\.\*[+?]?|\.\+\??|\.|\*|\?)$/.test(
      p,
    );
  }

  pi.registerTool({
    name: GREP_TOOL_NAME,
    label: GREP_TOOL_NAME,
    description: `Search file contents (content → ${GREP_TOOL_NAME}, filenames → ${FIND_TOOL_NAME}). \`literal\` is REQUIRED: literal=true for identifiers, code fragments, or any string with punctuation/whitespace where regex interpretation is unwanted; literal=false only when you need regex features. Multiple patterns = OR. Results are ranked by frecency (most-accessed files first); matches within a file stay in source order. Output starts with a base_path header; paths are relative to it. Default limit ${DEFAULT_GREP_LIMIT}.`,
    promptSnippet: "Grep contents",
    promptGuidelines: [
      "Content search → fff_grep. Filename/path search → fff_find_files.",
      "Set literal:true for identifiers and code fragments; literal:false only for real regex.",
      "Use patterns array for naming variants: ['ActorAuth','actor_auth','actorAuth'].",
      "Use within/glob to scope and exclude_paths to cut noise ('test/','*.min.js').",
      "After 1-2 greps, read the top match instead of more greps.",
    ],
    parameters: grepSchema,

    async execute(_toolCallId, params, signal) {
      if (signal?.aborted) throw new Error("Operation aborted");

      const patterns = params.patterns ?? [];
      if (patterns.length === 0)
        throw new Error("patterns array must have at least 1 element");
      if (typeof params.literal !== "boolean")
        throw new Error(
          "literal is required: true for literal text, false for regex",
        );

      if (!params.literal) {
        const wildcardOnly = patterns.find((p) => isWildcardOnlyRegex(p));
        if (wildcardOnly !== undefined) {
          return {
            content: [
              {
                type: "text",
                text: `Pattern '${wildcardOnly}' matches everything — grep needs a concrete substring or identifier. Example: patterns: ['MyClass'] with literal: true.`,
              },
            ],
            details: { totalMatched: 0, totalFiles: 0 },
          };
        }
      }

      const scope = await resolveScope(params.within);
      const tokens = buildConstraintTokens(
        {
          pathConstraint: scope.pathConstraint,
          glob: params.glob,
          extensions: params.extensions,
          exclude_paths: params.exclude_paths,
        },
        scope.root,
      );

      const effectiveLimit = Math.max(1, params.limit ?? DEFAULT_GREP_LIMIT);
      // smart-case unless the caller forces exact case
      const smartCase = params.case_sensitive !== true;
      const cursor = (params.cursor ? getCursor(params.cursor) : null) ?? null;

      let grepResult: ReturnType<FileFinderApi["grep"]>;
      if (params.literal) {
        // Literal mode always uses multiGrep: patterns travel out-of-band as
        // an array, so literal text with spaces/punctuation can never be
        // reinterpreted by the query parser or as regex syntax.
        grepResult = scope.finder.multiGrep({
          patterns,
          constraints: tokens.length > 0 ? tokens.join(" ") : undefined,
          maxMatchesPerFile: Math.min(effectiveLimit, 50),
          smartCase,
          cursor,
          beforeContext: params.context_lines ?? 0,
          afterContext: params.context_lines ?? 0,
        });
      } else {
        // Regex mode: OR-combine multiple patterns via alternation.
        const regex =
          patterns.length === 1
            ? patterns[0]
            : patterns.map((p) => `(?:${p})`).join("|");
        try {
          new RegExp(regex);
        } catch (e) {
          throw new Error(
            `Invalid regex: ${e instanceof Error ? e.message : String(e)}. Use literal: true to search for this text literally.`,
          );
        }
        const query = [...tokens, regex].join(" ");
        grepResult = scope.finder.grep(query, {
          mode: "regex" satisfies GrepMode,
          smartCase,
          maxMatchesPerFile: Math.min(effectiveLimit, 50),
          cursor,
          beforeContext: params.context_lines ?? 0,
          afterContext: params.context_lines ?? 0,
          classifyDefinitions: true,
        });
      }

      if (!grepResult.ok) throw new Error(grepResult.error);
      const result = grepResult.value;

      let output = formatGrepOutput(result);
      const notices: string[] = [];
      if (result.regexFallbackError) {
        notices.push(
          `Invalid regex: ${result.regexFallbackError}, used literal match`,
        );
      }
      if (result.items.length === 0 && !params.cursor) {
        // Hard-filter contract: never silently broaden the search. Tell the
        // agent how to broaden it instead.
        notices.push(
          "0 matches. Options: broaden scope (drop within/glob/exclude_paths), try naming variants in patterns, or use fff_find_files for fuzzy filename search",
        );
      }
      if (result.nextCursor) {
        notices.push(`Continue with cursor="${storeCursor(result.nextCursor)}"`);
      }

      if (notices.length > 0) output += `\n\n[${notices.join(". ")}]`;
      output = `base_path: ${scope.root}\n\n${output}`;

      return {
        content: [{ type: "text", text: output }],
        details: {
          totalMatched: result.totalMatched,
          totalFiles: result.totalFiles,
        },
      };
    },

    renderCall(args, theme, context) {
      const text =
        (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
      const patterns = (args?.patterns ?? []) as string[];
      const shown = patterns.map((p: string) => `"${p}"`).join(", ");
      let content =
        theme.fg("toolTitle", theme.bold(GREP_TOOL_NAME)) +
        " " +
        theme.fg("accent", shown) +
        theme.fg("muted", args?.literal === false ? " (regex)" : "");
      if (args?.within)
        content += theme.fg("toolOutput", ` in ${args.within}`);
      if (args?.glob) content += theme.fg("toolOutput", ` glob ${args.glob}`);
      if (args?.limit !== undefined)
        content += theme.fg("toolOutput", ` limit ${args.limit}`);
      if (args?.cursor) content += theme.fg("muted", ` (page)`);
      text.setText(content);
      return text;
    },

    renderResult(result, options, theme, context) {
      return renderTextResult(result, options, theme, context, 15);
    },
  });

  // --- fff_find_files tool ---

  const findSchema = Type.Object({
    query: Type.String({
      minLength: 1,
      description:
        "Fuzzy query matched against the whole relative path, not just the filename. Multi-word = narrower (AND, order-free). Use short concept terms; use glob for exact shapes.",
    }),
    within: Type.Optional(
      Type.String({
        description:
          "Scope to search. Workspace-relative directory prefix (src/ or src/foo/), or an absolute, ~/, or ../ path outside the workspace (searched with a separate index).",
      }),
    ),
    glob: Type.Optional(
      Type.String({
        description:
          "Glob filter applied to the full relative path, e.g. '**/profile.h', 'src/**/*.ts'.",
      }),
    ),
    extensions: Type.Optional(
      Type.Array(Type.String(), {
        description: "File extensions to include, e.g. ['ts','tsx'].",
      }),
    ),
    exclude_paths: Type.Optional(
      Type.Array(Type.String(), {
        description:
          "Paths to exclude: directory prefix ('test/'), filename ('config.json'), or glob ('*.min.js').",
      }),
    ),
    limit: Type.Optional(
      Type.Number({
        description: `Max results per page (default ${DEFAULT_FIND_LIMIT})`,
      }),
    ),
    cursor: Type.Optional(
      Type.String({ description: "Pagination cursor from previous result" }),
    ),
  });

  pi.registerTool({
    name: FIND_TOOL_NAME,
    label: FIND_TOOL_NAME,
    description: `Fuzzy file search by name/path (filenames → ${FIND_TOOL_NAME}, content → ${GREP_TOOL_NAME}). Matches against the whole relative path. Frecency-ranked, git-aware. Prefer this over ls/find/bash as the first exploration step when the user names a concept, feature, or symbol. Output starts with a base_path header; paths are relative to it. Default limit ${DEFAULT_FIND_LIMIT}.`,
    promptSnippet: "Find files by path or glob",
    promptGuidelines: [
      "Filename/path search → fff_find_files. Content search → fff_grep.",
      "Matches the WHOLE path — `profile` hits `chrome/browser/profiles/x.cc` too.",
      "Keep queries to 1-2 terms; extra words narrow (AND).",
      "For exact filenames use glob — e.g. glob: '**/profile.h'. Bare queries are fuzzy.",
      "Use exclude_paths: ['test/','*.min.js'] to cut noise in large repos.",
    ],
    parameters: findSchema,

    async execute(_toolCallId, params, signal) {
      if (signal?.aborted) throw new Error("Operation aborted");

      // if resumed we use the same picker as before
      const resumed = params.cursor ? getFindCursor(params.cursor) : undefined;

      let finder: FileFinderApi;
      let root: string;
      let query: string;
      let pattern: string;

      if (resumed) {
        if (resumed.auxRoot) {
          const aux = await auxPool.acquire(resumed.auxRoot, { exact: true });
          finder = aux.finder;
          root = resumed.auxRoot;
        } else {
          finder = await ensureFinder(activeCwd);
          root = activeCwd;
        }
        query = resumed.query;
        pattern = resumed.pattern;
      } else {
        const scope = await resolveScope(params.within);
        finder = scope.finder;
        root = scope.root;
        const tokens = buildConstraintTokens(
          {
            pathConstraint: scope.pathConstraint,
            glob: params.glob,
            extensions: params.extensions,
            exclude_paths: params.exclude_paths,
          },
          scope.root,
        );
        pattern = params.query;
        query = [...tokens, pattern].join(" ");
      }

      const effectiveLimit = resumed
        ? resumed.pageSize
        : Math.max(1, params.limit ?? DEFAULT_FIND_LIMIT);
      const pageIndex = resumed?.nextPageIndex ?? 0;
      const auxRoot = resumed ? resumed.auxRoot : root === activeCwd ? undefined : root;

      const searchResult = finder.fileSearch(query, {
        pageIndex,
        pageSize: effectiveLimit,
      });
      if (!searchResult.ok) throw new Error(searchResult.error);

      const result = searchResult.value;
      const formatted = formatFindOutput(result, effectiveLimit, pattern);
      let output = formatted.output;

      // Infer hasMore: native fileSearch fills pageSize when more results
      // exist, so if we got a full page AND totalMatched exceeds what we've
      // shown so far there's another page to fetch.
      const shownSoFar = pageIndex * effectiveLimit + result.items.length;
      const hasMore =
        result.items.length >= effectiveLimit &&
        result.totalMatched > shownSoFar;

      const notices: string[] = [];
      if (formatted.weak && formatted.shownCount > 0)
        notices.push(
          `Weak fuzzy matches — treat as hints, not answers. Narrow the query or add glob/within to confirm`,
        );

      if (hasMore) {
        const remaining = result.totalMatched - shownSoFar;
        const cursorId = storeFindCursor({
          query,
          pattern,
          pageSize: effectiveLimit,
          nextPageIndex: pageIndex + 1,
          auxRoot,
        });
        notices.push(
          `${remaining} more match${remaining === 1 ? "" : "es"} available. cursor="${cursorId}" to continue`,
        );
      }

      if (notices.length > 0) output += `\n\n[${notices.join(". ")}]`;
      output = `base_path: ${root}\n\n${output}`;

      return {
        content: [{ type: "text", text: output }],
        details: {
          totalMatched: result.totalMatched,
          totalFiles: result.totalFiles,
          pageIndex,
          hasMore,
        },
      };
    },

    renderCall(args, theme, context) {
      const text =
        (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
      const query = args?.query ?? "";
      let content =
        theme.fg("toolTitle", theme.bold(FIND_TOOL_NAME)) +
        " " +
        theme.fg("accent", query);
      if (args?.within)
        content += theme.fg("toolOutput", ` in ${args.within}`);
      if (args?.glob) content += theme.fg("toolOutput", ` glob ${args.glob}`);
      if (args?.limit !== undefined)
        content += theme.fg("toolOutput", ` (limit ${args.limit})`);
      if (args?.cursor) content += theme.fg("muted", ` (page)`);
      text.setText(content);
      return text;
    },

    renderResult(result, options, theme, context) {
      return renderTextResult(result, options, theme, context, 20);
    },
  });

  // --- commands ---

  pi.registerCommand("fff-health", {
    description: "Show FFF file finder health and status",
    handler: async (_args, ctx) => {
      if (!mainFinder || mainFinder.isDestroyed) {
        ctx.ui.notify("FFF not initialized", "warning");
        return;
      }

      const health = mainFinder.healthCheck();
      if (!health.ok) {
        ctx.ui.notify(`Health check failed: ${health.error}`, "error");
        return;
      }

      const lines = [
        `FFF v${health.value.version}`,
        `Git: ${health.value.git.repositoryFound ? `yes (${health.value.git.workdir ?? "unknown"})` : "no"}`,
        `Picker: ${health.value.filePicker.initialized ? `${health.value.filePicker.indexedFiles ?? 0} files` : "not initialized"}`,
        `Frecency: ${health.value.frecency.initialized ? "active" : "disabled"}`,
        `Query tracker: ${health.value.queryTracker.initialized ? "active" : "disabled"}`,
      ];

      const progress = mainFinder.getScanProgress();
      if (progress.ok) {
        lines.push(
          `Scanning: ${progress.value.isScanning ? "yes" : "no"} (${progress.value.scannedFilesCount} files)`,
        );
      }

      ctx.ui.notify(lines.join("\n"), "info");
    },
  });

  pi.registerCommand("fff-rescan", {
    description: "Trigger FFF to rescan files",
    handler: async (_args, ctx) => {
      if (!mainFinder || mainFinder.isDestroyed) {
        ctx.ui.notify("FFF not initialized", "warning");
        return;
      }

      const result = mainFinder.scanFiles();
      if (!result.ok) {
        ctx.ui.notify(`Rescan failed: ${result.error}`, "error");
        return;
      }

      ctx.ui.notify("FFF rescan triggered", "info");
    },
  });
}

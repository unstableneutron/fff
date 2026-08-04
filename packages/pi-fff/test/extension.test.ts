import { beforeEach, describe, expect, mock, test } from "bun:test";

type MockFinder = {
  isDestroyed: boolean;
  waitForScan: ReturnType<typeof mock>;
  mixedSearch: ReturnType<typeof mock>;
  grep: ReturnType<typeof mock>;
  multiGrep: ReturnType<typeof mock>;
  fileSearch: ReturnType<typeof mock>;
  destroy: ReturnType<typeof mock>;
};

const createCalls: unknown[] = [];
let finders: MockFinder[] = [];
let mixedSearchImpl: ((query: string, options: unknown) => unknown) | undefined;
let grepImpl: ((query: string, options: unknown) => unknown) | undefined;
let multiGrepImpl: ((options: unknown) => unknown) | undefined;
let fileSearchImpl: ((query: string, options: unknown) => unknown) | undefined;

const emptyGrepResult = {
  ok: true,
  value: { items: [], totalMatched: 0, totalFiles: 0, nextCursor: null },
};
const emptySearchResult = {
  ok: true,
  value: { items: [], scores: [], totalMatched: 0, totalFiles: 0, totalDirs: 0 },
};

function createMockFinder(): MockFinder {
  return {
    isDestroyed: false,
    waitForScan: mock(async () => undefined),
    mixedSearch: mock((query: string, options: unknown) => {
      if (mixedSearchImpl) return mixedSearchImpl(query, options);
      return emptySearchResult;
    }),
    grep: mock((query: string, options: unknown) => {
      if (grepImpl) return grepImpl(query, options);
      return emptyGrepResult;
    }),
    multiGrep: mock((options: unknown) => {
      if (multiGrepImpl) return multiGrepImpl(options);
      return emptyGrepResult;
    }),
    fileSearch: mock((query: string, options: unknown) => {
      if (fileSearchImpl) return fileSearchImpl(query, options);
      return emptySearchResult;
    }),
    destroy: mock(function (this: MockFinder) {
      this.isDestroyed = true;
    }),
  };
}

const finderModule = {
  FileFinder: {
    create: mock((options: unknown) => {
      createCalls.push(options);
      const finder = createMockFinder();
      finders.push(finder);
      return { ok: true, value: finder };
    }),
  },
};

mock.module("@ff-labs/fff-node", () => finderModule);
mock.module("@ff-labs/fff-bun", () => finderModule);

mock.module("@earendil-works/pi-tui", () => ({
  Text: class Text {
    text: string;
    constructor(text: string) {
      this.text = text;
    }
    setText(text: string) {
      this.text = text;
    }
  },
}));

const schema = (type: string) => (options?: unknown) => ({ type, options });

mock.module("@sinclair/typebox", () => ({
  Type: {
    Array: (items: unknown, options?: unknown) => ({ type: "array", items, options }),
    Boolean: schema("boolean"),
    Number: schema("number"),
    Object: (properties: unknown, options?: unknown) => ({
      type: "object",
      properties,
      options,
    }),
    Optional: (value: unknown) => ({ ...value, optional: true }),
    String: schema("string"),
    Union: (items: unknown[], options?: unknown) => ({ type: "union", items, options }),
  },
}));

const { default: fffExtension } = await import("../src/index");

type EventHandler = (...args: any[]) => unknown;

function createPi(mode?: string) {
  const events = new Map<string, EventHandler>();
  const commands = new Map<string, any>();
  const tools = new Map<string, any>();

  const pi = {
    getFlag: mock((name: string) => (name === "fff-mode" ? mode : undefined)),
    on: mock((event: string, handler: EventHandler) => {
      events.set(event, handler);
    }),
    registerCommand: mock((name: string, command: any) => {
      commands.set(name, command);
    }),
    registerFlag: mock(() => undefined),
    registerTool: mock((tool: any) => {
      tools.set(tool.name, tool);
    }),
    appendEntry: mock(() => undefined),
  };

  return { pi, events, commands, tools };
}

function createContext() {
  return {
    cwd: "/tmp/workspace",
    ui: {
      addAutocompleteProvider: mock(() => undefined),
      notify: mock(() => undefined),
      setEditorComponent: mock(() => undefined),
    },
  };
}

async function start(mode?: string) {
  const setup = createPi(mode);
  const ctx = createContext();
  fffExtension(setup.pi as any);

  const sessionStart = setup.events.get("session_start");
  expect(sessionStart).toBeDefined();
  await sessionStart?.({ reason: "startup" }, ctx);

  return { ...setup, ctx };
}

function currentProvider(
  result = { items: [{ value: "base", label: "base" }], prefix: "ba" },
) {
  return {
    getSuggestions: mock(async () => result),
    applyCompletion: mock(() => ({ lines: ["applied"], cursorLine: 0, cursorCol: 7 })),
    shouldTriggerFileCompletion: mock(() => false),
  };
}

function abortOptions() {
  return { signal: new AbortController().signal };
}

beforeEach(() => {
  createCalls.length = 0;
  finders = [];
  mixedSearchImpl = undefined;
  grepImpl = undefined;
  multiGrepImpl = undefined;
  fileSearchImpl = undefined;
});

describe("pi-fff autocomplete registration", () => {
  test("session_start registers a provider without replacing the editor", async () => {
    const { ctx } = await start();

    expect(ctx.ui.addAutocompleteProvider).toHaveBeenCalledTimes(1);
    expect(ctx.ui.setEditorComponent).not.toHaveBeenCalled();
    expect(createCalls).toEqual([
      {
        basePath: "/tmp/workspace",
        frecencyDbPath: undefined,
        historyDbPath: undefined,
        aiMode: true,
        enableHomeDirScanning: false,
        enableFsRootScanning: false,
      },
    ]);
  });

  test("session_start survives hosts without addAutocompleteProvider", async () => {
    const setup = createPi();
    const ctx = {
      cwd: "/tmp/workspace",
      ui: {
        notify: mock(() => undefined),
        setEditorComponent: mock(() => undefined),
      },
    };
    fffExtension(setup.pi as any);

    const sessionStart = setup.events.get("session_start");
    await sessionStart?.({ reason: "startup" }, ctx);

    expect(ctx.ui.notify).not.toHaveBeenCalled();
    expect(createCalls).toHaveLength(1);
  });

  test("delegates non-@ completions to the current provider", async () => {
    const { ctx } = await start();
    const factory = ctx.ui.addAutocompleteProvider.mock.calls[0][0];
    const current = currentProvider();
    const provider = factory(current);

    const result = await provider.getSuggestions(["hello"], 0, 5, abortOptions());

    expect(result).toEqual({ items: [{ value: "base", label: "base" }], prefix: "ba" });
    expect(current.getSuggestions).toHaveBeenCalledTimes(1);
    expect(finders[0].mixedSearch).not.toHaveBeenCalled();
  });

  test("returns FFF-backed @ mention suggestions", async () => {
    mixedSearchImpl = (query, options) => {
      expect(query).toBe("src");
      expect(options).toEqual({ pageSize: 20 });
      return {
        ok: true,
        value: {
          items: [
            {
              type: "file",
              item: {
                relativePath: "src/index.ts",
                fileName: "index.ts",
                size: 1,
                modified: 1,
                accessFrecencyScore: 0,
                modificationFrecencyScore: 0,
                totalFrecencyScore: 0,
                gitStatus: "clean",
              },
            },
            {
              type: "directory",
              item: {
                relativePath: "src/components/",
                dirName: "components/",
                maxAccessFrecency: 0,
              },
            },
          ],
          scores: [],
          totalMatched: 2,
          totalFiles: 1,
          totalDirs: 1,
        },
      };
    };

    const { ctx } = await start();
    const factory = ctx.ui.addAutocompleteProvider.mock.calls[0][0];
    const current = currentProvider();
    const provider = factory(current);

    const result = await provider.getSuggestions(["open @src"], 0, 9, abortOptions());

    expect(result).toEqual({
      prefix: "@src",
      items: [
        {
          value: "@src/index.ts",
          label: "index.ts",
          description: "src/index.ts",
        },
        {
          value: "@src/components/",
          label: "components/",
          description: "src/components/",
        },
      ],
    });
    expect(current.getSuggestions).not.toHaveBeenCalled();
  });

  test("delegates when FFF lookup fails", async () => {
    mixedSearchImpl = () => {
      throw new Error("native lookup failed");
    };

    const { ctx } = await start();
    const factory = ctx.ui.addAutocompleteProvider.mock.calls[0][0];
    const current = currentProvider();
    const provider = factory(current);

    const result = await provider.getSuggestions(["@src"], 0, 4, abortOptions());

    expect(result).toEqual({ items: [{ value: "base", label: "base" }], prefix: "ba" });
    expect(current.getSuggestions).toHaveBeenCalledTimes(1);
  });

  test("completion application and file-completion trigger delegate to current provider", async () => {
    const { ctx } = await start();
    const factory = ctx.ui.addAutocompleteProvider.mock.calls[0][0];
    const current = currentProvider();
    const provider = factory(current);

    const applied = provider.applyCompletion(
      ["@src"],
      0,
      4,
      { value: "@src/index.ts", label: "index.ts" },
      "@src",
    );
    const shouldTrigger = provider.shouldTriggerFileCompletion(["@src"], 0, 4);

    expect(applied).toEqual({ lines: ["applied"], cursorLine: 0, cursorCol: 7 });
    expect(shouldTrigger).toBe(false);
    expect(current.applyCompletion).toHaveBeenCalledTimes(1);
    expect(current.shouldTriggerFileCompletion).toHaveBeenCalledTimes(1);
  });
});

describe("fff_grep contract", () => {
  async function grepTool() {
    const setup = await start();
    const tool = setup.tools.get("fff_grep");
    expect(tool).toBeDefined();
    return { tool, setup };
  }

  test("registers fff_grep and fff_find_files (no override names)", async () => {
    const { tools } = await start();
    expect([...tools.keys()].sort()).toEqual(["fff_find_files", "fff_grep"]);
  });

  test("literal:true routes to multiGrep with patterns untouched", async () => {
    const calls: any[] = [];
    multiGrepImpl = (options) => {
      calls.push(options);
      return emptyGrepResult;
    };
    const { tool } = await grepTool();
    await tool.execute("t1", { patterns: ["items[0]", "deploy? (y/n)"], literal: true });

    expect(calls).toHaveLength(1);
    expect(calls[0].patterns).toEqual(["items[0]", "deploy? (y/n)"]);
    expect(finders[0].grep).not.toHaveBeenCalled();
  });

  test("literal:false routes to grep in regex mode", async () => {
    const calls: any[] = [];
    grepImpl = (query, options) => {
      calls.push({ query, options });
      return emptyGrepResult;
    };
    const { tool } = await grepTool();
    await tool.execute("t1", { patterns: ["^export function"], literal: false });

    expect(calls).toHaveLength(1);
    expect(calls[0].query).toBe("^export function");
    expect((calls[0].options as any).mode).toBe("regex");
    expect(finders[0].multiGrep).not.toHaveBeenCalled();
  });

  test("literal:false with multiple patterns OR-combines via alternation", async () => {
    const calls: any[] = [];
    grepImpl = (query, options) => {
      calls.push({ query, options });
      return emptyGrepResult;
    };
    const { tool } = await grepTool();
    await tool.execute("t1", { patterns: ["foo\\d+", "bar\\d+"], literal: false });

    expect(calls[0].query).toBe("(?:foo\\d+)|(?:bar\\d+)");
  });

  test("missing literal is rejected", async () => {
    const { tool } = await grepTool();
    await expect(tool.execute("t1", { patterns: ["foo"] })).rejects.toThrow(/literal is required/);
  });

  test("empty patterns is rejected", async () => {
    const { tool } = await grepTool();
    await expect(tool.execute("t1", { patterns: [], literal: true })).rejects.toThrow(/at least 1/);
  });

  test("invalid regex fails with guidance instead of silently changing mode", async () => {
    const { tool } = await grepTool();
    await expect(
      tool.execute("t1", { patterns: ["foo("], literal: false }),
    ).rejects.toThrow(/literal: true/);
    expect(finders[0].grep).not.toHaveBeenCalled();
    expect(finders[0].multiGrep).not.toHaveBeenCalled();
  });

  test("wildcard-only regex is rejected with guidance", async () => {
    const { tool } = await grepTool();
    const result = await tool.execute("t1", { patterns: [".*"], literal: false });
    expect(result.content[0].text).toContain("matches everything");
    expect(finders[0].grep).not.toHaveBeenCalled();
  });

  test("literal '.*' is a real search, not a wildcard rejection", async () => {
    const calls: any[] = [];
    multiGrepImpl = (options) => {
      calls.push(options);
      return emptyGrepResult;
    };
    const { tool } = await grepTool();
    await tool.execute("t1", { patterns: [".*"], literal: true });
    expect(calls).toHaveLength(1);
  });

  test("zero matches never auto-broadens: no fuzzy retry, notice attached", async () => {
    const { tool } = await grepTool();
    const result = await tool.execute("t1", {
      patterns: ["nonexistent_symbol"],
      literal: true,
      within: "src/",
    });

    // multiGrep called exactly once — no fallback second call
    expect(finders[0].multiGrep).toHaveBeenCalledTimes(1);
    expect(finders[0].grep).not.toHaveBeenCalled();
    expect(result.content[0].text).toContain("0 matches");
    expect(result.content[0].text).not.toContain("Maybe you meant");
  });

  test("scope filters are passed as constraints in literal mode", async () => {
    const calls: any[] = [];
    multiGrepImpl = (options) => {
      calls.push(options);
      return emptyGrepResult;
    };
    const { tool } = await grepTool();
    await tool.execute("t1", {
      patterns: ["foo"],
      literal: true,
      within: "src/",
      glob: "*.ts",
      exclude_paths: ["test/"],
    });

    expect(calls[0].constraints).toContain("src/");
    expect(calls[0].constraints).toContain("*.ts");
    expect(calls[0].constraints).toContain("!test/");
  });

  test("case_sensitive:true disables smartCase", async () => {
    const calls: any[] = [];
    multiGrepImpl = (options) => {
      calls.push(options);
      return emptyGrepResult;
    };
    const { tool } = await grepTool();
    await tool.execute("t1", { patterns: ["Error"], literal: true, case_sensitive: true });
    expect(calls[0].smartCase).toBe(false);
  });

  test("output starts with base_path header", async () => {
    const { tool } = await grepTool();
    const result = await tool.execute("t1", { patterns: ["foo"], literal: true });
    expect(result.content[0].text).toStartWith("base_path: /tmp/workspace");
  });
});

describe("fff_find_files contract", () => {
  async function findTool() {
    const setup = await start();
    const tool = setup.tools.get("fff_find_files");
    expect(tool).toBeDefined();
    return { tool, setup };
  }

  test("query plus filters build one parser query", async () => {
    const calls: any[] = [];
    fileSearchImpl = (query, options) => {
      calls.push({ query, options });
      return emptySearchResult;
    };
    const { tool } = await findTool();
    await tool.execute("t1", {
      query: "profile",
      within: "src/",
      extensions: ["ts", "tsx"],
      exclude_paths: ["test/"],
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].query).toContain("src/");
    expect(calls[0].query).toContain("*.{ts,tsx}");
    expect(calls[0].query).toContain("!test/");
    expect(calls[0].query).toContain("profile");
  });

  test("weak results are not truncated below the caller limit", async () => {
    fileSearchImpl = () => ({
      ok: true,
      value: {
        items: Array.from({ length: 10 }, (_, i) => ({
          relativePath: `file${i}.ts`,
          fileName: `file${i}.ts`,
          size: 1,
          modified: 1,
          accessFrecencyScore: 0,
          modificationFrecencyScore: 0,
          totalFrecencyScore: 0,
          gitStatus: "clean",
        })),
        // low top score triggers the weak classification
        scores: [{ total: 1 }],
        totalMatched: 10,
        totalFiles: 10,
        totalDirs: 0,
      },
    });
    const { tool } = await findTool();
    const result = await tool.execute("t1", { query: "somelongquery", limit: 10 });
    const text = result.content[0].text as string;
    const fileLines = text
      .split("\n")
      .filter((l: string) => l.startsWith("file"));
    expect(fileLines).toHaveLength(10);
    expect(text).toContain("Weak fuzzy matches");
  });

  test("output starts with base_path header", async () => {
    const { tool } = await findTool();
    const result = await tool.execute("t1", { query: "foo" });
    expect(result.content[0].text).toStartWith("base_path: /tmp/workspace");
  });
});

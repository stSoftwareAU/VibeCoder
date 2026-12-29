// Issue #4392 — the module `deno cache` resolves to pre-warm the image cache.
// It only names the dependencies; nothing here runs.
import "@playwright/mcp";
import "playwright";
import "playwright-core";
import "commonmark";
import "json5";
import "@iarna/toml";
import "@std/assert";
import "@std/crypto";
import "@std/yaml/parse";
import "@std/internal";

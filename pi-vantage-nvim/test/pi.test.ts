import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { Config, Effect } from "effect";
import { socketPath } from "../server.ts";
import { tempDirectory, testEffect } from "./fake.ts";

const extensionPath = Config.String("VANTAGE_TEST_EXTENSION").pipe(Config.withDefault(fileURLToPath(new URL("../index.ts", import.meta.url))));

const loadPi = Effect.gen(function* () {
  const cwd = yield* tempDirectory(join(tmpdir(), "vantage-pi-fixture-"));
  const agentDir = yield* tempDirectory(join(tmpdir(), "vantage-pi-settings-"));
  const settingsManager = SettingsManager.inMemory();

  const loader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    additionalExtensionPaths: [yield* extensionPath],
    noExtensions: true,
    noSkills: true,
    noThemes: true,
    noPromptTemplates: true,
    noContextFiles: true,
  });

  yield* Effect.promise(() => loader.reload());
  assert.deepEqual(loader.getExtensions().errors, []);

  const models = yield* Effect.promise(() => ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsStorePath: join(agentDir, "models-cache.json"),
    modelsPath: null,
    allowModelNetwork: false,
    refreshOnCreate: false,
  }));

  const model = models.getModels().at(0);
  assert.ok(model, "Pi must have an offline built-in model definition; it will not be called");

  const sessionManager = SessionManager.inMemory(cwd);
  // Pi only runs a nested tool call when there is an assistant turn to attribute it to.
  sessionManager.appendMessage({ role: "user", content: "Fixture", timestamp: 1 });
  sessionManager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "Fixture turn" }],
    api: model.api,
    model: model.id,
    provider: model.provider,
    stopReason: "stop",
    timestamp: 2,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  });

  const { session } = yield* Effect.acquireRelease(
    Effect.promise(() => createAgentSession({
      cwd,
      agentDir,
      modelRuntime: models,
      model,
      resourceLoader: loader,
      settingsManager,
      sessionManager,
      noTools: "builtin",
    })),
    ({ session }) => Effect.promise(() => session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" })).pipe(
      Effect.ensuring(Effect.sync(() => session.dispose())),
    ),
  );

  return { session, cwd };
});

testEffect("Pi loads the extension and validates and executes a generated reply-tool schema offline", Effect.scoped(Effect.gen(function* () {
  const { session, cwd } = yield* loadPi;
  const errors: string[] = [];
  const file = yield* socketPath(cwd);
  yield* Effect.promise(() => session.bindExtensions({ mode: "tui", onError: (error) => { errors.push(error.error); } }));
  assert.deepEqual(errors, []);
  assert.equal(existsSync(file), true);
  assert.deepEqual(session.getActiveToolNames().toSorted(), ["vantage_diff_tour", "vantage_walkthrough"]);
  assert.equal(session.extensionRunner.getAllRegisteredTools().length, 5);

  const ctx = session.extensionRunner.createToolContext("fixture-tool", undefined);

  const walkthrough = (stops: readonly { ref: { path: string; startLine: number; endLine: number }; title: string; note: string }[]) => Effect.promise(() => ctx.executeTool(
    "vantage_walkthrough",
    { title: "Upload", summary: "Entry point", stops },
  ));

  const invalid = yield* walkthrough([]);
  assert.equal(invalid.isError, true);
  assert.equal(invalid.durationMs, undefined, "Pi rejects the input before invoking the callback");

  const valid = yield* walkthrough([{ ref: { path: "a.ts", startLine: 1, endLine: 1 }, title: "Entry", note: "Starts here." }]);
  assert.equal(valid.isError, false, valid.result.content.find((part) => part.type === "text")?.text);
  assert.deepEqual(valid.result.content, [{ type: "text", text: 'Published walkthrough "Upload" with 1 stops to Neovim.' }]);
  assert.ok(session.sessionManager.getBranch().some((entry) => entry.type === "custom" && entry.customType === "vantage-review"));

  yield* Effect.promise(() => session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }));
  assert.equal(existsSync(file), false);
})));

testEffect("Pi RPC loads the tools without advertising a socket", Effect.scoped(Effect.gen(function* () {
  const { session, cwd } = yield* loadPi;
  yield* Effect.promise(() => session.bindExtensions({ mode: "rpc" }));
  assert.equal(existsSync(yield* socketPath(cwd)), false);
  const ctx = session.extensionRunner.createToolContext("fixture-rpc", undefined);

  const result = yield* Effect.promise(() => ctx.executeTool("vantage_walkthrough", {
    title: "Fixture",
    summary: "No TUI",
    stops: [{ ref: { path: "a.ts", startLine: 1, endLine: 1 }, title: "Entry", note: "Starts here." }],
  }));

  assert.equal(result.isError, true);
  assert.deepEqual(result.result.content, [{ type: "text", text: "pi-vantage-nvim serves only the interactive Pi TUI" }]);
})));

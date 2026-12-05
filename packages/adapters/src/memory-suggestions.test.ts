import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { NodeFileSystem } from "@effect/platform-node";
import type {
  FactSuggestionInput,
  LessonProposalInput,
  RevisionSuggestionInput,
} from "@jazz/core/interfaces/memory-suggestion";
import { formatLessonEntry } from "@jazz/core/memory/lesson-entry";
import { quotedSentenceKeys } from "@jazz/core/memory/source-trust";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Effect, FileSystem } from "effect";
import { systemError } from "effect/PlatformError";
import { MemoryServiceImpl } from "./memory-service";
import { reconcileMemorySuggestions } from "./memory-suggestions";

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "jazz-lessons-test-"));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function runEffect<A>(effect: Effect.Effect<A, unknown, FileSystem.FileSystem>) {
  return Effect.runPromise(effect.pipe(Effect.provide(NodeFileSystem.layer)));
}

function makeService(): MemoryServiceImpl {
  return new MemoryServiceImpl({
    baseMemoryDirectory: tmpDir,
    receiptsDirectory: path.join(tmpDir, ".memory-receipts"),
  });
}

const priorArt: LessonProposalInput = {
  subject: "prior art before building",
  rule: "Search for existing products before proposing to build a new one.",
  mistake: "Planned a reader app without noticing an open-source one already did it.",
  topic: "planning-a-new-project",
  scope: "personal",
  proposedBy: "agent-1",
  conversationId: "conversation-1",
};

describe("lesson proposals", () => {
  test("a proposal waits in the queue and writes nothing to memory", async () => {
    const service = makeService();
    const outcome = await runEffect(service.proposeLesson(priorArt));

    expect(outcome.success).toBe(true);
    expect(
      (await runEffect(service.pendingSuggestions())).map((proposal) =>
        proposal.kind === "lesson" ? proposal.rule : undefined,
      ),
    ).toEqual([priorArt.rule]);
    const listing = await runEffect(service.view(""));
    expect(listing.kind === "directory" ? listing.entries : []).toEqual([]);
  });

  test("a reworded duplicate of a waiting rule is not queued twice", async () => {
    const service = makeService();
    await runEffect(service.proposeLesson(priorArt));
    const again = await runEffect(
      service.proposeLesson({
        ...priorArt,
        rule: "search for existing products, before proposing to build a new one",
      }),
    );

    expect(again.success).toBe(true);
    expect(await runEffect(service.pendingSuggestions())).toHaveLength(1);
  });

  test("rules that differ by a meaningful symbol are each queued", async () => {
    const service = makeService();
    for (const language of ["C", "C++", "C#"]) {
      await runEffect(
        service.proposeLesson({ ...priorArt, rule: `Write the examples in ${language}.` }),
      );
    }

    expect(await runEffect(service.pendingSuggestions())).toHaveLength(3);
  });

  test("more than 40 distinct proposals remain available for review", async () => {
    const service = makeService();
    for (let index = 0; index < 45; index += 1) {
      const outcome = await runEffect(
        service.proposeLesson({ ...priorArt, rule: `Rule number ${String(index)}.` }),
      );
      expect(outcome.success).toBe(true);
    }
    const pending = await runEffect(service.pendingSuggestions());
    expect(pending).toHaveLength(45);
    expect(pending[0]).toMatchObject({ kind: "lesson", rule: "Rule number 0." });
    expect(pending[44]).toMatchObject({ kind: "lesson", rule: "Rule number 44." });
  });

  test("accepting saves the rule under its situation as a lesson and dequeues it", async () => {
    const service = makeService();
    const proposed = await runEffect(service.proposeLesson(priorArt));
    if (!proposed.success) {
      throw new Error(proposed.message);
    }
    const accepted = await runEffect(service.acceptSuggestion(proposed.suggestion.id));

    expect(accepted).toMatchObject({
      success: true,
      path: "personal/when/planning-a-new-project/prior-art-before-building.md",
    });
    const entry = await runEffect(
      service.view("personal/when/planning-a-new-project/prior-art-before-building.md"),
    );
    expect(entry.kind === "file" ? entry.content.split("\n")[0] : undefined).toBe(priorArt.rule);
    const provenance = await runEffect(
      service.provenance("personal/when/planning-a-new-project/prior-art-before-building.md"),
    );
    expect(provenance?.origin).toBe("lesson");
    expect(provenance?.failure).toEqual({
      kind: "correction",
      correctedBehavior: priorArt.mistake,
    });
    expect(await runEffect(service.pendingSuggestions())).toEqual([]);
  });

  test("a proposal whose destination was taken waits against that entry, and keeping it replaces it", async () => {
    const service = makeService();
    const lessonPath = "personal/when/planning-a-new-project/prior-art-before-building.md";
    const proposed = await runEffect(service.proposeLesson(priorArt));
    if (!proposed.success) {
      throw new Error(proposed.message);
    }
    await runEffect(service.create(lessonPath, "Already here.\n", { agentId: "agent-1" }));

    const pending = await runEffect(service.pendingSuggestions());

    expect(pending).toMatchObject([
      { id: proposed.suggestion.id, previousContent: "Already here.\n" },
    ]);
    expect((await runEffect(service.acceptSuggestion(proposed.suggestion.id))).success).toBe(true);
    const entry = await runEffect(service.view(lessonPath));
    expect(entry.kind === "file" ? entry.content : undefined).toBe(
      formatLessonEntry(priorArt.rule, priorArt.mistake),
    );
    expect((await runEffect(service.provenance(lessonPath)))?.origin).toBe("lesson");
    expect(await runEffect(service.pendingSuggestions())).toEqual([]);
  });

  test("accepting a proposal whose destination was taken since listing writes nothing and waits again", async () => {
    const service = makeService();
    const lessonPath = "personal/when/planning-a-new-project/prior-art-before-building.md";
    const proposed = await runEffect(service.proposeLesson(priorArt));
    if (!proposed.success) {
      throw new Error(proposed.message);
    }
    await runEffect(service.create(lessonPath, "Already here.\n", { agentId: "agent-1" }));

    const accepted = await runEffect(service.acceptSuggestion(proposed.suggestion.id));

    expect(accepted.success).toBe(false);
    const entry = await runEffect(service.view(lessonPath));
    expect(entry.kind === "file" ? entry.content : undefined).toBe("Already here.\n");
    expect(await runEffect(service.pendingSuggestions())).toMatchObject([
      { previousContent: "Already here.\n" },
    ]);
  });

  test("rejecting drops the proposal without touching memory", async () => {
    const service = makeService();
    const proposed = await runEffect(service.proposeLesson(priorArt));
    if (!proposed.success) {
      throw new Error(proposed.message);
    }

    expect((await runEffect(service.rejectSuggestion(proposed.suggestion.id))).success).toBe(true);
    expect(await runEffect(service.pendingSuggestions())).toEqual([]);
    expect((await runEffect(service.rejectSuggestion(proposed.suggestion.id))).success).toBe(false);
  });

  test("an unreadable queue lists as empty but refuses new proposals", async () => {
    const service = makeService();
    fs.writeFileSync(path.join(tmpDir, ".pending-memory.json"), "{not json");

    expect(await runEffect(service.pendingSuggestions())).toEqual([]);
    const outcome = await runEffect(service.proposeLesson(priorArt).pipe(Effect.result));
    expect(outcome._tag).toBe("Failure");
  });

  test("an accept and a reject racing on one lesson never both succeed", async () => {
    for (let round = 0; round < 5; round += 1) {
      const service = makeService();
      const proposed = await runEffect(
        service.proposeLesson({ ...priorArt, subject: `prior art ${String(round)}` }),
      );
      if (!proposed.success) {
        throw new Error(proposed.message);
      }
      const [accepted, rejected] = await Promise.all([
        runEffect(service.acceptSuggestion(proposed.suggestion.id)),
        runEffect(service.rejectSuggestion(proposed.suggestion.id)),
      ]);
      const saved = await runEffect(
        service.view(`personal/when/planning-a-new-project/prior-art-${String(round)}.md`),
      );

      expect(accepted.success !== rejected.success).toBe(true);
      expect(saved.kind === "file").toBe(accepted.success);
      expect(await runEffect(service.pendingSuggestions())).toEqual([]);
    }
  });

  test("stores proposal text without terminal control characters", async () => {
    const service = makeService();
    await runEffect(
      service.proposeLesson({
        ...priorArt,
        rule: "Check first.\u001b[2J\u001b]8;;https://example.com\u0007 Then build.",
        mistake: "Skipped\nthe check.",
      }),
    );

    const [stored] = (await runEffect(service.pendingSuggestions())).filter(
      (suggestion) => suggestion.kind === "lesson",
    );
    // eslint-disable-next-line no-control-regex
    expect(stored?.rule).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    expect(stored?.rule).toStartWith("Check first.");
    expect(stored?.mistake).toBe("Skipped the check.");
  });

  test("refuses a scope that cannot name a memory directory", async () => {
    const service = makeService();
    const outcome = await runEffect(service.proposeLesson({ ...priorArt, scope: "../outside" }));

    expect(outcome.success).toBe(false);
    expect(await runEffect(service.pendingSuggestions())).toEqual([]);
  });
});

const fruitPath = "personal/when/food/favorite-fruit.md";

function fruitSuggestion(change: FactSuggestionInput["change"]): FactSuggestionInput {
  return {
    change,
    quote: "My favorite fruit is mango.",
    quotedSentenceKeys: quotedSentenceKeys(
      { id: "user:1", text: "My favorite fruit is mango." },
      "My favorite fruit is mango.",
    ),
    proposedBy: "memory-extractor",
    conversationId: "conversation-1",
  };
}

describe("fact suggestions", () => {
  test("wait in the same queue as lessons and write nothing until accepted", async () => {
    const service = makeService();
    await runEffect(service.proposeLesson(priorArt));
    const suggested = await runEffect(
      service.suggestFact(
        fruitSuggestion({
          command: "create",
          path: fruitPath,
          content: 'The user said: "My favorite fruit is mango."\n',
        }),
      ),
    );

    expect(suggested.success).toBe(true);
    expect((await runEffect(service.pendingSuggestions())).map((item) => item.kind)).toEqual([
      "lesson",
      "fact",
    ]);
    expect((await runEffect(service.view(fruitPath))).kind).toBe("not_found");
  });

  test("the same write suggested twice is queued once", async () => {
    const service = makeService();
    const change = {
      command: "create",
      path: fruitPath,
      content: 'The user said: "My favorite fruit is mango."\n',
    } as const;
    const first = await runEffect(service.suggestFact(fruitSuggestion(change)));
    const second = await runEffect(service.suggestFact(fruitSuggestion(change)));

    expect(first.success && second.success && first.suggestion.id === second.suggestion.id).toBe(
      true,
    );
    expect(await runEffect(service.pendingSuggestions())).toHaveLength(1);
  });

  test("accepting a create writes it as an automatic entry and dequeues it", async () => {
    const service = makeService();
    const suggested = await runEffect(
      service.suggestFact(
        fruitSuggestion({
          command: "create",
          path: fruitPath,
          content: 'The user said: "My favorite fruit is mango."\n',
        }),
      ),
    );
    if (!suggested.success) {
      throw new Error(suggested.message);
    }
    const accepted = await runEffect(service.acceptSuggestion(suggested.suggestion.id));

    expect(accepted).toMatchObject({ success: true, path: fruitPath });
    const entry = await runEffect(service.view(fruitPath));
    expect(entry.kind === "file" ? entry.content : undefined).toBe(
      'The user said: "My favorite fruit is mango."\n',
    );
    expect((await runEffect(service.provenance(fruitPath)))?.origin).toBe("auto");
    expect(await runEffect(service.pendingSuggestions())).toEqual([]);
  });

  test("accepting an amendment after the entry changed writes nothing and waits against the new text", async () => {
    const service = makeService();
    await runEffect(
      service.create(fruitPath, 'The user said: "Banana."\n', { agentId: "agent-1" }),
    );
    const suggested = await runEffect(
      service.suggestFact(
        fruitSuggestion({
          command: "amend",
          path: fruitPath,
          previousContent: 'The user said: "Banana."\n',
          content: 'The user said: "My favorite fruit is mango."\n',
        }),
      ),
    );
    if (!suggested.success) {
      throw new Error(suggested.message);
    }
    await runEffect(
      service.strReplace(fruitPath, 'The user said: "Banana."\n', 'The user said: "Kiwi."\n', {
        agentId: "agent-1",
      }),
    );
    const accepted = await runEffect(service.acceptSuggestion(suggested.suggestion.id));

    expect(accepted.success).toBe(false);
    const entry = await runEffect(service.view(fruitPath));
    expect(entry.kind === "file" ? entry.content : undefined).toBe('The user said: "Kiwi."\n');
    expect(await runEffect(service.pendingSuggestions())).toMatchObject([
      { change: { command: "amend", previousContent: 'The user said: "Kiwi."\n' } },
    ]);
  });

  test("a create onto an entry saved since is reviewed as an edit of it, and keeping it replaces it", async () => {
    const service = makeService();
    const suggested = await runEffect(
      service.suggestFact(
        fruitSuggestion({
          command: "create",
          path: fruitPath,
          content: 'The user said: "My favorite fruit is mango."\n',
        }),
      ),
    );
    if (!suggested.success) {
      throw new Error(suggested.message);
    }
    await runEffect(
      service.create(fruitPath, 'The user said: "Mango, always."\n', { agentId: "agent-1" }),
    );

    expect(await runEffect(service.pendingSuggestions())).toMatchObject([
      {
        id: suggested.suggestion.id,
        change: { command: "amend", previousContent: 'The user said: "Mango, always."\n' },
      },
    ]);
    expect((await runEffect(service.acceptSuggestion(suggested.suggestion.id))).success).toBe(true);
    const entry = await runEffect(service.view(fruitPath));
    expect(entry.kind === "file" ? entry.content : undefined).toBe(
      'The user said: "My favorite fruit is mango."\n',
    );
    expect(await runEffect(service.pendingSuggestions())).toEqual([]);
  });

  test("a create memory already holds leaves the queue without a write", async () => {
    const service = makeService();
    const suggested = await runEffect(
      service.suggestFact(
        fruitSuggestion({
          command: "create",
          path: fruitPath,
          content: 'The user said: "My favorite fruit is mango."\n',
        }),
      ),
    );
    if (!suggested.success) {
      throw new Error(suggested.message);
    }
    await runEffect(
      service.create(fruitPath, "The user said: my favorite fruit is Mango\n", {
        agentId: "agent-1",
      }),
    );

    expect(await runEffect(service.pendingSuggestions())).toEqual([]);
    const entry = await runEffect(service.view(fruitPath));
    expect(entry.kind === "file" ? entry.content : undefined).toBe(
      "The user said: my favorite fruit is Mango\n",
    );
  });

  test("a fact quoting words the user since had forgotten leaves the queue at listing", async () => {
    const service = makeService();
    const suggestion = fruitSuggestion({
      command: "create",
      path: fruitPath,
      content: 'The user said: "My favorite fruit is mango."\n',
    });
    const otherPath = "personal/when/food/fruit-notes.md";
    await runEffect(
      service.create(otherPath, 'The user said: "My favorite fruit is mango."\n', {
        agentId: "agent-1",
        quotedSentenceKeys: suggestion.quotedSentenceKeys,
      }),
    );
    const suggested = await runEffect(service.suggestFact(suggestion));
    if (!suggested.success) {
      throw new Error(suggested.message);
    }
    await runEffect(service.delete(otherPath));

    expect(await runEffect(service.pendingSuggestions())).toEqual([]);
    expect((await runEffect(service.view(fruitPath))).kind).toBe("not_found");
  });

  test("an amendment whose entry was removed is reviewed as a new entry", async () => {
    const service = makeService();
    await runEffect(
      service.create(fruitPath, 'The user said: "Banana."\n', { agentId: "agent-1" }),
    );
    const suggested = await runEffect(
      service.suggestFact(
        fruitSuggestion({
          command: "amend",
          path: fruitPath,
          previousContent: 'The user said: "Banana."\n',
          content: 'The user said: "My favorite fruit is mango."\n',
        }),
      ),
    );
    if (!suggested.success) {
      throw new Error(suggested.message);
    }
    await runEffect(service.delete(fruitPath));

    expect(await runEffect(service.pendingSuggestions())).toMatchObject([
      { change: { command: "create", path: fruitPath } },
    ]);
    expect((await runEffect(service.acceptSuggestion(suggested.suggestion.id))).success).toBe(true);
    expect((await runEffect(service.view(fruitPath))).kind).toBe("file");
  });

  test("accepting an amendment against the unchanged entry replaces it", async () => {
    const service = makeService();
    await runEffect(
      service.create(fruitPath, 'The user said: "Banana."\n', { agentId: "agent-1" }),
    );
    const suggested = await runEffect(
      service.suggestFact(
        fruitSuggestion({
          command: "amend",
          path: fruitPath,
          previousContent: 'The user said: "Banana."\n',
          content: 'The user said: "My favorite fruit is mango."\n',
        }),
      ),
    );
    if (!suggested.success) {
      throw new Error(suggested.message);
    }

    expect((await runEffect(service.acceptSuggestion(suggested.suggestion.id))).success).toBe(true);
    const entry = await runEffect(service.view(fruitPath));
    expect(entry.kind === "file" ? entry.content : undefined).toBe(
      'The user said: "My favorite fruit is mango."\n',
    );
  });
});

describe("revision suggestions", () => {
  const stalePath = "personal/when/food/fruit.md";
  const staleContent = 'The user said: "Banana."\n';

  function removal(previousContent = staleContent): RevisionSuggestionInput {
    return {
      change: { command: "delete", path: stalePath, previousContent },
      reason: "personal/when/food/favorite-fruit.md already records the newer favorite.",
      proposedBy: "memory-learner",
      conversationId: "conversation-1",
    };
  }

  test("a removal waits in the queue and leaves the entry in place", async () => {
    const service = makeService();
    await runEffect(service.create(stalePath, staleContent, { agentId: "agent-1" }));
    const outcome = await runEffect(service.suggestRevision(removal()));

    expect(outcome.success).toBe(true);
    expect((await runEffect(service.pendingSuggestions())).map((item) => item.kind)).toEqual([
      "revision",
    ]);
    expect((await runEffect(service.view(stalePath))).kind).toBe("file");
  });

  test("the same removal suggested twice is queued once", async () => {
    const service = makeService();
    await runEffect(service.create(stalePath, staleContent, { agentId: "agent-1" }));
    await runEffect(service.suggestRevision(removal()));
    await runEffect(service.suggestRevision(removal()));

    expect(await runEffect(service.pendingSuggestions())).toHaveLength(1);
  });

  test("two different rewrites of one entry both wait for review", async () => {
    const service = makeService();
    await runEffect(service.create(stalePath, staleContent, { agentId: "agent-1" }));
    const rewrite = (content: string): RevisionSuggestionInput => ({
      change: { command: "rewrite", path: stalePath, previousContent: staleContent, content },
      reason: "Sharper rule.",
      proposedBy: "memory-learner",
    });
    await runEffect(service.suggestRevision(rewrite("Check prior art before building.\n")));
    await runEffect(service.suggestRevision(rewrite("Search for existing tools first.\n")));

    expect(await runEffect(service.pendingSuggestions())).toHaveLength(2);
  });

  test("a removal against different text is not taken for one already waiting", async () => {
    const service = makeService();
    const first = await runEffect(service.suggestRevision(removal()));
    const second = await runEffect(service.suggestRevision(removal('The user said: "Mango."\n')));

    expect(first.success && second.success).toBe(true);
    expect(first.success ? first.suggestion.id : "").not.toBe(
      second.success ? second.suggestion.id : "",
    );
  });

  test("refuses a removal without a reason", async () => {
    const service = makeService();
    const outcome = await runEffect(service.suggestRevision({ ...removal(), reason: "  " }));

    expect(outcome.success).toBe(false);
    expect(await runEffect(service.pendingSuggestions())).toEqual([]);
  });

  test("accepting a removal deletes the unchanged entry and dequeues it", async () => {
    const service = makeService();
    await runEffect(service.create(stalePath, staleContent, { agentId: "agent-1" }));
    const suggested = await runEffect(service.suggestRevision(removal()));
    if (!suggested.success) {
      throw new Error(suggested.message);
    }

    const accepted = await runEffect(service.acceptSuggestion(suggested.suggestion.id));

    expect(accepted).toMatchObject({ success: true, message: `Removed ${stalePath}.` });
    expect((await runEffect(service.view(stalePath))).kind).toBe("not_found");
    expect(await runEffect(service.pendingSuggestions())).toEqual([]);
  });

  test("accepting a removal after the entry changed keeps the entry and drops the suggestion", async () => {
    const service = makeService();
    await runEffect(service.create(stalePath, staleContent, { agentId: "agent-1" }));
    const suggested = await runEffect(service.suggestRevision(removal()));
    if (!suggested.success) {
      throw new Error(suggested.message);
    }
    await runEffect(
      service.strReplace(stalePath, staleContent, 'The user said: "Mango."\n', {
        agentId: "agent-1",
      }),
    );

    const accepted = await runEffect(service.acceptSuggestion(suggested.suggestion.id));

    expect(accepted.success).toBe(false);
    expect((await runEffect(service.view(stalePath))).kind).toBe("file");
    expect(await runEffect(service.pendingSuggestions())).toEqual([]);
  });

  test("a removal of an entry already gone leaves the queue at listing", async () => {
    const service = makeService();
    await runEffect(service.create(stalePath, staleContent, { agentId: "agent-1" }));
    const suggested = await runEffect(service.suggestRevision(removal()));
    if (!suggested.success) {
      throw new Error(suggested.message);
    }
    await runEffect(service.delete(stalePath));

    expect(await runEffect(service.pendingSuggestions())).toEqual([]);
  });

  test("a removal whose entry cannot be checked stays waiting rather than reading as removed", async () => {
    const service = makeService();
    await runEffect(service.create(stalePath, staleContent, { agentId: "agent-1" }));
    const suggested = await runEffect(service.suggestRevision(removal()));
    if (!suggested.success) {
      throw new Error(suggested.message);
    }
    const entryFile = fs.realpathSync(path.join(tmpDir, stalePath));

    const pending = await runEffect(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const statDenied = FileSystem.FileSystem.of({
          ...fileSystem,
          stat: (target) =>
            target === entryFile
              ? Effect.fail(
                  systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "stat",
                    pathOrDescriptor: target,
                  }),
                )
              : fileSystem.stat(target),
        });
        return yield* service
          .pendingSuggestions()
          .pipe(Effect.provideService(FileSystem.FileSystem, statDenied));
      }),
    );

    expect(pending.map((suggestion) => suggestion.id)).toEqual([suggested.suggestion.id]);
    expect((await runEffect(service.view(stalePath))).kind).toBe("file");
  });

  test("a removal whose entry changed is dropped at listing and the entry kept", async () => {
    const service = makeService();
    await runEffect(service.create(stalePath, staleContent, { agentId: "agent-1" }));
    const suggested = await runEffect(service.suggestRevision(removal()));
    if (!suggested.success) {
      throw new Error(suggested.message);
    }
    await runEffect(
      service.strReplace(stalePath, staleContent, 'The user said: "Mango."\n', {
        agentId: "agent-1",
      }),
    );

    expect(await runEffect(service.pendingSuggestions())).toEqual([]);
    expect((await runEffect(service.view(stalePath))).kind).toBe("file");
  });

  test("accepting a removal of an unreadable entry reports the read error, not a change", async () => {
    const service = makeService();
    await runEffect(service.create(stalePath, staleContent, { agentId: "agent-1" }));
    const suggested = await runEffect(service.suggestRevision(removal()));
    if (!suggested.success) {
      throw new Error(suggested.message);
    }
    const entryFile = path.join(tmpDir, stalePath);
    fs.chmodSync(entryFile, 0o000);

    try {
      const accepted = await runEffect(service.acceptSuggestion(suggested.suggestion.id));

      expect(accepted.success).toBe(false);
      expect(accepted.message).toContain("Could not read");
      expect(await runEffect(service.pendingSuggestions())).toHaveLength(1);
    } finally {
      fs.chmodSync(entryFile, 0o600);
    }
  });

  test("accepting a lesson rewrite replaces the lesson's text", async () => {
    const service = makeService();
    const proposed = await runEffect(service.proposeLesson(priorArt));
    if (!proposed.success) {
      throw new Error(proposed.message);
    }
    const accepted = await runEffect(service.acceptSuggestion(proposed.suggestion.id));
    const lessonPath = accepted.success ? accepted.path : undefined;
    if (lessonPath === undefined) {
      throw new Error("lesson was not saved");
    }
    const current = await runEffect(service.view(lessonPath));
    const previousContent = current.kind === "file" ? current.content : "";
    const rewritten = formatLessonEntry(
      "Search for existing tools before proposing to build anything new.",
      priorArt.mistake,
    );
    const suggested = await runEffect(
      service.suggestRevision({
        change: { command: "rewrite", path: lessonPath, previousContent, content: rewritten },
        reason: "Covers tools as well as products.",
        proposedBy: "memory-learner",
      }),
    );
    if (!suggested.success) {
      throw new Error(suggested.message);
    }

    expect((await runEffect(service.acceptSuggestion(suggested.suggestion.id))).success).toBe(true);
    const entry = await runEffect(service.view(lessonPath));
    expect(entry.kind === "file" ? entry.content : undefined).toBe(rewritten);
    expect((await runEffect(service.provenance(lessonPath)))?.origin).toBe("lesson");
  });
});

describe("reconcileMemorySuggestions", () => {
  test("reads each destination once however many suggestions target it", async () => {
    const service = makeService();
    const entryPath = "personal/when/food/fruit.md";
    for (const content of ["Banana.\n", "Kiwi.\n", "Mango.\n"]) {
      await runEffect(
        service.suggestRevision({
          change: { command: "rewrite", path: entryPath, previousContent: "Apple.\n", content },
          reason: "Newer favorite.",
          proposedBy: "memory-learner",
        }),
      );
    }
    let reads = 0;

    const reconciled = await runEffect(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        return yield* reconcileMemorySuggestions(
          fileSystem,
          tmpDir,
          () => {
            reads += 1;
            return Effect.succeed({ readable: true, text: "Apple.\n" } as const);
          },
          new Set(),
        );
      }),
    );

    expect(reconciled.waiting).toHaveLength(3);
    expect(reads).toBe(1);
  });
});

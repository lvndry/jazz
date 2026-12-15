import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import type { PersonaService } from "@/core/interfaces/persona-service";
import { partialFake } from "@/core/test-support/fakes";
import type { Persona } from "@/core/types/persona";
import { AgentPromptBuilder, type AgentPromptOptions } from "./agent-prompt";

const persona: Persona = {
  id: "test-id",
  name: "test",
  description: "test persona",
  systemPrompt: "You are {agentName}.",
  createdAt: new Date(0),
  updatedAt: new Date(0),
};

const personaService = partialFake<PersonaService>({
  getPersonaByIdentifier: () => Effect.succeed(persona),
});

const memorySource = { id: "user:run-1", text: "My favorite fruit is mango." };

function lastUserMessage(options: AgentPromptOptions) {
  const messages = Effect.runSync(
    new AgentPromptBuilder().buildAgentMessages("default", options, personaService),
  );
  return messages.filter((message) => message.role === "user").at(-1);
}

describe("memory source on the user message", () => {
  test("carries the source beside the message and sends the model only what was typed", () => {
    const message = lastUserMessage({
      agentName: "Test",
      agentDescription: "a test agent.",
      userInput: memorySource.text,
      memorySource,
      toolNames: ["manage_memory"],
    });

    expect(message?.content).toBe(memorySource.text);
    expect(message?.memorySource).toEqual(memorySource);
  });
});

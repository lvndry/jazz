import { Duration, Effect } from "effect";
import { LLM_TIMEOUT_SECONDS } from "@/core/constants/agent";
import { TimeoutError } from "@/core/types/errors";

/**
 * Bound one non-streaming model attempt to `LLM_TIMEOUT_SECONDS`, failing with Jazz's
 * `TimeoutError`, which names the agent and the limit and which the LLM retry schedule
 * retries. A request that does not stream sends nothing until it is done, so this limit is the
 * only thing that ends one the server never answers. Streaming attempts need no wall-clock
 * limit: the stream idle timeout ends one that goes silent, so a model that keeps producing
 * output is never cut off however long it reasons.
 *
 * `Effect.timeout` fails with Effect's own `TimeoutError`, whose tag is also "TimeoutError" but
 * which carries no operation or duration, and which the retry classifier does not recognize.
 */
export function withNonStreamingAttemptTimeout(
  agentName: string,
): <A, E, R>(attempt: Effect.Effect<A, E, R>) => Effect.Effect<A, E | TimeoutError, R> {
  return (attempt) =>
    attempt.pipe(
      Effect.timeoutOrElse({
        duration: Duration.seconds(LLM_TIMEOUT_SECONDS),
        orElse: () =>
          Effect.fail(
            new TimeoutError({
              operation: `${agentName}'s non-streaming model request`,
              timeout: LLM_TIMEOUT_SECONDS * 1000,
              suggestion: "Check connectivity to the model provider, or try again.",
            }),
          ),
      }),
    );
}

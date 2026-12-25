/** Terminal input descriptors; source content is committed to the presentation document. */
import type {
  ChoicePreviewLine,
  PromptChoiceAction,
  PromptTagTone,
  TerminalOutput,
  TerminalOutputKind,
} from "@jazz/core/interfaces/terminal";
import type { PresentationContent } from "@jazz/core/types/presentation-content";
import type { Effect } from "effect";

export type OutputType = TerminalOutputKind;

/** Input type for adding output entries - id is auto-generated */
export interface OutputEntry {
  type: OutputType;
  message: TerminalOutput | PresentationContent;
  timestamp: Date;
  /** Optional ID for entries that need to be updated later */
  id?: string;
}

/** Full output entry with auto-generated id */
export interface OutputEntryWithId extends OutputEntry {
  id: string;
}

export type PromptType =
  | "text"
  | "chat"
  | "select"
  | "confirm"
  | "password"
  | "checkbox"
  | "search"
  | "hidden"
  | "questionnaire"
  | "filepicker"
  | "theme";

export interface Choice<T = unknown> {
  label: string;
  value: T;
  description?: string;
  disabled?: boolean;
  /** A short state flush right on the row, such as "key saved". */
  tag?: string;
  tagTone?: PromptTagTone;
  /** Rendered live beside (fullscreen) or beneath (Ink) the choice while it is highlighted. */
  preview?: readonly ChoicePreviewLine[];
  /** Offered on ctrl+x while the choice is highlighted in a `search`; see `choice-removal.ts`. */
  action?: PromptChoiceAction<T>;
}

export interface PromptOptions<T = unknown> {
  choices?: Choice<T>[];
  defaultSelected?: T | T[];
  /** When true, show command suggestions when input starts with "/" (chat prompt) */
  commandSuggestions?: boolean;
  /** Present on a `select` that accepts typed text as its answer; submitting that text calls it. */
  resolveTypedAnswer?: (text: string) => void;
  /** Present on a `search` whose choices ctrl+d can delete; see `choice-removal.ts`. */
  remove?: (value: T) => Effect.Effect<void, Error>;
  [key: string]: unknown;
}

export interface PromptState<T = unknown> {
  type: PromptType;
  message: string;
  options?: PromptOptions<T>;
  resolve: (value: T) => void;
  /** Optional reject callback for cancellation (e.g., Escape key) */
  reject?: (reason?: unknown) => void;
}

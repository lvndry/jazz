/** @jsxImportSource @opentui/react */
/**
 * The fullscreen conversation shell.
 *
 * Mount `App` under OpenTUI with a `ViewModel` and an action handler. The shell
 * routes keyboard input, tracks focus, and sizes the transcript, live work,
 * composer, footer, and overlays to the current terminal viewport.
 */
import {
  read as readPeerLedger,
  readLastSeenInboundAt,
  recordLastSeenInboundAt,
} from "@jazz/adapters/peers/ledger";
import {
  useKeyboard,
  usePaste,
  useRenderer,
  useSelectionHandler,
  useTerminalDimensions,
} from "@opentui/react";
import { Effect } from "effect";
import React, {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useLayoutEffect,
} from "react";
import { getGlyphs } from "../glyphs";
import { clipTerminalCells } from "../text/terminal-cells";
import { groundPaint, THEME } from "../theme";
import { useAutoScrollOnDrag } from "./auto-scroll-selection";
import {
  copyText,
  pasteTextFromEvent,
  selectedTextFromRenderer,
  textFromSelection,
} from "./clipboard";
import { selectedText as selectedComposerText } from "./composer-edit";
import { Footer } from "./Footer";
import { Header } from "./Header";
import { Input } from "./Input";
import {
  consumeKeyEvent,
  hintsFor,
  modeSwitchHints,
  isCopyChord,
  isCtrlLetter,
  isInterruptChord,
  isPrintableSequence,
  normalizeKey,
  resolveEscape,
  resolveFocusKey,
  resolveScrollKey,
  type KeyAction,
} from "./keymap";
import { drawnLiveFold, LiveZone } from "./LiveZone";
import { Approval, approvalLayout } from "./overlays/Approval";
import { CommandPanel } from "./overlays/CommandPanel";
import { FilePicker, filePickerLayout } from "./overlays/FilePicker";
import { overlayReservedRows } from "./overlays/overlay-frame";
import { Question, questionLayout } from "./overlays/Question";
import { Search, searchLayout } from "./overlays/Search";
import { TextPrompt, textPromptLayout } from "./overlays/TextPrompt";
import { ThemePicker, themePickerLayout } from "./overlays/ThemePicker";
import { computePeerNotice } from "./peer-notice";
import { SubagentList, subagentListRows } from "./SubagentList";
import { useThemeRevision } from "./theme-revision";
import { Transcript } from "./Transcript";
import { createTranscriptLayout } from "./transcript-layout";
import { allocateRegions, wheelScrollDelta } from "./transcript-window";
import {
  MIN_HEIGHT,
  MIN_WIDTH,
  type Focus,
  type LiveTool,
  type Overlay,
  type ViewModel,
  type Viewport,
} from "./types";
import { useViewportController } from "./viewport-controller";

/**
 * The shell: five stacked regions and a floating overlay layer.
 *
 * Everything here is layout and intent-routing. The regions are pure functions
 * of the view model, so a frame is reproducible from data alone — which is why
 * the layout can be asserted character by character in tests rather than
 * eyeballed.
 *
 * The ordering matters and is the design: the input and footer are anchored to
 * the bottom, a one-row gap sits above the composer, the live zone sits above
 * that, and the transcript takes whatever is left. So when work starts, the
 * live zone grows *upward* and the conversation yields the rows — the thing
 * under the user's hands never moves.
 */

/**
 * The modifiers a text field has to tell apart, which is more than "was a
 * modifier held".
 *
 * On macOS `super` is Cmd and `option`/`meta` is Option, and they mean
 * different things in every text field on the platform: Cmd+Left goes to the
 * start of the line, Option+Left goes back one word. Collapsing them into one
 * flag makes those two chords indistinguishable, which is exactly the bug that
 * made Cmd+Arrow behave wrongly. `ctrl` carries the Linux/Windows equivalents.
 */
export interface KeyChord {
  readonly name: string;
  /**
   * The bytes the terminal actually sent.
   *
   * This is what must be inserted when typing, never `name`: `name` is
   * lowercased for capitals — a shifted "X" arrives as `name: "x"` with
   * `shift: true` — so composing from `name` silently types everything in
   * lower case. `sequence` carries the true character. It is also what makes
   * the printable test trustworthy: a control key's sequence is either a
   * control code or a multi-character escape sequence, so "one printable code
   * point" excludes every arrow, function key and Ctrl chord without needing a
   * list of their names.
   */
  readonly sequence: string;
  readonly ctrl: boolean;
  readonly shift: boolean;
  readonly meta: boolean;
  readonly option: boolean;
  readonly super: boolean;
  readonly focus: Focus;
}

export interface AppProps {
  readonly view: ViewModel;
  /** Chat messages submitted so far; each new one returns the transcript to its live edge. */
  readonly submitCount?: number;
  readonly onAction: (action: KeyAction) => void;
  /**
   * First refusal on every key. Return true to consume it.
   *
   * There is exactly one keyboard registration in this tree on purpose: two
   * independent `useKeyboard` hooks leave it ambiguous which one sees a key,
   * and the loser silently receives nothing.
   */
  readonly onKey?: (key: KeyChord) => boolean;
  /**
   * First refusal on a bracketed paste (Cmd+V, Shift+Insert, middle-click).
   * Return true to consume it. Lives next to `onKey` so there is still one
   * place that decides whether the composer sees the text.
   */
  readonly onPaste?: (text: string) => boolean;
  /**
   * Whether the reader can see the live edge: the transcript is at its bottom
   * and nothing covers it. Called when that changes, so work that only matters
   * to someone watching (pacing a streaming answer) can stop while they can't.
   */
  readonly onWatchingLiveEdgeChange?: (watching: boolean) => void;
  /** Called with the first folded call the live zone draws, the one Ctrl+O prints. */
  readonly onLiveFoldChange?: (fold: LiveTool["fold"] | undefined) => void;
  /**
   * Replaces the five-region layout with arbitrary content — the wizard menu,
   * the screen-unavailable notice — while this component's own `useKeyboard`
   * call stays mounted.
   *
   * A hook runs for as long as the component that calls it is mounted,
   * regardless of which branch of that component's own render it takes — but
   * not at all if a *different* component is rendered instead. Returning
   * `<Home />` directly from the bridge, above this component, was exactly
   * that mistake: `App` never mounted, so `useKeyboard` never ran, so every
   * key — including Ctrl+C — was silently unhandled. Routing every screen
   * through here is what keeps that from happening again.
   */
  readonly overrideContent?: React.ReactNode;
}

/**
 * Below the compact floor there is not enough room for a transcript row and
 * the complete approval controls, so show a short resize hint instead.
 *
 * The hint fits the actual viewport, including a terminal too narrow for the
 * full explanation. The ordinary conversation path reflows to the measured
 * width and height above this floor.
 */
function TooSmall({ width, height }: { width: number; height: number }): React.ReactNode {
  const lines =
    width >= 18
      ? [
          `jazz needs ${MIN_WIDTH}x${MIN_HEIGHT}`,
          `terminal ${width}x${height}`,
          "resize or --no-tui",
        ]
      : ["resize"];

  return (
    <box style={{ width, height, flexDirection: "column", backgroundColor: groundPaint() }}>
      {lines.slice(0, Math.max(0, height)).map((line, index) => (
        <text
          key={`${String(index)}:${line}`}
          style={{
            fg: index === 0 ? THEME.selected : THEME.muted,
            wrapMode: "none",
            truncate: true,
          }}
        >
          {clipTerminalCells(line, Math.max(0, width))}
        </text>
      ))}
    </box>
  );
}

/** Rows the open card keeps from the transcript, from the same layout it draws with. */
function overlayRows(overlay: Overlay, viewport: Viewport): number {
  switch (overlay.kind) {
    case "panel":
      // Centered over the chat rather than docked, so the transcript keeps every row.
      return 0;
    case "approval":
      return overlayReservedRows(approvalLayout(overlay, viewport));
    case "search":
      return overlayReservedRows(searchLayout(viewport));
    case "question":
      return overlayReservedRows(questionLayout(overlay, viewport));
    case "text":
      return overlayReservedRows(textPromptLayout(overlay, viewport));
    case "filepicker":
      return overlayReservedRows(filePickerLayout(overlay, viewport));
    case "theme":
      return overlayReservedRows(themePickerLayout(overlay, viewport));
  }
}

function renderOverlay(
  overlay: Overlay,
  viewport: { width: number; height: number },
): React.ReactNode {
  switch (overlay.kind) {
    case "panel":
      return (
        <CommandPanel
          model={overlay}
          viewport={viewport}
        />
      );
    case "approval":
      return (
        <Approval
          model={overlay}
          viewport={viewport}
        />
      );
    case "search":
      return (
        <Search
          model={overlay}
          viewport={viewport}
        />
      );
    case "question":
      return (
        <Question
          model={overlay}
          viewport={viewport}
        />
      );
    case "text":
      return (
        <TextPrompt
          model={overlay}
          viewport={viewport}
        />
      );
    case "filepicker":
      return (
        <FilePicker
          model={overlay}
          viewport={viewport}
        />
      );
    case "theme":
      return (
        <ThemePicker
          model={overlay}
          viewport={viewport}
        />
      );
  }
}

function AppView({
  view,
  submitCount = 0,
  onAction,
  onKey,
  onPaste,
  onWatchingLiveEdgeChange,
  onLiveFoldChange,
  overrideContent,
}: AppProps): React.ReactNode {
  const themeRevision = useThemeRevision();
  const { width, height } = useTerminalDimensions();
  const renderer = useRenderer();
  const rendererRef = useRef(renderer);
  const [focus, setFocus] = useState<Focus>("input");
  const focusRef = useRef<Focus>("input");
  const armedAt = useRef<number | undefined>(undefined);
  const [copyNotice, setCopyNotice] = useState<string | undefined>(undefined);
  const copyNoticeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [peerNotice, setPeerNotice] = useState<string | undefined>(undefined);
  const peerNoticeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const onKeyRef = useRef(onKey);
  const onPasteRef = useRef(onPaste);
  const onActionRef = useRef(onAction);
  const viewRef = useRef(view);
  useLayoutEffect(() => {
    rendererRef.current = renderer;
    onKeyRef.current = onKey;
    onPasteRef.current = onPaste;
    onActionRef.current = onAction;
    viewRef.current = view;
  }, [renderer, onKey, onPaste, onAction, view]);

  const overlayOpen = view.overlay !== undefined;
  const viewport = useMemo(() => ({ width, height }), [width, height]);
  const composerMeta =
    view.header.reasoning === undefined
      ? view.header.model
      : `${view.header.model} ${getGlyphs().bullet} ${view.header.reasoning}`;
  const inputModel = useMemo(
    () => ({
      ...view.input,
      disabled: view.input.disabled || overlayOpen,
      ...(view.input.meta === undefined ? { meta: composerMeta } : {}),
    }),
    [view.input, overlayOpen, composerMeta],
  );
  const inputFocused = focus === "input" && !overlayOpen;
  // One allocation, shared by every region. Computing the transcript's
  // share here and letting the others size themselves independently is how
  // the rows stopped adding up to more than the terminal has.
  const subagentRows = subagentListRows(view.subagents, viewport).length;
  const regions = allocateRegions({
    viewport,
    live: view.live,
    input: inputModel,
    inputFocused,
    subagentRows,
  });
  // The transcript's box keeps its full height so the composer and footer stay where they are;
  // with a card open, only the rows drawn in it shrink, so the last one sits above the card.
  const visibleCount =
    view.overlay === undefined
      ? regions.transcript
      : allocateRegions({
          viewport,
          live: view.live,
          input: inputModel,
          inputFocused,
          subagentRows,
          overlayRows: overlayRows(view.overlay, viewport),
        }).transcript;

  const liveFold = useMemo(
    () => drawnLiveFold(view.live, viewport, regions.live),
    [view.live, viewport, regions.live],
  );
  useEffect(() => {
    onLiveFoldChange?.(liveFold);
  }, [liveFold, onLiveFoldChange]);

  const layout = useMemo(() => createTranscriptLayout(), [view.documentId]);
  const glyphs = getGlyphs();
  const index = useMemo(
    () => layout.update(view.blocks, { width, glyphs, themeRevision, colors: THEME }),
    [layout, view.blocks, width, glyphs, themeRevision],
  );
  useEffect(() => () => layout.dispose(), [layout]);
  // The command panel leaves the chat moving behind it; every other card holds it still.
  const transcriptOccluded =
    (overlayOpen && view.overlay?.kind !== "panel") ||
    overrideContent !== undefined ||
    width < MIN_WIDTH ||
    height < MIN_HEIGHT;
  const viewportInput = useMemo(
    () => ({
      documentId: view.documentId,
      index,
      visibleCount,
      width,
      occluded: transcriptOccluded,
      submitCount,
    }),
    [view.documentId, index, visibleCount, width, transcriptOccluded, submitCount],
  );
  const controller = useViewportController(viewportInput);
  const navigationRef = useRef(controller);
  useLayoutEffect(() => {
    navigationRef.current = controller;
  }, [controller]);
  const watchingLiveEdge = controller.snapshot.watchingLiveEdge;
  const newBelow = controller.snapshot.newBelow;
  useLayoutEffect(() => {
    focusRef.current = "input";
    setFocus("input");
  }, [view.documentId]);

  useEffect(() => {
    onWatchingLiveEdgeChange?.(watchingLiveEdge);
  }, [watchingLiveEdge, onWatchingLiveEdgeChange]);

  const dispatch = useCallback((action: KeyAction) => {
    switch (action.type) {
      case "focus-input":
        focusRef.current = "input";
        setFocus("input");
        break;
      case "focus-transcript":
        focusRef.current = "transcript";
        setFocus("transcript");
        break;
      case "arm-interrupt":
        armedAt.current = Date.now();
        break;
      case "interrupt":
      case "flush-queue":
        armedAt.current = undefined;
        break;
      case "scroll-transcript":
        navigationRef.current.scrollBy(action.delta, action.unit);
        break;
      default:
        break;
    }
    onActionRef.current(action);
  }, []);

  const scrollTranscriptByWheel = useCallback(
    (direction: string, delta: number): void => {
      const amount = wheelScrollDelta(direction, delta);
      if (amount === null) {
        return;
      }
      if (focusRef.current !== "transcript") {
        dispatch({ type: "focus-transcript" });
      }
      navigationRef.current.scrollBy(amount, "line");
    },
    [dispatch],
  );

  const focusInputOnPress = useCallback((): void => {
    if (viewRef.current.overlay !== undefined || focusRef.current === "input") {
      return;
    }
    dispatch({ type: "focus-input" });
  }, [dispatch]);

  const announceCopy = useCallback((copied: boolean): void => {
    if (!copied) {
      return;
    }
    if (copyNoticeTimer.current !== undefined) {
      clearTimeout(copyNoticeTimer.current);
    }
    setCopyNotice("copied");
    copyNoticeTimer.current = setTimeout(() => {
      setCopyNotice(undefined);
      copyNoticeTimer.current = undefined;
    }, 2000);
  }, []);

  useEffect(() => {
    return () => {
      if (copyNoticeTimer.current !== undefined) {
        clearTimeout(copyNoticeTimer.current);
      }
    };
  }, []);

  // Watches for a peer's agent reaching this one while the operator is sitting right here in
  // a live conversation — the ledger already records it, but a record nobody sees until they
  // happen to run `jazz peers log` is not a notification. Polls a small file rather than
  // opening any new connection to the daemon, which may not even be this same process.
  useEffect(() => {
    let cancelled = false;

    async function poll(): Promise<void> {
      const [entries, lastSeenAt] = await Promise.all([
        Effect.runPromise(readPeerLedger({ limit: 50 })),
        Effect.runPromise(readLastSeenInboundAt()),
      ]);
      if (cancelled) {
        return;
      }

      const { notice, newestInboundAt } = computePeerNotice(entries, lastSeenAt);
      if (newestInboundAt !== undefined) {
        await Effect.runPromise(recordLastSeenInboundAt(newestInboundAt));
      }
      if (cancelled || notice === undefined) {
        return;
      }

      if (peerNoticeTimer.current !== undefined) {
        clearTimeout(peerNoticeTimer.current);
      }
      setPeerNotice(notice);
      peerNoticeTimer.current = setTimeout(() => {
        setPeerNotice(undefined);
        peerNoticeTimer.current = undefined;
      }, 20_000);
    }

    void poll();
    const interval = setInterval(() => void poll(), 15_000);
    return () => {
      cancelled = true;
      clearInterval(interval);
      if (peerNoticeTimer.current !== undefined) {
        clearTimeout(peerNoticeTimer.current);
      }
    };
  }, []);

  useEffect(() => {
    if (view.runActive !== true) {
      armedAt.current = undefined;
    }
  }, [view.runActive]);

  useKeyboard((key) => {
    const currentView = viewRef.current;
    const currentOverlayOpen = currentView.overlay !== undefined;
    const currentFocus = focusRef.current;
    const { name, sequence, ctrl, shift, meta, option, super: superKey } = normalizeKey(key);

    // Ctrl+C is stop. Cmd+C and Ctrl+Shift+C are copy — different keys, and
    // OpenTUI is mounted with exitOnCtrlC: false so none of them quit by default.
    if (isInterruptChord({ name, ctrl, shift, super: superKey, sequence })) {
      consumeKeyEvent(key);
      if (
        onKeyRef.current?.({
          name,
          sequence,
          ctrl,
          shift,
          meta,
          option,
          super: superKey,
          focus: currentFocus,
        }) === true
      ) {
        return;
      }
      const running =
        currentView.runActive === true ||
        currentView.live.tools.length > 0 ||
        currentView.live.waiting !== undefined;
      if (running) {
        dispatch({ type: "interrupt" });
      } else {
        process.kill(process.pid, "SIGINT");
      }
      return;
    }

    if (isCopyChord({ name, ctrl, shift, super: superKey })) {
      const composer = selectedComposerText({
        text: currentView.input.value,
        caret: currentView.input.caret ?? [...currentView.input.value].length,
        anchor:
          currentView.input.anchor ??
          currentView.input.caret ??
          [...currentView.input.value].length,
      });
      const selected =
        composer.length > 0 ? composer : selectedTextFromRenderer(rendererRef.current);
      if (selected.length > 0) {
        consumeKeyEvent(key);
        void copyText(selected, rendererRef.current).then(announceCopy);
      }
      return;
    }

    // The caller gets the key first, so the composer and the overlays see
    // typing before focus and Esc handling do.
    if (
      onKeyRef.current?.({
        name,
        sequence,
        ctrl,
        shift,
        meta,
        option,
        super: superKey,
        focus: currentFocus,
      }) === true
    ) {
      consumeKeyEvent(key);
      if (
        !currentOverlayOpen &&
        currentFocus === "transcript" &&
        (isPrintableSequence(sequence, ctrl, superKey) || isCtrlLetter({ name, ctrl }, "v"))
      ) {
        dispatch({ type: "focus-input" });
      }
      return;
    }

    if (name === "escape") {
      consumeKeyEvent(key);
      dispatch(
        resolveEscape(
          {
            overlayOpen: currentOverlayOpen,
            searchActive: currentView.overlay?.kind === "search",
            completionOpen: false,
            runActive:
              currentView.runActive === true ||
              currentView.live.tools.length > 0 ||
              currentView.live.waiting !== undefined,
            ...(armedAt.current === undefined ? {} : { interruptArmedAt: armedAt.current }),
            hasQueued: currentView.input.queued.length > 0,
            inputEmpty: currentView.input.value.length === 0,
            focus: currentFocus,
          },
          Date.now(),
        ),
      );
      return;
    }

    // An overlay owns the keyboard while it is open, except page keys: those
    // still move the conversation so a question cannot bury the chat.
    if (currentOverlayOpen) {
      if (name === "pageup" || name === "pagedown") {
        consumeKeyEvent(key);
        dispatch({
          type: "scroll-transcript",
          delta: name === "pageup" ? -1 : 1,
          unit: "page",
        });
      }
      return;
    }

    const scrollAction = resolveScrollKey(name, currentFocus);
    if (scrollAction !== null) {
      consumeKeyEvent(key);
      if (currentFocus !== "transcript") {
        dispatch({ type: "focus-transcript" });
      }
      dispatch(scrollAction);
      return;
    }

    const focusAction = resolveFocusKey(name, currentFocus);
    if (focusAction.type !== "noop") {
      consumeKeyEvent(key);
      dispatch(focusAction);
    }
  });

  usePaste((event) => {
    const text = pasteTextFromEvent(event);
    if (text.length === 0) {
      return;
    }
    if (onPasteRef.current?.(text) === true) {
      consumeKeyEvent(event);
      if (viewRef.current.overlay === undefined && focusRef.current === "transcript") {
        dispatch({ type: "focus-input" });
      }
    }
  });

  // Mouse reporting replaces native drag-select, so Cmd+C in the host often
  // copies nothing. Releasing a highlight writes the clipboard immediately;
  // Cmd+C / Ctrl+Shift+C still copy whatever is highlighted. The footer says
  // "copied" for a beat so a silent pasteboard write is not the only signal.
  useSelectionHandler((selection) => {
    void copyText(textFromSelection(selection), rendererRef.current).then(announceCopy);
  });

  const { onMouseDrag, onMouseDragEnd } = useAutoScrollOnDrag(
    controller.scrollBy,
    2,
    visibleCount,
    !overlayOpen && overrideContent === undefined && width >= MIN_WIDTH && height >= MIN_HEIGHT,
    view.documentId,
  );

  const overlayKind = view.overlay?.kind;
  const footerHints = useMemo(
    () =>
      hintsFor(
        focus,
        view.runActive === true,
        view.input.queueing === true,
        overlayKind,
        view.input.commands !== undefined,
        view.input.queued.length > 0,
        view.footer.mode,
      ),
    [
      focus,
      view.runActive,
      view.input.queueing,
      overlayKind,
      view.input.commands,
      view.input.queued.length,
      view.footer.mode,
    ],
  );
  const footer = useMemo(() => {
    // copyNotice wins when both are live: it is the direct result of something the operator
    // just did, and should not be preempted by a background poll landing at the same moment.
    const notice = copyNotice ?? peerNotice;
    return {
      ...view.footer,
      hints:
        view.footer.hints.length > 0
          ? [...view.footer.hints, ...modeSwitchHints(view.footer.mode)]
          : footerHints,
      ...(notice === undefined ? {} : { notice }),
    };
  }, [view.footer, footerHints, copyNotice, peerNotice]);

  if (overrideContent !== undefined) {
    return overrideContent;
  }

  if (width < MIN_WIDTH || height < MIN_HEIGHT) {
    return (
      <TooSmall
        width={width}
        height={height}
      />
    );
  }

  return (
    <box
      style={{ width, height, flexDirection: "column", backgroundColor: groundPaint() }}
      onMouseScroll={(event) => {
        const scroll = event.scroll;
        if (scroll === undefined) {
          return;
        }
        scrollTranscriptByWheel(scroll.direction, scroll.delta);
      }}
      onMouseDrag={(event) => {
        if (overlayOpen) {
          return;
        }
        dispatch({ type: "focus-transcript" });
        controller.detach();
        onMouseDrag(event);
      }}
      onMouseDragEnd={() => {
        onMouseDragEnd();
      }}
    >
      <Header
        model={view.header}
        viewport={viewport}
      />

      <box style={{ height: 1, flexShrink: 0 }} />

      <box
        style={{
          width,
          height: regions.transcript,
          flexGrow: 1,
          flexShrink: 1,
          minHeight: 0,
          maxHeight: regions.transcript,
          overflow: "hidden",
          flexDirection: "column",
        }}
      >
        <Transcript
          rows={controller.snapshot.rows}
          viewport={viewport}
          focus={focus}
          visibleCount={visibleCount}
          {...(newBelow === undefined ? {} : { newBelow })}
        />
      </box>

      <LiveZone
        model={view.live}
        viewport={viewport}
        maxRows={regions.live}
      />
      <box style={{ width, height: 1, flexShrink: 0 }} />
      <Input
        model={inputModel}
        viewport={viewport}
        focused={inputFocused}
        maxRows={regions.input}
        concealed={overlayOpen}
        onPress={focusInputOnPress}
      />
      {regions.subagents > 0 ? (
        <SubagentList
          model={view.subagents}
          viewport={viewport}
          maxRows={regions.subagents}
        />
      ) : null}
      <Footer
        model={footer}
        viewport={viewport}
      />

      {view.overlay === undefined ? null : renderOverlay(view.overlay, viewport)}
    </box>
  );
}

export const App = memo(AppView);

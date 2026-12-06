import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { createPortal, flushSync } from "react-dom";
import type { ReadingSegment } from "../shared/types.ts";
import {
  caretOffset,
  caretPoint,
  caretPosition,
  caretRangeAtPoint,
  isAfterText,
  isBelowText,
  moveCaretToLineEdge,
  paragraphEndAtPoint,
  selectionBands,
} from "./editorCaret.ts";
import { editorText } from "./editorText.ts";
import {
  deleteEditorEmptyLastLine,
  deleteEditorRubyCharacter,
  insertEditorLineBreak,
  insertEditorText,
  refreshEditorTail,
  removeEditorLinks,
} from "./editorInput.ts";
import {
  deleteEditorBreakAroundNote,
  editorNoteAtCaret,
  editorNoteOffset,
  editorNotes,
  placeEditorNote,
  startLineBelowNote,
} from "./editorNote.ts";
import { EditorHistory, type EditorSnapshot } from "./editorHistory.ts";
import { pronunciationText, pronounceJapanese, selectedPronunciation, stopPronunciation } from "./pronunciation.ts";
import { track } from "./track.ts";
import { loadTranslationLanguage, saveTranslationLanguage, translationLanguages } from "./translationLanguage.ts";
import "./App.css";

function sourceText(editor: HTMLElement) {
  return editorText(editor);
}

function renderReadings(editor: HTMLElement, segments: ReadingSegment[]) {
  const fragment = document.createDocumentFragment();

  for (const segment of segments) {
    if (!segment.reading) {
      if (/[\p{L}\p{N}]/u.test(segment.text)) {
        const word = document.createElement("span");
        word.className = "word";
        word.textContent = segment.text;
        fragment.append(word);
      } else {
        fragment.append(document.createTextNode(segment.text));
      }
      continue;
    }

    const ruby = document.createElement("ruby");
    ruby.className = "word";
    ruby.append(document.createTextNode(segment.text));
    const reading = document.createElement("rt");
    reading.contentEditable = "false";
    reading.lang = segment.readingLanguage ?? "ja";
    if (segment.readingKind === "meaning") reading.title = "English meaning";
    reading.textContent = segment.reading;
    ruby.append(reading);
    fragment.append(ruby);
  }

  // A trailing hard break needs a final empty line to remain visibly editable.
  if (segments.at(-1)?.text.endsWith("\n")) {
    const tail = document.createElement("br");
    tail.setAttribute("data-editor-tail", "");
    fragment.append(tail);
  }

  editor.replaceChildren(fragment);
}

/** Draw the selection as inverted bands over the base text, leaving the readings above untouched. */
function paintSelection(editor: HTMLElement, layer: HTMLElement, range: Range | null) {
  const page = layer.parentElement;
  const bands =
    page && range && !range.collapsed && editor.contains(range.commonAncestorContainer)
      ? selectionBands(editor, range)
      : [];
  editor.classList.toggle("selecting", bands.length > 0);
  const origin = page?.getBoundingClientRect();
  layer.replaceChildren(
    ...bands.map((band) => {
      const element = document.createElement("div");
      element.className = "selection-band";
      element.style.width = `${band.right - band.left}px`;
      element.style.height = `${band.bottom - band.top}px`;
      if (page && origin) {
        element.style.transform = `translate(${band.left - origin.left + page.scrollLeft}px, ${band.top - origin.top + page.scrollTop}px)`;
      }
      return element;
    }),
  );
  return bands;
}

/** Float the word tools below the selection's last line, kept within the page's width. */
function placeToolbar(toolbar: HTMLElement, bands: ReturnType<typeof selectionBands>) {
  const page = toolbar.parentElement;
  const band = bands.at(-1);
  toolbar.hidden = !page || !band;
  if (!page || !band) return;
  const origin = page.getBoundingClientRect();
  const margin = 8;
  const center = (band.left + band.right) / 2 - origin.left;
  const left = Math.max(margin, Math.min(center - toolbar.offsetWidth / 2, page.clientWidth - toolbar.offsetWidth - margin));
  toolbar.style.transform = `translate(${left + page.scrollLeft}px, ${band.bottom - origin.top + page.scrollTop + margin}px)`;
}

/** The selected text in the editor: the app's own touch selection, or the window's. */
function selectedRange(editor: HTMLElement, touchSelection: [number, number] | null) {
  if (touchSelection) return offsetRange(editor, touchSelection);
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || !selection.rangeCount) return null;
  const range = selection.getRangeAt(0);
  return editor.contains(range.commonAncestorContainer) ? range : null;
}

/** The words a range touches, in whole, with the reading shown for a single annotated word. */
function selectedWords(editor: HTMLElement, range: Range) {
  let start = caretOffset(editor, range.startContainer, range.startOffset);
  let end = caretOffset(editor, range.endContainer, range.endOffset);
  const words = Array.from(editor.querySelectorAll<HTMLElement>(".word"))
    .filter((word) => range.intersectsNode(word) && word.firstChild)
    .map((word) => {
      const wordStart = caretOffset(editor, word.firstChild!, 0);
      return { word, start: wordStart, end: wordStart + (word.firstChild!.textContent?.length ?? 0) };
    })
    // A range starting at the very end of a word does not select any of it.
    .filter((word) => word.start < end && word.end > start);
  if (words.length) {
    start = words[0].start;
    end = words.at(-1)!.end;
  }
  const only = words.length === 1 ? words[0].word : null;
  return {
    word: sourceText(editor).slice(start, end),
    reading: (only?.tagName === "RUBY" && only.querySelector("rt")?.textContent) || "",
    offsets: [start, end] as [number, number],
  };
}

/** The window selection when a viewport point lies on its painted bands, or null. */
function selectionAtPoint(editor: HTMLElement, x: number, y: number) {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || !selection.rangeCount) return null;
  const range = selection.getRangeAt(0);
  if (!editor.contains(range.commonAncestorContainer)) return null;
  return isOnRange(editor, range, x, y) ? range : null;
}

function isOnRange(editor: HTMLElement, range: Range, x: number, y: number) {
  return selectionBands(editor, range).some(
    (band) => x >= band.left && x <= band.right && y >= band.top && y <= band.bottom,
  );
}

/** Mark the word last tapped to read, since touch screens have no hover to show it. */
function markTappedWord(editor: HTMLElement, word: HTMLElement | null) {
  editor.querySelectorAll(".word.tapped").forEach((element) => element.classList.remove("tapped"));
  word?.classList.add("tapped");
}

/** A range between two source offsets, in either order. */
function offsetRange(editor: HTMLElement, [anchor, focus]: [number, number]) {
  const range = document.createRange();
  range.setStart(...caretPosition(editor, Math.min(anchor, focus)));
  range.setEnd(...caretPosition(editor, Math.max(anchor, focus)));
  return range;
}

function placeOverlays(
  editor: HTMLElement,
  caret: HTMLElement,
  highlights: HTMLElement,
  toolbar: HTMLElement | null,
  touchSelection: [number, number] | null,
) {
  const selection = window.getSelection();
  const range = touchSelection
    ? offsetRange(editor, touchSelection)
    : selection?.rangeCount
      ? selection.getRangeAt(0)
      : null;
  const bands = paintSelection(editor, highlights, range);
  if (toolbar) placeToolbar(toolbar, bands);
  if (
    document.activeElement !== editor ||
    !range ||
    !range.collapsed ||
    !editor.contains(range.startContainer) ||
    !caret.parentElement
  ) {
    caret.hidden = true;
    return;
  }

  const { x, y } = caretPoint(editor, range);
  const page = caret.parentElement;
  const origin = page.getBoundingClientRect();
  const fontSize = parseFloat(getComputedStyle(editor).fontSize);
  caret.hidden = false;
  caret.style.width = caret.style.height = `${fontSize}px`;
  caret.style.transform = `translate(${x - origin.left + page.scrollLeft}px, ${y - origin.top + page.scrollTop - fontSize / 2}px)`;
  // Hold the caret solid while it moves, then resume blinking.
  caret.getAnimations().forEach((animation) => (animation.currentTime = 0));
}

function App() {
  const pageRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<HTMLElement>(null);
  const caretRef = useRef<HTMLDivElement>(null);
  const highlightsRef = useRef<HTMLDivElement>(null);
  const composingRef = useRef(false);
  // Touch screens keep the app's own selection, as source offsets, so the system's never shows.
  const touchSelectionRef = useRef<[number, number] | null>(null);
  const pressedSelectionRef = useRef(false);
  // While a mouse button or finger is still dragging out a selection, its tools wait for the release.
  const selectingRef = useRef(false);
  // Like vim: normal mode only reads text aloud, and i or a returns to insert mode.
  const [mode, setMode] = useState<"insert" | "normal">("insert");
  // Text starts at the top left; Cmd+E toggles centering it on the screen.
  const [layout, setLayout] = useState<"start" | "center">("start");
  const savedCaretRef = useRef<number | null>(null);
  const savedSelectionRef = useRef<[number, number] | null>(null);
  const selectAllRef = useRef(false);
  const pressRef = useRef<{ x: number; y: number } | null>(null);
  const [text, setText] = useState("");
  const toolbarRef = useRef<HTMLDivElement>(null);
  const correctionInputRef = useRef<HTMLInputElement>(null);
  // The words being corrected stay highlighted while their reading is typed, which moves the selection away.
  const correctionRef = useRef<{ word: string; offsets: [number, number]; touch: boolean } | null>(null);
  const [correctionDraft, setCorrectionDraft] = useState<string | null>(null);
  // Bumped after a correction is saved, to annotate the text again.
  const [readingsVersion, setReadingsVersion] = useState(0);
  // Cmd+Z and Cmd+Shift+Z step through the text's history, recorded before each edit.
  const historyRef = useRef(new EditorHistory());
  const historyActionsRef = useRef<{ undo: () => void; redo: () => void }>({ undo() {}, redo() {} });
  // Selected passages and their translations, each shown under its passage's line until closed. Every
  // translation lives inside the editor's text as a non-editable note; React renders into it through a portal.
  const [translations, setTranslations] = useState<
    { id: number; host: HTMLElement; source: string; result: string | null; error: string | null }[]
  >([]);
  const nextTranslationIdRef = useRef(1);
  const translationRequestsRef = useRef(new Map<number, AbortController>());
  // The language to translate into, chosen in a panel and remembered by the browser.
  const [translationLanguage, setTranslationLanguage] = useState(loadTranslationLanguage);
  // The translation whose language menu is open, if any.
  const [languageMenuOpen, setLanguageMenuOpen] = useState<number | null>(null);

  const repaintOverlays = useCallback(() => {
    const editor = editorRef.current;
    if (!editor || !caretRef.current || !highlightsRef.current) return;
    const correction = correctionRef.current;
    // Some input methods select the text being composed; only a selection the user made gets the tools.
    const hideTools = composingRef.current || selectingRef.current;
    if (hideTools && toolbarRef.current) toolbarRef.current.hidden = true;
    placeOverlays(
      editor,
      caretRef.current,
      highlightsRef.current,
      correction || hideTools ? null : toolbarRef.current,
      correction?.offsets ?? touchSelectionRef.current,
    );
  }, []);

  function closeCorrection(restoreSelection: boolean) {
    const correction = correctionRef.current;
    const editor = editorRef.current;
    if (!correction || !editor) return;
    correctionRef.current = null;
    setCorrectionDraft(null);
    // Select the words again, so their tools return and show the new reading.
    if (restoreSelection && !correction.touch) {
      if (editor.isContentEditable) editor.focus({ preventScroll: true });
      const range = offsetRange(editor, correction.offsets);
      window.getSelection()?.setBaseAndExtent(range.startContainer, range.startOffset, range.endContainer, range.endOffset);
    }
    repaintOverlays();
  }

  async function saveCorrection(event: FormEvent) {
    event.preventDefault();
    const correction = correctionRef.current;
    if (!correction || correctionDraft === null) return;
    try {
      const response = await fetch("/api/readings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ word: correction.word, reading: correctionDraft }),
      });
      if (!response.ok) throw new Error();
    } catch {
      console.error("Could not save the reading.");
      return;
    }
    track("correct_reading");
    if (correctionRef.current !== correction) return;
    closeCorrection(true);
    setReadingsVersion((version) => version + 1);
  }

  function updateTranslation(id: number, patch: { result: string | null; error: string | null }) {
    setTranslations((list) => list.map((entry) => (entry.id === id ? { ...entry, ...patch } : entry)));
  }

  function requestTranslation(id: number, source: string, language: string) {
    translationRequestsRef.current.get(id)?.abort();
    const controller = new AbortController();
    translationRequestsRef.current.set(id, controller);
    updateTranslation(id, { result: null, error: null });

    fetch("/api/translate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: source, language }),
      signal: controller.signal,
    })
      .then(async (response) => {
        const data = (await response.json().catch(() => null)) as { translation?: unknown; error?: unknown } | null;
        if (controller.signal.aborted) return;
        if (response.ok && typeof data?.translation === "string") {
          updateTranslation(id, { result: data.translation, error: null });
        } else {
          const error = typeof data?.error === "string" ? data.error : "Translation is unavailable. Please try again.";
          updateTranslation(id, { result: null, error });
        }
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        updateTranslation(id, { result: null, error: "Translation is unavailable. Please try again." });
      });
  }

  function translateSelection() {
    const editor = editorRef.current;
    const range = editor && selectedRange(editor, touchSelectionRef.current);
    if (!editor || !range) return;
    const { word: source, offsets } = selectedWords(editor, range);
    if (!source.trim()) return;

    // Each translation has its own note, so earlier ones stay where they are.
    const id = nextTranslationIdRef.current++;
    const host = document.createElement("div");
    host.className = "translation";
    host.contentEditable = "false";
    host.setAttribute("data-editor-note", "");
    host.dataset.translation = String(id);
    setTranslations((list) => [...list, { id, host, source, result: null, error: null }]);
    requestTranslation(id, source, translationLanguage);
    track("translate", { language: translationLanguage, length: source.length });

    // The translation now shows the text, so the selection and its tools are done.
    touchSelectionRef.current = null;
    window.getSelection()?.collapseToEnd();
    placeEditorNote(editor, host, offsets[1]);
    repaintOverlays();
  }

  // Changing the language translates every shown passage again, into the new one.
  function chooseTranslationLanguage(language: string) {
    setLanguageMenuOpen(null);
    saveTranslationLanguage(language);
    setTranslationLanguage(language);
    track("change_language", { language, count: translations.length });
    for (const entry of translations) requestTranslation(entry.id, entry.source, language);
  }

  const closeTranslation = useCallback(
    (id: number) => {
      translationRequestsRef.current.get(id)?.abort();
      translationRequestsRef.current.delete(id);
      setLanguageMenuOpen((open) => (open === id ? null : open));
      setTranslations((list) => {
        list.find((entry) => entry.id === id)?.host.remove();
        return list.filter((entry) => entry.id !== id);
      });
      repaintOverlays();
    },
    [repaintOverlays],
  );

  const closeTranslationNote = useCallback(
    (note: HTMLElement) => closeTranslation(Number(note.dataset.translation)),
    [closeTranslation],
  );

  const editorSnapshot = useCallback((editor: HTMLElement): EditorSnapshot => {
    const selection = window.getSelection();
    const anchor = selection?.anchorNode;
    const focus = selection?.focusNode;
    const offsets =
      anchor && focus && editor.contains(anchor) && editor.contains(focus)
        ? ([caretOffset(editor, anchor, selection.anchorOffset), caretOffset(editor, focus, selection.focusOffset)] as [
            number,
            number,
          ])
        : touchSelectionRef.current;
    return { text: sourceText(editor), selection: offsets };
  }, []);

  /** Remember the text as it is, before an edit changes it. */
  const recordEdit = useCallback(
    (editor: HTMLElement, group: string | null) => historyRef.current.record(editorSnapshot(editor), group),
    [editorSnapshot],
  );

  function restoreSnapshot(editor: HTMLElement, snapshot: EditorSnapshot) {
    // Translation notes stay below the lines they were at; the readings return with the next annotation.
    const notes = editorNotes(editor).map((note) => [note, editorNoteOffset(editor, note)] as const);
    editor.replaceChildren(document.createTextNode(snapshot.text));
    refreshEditorTail(editor);
    for (const [note, offset] of notes) placeEditorNote(editor, note, offset);
    touchSelectionRef.current = null;
    const [anchor, focus] = snapshot.selection ?? [snapshot.text.length, snapshot.text.length];
    if (editor.isContentEditable) {
      editor.focus({ preventScroll: true });
      const [anchorNode, anchorOffset] = caretPosition(editor, anchor);
      const [focusNode, focusOffset] = caretPosition(editor, focus);
      window.getSelection()?.setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset);
    } else {
      savedCaretRef.current = focus;
    }
    setText(snapshot.text);
    repaintOverlays();
  }

  // The key handlers below are set up once, so they reach the latest undo and redo through this ref.
  useEffect(() => {
    historyActionsRef.current = {
      undo() {
        const editor = editorRef.current;
        if (!editor || composingRef.current) return;
        const snapshot = historyRef.current.undo(editorSnapshot(editor));
        if (snapshot) restoreSnapshot(editor, snapshot);
      },
      redo() {
        const editor = editorRef.current;
        if (!editor || composingRef.current) return;
        const snapshot = historyRef.current.redo(editorSnapshot(editor));
        if (snapshot) restoreSnapshot(editor, snapshot);
      },
    };
  });

  // The language menu closes on any press outside it, even ones the editor or its tools swallow.
  useEffect(() => {
    if (languageMenuOpen === null) return;
    function handlePress(event: Event) {
      const menu = event.target instanceof Element ? event.target.closest<HTMLElement>(".translation-language") : null;
      if (!menu || menu.closest<HTMLElement>("[data-translation]")?.dataset.translation !== String(languageMenuOpen)) {
        setLanguageMenuOpen(null);
      }
    }
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") setLanguageMenuOpen(null);
    }
    window.addEventListener("mousedown", handlePress, true);
    window.addEventListener("touchstart", handlePress, true);
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("mousedown", handlePress, true);
      window.removeEventListener("touchstart", handlePress, true);
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [languageMenuOpen]);

  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;

    function handleBeforeInput(event: InputEvent) {
      if (event.isComposing || composingRef.current || !editor) return;
      // The browser's history skips the app's own edits, so the Edit menu's Undo and Redo use the app's.
      if (event.inputType === "historyUndo" || event.inputType === "historyRedo") {
        event.preventDefault();
        historyActionsRef.current[event.inputType === "historyUndo" ? "undo" : "redo"]();
        return;
      }
      // Typing and deleting each merge into one step while they continue; other edits stand alone.
      recordEdit(
        editor,
        event.inputType.startsWith("insertText") ? "insert" : event.inputType.startsWith("delete") ? "delete" : null,
      );
      if (event.inputType === "deleteContentBackward" || event.inputType === "deleteContentForward") {
        const backward = event.inputType === "deleteContentBackward";
        // Deleting into the translation note removes the empty line below it, or else the note itself,
        // rather than letting the browser tear the note out from under its panel.
        const note = editorNoteAtCaret(editor, backward ? "backward" : "forward");
        if (note) {
          event.preventDefault();
          if (backward && deleteEditorBreakAroundNote(note)) {
            refreshEditorTail(editor);
            setText(sourceText(editor));
          } else {
            closeTranslationNote(note);
          }
          return;
        }
        if (
          !(backward && deleteEditorEmptyLastLine(editor)) &&
          !deleteEditorRubyCharacter(editor, backward ? "backward" : "forward")
        )
          return;
      } else if (event.inputType === "insertParagraph" || event.inputType === "insertLineBreak") {
        if (!insertEditorLineBreak(editor)) return;
      } else return;
      event.preventDefault();
      setText(sourceText(editor));
    }

    editor.addEventListener("beforeinput", handleBeforeInput);
    editor.focus({ preventScroll: true });
    const observer = new MutationObserver(() => removeEditorLinks(editor));
    observer.observe(editor, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["style", "color", "face", "size", "href"],
    });
    removeEditorLinks(editor);

    let frame = 0;
    function updateCaret() {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(repaintOverlays);
    }
    // Center a single line, but align longer text to the left. Alignment never changes the width, so this settles.
    const resizeObserver = new ResizeObserver(() => {
      editor.classList.toggle("multiline", editor.clientHeight > parseFloat(getComputedStyle(editor).lineHeight) * 1.5);
      updateCaret();
    });
    resizeObserver.observe(editor);
    // Presses on the tools stop propagating before they reach the document, so they never count as selecting.
    function handleMouseDown(event: MouseEvent) {
      if (event.button === 0) selectingRef.current = true;
    }
    function handleMouseUp(event: MouseEvent) {
      if (event.button !== 0 || !selectingRef.current) return;
      selectingRef.current = false;
      updateCaret();
    }
    document.addEventListener("mousedown", handleMouseDown);
    window.addEventListener("mouseup", handleMouseUp);
    document.addEventListener("selectionchange", updateCaret);
    editor.addEventListener("focus", updateCaret);
    editor.addEventListener("blur", updateCaret);
    editor.addEventListener("input", updateCaret);
    window.addEventListener("resize", updateCaret);
    void document.fonts.ready.then(updateCaret);
    updateCaret();

    return () => {
      editor.removeEventListener("beforeinput", handleBeforeInput);
      observer.disconnect();
      cancelAnimationFrame(frame);
      resizeObserver.disconnect();
      document.removeEventListener("mousedown", handleMouseDown);
      window.removeEventListener("mouseup", handleMouseUp);
      document.removeEventListener("selectionchange", updateCaret);
      editor.removeEventListener("focus", updateCaret);
      editor.removeEventListener("blur", updateCaret);
      editor.removeEventListener("input", updateCaret);
      window.removeEventListener("resize", updateCaret);
    };
  }, [repaintOverlays, closeTranslationNote, recordEdit]);

  useEffect(() => {
    if (!text.trim()) return;

    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      fetch("/api/annotate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
        signal: controller.signal,
      })
        .then((response) => {
          if (!response.ok) throw new Error();
          return response.json() as Promise<{ segments: ReadingSegment[] }>;
        })
        .then(({ segments }) => {
          const editor = editorRef.current;
          if (!editor || controller.signal.aborted || composingRef.current || sourceText(editor) !== text) return;

          const focused = document.activeElement === editor;
          const selection = window.getSelection();
          const anchor = selection?.anchorNode;
          const focus = selection?.focusNode;
          const savedSelection =
            focused && anchor && focus && editor.contains(anchor) && editor.contains(focus)
              ? [caretOffset(editor, anchor, selection.anchorOffset), caretOffset(editor, focus, selection.focusOffset)]
              : null;

          // Rendering replaces the text, so the translation notes return below the same lines afterwards, in order.
          const notes = editorNotes(editor).map((note) => [note, editorNoteOffset(editor, note)] as const);
          renderReadings(editor, segments);
          for (const [note, offset] of notes) placeEditorNote(editor, note, offset);

          if (focused) {
            editor.focus({ preventScroll: true });
            if (savedSelection) {
              const [anchorNode, anchorOffset] = caretPosition(editor, savedSelection[0]);
              const [focusNode, focusOffset] = caretPosition(editor, savedSelection[1]);
              window.getSelection()?.setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset);
            }
          }
          repaintOverlays();
        })
        .catch((error: unknown) => {
          if (!(error instanceof DOMException && error.name === "AbortError")) {
            console.error("Could not add readings.");
          }
        });
    }, 120);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [text, readingsVersion, repaintOverlays]);

  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;

    if (mode === "insert") {
      editor.focus({ preventScroll: true });
      if (selectAllRef.current) {
        window.getSelection()?.selectAllChildren(editor);
      } else if (savedSelectionRef.current) {
        const [anchorNode, anchorOffset] = caretPosition(editor, savedSelectionRef.current[0]);
        const [focusNode, focusOffset] = caretPosition(editor, savedSelectionRef.current[1]);
        window.getSelection()?.setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset);
      } else if (savedCaretRef.current !== null) {
        const [node, offset] = caretPosition(editor, savedCaretRef.current);
        window.getSelection()?.setBaseAndExtent(node, offset, node, offset);
      }
      selectAllRef.current = false;
      savedSelectionRef.current = null;
      savedCaretRef.current = null;
      return;
    }

    function handleKeyDown(event: KeyboardEvent) {
      if (!editor || event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.target instanceof HTMLInputElement) return;
      if (event.key !== "i" && event.key !== "a") return;
      event.preventDefault();

      // Insert at the last clicked or edited position; a moves past the character there.
      const source = sourceText(editor);
      const selection = window.getSelection();
      const focus = selection?.focusNode;
      let offset =
        focus && editor.contains(focus)
          ? caretOffset(editor, focus, selection.focusOffset)
          : (savedCaretRef.current ?? source.length);
      if (event.key === "a" && offset < source.length && source[offset] !== "\n") {
        offset += source.codePointAt(offset)! > 0xffff ? 2 : 1;
      }
      savedCaretRef.current = offset;
      setMode("insert");
    }

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [mode]);

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.isComposing) return;
      // Escape stops speech in either mode; the editor also uses it to leave insert mode.
      if (event.key === "Escape") stopPronunciation();
      if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
      const key = event.key.toLowerCase();
      // Undo and redo the text from either mode, with the usual keys; inputs such as the correction keep their own.
      if ((key === "z" || (key === "y" && event.ctrlKey && !event.shiftKey)) && !(event.target instanceof HTMLInputElement)) {
        event.preventDefault();
        historyActionsRef.current[key === "z" && !event.shiftKey ? "undo" : "redo"]();
        return;
      }
      if (event.shiftKey) return;
      if (key === "e") {
        event.preventDefault();
        setLayout((layout) => (layout === "start" ? "center" : "start"));
      } else if (key === "a") {
        // Select all of the text for editing, from either mode, rather than the whole page.
        const editor = editorRef.current;
        if (!editor || event.target instanceof HTMLInputElement) return;
        event.preventDefault();
        if (editor.isContentEditable) {
          editor.focus({ preventScroll: true });
          window.getSelection()?.selectAllChildren(editor);
        } else {
          selectAllRef.current = true;
          setMode("insert");
        }
      }
    }

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  useEffect(() => {
    const page = pageRef.current;
    const editor = editorRef.current;
    if (!page || !editor) return;

    // On touch screens the app handles every touch on the text itself, so the system's selection, handles,
    // magnifier and Cut/Copy menu never appear. One finger dragged across the text selects it, a tap on that
    // selection reads it, and two fingers scroll; a drag from the blank margins still scrolls natively.
    let start: { x: number; y: number; offset: number; target: Element; dragged: boolean } | null = null;
    let scrollY: number | null = null;

    const repaint = repaintOverlays;

    function handleTouchStart(event: TouchEvent) {
      if (start && event.touches.length === 2) {
        start = null;
        scrollY = (event.touches[0].clientY + event.touches[1].clientY) / 2;
        return;
      }
      start = null;
      scrollY = null;
      if (!editor || event.touches.length !== 1 || composingRef.current) return;
      if (!(event.target instanceof Element) || !editor.contains(event.target)) return;
      // The translation note has its own controls and selectable text.
      if (event.target.closest("[data-editor-note]")) return;
      const touch = event.touches[0];
      const range = caretRangeAtPoint(editor, touch.clientX, touch.clientY);
      if (!range) return;
      // Cancelling the touch also keeps the editor's focus, so an open keyboard stays open.
      event.preventDefault();
      start = {
        x: touch.clientX,
        y: touch.clientY,
        offset: caretOffset(editor, range.startContainer, range.startOffset),
        target: event.target,
        dragged: false,
      };
    }

    function handleTouchMove(event: TouchEvent) {
      if (!page || !editor) return;
      if (scrollY !== null && event.touches.length === 2) {
        event.preventDefault();
        const y = (event.touches[0].clientY + event.touches[1].clientY) / 2;
        page.scrollTop += scrollY - y;
        scrollY = y;
        return;
      }
      if (!start || event.touches.length !== 1) return;
      event.preventDefault();
      const touch = event.touches[0];
      // Leave small jitters as taps, which read words aloud.
      if (!start.dragged && Math.hypot(touch.clientX - start.x, touch.clientY - start.y) < 8) return;
      if (!start.dragged) markTappedWord(editor, null);
      start.dragged = true;
      selectingRef.current = true;

      // Scroll while the finger is near the top or bottom edge, so the selection can grow past the screen.
      const bounds = page.getBoundingClientRect();
      const edge = 48;
      if (touch.clientY < bounds.top + edge) page.scrollTop -= edge / 4;
      else if (touch.clientY > bounds.bottom - edge) page.scrollTop += edge / 4;

      const range = caretRangeAtPoint(editor, touch.clientX, touch.clientY);
      if (!range) return;
      touchSelectionRef.current = [start.offset, caretOffset(editor, range.startContainer, range.startOffset)];
      repaint();
    }

    function handleTouchEnd(event: TouchEvent) {
      const tap = start && !start.dragged && event.type === "touchend" ? start : null;
      start = null;
      if (event.touches.length < 2) scrollY = null;
      if (selectingRef.current) {
        selectingRef.current = false;
        repaint();
      }
      if (!tap || !editor) return;
      const { clientX, clientY } = event.changedTouches[0];

      // A tap on the selection keeps it, since its tools read it; a tap anywhere else clears it.
      if (touchSelectionRef.current) {
        const range = offsetRange(editor, touchSelectionRef.current);
        if (isOnRange(editor, range, clientX, clientY)) return;
        touchSelectionRef.current = null;
        repaint();
      }

      // The cancelled touch produces no click, so replay it: tapping a word reads it, and tapping
      // text while writing moves the caret there, as the browser would have, a word included.
      if (editor.isContentEditable) {
        const range = caretRangeAtPoint(editor, clientX, clientY);
        editor.focus({ preventScroll: true });
        if (range)
          window.getSelection()?.setBaseAndExtent(range.startContainer, range.startOffset, range.startContainer, range.startOffset);
      }
      for (const type of ["mousedown", "mouseup", "click"]) {
        tap.target.dispatchEvent(
          new MouseEvent(type, { bubbles: true, cancelable: true, view: window, clientX, clientY, button: 0, detail: 1 }),
        );
      }
    }

    page.addEventListener("touchstart", handleTouchStart, { passive: false });
    page.addEventListener("touchmove", handleTouchMove, { passive: false });
    page.addEventListener("touchend", handleTouchEnd);
    page.addEventListener("touchcancel", handleTouchEnd);
    return () => {
      page.removeEventListener("touchstart", handleTouchStart);
      page.removeEventListener("touchmove", handleTouchMove);
      page.removeEventListener("touchend", handleTouchEnd);
      page.removeEventListener("touchcancel", handleTouchEnd);
    };
  }, [repaintOverlays]);

  // Translation panels change the text's layout, so the overlays follow.
  useEffect(repaintOverlays, [layout, translations, repaintOverlays]);

  return (
    <div
      ref={pageRef}
      className="page"
      data-mode={mode}
      data-layout={layout}
      onMouseDown={(event) => {
        const editor = editorRef.current;
        pressRef.current = null;
        if (!editor || event.button !== 0 || composingRef.current) return;
        pressRef.current = { x: event.clientX, y: event.clientY };
        markTappedWord(editor, null);
        // A tap outside the text clears the touch selection, which would otherwise hide the caret.
        if (touchSelectionRef.current) {
          touchSelectionRef.current = null;
          repaintOverlays();
        }
        // Clicking a word reads it. While writing, the browser also moves the caret there, as for any
        // other text, so insert mode continues at the word.
      }}
      onClick={(event) => {
        const editor = editorRef.current;
        const press = pressRef.current;
        pressRef.current = null;
        if (!editor || !press || event.detail > 1 || composingRef.current) return;

        // Dragging selects text for editing, even when it started on a word that left insert mode.
        if (Math.hypot(event.clientX - press.x, event.clientY - press.y) > 4) {
          const selection = window.getSelection();
          const anchor = selection?.anchorNode;
          const focus = selection?.focusNode;
          if (mode === "normal" && anchor && focus && editor.contains(anchor) && editor.contains(focus)) {
            savedSelectionRef.current = [
              caretOffset(editor, anchor, selection.anchorOffset),
              caretOffset(editor, focus, selection.focusOffset),
            ];
            setMode("insert");
          }
          return;
        }

        const target = event.target instanceof Element ? event.target : null;
        if (target?.closest(".word") && editor.contains(target)) return;

        // Clicking the blank after a paragraph, an empty line, or below the text continues writing there.
        const paragraphEnd = paragraphEndAtPoint(editor, event.clientX, event.clientY);
        if (paragraphEnd || isAfterText(editor, event.clientX, event.clientY)) {
          const offset = paragraphEnd
            ? caretOffset(editor, paragraphEnd.startContainer, paragraphEnd.startOffset)
            : sourceText(editor).length;
          // iOS opens the keyboard only for focus given during the tap itself, so make the editor
          // editable and focus it now, rather than after insert mode renders.
          editor.contentEditable = "true";
          // Below a translation that ends the text, writing continues on a line under it.
          const lastNote = editorNotes(editor).at(-1);
          let newLine = false;
          if (lastNote && event.clientY > lastNote.getBoundingClientRect().bottom) {
            recordEdit(editor, null);
            newLine = startLineBelowNote(lastNote);
          }
          if (newLine) {
            refreshEditorTail(editor);
            editor.focus({ preventScroll: true });
            setText(sourceText(editor));
          } else {
            const [node, nodeOffset] = caretPosition(editor, offset);
            editor.focus({ preventScroll: true });
            window.getSelection()?.setBaseAndExtent(node, nodeOffset, node, nodeOffset);
            // Below a last line that does not break yet, writing continues on a new line under it,
            // rather than at the end of that line. An empty text has no line to write under.
            const source = sourceText(editor);
            if (!paragraphEnd && source && !source.endsWith("\n") && isBelowText(editor, event.clientY)) {
              recordEdit(editor, null);
              if (insertEditorText(editor, "\n")) setText(sourceText(editor));
            }
          }
          if (mode === "normal") setMode("insert");
          return;
        }

        // Other blank space leaves editing, since the editor has lost focus.
        if (mode === "insert" && document.activeElement !== editor) setMode("normal");
      }}
    >
      <main
        ref={editorRef}
        className="paper"
        contentEditable={mode === "insert"}
        suppressContentEditableWarning
        role="textbox"
        aria-label="Japanese text"
        aria-multiline="true"
        lang="ja"
        spellCheck={false}
        onMouseDown={(event) => {
          pressedSelectionRef.current = false;
          if (event.button !== 0 || event.detail > 1 || composingRef.current) return;
          if (!selectionAtPoint(event.currentTarget, event.clientX, event.clientY)) return;
          // A click on the selection keeps it, rather than reading the word under it; its tools read it.
          event.preventDefault();
          pressedSelectionRef.current = true;
        }}
        onClick={(event) => {
          const pressedSelection = pressedSelectionRef.current;
          pressedSelectionRef.current = false;
          if (pressedSelection) return;
          if (composingRef.current || event.detail > 1 || !window.getSelection()?.isCollapsed) return;
          const target = event.target;
          if (!(target instanceof Element)) return;
          const word = target.closest<HTMLElement>(".word");
          if (word && event.currentTarget.contains(word)) {
            markTappedWord(event.currentTarget, word);
            pronounceJapanese(pronunciationText(word));
            track("read_aloud", { source: "word" });
          }
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || composingRef.current) return;
          // Home and End move to the ends of the line on screen, where macOS browsers would scroll the page instead.
          if ((event.key === "Home" || event.key === "End") && !event.metaKey && !event.ctrlKey && !event.altKey) {
            if (moveCaretToLineEdge(event.currentTarget, event.key === "Home" ? "start" : "end", event.shiftKey)) {
              event.preventDefault();
            }
            return;
          }
          // Escape enters normal mode unless an input method is using it to cancel composition.
          if (event.key !== "Escape") return;
          event.preventDefault();
          const selection = window.getSelection();
          const focus = selection?.focusNode;
          const editor = event.currentTarget;
          savedCaretRef.current =
            focus && editor.contains(focus) ? caretOffset(editor, focus, selection.focusOffset) : null;
          editor.blur();
          setMode("normal");
        }}
        onPaste={(event) => {
          event.preventDefault();
          // Copied passages often carry line breaks or spaces at either end; blank lines inside stay.
          const pasted = event.clipboardData.getData("text/plain").trim();
          recordEdit(event.currentTarget, null);
          if (pasted && insertEditorText(event.currentTarget, pasted)) {
            setText(sourceText(event.currentTarget));
          }
        }}
        onCompositionStart={(event) => {
          // An input method's whole composition is one edit, recorded once as it starts.
          recordEdit(event.currentTarget, "insert");
          composingRef.current = true;
          repaintOverlays();
        }}
        onCompositionEnd={(event) => {
          composingRef.current = false;
          setText(sourceText(event.currentTarget));
          repaintOverlays();
        }}
        onInput={(event) => {
          // Typing goes to the caret, so a touch selection would no longer match the text.
          touchSelectionRef.current = null;
          removeEditorLinks(event.currentTarget);
          // Replacing a selection that spanned a translation note took it along.
          for (const entry of translations) if (!entry.host.isConnected) closeTranslation(entry.id);
          if (!composingRef.current) setText(sourceText(event.currentTarget));
        }}
      />
      {translations.map((entry) =>
        createPortal(
          <section
            className="translation-panel"
            aria-label="Translation"
            // Clicks here select the translation, rather than moving the caret or reading words.
            onMouseDown={(event) => event.stopPropagation()}
            onClick={(event) => event.stopPropagation()}
          >
            <div className="translation-bar">
              <div className="translation-language">
                <button
                  type="button"
                  lang={translationLanguage}
                  aria-label="Translate into"
                  aria-haspopup="listbox"
                  aria-expanded={languageMenuOpen === entry.id}
                  onClick={() => setLanguageMenuOpen((open) => (open === entry.id ? null : entry.id))}
                >
                  {translationLanguages.find((language) => language.tag === translationLanguage)?.name}
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M6 9l6 6 6-6" />
                  </svg>
                </button>
                {languageMenuOpen === entry.id && (
                  <ul className="translation-menu" role="listbox" aria-label="Translate into">
                    {translationLanguages.map((language) => (
                      <li
                        key={language.tag}
                        role="option"
                        lang={language.tag}
                        aria-selected={language.tag === translationLanguage}
                        onClick={() => chooseTranslationLanguage(language.tag)}
                      >
                        {language.name}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              <button
                type="button"
                className="translation-close"
                aria-label="Close the translation"
                title="Close the translation"
                onClick={() => closeTranslation(entry.id)}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M6 6l12 12M18 6L6 18" />
                </svg>
              </button>
            </div>
            <p className="translation-source" lang="ja">
              {entry.source}
            </p>
            <p
              className="translation-result"
              lang={translationLanguage}
              aria-live="polite"
              data-state={entry.error ? "error" : entry.result === null ? "pending" : "done"}
            >
              {entry.error ?? entry.result ?? "Translating…"}
            </p>
          </section>,
          entry.host,
          String(entry.id),
        ),
      )}
      <div ref={highlightsRef} className="selection-layer" aria-hidden="true" />
      <div ref={caretRef} className="caret" aria-hidden="true" hidden />
      <div
        ref={toolbarRef}
        className="word-tools"
        hidden
        // Keep the selection and the page's own click handling out of the tools.
        onMouseDown={(event) => {
          event.stopPropagation();
          if (!(event.target instanceof HTMLInputElement)) event.preventDefault();
        }}
        onClick={(event) => event.stopPropagation()}
      >
        {correctionDraft === null ? (
          <>
            <button
              type="button"
              aria-label="Read aloud"
              title="Read aloud"
              onClick={() => {
                const editor = editorRef.current;
                const range = editor && selectedRange(editor, touchSelectionRef.current);
                if (!range) return;
                pronounceJapanese(selectedPronunciation(range));
                track("read_aloud", { source: "selection" });
              }}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M4 9h4l5-4v14l-5-4H4z" />
                <path d="M16 9a4 4 0 0 1 0 6M18.5 6.5a7.5 7.5 0 0 1 0 11" />
              </svg>
            </button>
            <button type="button" aria-label="Translate" title="Translate" onClick={translateSelection}>
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M3 5h10M8 3v2M11 5c-.7 4-3.3 7.5-7 9.5M5.5 8.5c1.2 2.6 3.4 4.7 6.5 6" />
                <path d="M12 21l4.5-11 4.5 11M13.7 17h5.6" />
              </svg>
            </button>
            <button
              type="button"
              aria-label="Correct the reading"
              title="Correct the reading"
              onClick={() => {
                const editor = editorRef.current;
                const range = editor && selectedRange(editor, touchSelectionRef.current);
                if (!editor || !range) return;
                const { word, reading, offsets } = selectedWords(editor, range);
                if (!word.trim() || word.includes("\n")) return;
                correctionRef.current = { word, offsets, touch: touchSelectionRef.current !== null };
                // Focus during the tap itself, or iOS will not open the keyboard.
                flushSync(() => setCorrectionDraft(reading));
                correctionInputRef.current?.focus({ preventScroll: true });
                correctionInputRef.current?.select();
                repaintOverlays();
              }}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M4 20h4L19 9l-4-4L4 16z" />
                <path d="M13 7l4 4" />
              </svg>
            </button>
          </>
        ) : (
          <form onSubmit={saveCorrection}>
            <input
              ref={correctionInputRef}
              value={correctionDraft}
              onChange={(event) => setCorrectionDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
                event.preventDefault();
                closeCorrection(true);
              }}
              onBlur={() => closeCorrection(false)}
              aria-label="Correct reading, in kana or English"
              maxLength={100}
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              enterKeyHint="done"
            />
            <button type="submit" aria-label="Save the reading" title="Save the reading">
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M19 5v7a3 3 0 0 1-3 3H5" />
                <path d="M9 11l-4 4 4 4" />
              </svg>
            </button>
          </form>
        )}
      </div>
    </div>
  );
}

export default App;

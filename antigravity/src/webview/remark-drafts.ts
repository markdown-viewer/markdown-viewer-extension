export interface RecoveredRemarkDraft {
  key: string;
  selectedText: string;
  note: string;
}

// Recovered text is separate from the shared editors and their autosave/Agent actions.
export function renderRemarkDrafts(
  section: HTMLElement,
  drafts: RecoveredRemarkDraft[],
  copy: (text: string) => Promise<void>,
  discard: (key: string) => Promise<void>,
  report: (error: unknown) => void,
) {
  section.replaceChildren();
  if (!drafts.length) return;
  const heading = document.createElement('strong');
  heading.textContent = 'Recovered drafts';
  section.append(heading);
  for (const draft of drafts) {
    const row = document.createElement('div');
    const quote = document.createElement('q');
    quote.textContent = draft.selectedText;
    const text = document.createElement('textarea');
    text.readOnly = true;
    text.setAttribute('aria-label', 'Recovered draft');
    text.value = draft.note;
    const copyButton = document.createElement('button');
    copyButton.textContent = 'Copy draft';
    copyButton.onclick = () => { void copy(draft.note).catch(report); };
    const discardButton = document.createElement('button');
    discardButton.textContent = 'Discard draft';
    discardButton.onclick = async () => {
      discardButton.disabled = true;
      try {
        await discard(draft.key);
        row.remove();
        if (section.childElementCount === 1 && heading.parentElement === section) heading.remove();
      } catch (error) {
        discardButton.disabled = false;
        report(error);
      }
    };
    row.append(quote, text, copyButton, discardButton);
    section.append(row);
  }
}

function isConnectedToBody(el: Element | null | undefined): el is HTMLElement {
  return Boolean(
    el &&
      el instanceof HTMLElement &&
      el.isConnected &&
      el !== document.documentElement,
  );
}

function resolveCopyContainer(
  anchorEl?: HTMLElement | null,
  prevActive?: HTMLElement | null,
): HTMLElement {
  const trapSelector =
    '.ant-drawer-body, .ant-drawer-section, .ant-drawer-content, .ant-drawer, .ant-modal-body, .ant-modal-content, [role="dialog"], [aria-modal="true"]';

  for (const candidate of [anchorEl, prevActive]) {
    if (!candidate || !candidate.isConnected) continue;
    const trapContainer = candidate.closest(trapSelector);
    if (isConnectedToBody(trapContainer)) {
      return trapContainer;
    }
  }

  for (const candidate of [anchorEl, prevActive]) {
    if (!candidate || !candidate.isConnected) continue;
    if (isConnectedToBody(candidate.parentElement)) {
      return candidate.parentElement;
    }
  }

  const openTrap = document.querySelector(
    '.ant-drawer-open .ant-drawer-body, .ant-drawer-open, .ant-modal-wrap:not([style*="display: none"]) .ant-modal-content',
  );
  if (isConnectedToBody(openTrap)) {
    return openTrap;
  }

  return document.body;
}

function execCommandCopy(text: string, anchorEl?: HTMLElement | null): boolean {
  if (typeof document === 'undefined' || !document.body) {
    return false;
  }

  const prevActive =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const selection = typeof window !== 'undefined' ? window.getSelection() : null;
  const savedRanges: Range[] = [];
  if (selection) {
    for (let i = 0; i < selection.rangeCount; i += 1) {
      savedRanges.push(selection.getRangeAt(i).cloneRange());
    }
  }

  const container = resolveCopyContainer(anchorEl, prevActive);
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.readOnly = true;
  textarea.setAttribute('readonly', '');
  textarea.setAttribute('aria-hidden', 'true');
  textarea.tabIndex = -1;
  textarea.style.position = 'fixed';
  textarea.style.top = '0';
  textarea.style.left = '0';
  textarea.style.width = '1px';
  textarea.style.height = '1px';
  textarea.style.padding = '0';
  textarea.style.border = '0';
  textarea.style.opacity = '0';
  textarea.style.pointerEvents = 'none';
  textarea.style.fontSize = '16px';

  let eventHandled = false;
  const onCopy = (event: ClipboardEvent) => {
    if (!event.clipboardData) return;
    event.stopPropagation();
    event.preventDefault();
    event.clipboardData.clearData();
    event.clipboardData.setData('text/plain', text);
    eventHandled = true;
  };

  container.appendChild(textarea);
  try {
    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, text.length);

    document.addEventListener('copy', onCopy, { capture: true });
    const execOk =
      typeof document.execCommand === 'function' ? document.execCommand('copy') : false;
    const hasSelectedText =
      document.activeElement === textarea &&
      textarea.selectionStart === 0 &&
      textarea.selectionEnd === text.length;

    return eventHandled || (execOk && hasSelectedText);
  } catch {
    return false;
  } finally {
    document.removeEventListener('copy', onCopy, { capture: true });
    if (textarea.parentNode) {
      textarea.parentNode.removeChild(textarea);
    }
    if (selection) {
      selection.removeAllRanges();
      for (const range of savedRanges) {
        try {
          selection.addRange(range);
        } catch {
          // Ignore detached ranges
        }
      }
    }
    if (prevActive && prevActive.isConnected && prevActive !== document.body) {
      try {
        prevActive.focus({ preventScroll: true });
      } catch {
        // Ignore focus restoration errors
      }
    }
  }
}

export async function copyToClipboard(
  text: string,
  anchorEl?: HTMLElement | null,
): Promise<boolean> {
  if (!text) return false;

  if (
    typeof navigator !== 'undefined' &&
    Boolean(navigator.clipboard?.writeText) &&
    typeof window !== 'undefined' &&
    window.isSecureContext
  ) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to synchronous execCommand fallback
    }
  }

  return execCommandCopy(text, anchorEl);
}

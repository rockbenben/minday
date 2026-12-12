import { afterEach, describe, expect, it, vi } from 'vitest';
import { copyToClipboard } from '../src/client/utils/clipboard.js';

type GlobalKey = 'HTMLElement' | 'document' | 'window' | 'navigator';

const ORIGINAL_DESCRIPTORS: Partial<Record<GlobalKey, PropertyDescriptor | undefined>> = {};

function stubGlobal(key: GlobalKey, value: unknown): void {
  if (!(key in ORIGINAL_DESCRIPTORS)) {
    ORIGINAL_DESCRIPTORS[key] = Object.getOwnPropertyDescriptor(globalThis, key);
  }
  Object.defineProperty(globalThis, key, {
    value,
    configurable: true,
    writable: true,
  });
}

afterEach(() => {
  for (const key of Object.keys(ORIGINAL_DESCRIPTORS) as GlobalKey[]) {
    const orig = ORIGINAL_DESCRIPTORS[key];
    if (orig) {
      Object.defineProperty(globalThis, key, orig);
    } else {
      delete (globalThis as Record<string, unknown>)[key];
    }
    delete ORIGINAL_DESCRIPTORS[key];
  }
});

function setupFakeDom(opts: {
  isSecureContext: boolean;
  clipboardWriteText?: (text: string) => Promise<void>;
  lockDrawerFocus?: boolean;
  execCommandBehavior?: 'dispatch-copy' | 'noop-true' | 'return-false';
}) {
  class FakeHTMLElement {
    tagName: string;
    className = '';
    children: FakeHTMLElement[] = [];
    parentElement: FakeHTMLElement | null = null;
    parentNode: FakeHTMLElement | null = null;
    isConnected = true;
    tabIndex = 0;
    style: Record<string, string> = {};
    attributes = new Map<string, string>();
    value = '';
    readOnly = false;
    selectionStart = 0;
    selectionEnd = 0;

    constructor(tagName = 'div', className = '') {
      this.tagName = tagName.toLowerCase();
      this.className = className;
    }

    setAttribute(name: string, val: string): void {
      this.attributes.set(name, val);
    }

    appendChild(child: FakeHTMLElement): FakeHTMLElement {
      child.parentElement = this;
      child.parentNode = this;
      child.isConnected = this.isConnected;
      this.children.push(child);
      return child;
    }

    removeChild(child: FakeHTMLElement): FakeHTMLElement {
      this.children = this.children.filter((c) => c !== child);
      child.parentElement = null;
      child.parentNode = null;
      return child;
    }

    closest(selector: string): FakeHTMLElement | null {
      const tokens = selector
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      let cur: FakeHTMLElement | null = this;
      while (cur) {
        const classes = cur.className.split(/\s+/).filter(Boolean);
        for (const token of tokens) {
          if (token.startsWith('.') && classes.includes(token.slice(1))) {
            return cur;
          }
        }
        cur = cur.parentElement;
      }
      return null;
    }

    focus(): void {
      doc.setActiveElement(this);
    }

    select(): void {
      this.selectionStart = 0;
      this.selectionEnd = this.value.length;
    }

    setSelectionRange(start: number, end: number): void {
      this.selectionStart = start;
      this.selectionEnd = end;
    }
  }

  const body = new FakeHTMLElement('body');
  const drawer = new FakeHTMLElement('div', 'ant-drawer ant-drawer-open');
  const drawerBody = new FakeHTMLElement('div', 'ant-drawer-body');
  const button = new FakeHTMLElement('button');
  drawer.appendChild(drawerBody);
  drawerBody.appendChild(button);
  body.appendChild(drawer);

  const listeners = new Map<string, Array<(e: unknown) => void>>();
  let activeElement: FakeHTMLElement = button;

  const doc = {
    body,
    documentElement: new FakeHTMLElement('html'),
    get activeElement() {
      return activeElement;
    },
    setActiveElement(el: FakeHTMLElement) {
      activeElement = el;
      // Simulate AntD Drawer's useLockFocus stealing focus back if target is outside drawerBody
      if (opts.lockDrawerFocus && !el.closest('.ant-drawer-body')) {
        activeElement = button;
      }
    },
    createElement(tag: string) {
      return new FakeHTMLElement(tag);
    },
    querySelector(selector: string) {
      if (selector.includes('ant-drawer-body')) {
        return drawerBody;
      }
      return null;
    },
    addEventListener(type: string, fn: (e: unknown) => void) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
    removeEventListener(type: string, fn: (e: unknown) => void) {
      const list = listeners.get(type) ?? [];
      listeners.set(
        type,
        list.filter((f) => f !== fn),
      );
    },
    execCommand(cmd: string): boolean {
      if (cmd !== 'copy') return false;
      const mode = opts.execCommandBehavior ?? 'dispatch-copy';
      if (mode === 'return-false') return false;
      if (mode === 'noop-true') {
        // Simulate Chromium returning true without firing a copy event when focus was stolen
        return true;
      }
      const dataStore: Record<string, string> = {};
      const evt = {
        clipboardData: {
          clearData: () => {
            for (const k of Object.keys(dataStore)) delete dataStore[k];
          },
          setData: (mime: string, val: string) => {
            dataStore[mime] = val;
          },
          getData: (mime: string) => dataStore[mime] ?? '',
        },
        stopPropagation: vi.fn(),
        preventDefault: vi.fn(),
      };
      for (const fn of listeners.get('copy') ?? []) {
        fn(evt);
      }
      lastCopiedData = dataStore['text/plain'] ?? '';
      return true;
    },
  };

  let lastCopiedData = '';

  stubGlobal('HTMLElement', FakeHTMLElement);
  stubGlobal('document', doc);
  stubGlobal('window', {
    isSecureContext: opts.isSecureContext,
    getSelection: () => null,
  });
  stubGlobal('navigator', {
    clipboard: opts.clipboardWriteText ? { writeText: opts.clipboardWriteText } : undefined,
  });

  return {
    body,
    drawerBody,
    button,
    doc,
    getLastCopiedData: () => lastCopiedData,
  };
}

describe('copyToClipboard', () => {
  it('returns false immediately for empty text without touching clipboard', async () => {
    const writeText = vi.fn(async () => undefined);
    setupFakeDom({ isSecureContext: true, clipboardWriteText: writeText });

    expect(await copyToClipboard('')).toBe(false);
    expect(writeText).not.toHaveBeenCalled();
  });

  it('uses navigator.clipboard.writeText in a secure context', async () => {
    const writeText = vi.fn(async () => undefined);
    setupFakeDom({ isSecureContext: true, clipboardWriteText: writeText });

    expect(await copyToClipboard('token-123')).toBe(true);
    expect(writeText).toHaveBeenCalledWith('token-123');
  });

  it('mounts fallback textarea inside Drawer focus trap on plain HTTP LAN and copies text', async () => {
    const env = setupFakeDom({
      isSecureContext: false,
      lockDrawerFocus: true,
      execCommandBehavior: 'dispatch-copy',
    });

    const appendedToBody = vi.spyOn(env.body, 'appendChild');
    const appendedToDrawer = vi.spyOn(env.drawerBody, 'appendChild');

    const ok = await copyToClipboard('curl -H "Authorization: Bearer abc"', env.button as unknown as HTMLElement);
    expect(ok).toBe(true);
    expect(appendedToBody).not.toHaveBeenCalled();
    expect(appendedToDrawer).toHaveBeenCalledTimes(1);
    expect(env.getLastCopiedData()).toBe('curl -H "Authorization: Bearer abc"');
    // Temporary textarea is cleaned up and focus is restored to the trigger button
    expect(env.drawerBody.children.length).toBe(1);
    expect(env.doc.activeElement).toBe(env.button);
  });

  it('returns false when execCommand returns true without firing copy event or holding selection', async () => {
    const env = setupFakeDom({
      isSecureContext: false,
      lockDrawerFocus: false,
      execCommandBehavior: 'noop-true',
    });

    // Simulate focus being stolen away from the temporary textarea before execCommand runs
    vi.spyOn(env.drawerBody, 'appendChild').mockImplementation((child) => {
      env.drawerBody.children.push(child);
      child.parentElement = env.drawerBody;
      child.parentNode = env.drawerBody;
      vi.spyOn(child, 'focus').mockImplementation(() => {
        // Focus stays on button instead of textarea
        env.doc.setActiveElement(env.button);
      });
      return child;
    });

    const ok = await copyToClipboard('secret-token', env.button as unknown as HTMLElement);
    expect(ok).toBe(false);
  });
});

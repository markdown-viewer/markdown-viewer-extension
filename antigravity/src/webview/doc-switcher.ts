export type SwitcherGroup = 'artifact' | 'workspace' | 'watched' | 'recent';

export interface SwitcherDocument {
  id: string;
  name: string;
  uri: string;
  detail?: string;
  group?: SwitcherGroup;
}

export interface DocSwitcherOptions {
  trigger: HTMLButtonElement;
  popover: HTMLElement;
  filter: HTMLInputElement;
  list: HTMLElement;
  getFocusTarget?: () => HTMLElement | null;
  drawer?: HTMLElement;
  drawerFilter?: HTMLInputElement;
  drawerList?: HTMLElement;
  drawerToggle?: HTMLButtonElement;
  translate: (key: string) => string;
  onOpen?: () => void;
  onSelect: (id: string) => void;
  onOpenDirectPath?: (path: string) => void;
  onAddFolder?: () => void;
  onRemoveWatchDir?: (dir: string) => void;
  onRemoveWorkspace?: (dir: string) => void;
}

const GROUP_ORDER: SwitcherGroup[] = ['artifact', 'workspace', 'watched', 'recent'];

export function looksLikePath(value: string) {
  return value.startsWith('/') || value.startsWith('~') || value.startsWith('file:') || /^[a-zA-Z]:[\\/]/.test(value);
}

export class DocSwitcher {
  private docs: SwitcherDocument[] = [];
  private workspaces: string[] = [];
  private watchDirs: string[] = [];
  private activeId = '';
  private highlightIndex = 0;
  private isOpen = false;
  private isDrawerOpen = false;
  private readonly nameEl: HTMLElement;
  private readonly detailEl: HTMLElement;

  constructor(private readonly opts: DocSwitcherOptions) {
    this.nameEl = document.createElement('span');
    this.nameEl.className = 'doc-trigger-name';
    this.detailEl = document.createElement('span');
    this.detailEl.className = 'doc-trigger-detail';
    const chevron = document.createElement('span');
    chevron.className = 'doc-trigger-chevron';
    chevron.textContent = '▾';
    chevron.setAttribute('aria-hidden', 'true');
    opts.trigger.replaceChildren(this.nameEl, this.detailEl, chevron);
    opts.trigger.setAttribute('aria-haspopup', 'listbox');
    opts.trigger.setAttribute('aria-expanded', 'false');

    opts.trigger.addEventListener('click', event => {
      event.stopPropagation();
      if (this.isOpen) this.close();
      else this.open();
    });
    opts.popover.addEventListener('click', event => event.stopPropagation());
    opts.filter.addEventListener('input', () => {
      this.highlightIndex = 0;
      this.renderPopoverList();
    });
    opts.filter.addEventListener('keydown', event => this.onFilterKeydown(event));

    if (opts.drawerToggle && opts.drawer) {
      opts.drawerToggle.addEventListener('click', () => this.toggleDrawer());
      opts.drawerFilter?.addEventListener('input', () => this.renderDrawerList());
    }

    document.addEventListener('click', () => { if (this.isOpen) this.close(); });
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape' && this.isOpen) {
        event.preventDefault();
        this.close();
        this.restoreFocus();
      }
    });
    this.updateLabels();
  }

  private restoreFocus() {
    const target = this.opts.getFocusTarget?.() || this.opts.trigger;
    if (target && target.offsetParent !== null) {
      target.focus();
    }
  }

  getIsOpen() {
    return this.isOpen;
  }

  toggle() {
    if (this.isOpen) this.close();
    else this.open();
  }

  updateLabels() {
    this.opts.trigger.ariaLabel = this.opts.translate('workspace_select_file');
    const placeholder = this.opts.translate('workspace_search_placeholder');
    this.opts.filter.placeholder = placeholder;
    this.opts.filter.ariaLabel = placeholder;
    if (this.opts.drawerFilter) {
      this.opts.drawerFilter.placeholder = placeholder;
      this.opts.drawerFilter.ariaLabel = placeholder;
    }
    this.updateTrigger();
    if (this.isOpen) this.renderPopoverList();
    if (this.isDrawerOpen) this.renderDrawerList();
  }

  setState(docs: SwitcherDocument[], activeId: string, watchDirs: string[] = [], workspaces: string[] = []) {
    this.docs = docs;
    this.activeId = activeId;
    this.watchDirs = watchDirs;
    this.workspaces = workspaces;
    this.updateTrigger();
    if (this.isOpen) this.renderPopoverList();
    if (this.isDrawerOpen) this.renderDrawerList();
  }

  setActive(activeId: string) {
    this.activeId = activeId;
    this.updateTrigger();
    if (this.isOpen) this.renderPopoverList();
    if (this.isDrawerOpen) this.renderDrawerList();
  }

  setDrawerOpen(open: boolean) {
    if (!this.opts.drawer || !this.opts.drawerToggle) return;
    this.isDrawerOpen = open;
    this.opts.drawer.hidden = !open;
    this.opts.drawerToggle.setAttribute('aria-pressed', open ? 'true' : 'false');
    if (open) {
      this.renderDrawerList();
      this.opts.onOpen?.();
    }
  }

  toggleDrawer() {
    this.setDrawerOpen(!this.isDrawerOpen);
  }

  open() {
    this.isOpen = true;
    this.opts.popover.hidden = false;
    this.opts.trigger.setAttribute('aria-expanded', 'true');
    this.opts.filter.value = '';
    this.highlightIndex = Math.max(0, this.docs.findIndex(d => d.id === this.activeId));
    this.renderPopoverList();
    this.opts.filter.focus();
    this.opts.onOpen?.();
  }

  close() {
    this.isOpen = false;
    this.opts.popover.hidden = true;
    this.opts.trigger.setAttribute('aria-expanded', 'false');
  }

  private groupLabel(group: SwitcherGroup) {
    switch (group) {
      case 'workspace': return this.opts.translate('workspace_title');
      case 'watched': return this.opts.translate('local_file_access_pick');
      case 'recent': return this.opts.translate('recent_files');
      case 'artifact': return 'Artifacts';
    }
  }

  private updateTrigger() {
    const active = this.docs.find(d => d.id === this.activeId);
    this.opts.trigger.dataset.docId = active?.id || '';
    if (active) {
      this.nameEl.textContent = active.name;
      this.detailEl.textContent = active.detail || '';
      this.detailEl.hidden = !active.detail;
      this.opts.trigger.title = active.detail ? `${active.name} — ${active.detail}\n${active.uri}` : active.uri;
    } else {
      this.nameEl.textContent = this.opts.translate('no_file_opened');
      this.detailEl.textContent = '';
      this.detailEl.hidden = true;
      this.opts.trigger.title = this.opts.translate('workspace_select_file');
    }
  }

  private filterDocs(rawQuery: string) {
    const raw = rawQuery.trim().toLowerCase();
    if (!raw) return this.docs;
    const tokens = raw.split(/\s+/).filter(Boolean);
    return this.docs.filter(doc => {
      const hay = `${doc.name} ${doc.detail || ''} ${doc.uri}`.toLowerCase();
      return tokens.every(token => hay.includes(token));
    });
  }

  private buildListFragment(query: string, closePopoverOnSelect: boolean) {
    const matched = this.filterDocs(query);
    const fragment = document.createDocumentFragment();
    const actionButtons: HTMLButtonElement[] = [];

    const byGroup = new Map<SwitcherGroup, SwitcherDocument[]>();
    for (const doc of matched) {
      const group = doc.group || 'recent';
      const bucket = byGroup.get(group) || [];
      bucket.push(doc);
      byGroup.set(group, bucket);
    }

    for (const group of GROUP_ORDER) {
      const items = byGroup.get(group);
      if (!items?.length) continue;
      const heading = document.createElement('div');
      heading.className = 'doc-group-label';
      heading.textContent = this.groupLabel(group);
      fragment.appendChild(heading);

      for (const doc of items) {
        const option = document.createElement('button');
        option.type = 'button';
        option.className = 'doc-option';
        option.setAttribute('role', 'option');
        option.dataset.docId = doc.id;
        option.dataset.docName = doc.name;
        option.dataset.docDetail = doc.detail || '';
        option.setAttribute('aria-selected', doc.id === this.activeId ? 'true' : 'false');
        option.title = doc.uri;

        const name = document.createElement('span');
        name.className = 'doc-opt-name';
        name.textContent = doc.name;
        option.appendChild(name);

        if (doc.detail) {
          const detail = document.createElement('span');
          detail.className = 'doc-opt-detail';
          detail.textContent = doc.detail;
          option.appendChild(detail);
        }

        const idx = actionButtons.length;
        option.addEventListener('click', () => {
          if (closePopoverOnSelect) this.close();
          if (!closePopoverOnSelect && window.innerWidth <= 720) this.setDrawerOpen(false);
          this.opts.onSelect(doc.id);
        });
        if (closePopoverOnSelect) {
          option.addEventListener('mouseenter', () => {
            this.highlightIndex = idx;
            this.syncHighlight();
          });
        }
        actionButtons.push(option);
        fragment.appendChild(option);
      }
    }

    if (query && looksLikePath(query) && this.opts.onOpenDirectPath) {
      const direct = document.createElement('button');
      direct.type = 'button';
      direct.id = closePopoverOnSelect ? 'doc-open-direct' : 'drawer-open-direct';
      direct.className = 'doc-option doc-option-direct';
      direct.setAttribute('role', 'option');
      direct.textContent = `${this.opts.translate('open_file')}: ${query}`;
      direct.addEventListener('click', () => {
        if (closePopoverOnSelect) this.close();
        this.opts.onOpenDirectPath?.(query);
      });
      actionButtons.push(direct);
      fragment.appendChild(direct);
    }

    if (!actionButtons.length) {
      const empty = document.createElement('div');
      empty.className = 'doc-empty';
      empty.textContent = this.opts.translate(query ? 'workspace_search_no_results' : 'no_file_opened');
      fragment.appendChild(empty);
    }

    if (!query && (this.watchDirs.length > 0 || this.workspaces.length > 0)) {
      const footer = document.createElement('div');
      footer.className = 'doc-watch-section';
      const appendDirRows = (titleText: string, dirs: string[], onRemove?: (dir: string) => void) => {
        if (!dirs.length || !onRemove) return;
        const title = document.createElement('div');
        title.className = 'doc-group-label';
        title.textContent = titleText;
        footer.appendChild(title);
        for (const dir of dirs) {
          const row = document.createElement('div');
          row.className = 'doc-watch-row';
          const label = document.createElement('span');
          label.className = 'doc-watch-path';
          label.textContent = dir;
          label.title = dir;
          const remove = document.createElement('button');
          remove.type = 'button';
          remove.className = 'doc-watch-remove';
          remove.textContent = '×';
          remove.ariaLabel = this.opts.translate('remove_from_list');
          remove.title = this.opts.translate('remove_from_list');
          remove.addEventListener('click', () => onRemove(dir));
          row.append(label, remove);
          footer.appendChild(row);
        }
      };
      appendDirRows(this.opts.translate('workspace_title'), this.workspaces, this.opts.onRemoveWorkspace);
      appendDirRows(this.opts.translate('local_file_access_pick'), this.watchDirs, this.opts.onRemoveWatchDir);
      if (footer.childNodes.length) fragment.appendChild(footer);
    }

    return { fragment, count: actionButtons.length };
  }

  private renderPopoverList() {
    const { fragment, count } = this.buildListFragment(this.opts.filter.value.trim(), true);
    this.opts.list.replaceChildren(fragment);
    if (this.highlightIndex >= count) this.highlightIndex = 0;
    this.syncHighlight();
  }

  private renderDrawerList() {
    if (!this.opts.drawerList) return;
    const query = this.opts.drawerFilter?.value.trim() || '';
    const { fragment } = this.buildListFragment(query, false);
    this.opts.drawerList.replaceChildren(fragment);
  }

  private optionElements() {
    return Array.from(this.opts.list.querySelectorAll<HTMLButtonElement>('[role="option"]'));
  }

  private syncHighlight() {
    const items = this.optionElements();
    items.forEach((el, index) => {
      const active = index === this.highlightIndex;
      el.classList.toggle('is-active', active);
      if (active) el.scrollIntoView({ block: 'nearest' });
    });
  }

  private onFilterKeydown(event: KeyboardEvent) {
    const items = this.optionElements();
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (items.length) {
        this.highlightIndex = (this.highlightIndex + 1) % items.length;
        this.syncHighlight();
      }
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (items.length) {
        this.highlightIndex = (this.highlightIndex - 1 + items.length) % items.length;
        this.syncHighlight();
      }
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const target = items[this.highlightIndex];
      if (target) target.click();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      this.close();
      this.restoreFocus();
    }
  }
}

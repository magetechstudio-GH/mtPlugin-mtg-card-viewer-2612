// Minimal DOM for the VM panels. Keep text nodes in the same traversal as elements.
export function domNode(tag) {
  let text = '';
  const attach = (parent, child) => {
    child.isConnected = true;
    child.replaceWith = next => {
      const index = parent.children.indexOf(child);
      if (index < 0) return;
      child.isConnected = false;
      parent.children.splice(index, 1, attach(parent, next));
    };
    child.remove = () => {
      child.isConnected = false;
      parent.children = parent.children.filter(n => n !== child);
    };
    return child;
  };
  return {
    tag, children: [], dataset: {}, isConnected: true, remove() {}, replaceWith() {},
    get textContent() { return text !== '' ? text : this.children.map(n => n.textContent).join(''); },
    set textContent(value) { text = String(value); },
    append(...items) { for (const item of items) this.children.push(attach(this, item)); },
    replaceChildren(...items) {
      for (const child of this.children) child.isConnected = false;
      text = '';
      this.children = [];
      this.append(...items);
    },
    querySelector(selector) {
      const [tag, cls] = selector.split('.');
      for (const child of this.children) {
        if ((!tag || child.tag === tag) && (!cls || child.className?.split(' ').includes(cls))) return child;
        const found = child.querySelector(selector);
        if (found) return found;
      }
    },
  };
}

export const textNode = value => Object.assign(domNode('text'), { nodeValue: value, textContent: value });

// Panels use delegated events. Tests supply the originating target explicitly.
export function eventTarget(target = {}) {
  const handlers = new Map();
  return Object.assign(target, {
    addEventListener(type, fn, capture = false) { handlers.set(type, { fn, capture }); },
    removeEventListener(type, fn) { if (handlers.get(type)?.fn === fn) handlers.delete(type); },
    emit(type, event = {}) { handlers.get(type)?.fn({ target: this, ...event }); },
    captures(type) { return handlers.get(type)?.capture; },
  });
}

export function interactiveNode(tag) {
  const node = eventTarget(domNode(tag));
  const append = node.append;
  return Object.assign(node, {
    append(...items) {
      for (const item of items) {
        if (item.parentNode) item.remove();
        append.call(this, item);
        item.parentNode = this;
      }
    },
    attrs: {}, style: {},
    setAttribute(key, value) { this.attrs[key] = value; },
    removeAttribute(key) { delete this.attrs[key]; delete this[key]; },
    closest(selector) {
      if (selector === '.kw-term' && this.className === 'kw-term') return this;
      if (selector === 'dialog[open]') return this.dialog;
    },
    contains(child) { return this === child || this.children.some(c => c === child || c.contains?.(child)); },
    getBoundingClientRect() { return this.rect || { left: 40, top: 100, bottom: 116, width: 60, height: 16 }; },
  });
}

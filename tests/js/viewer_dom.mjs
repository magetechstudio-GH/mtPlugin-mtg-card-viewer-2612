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

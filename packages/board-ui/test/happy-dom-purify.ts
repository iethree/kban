// DOMPurify under happy-dom, for tests of sanitised HTML (the board's Markdown, the desktop's code).
/**
 * Two places where happy-dom differs from browsers in ways that stop DOMPurify working, so
 * without these it would pass HTML through unsanitized and these tests would prove nothing.
 *
 * 1. happy-dom defines `nodeName` and `nodeType` on its element and text classes, leaving the
 *    getters on Node.prototype to answer "" and 0. Browsers answer from Node.prototype, and
 *    DOMPurify reads them from there (so a page can't spoof them). Make the base getters defer
 *    to the subclass ones.
 * 2. happy-dom's NodeIterator is a TreeWalker, which loses its place when the node it's on is
 *    removed, so DOMPurify stops at the first element it removes. A browser's moves back to the
 *    node before the removed one. Swap in an iterator that does the same.
 */
export function fixHappyDom() {
  document.createNodeIterator = function (root: Node, whatToShow = 0xffffffff) {
    const shown = (n: Node) => (whatToShow & (1 << (n.nodeType - 1))) !== 0;
    let current: Node | null = null;
    let parent: Node | null = null;
    let before: Node | null = null;
    /** The next node in document order after `n` and everything inside it. */
    const after = (n: Node): Node | null => {
      for (let p: Node | null = n; p && p !== root; p = p.parentNode) if (p.nextSibling) return p.nextSibling;
      return null;
    };
    const following = (n: Node): Node | null => n.firstChild ?? after(n);
    const step = (): Node | null => {
      if (!current) return root;
      if (root.contains(current)) return following(current);
      // Removed since it was returned: carry on from whatever now sits where it was.
      if (before) return after(before);
      return parent ? (parent.firstChild ?? after(parent)) : null;
    };
    return {
      nextNode() {
        for (let n = step(); n; n = following(n)) {
          if (!shown(n)) continue;
          current = n;
          parent = n.parentNode;
          before = n.previousSibling;
          return n;
        }
        return null;
      },
    } as NodeIterator;
  };

  for (const prop of ["nodeName", "nodeType"] as const) {
    const base = Object.getOwnPropertyDescriptor(Node.prototype, prop)!.get!;
    Object.defineProperty(Node.prototype, prop, {
      configurable: true,
      get(this: Node) {
        for (let p = Object.getPrototypeOf(this); p && p !== Node.prototype; p = Object.getPrototypeOf(p)) {
          const get = Object.getOwnPropertyDescriptor(p, prop)?.get;
          if (get) return get.call(this);
        }
        return base.call(this);
      },
    });
  }
}

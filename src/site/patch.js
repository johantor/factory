/** Set by the page itself, so a new drawing says nothing about them. */
const LIVE = ['open', 'aria-busy'];

/**
 * Makes `node` look like `next` and keeps every element that is in both. So a refresh leaves the
 * focus, an open `details`, a text selection and the scroll position alone. `data-key` tells
 * siblings of one kind apart.
 */
export function patch(node, next) {
  if (node.nodeType !== Node.ELEMENT_NODE) {
    if (node.data !== next.data) node.data = next.data;
    return;
  }
  for (const { name } of [...node.attributes]) {
    if (!next.hasAttribute(name) && !LIVE.includes(name)) node.removeAttribute(name);
  }
  for (const { name, value } of next.attributes) {
    if (node.getAttribute(name) !== value && !LIVE.includes(name)) node.setAttribute(name, value);
  }
  patchChildren(node, [...next.childNodes]);
}

export function patchChildren(node, wanted) {
  const old = [...node.childNodes];
  const children = wanted.map((next) => {
    const index = old.findIndex((child) => child.nodeName === next.nodeName && child.dataset?.key === next.dataset?.key);
    if (index === -1) return next;
    const [kept] = old.splice(index, 1);
    patch(kept, next);
    return kept;
  });
  for (const child of old) child.remove();
  children.forEach((child, index) => {
    if (node.childNodes[index] !== child) node.insertBefore(child, node.childNodes[index] ?? null);
  });
}

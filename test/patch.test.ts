import assert from 'node:assert/strict';
import { test } from 'node:test';

/** As much of the DOM as `patch.js` uses. */
class FakeNode {
  parent?: FakeNode;
  childNodes: FakeNode[] = [];
  nodeName: string;
  nodeType: number;
  data?: string;
  private readonly values = new Map<string, string>();

  constructor(nodeName: string, nodeType: number, data?: string) {
    this.nodeName = nodeName;
    this.nodeType = nodeType;
    this.data = data;
  }
  get attributes() { return [...this.values].map(([name, value]) => ({ name, value })); }
  get dataset() { return { key: this.values.get('data-key') }; }
  hasAttribute(name: string) { return this.values.has(name); }
  getAttribute(name: string) { return this.values.get(name) ?? null; }
  setAttribute(name: string, value: string) { this.values.set(name, value); }
  removeAttribute(name: string) { this.values.delete(name); }
  remove() {
    if (this.parent) this.parent.childNodes = this.parent.childNodes.filter((node) => node !== this);
    this.parent = undefined;
  }
  insertBefore(node: FakeNode, before: FakeNode | null) {
    node.remove();
    this.childNodes.splice(before ? this.childNodes.indexOf(before) : this.childNodes.length, 0, node);
    node.parent = this;
  }
}

function el(name: string, attributes: Record<string, string>, ...children: (FakeNode | string)[]): FakeNode {
  const node = new FakeNode(name, 1);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  for (const child of children) node.insertBefore(typeof child === 'string' ? new FakeNode('#text', 3, child) : child, null);
  return node;
}

Object.assign(globalThis, { Node: { ELEMENT_NODE: 1 } });
const { patchChildren } = await import('../src/site/patch.js') as unknown as { patchChildren: (node: FakeNode, wanted: FakeNode[]) => void };

const card = (key: string, text: string, more: Record<string, string> = {}) => el('LI', { 'data-key': key, ...more }, text);
const keys = (list: FakeNode) => list.childNodes.map((node) => node.dataset.key);

test('keeps an element that is still there, whatever comes, goes or moves around it', () => {
  const list = el('OL', {}, card('a', 'A'), card('b', 'B'), card('c', 'C'));
  const [, b, c] = list.childNodes;
  patchChildren(list, [card('c', 'C'), card('new', 'N'), card('b', 'B2')]);
  assert.deepEqual(keys(list), ['c', 'new', 'b']);
  assert.equal(list.childNodes[0], c);
  assert.equal(list.childNodes[2], b);
  assert.equal(b!.childNodes[0]!.data, 'B2');
});

test('takes over attributes, but not those that the page itself sets', () => {
  const list = el('DIV', {}, el('DETAILS', { 'data-key': 'Steps', open: '', class: 'old', title: 'x' }, el('SUMMARY', {}, 'Steps (5)')));
  const [details] = list.childNodes;
  patchChildren(list, [el('DETAILS', { 'data-key': 'Steps', class: 'new' }, el('SUMMARY', {}, 'Steps (6)'))]);
  assert.equal(list.childNodes[0], details);
  assert.deepEqual(details!.attributes, [{ name: 'data-key', value: 'Steps' }, { name: 'open', value: '' }, { name: 'class', value: 'new' }]);
  assert.equal(details!.childNodes[0]!.childNodes[0]!.data, 'Steps (6)');
});

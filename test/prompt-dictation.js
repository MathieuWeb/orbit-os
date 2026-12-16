const assert = require('assert');
const vm = require('vm');
const fs = require('fs');
const path = require('path');
let receive, selectedLocale, stops = 0;
const notices = [];
const api = {
  onDictation: (callback) => { receive = callback; },
  startDictation: async (locale) => { selectedLocale = locale; },
  stopDictation: async () => { stops++; },
};
const context = vm.createContext({ api, document: { addEventListener() {} }, toast: (message) => notices.push(message) });
vm.runInContext(fs.readFileSync(path.join(__dirname, '../renderer/prompt.js'), 'utf8'), context);
function makeTab() {
  const nodes = {
    textarea: { value: 'Avant après', selectionStart: 6, selectionEnd: 6, readOnly: false },
    '.prompt-mic': { setAttribute() {} },
    '.prompt-language': { value: 'fr-FR', disabled: false },
    '.prompt-status': {},
  };
  return { pty: 1, composer: { querySelector: (selector) => nodes[selector] }, nodes };
}
(async () => {
  const first = makeTab(), second = makeTab();
  await context.toggleDictation(first);
  assert.strictEqual(selectedLocale, 'fr-FR');
  assert.strictEqual(first.nodes.textarea.readOnly, true);
  receive({ type: 'text', text: 'bon' });
  receive({ type: 'text', text: 'bonjour' });
  assert.strictEqual(first.nodes.textarea.value, 'Avant bonjour après');
  await context.toggleDictation(second);
  assert.strictEqual(second.nodes.textarea.readOnly, false);
  assert.ok(notices.pop().includes('autre onglet'));
  await context.toggleDictation(first);
  assert.strictEqual(stops, 1);
  assert.strictEqual(first.nodes.textarea.readOnly, true); // final results may still arrive
  receive({ type: 'text', text: 'bonjour !' });
  receive({ type: 'end' });
  assert.strictEqual(first.nodes.textarea.value, 'Avant bonjour ! après');
  assert.strictEqual(first.nodes.textarea.readOnly, false);
  api.startDictation = async () => { throw new Error('Permission refusée'); };
  await context.toggleDictation(second);
  assert.strictEqual(second.nodes.textarea.readOnly, false);
  assert.strictEqual(notices.pop(), 'Permission refusée');
  api.startDictation = async () => {};
  await context.toggleDictation(first);
  context.cancelTabDictation(first);
  receive({ type: 'text', text: 'late result' });
  assert.strictEqual(first.nodes.textarea.value, 'Avant bonjour ! après');
  console.log('Dictation lifecycle checks passed.');
})().catch((error) => { console.error(error); process.exitCode = 1; });

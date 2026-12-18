import test from 'node:test';
import assert from 'node:assert/strict';
import { contentOf, imageReaders, NotSent, refBytes, refusedFile, scaled, takesImages, urlBytes } from './images.ts';
import { bodyOf } from './request.ts';
import { newConversation } from './store.ts';

const PNG = 'data:image/png;base64,iVBORw0KGgo=';

test('an image is scaled to its longest side, its shape kept', () => {
  assert.deepEqual(scaled(800, 600), { w: 800, h: 600 });
  assert.deepEqual(scaled(3136, 1568), { w: 1568, h: 784 });
  assert.deepEqual(scaled(1000, 4000, 1000), { w: 250, h: 1000 });
});

test('only the image types voice takes are attached', () => {
  for (const t of ['image/png', 'image/jpeg', 'image/webp', 'image/gif']) assert.equal(refusedFile(t), '');
  assert.match(refusedFile('image/svg+xml'), /not an image voice takes/);
  assert.match(refusedFile(''), /this file/);
});

test("a user's words alone stay a string; with images they are parts, words first", () => {
  assert.equal(contentOf('hi', undefined, new Map()), 'hi');
  const refs = [{ id: 'img_1', name: 'a.png', media: 'image/png' }];
  assert.deepEqual(contentOf('what is this?', refs, new Map([['img_1', PNG]])), [
    { type: 'input_text', text: 'what is this?' },
    { type: 'input_image', image_url: PNG },
  ]);
  assert.deepEqual(contentOf('', refs, new Map([['img_1', PNG]])), [{ type: 'input_image', image_url: PNG }]);
});

test('an image this browser no longer holds is never left out', () => {
  const refs = [{ id: 'img_gone', name: 'gone.png', media: 'image/png' }];
  assert.throws(() => contentOf('look', refs, new Map()), (e) => e instanceof NotSent && /gone\.png is no longer in this browser/.test(e.message));
});

test("the request carries a user's images as input_image parts, an answer's words as text", () => {
  const c = newConversation('work', 'seer', 1);
  c.messages = [
    { id: 'm1', role: 'user', text: 'look', images: [{ id: 'img_1', name: 'a.png', media: 'image/png' }], at: 1 },
    { id: 'm2', role: 'assistant', text: 'a square', at: 2 },
    { id: 'm3', role: 'user', text: 'and now?', at: 3 },
  ];
  const body = bodyOf(c, false, new Map([['img_1', PNG]]));
  assert.deepEqual(body.input, [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'look' }, { type: 'input_image', image_url: PNG }] },
    { type: 'message', role: 'assistant', content: 'a square' },
    { type: 'message', role: 'user', content: 'and now?' },
  ]);
  assert.equal(urlBytes([PNG, PNG]), PNG.length * 2);
});

test("a chat's images are counted from their refs, before any is sent", () => {
  assert.equal(refBytes([{ id: 'a', name: 'a', media: 'image/png', bytes: 100 }, { id: 'b', name: 'b', media: 'image/png' }]), 100);
  assert.equal(refBytes([]), 0);
});

test('a chat names the models that take images, aliases first, when its own does not', () => {
  const catalog = [{ id: 'coder-model' }, { id: 'eyes', images: true }];
  const project = { resolved_aliases: [{ name: 'vision', model: 'eyes' }, { name: 'coder', model: 'coder-model' }] };
  const m = (id, images) => ({ id, voice: images ? { capabilities: { images: true } } : {} });
  const choices = [m('coder'), m('coder-model'), m('eyes'), m('vision'), m('hosted-eyes', true)];
  assert.equal(takesImages(m('coder'), project, catalog), false);
  assert.equal(takesImages(m('vision'), project, catalog), true, "an alias by the catalog's word for what it names");
  assert.equal(takesImages(m('hosted-eyes', true), project, catalog), true, 'its own list says so');
  assert.deepEqual(imageReaders(choices, project, catalog), ['vision', 'hosted-eyes'], 'a model its alias names is named once, by the alias');
  assert.deepEqual(imageReaders([m('coder')], project, catalog), []);
  const shadowed = [...catalog, { id: 'vision', images: true }];
  assert.deepEqual(imageReaders(choices, project, shadowed), ['eyes', 'hosted-eyes', 'vision'], 'a catalog model of an alias\'s name is itself, and hides nothing');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { tick } from '../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, Event: window.Event })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
// jsdom may not implement the modal methods of <dialog>: the smallest stand-ins that keep their contract
const proto = window.HTMLDialogElement.prototype;
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) {
  proto.close = function close(value) {
    if (value !== undefined) this.returnValue = value;
    this.removeAttribute('open');
    this.dispatchEvent(new window.Event('close'));
  };
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { once, menuButton, choiceDialog, confirmDialog, closeOpenDialogs, returnFocus, openModal, fieldsChanged, markClean, isDirty, dirtyDialogOpen, requestClose, guardDialog, dialogCancelButton } = await import(
  '../../../src/activelabel/web/static/js/shell/dialogs.js'
);

setMessages({ 'common.cancel': 'Cancel', 'common.close': 'Close', 'common.working': 'Working…', 'discard.title': 'Discard your changes?', 'discard.confirm': 'Discard', 'discard.keep': 'Keep editing' }, 'en');

test('once keeps the button disabled while the action runs, then asks stillBusy', async () => {
  const button = document.createElement('button');
  let release;
  const running = new Promise((resolve) => { release = resolve; });
  let calls = 0;
  const handler = once(async () => { calls += 1; await running; }, () => true);
  const first = handler({ currentTarget: button });
  assert.equal(button.disabled, true);
  await handler({ currentTarget: button });  // a second click while it runs does nothing
  release();
  await first;
  assert.equal(calls, 1);
  assert.equal(button.disabled, true);  // stillBusy() said so
});

test('menuButton opens its items, marks disabled ones and closes on Escape', () => {
  let picked = 0;
  const wrap = menuButton('edit', 'More', () => [
    { label: 'Rename', onclick: () => { picked += 1; } },
    { label: 'Delete', disabled: true, reason: 'In use' },
  ]);
  document.body.appendChild(wrap);
  const trigger = wrap.querySelector('button');
  trigger.click();
  assert.equal(trigger.getAttribute('aria-expanded'), 'true');
  const items = wrap.querySelectorAll('[role="menuitem"]');
  assert.equal(items.length, 2);
  assert.equal(items[1].getAttribute('aria-disabled'), 'true');
  assert.match(items[1].textContent, /In use/);
  items[0].dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  assert.equal(wrap.querySelector('[role="menu"]'), null);
  trigger.click();
  wrap.querySelector('[role="menuitem"]').click();
  assert.equal(picked, 1);
  wrap.remove();
});

test('choiceDialog resolves with the chosen value and null when cancelled', async () => {
  const pending = choiceDialog({ title: 'Pick', text: 'Which?', choices: [{ label: 'A', value: 'a' }, { label: 'B', value: 'b', danger: true }] });
  const dlg = document.querySelector('dialog[aria-label="Pick"]');
  assert.equal(document.activeElement.textContent, 'Cancel');  // Enter never picks an answer
  [...dlg.querySelectorAll('.choices button')][1].click();
  assert.equal(await pending, 'b');
  assert.equal(document.querySelector('dialog[aria-label="Pick"]'), null);
  const cancelled = choiceDialog({ title: 'Pick', text: 'Which?', choices: [{ label: 'A', value: 'a' }] });
  closeOpenDialogs();
  assert.equal(await cancelled, null);
});

test('confirmDialog names the typed field and its complaint when asked to (#2367)', async () => {
  const pending = confirmDialog({ title: 'Delete many', text: 'Sure?', confirmLabel: 'Delete', requireText: '3', typing: { label: 'Number of projects', mismatch: 'Not the number.' } });
  const dlg = document.querySelector('dialog[aria-label="Delete many"]');
  const input = dlg.querySelector('input');
  assert.equal(input.getAttribute('aria-label'), 'Number of projects');
  input.value = '2';
  input.dispatchEvent(new window.Event('input'));
  assert.equal(dlg.querySelector('p.hint').textContent, 'Not the number.');
  dlg.close('cancel');
  assert.equal(await pending, false);
});

test('confirmDialog says a warning in a paragraph of its own under the explanation, and nothing without one (#2489)', async () => {
  const pending = confirmDialog({ title: 'Accept all', text: 'Accept 5 labels?', warning: 'Low test result.', confirmLabel: 'Accept', danger: false });
  const dlg = document.querySelector('dialog[aria-label="Accept all"]');
  const paragraphs = [...dlg.querySelectorAll('p')];
  assert.deepEqual(paragraphs.map((p) => [p.textContent, p.className]), [['Accept 5 labels?', ''], ['Low test result.', 'model-warning']]);
  assert.equal(document.activeElement.textContent, 'Cancel', 'a warned question: Enter does not accept');
  dlg.close('cancel');
  assert.equal(await pending, false);
  const plain = confirmDialog({ title: 'Accept some', text: 'Accept 2 labels?', confirmLabel: 'Accept', danger: false });
  const other = document.querySelector('dialog[aria-label="Accept some"]');
  assert.equal(other.querySelector('.model-warning'), null);
  other.close('cancel');
  assert.equal(await plain, false);
});

test('confirmDialog with an option keeps option.checked up to date; a required one holds the confirming button off until ticked', async () => {
  const option = { label: 'Also the extra', checked: false };
  const plain = confirmDialog({ title: 'Opt', text: 'Sure?', confirmLabel: 'Go', option });
  let dlg = document.querySelector('dialog[aria-label="Opt"]');
  assert.equal(dlg.querySelector('label.confirm-option').textContent, 'Also the extra');
  const box = dlg.querySelector('input[type="checkbox"]');
  assert.equal(box.checked, false);
  assert.equal(dlg.querySelector('button[type="submit"]').disabled, false, 'an optional box does not hold the button');
  box.click();
  assert.equal(option.checked, true);
  dlg.close('ok');
  assert.equal(await plain, true);
  assert.equal(option.checked, true, 'the caller reads the choice after the question');
  const required = { label: 'Also the extra', required: true };
  const pending = confirmDialog({ title: 'Req', text: 'Sure?', confirmLabel: 'Go', option: required });
  dlg = document.querySelector('dialog[aria-label="Req"]');
  const ok = dlg.querySelector('button[type="submit"]');
  assert.equal(ok.disabled, true);
  dlg.querySelector('input[type="checkbox"]').click();
  assert.equal(ok.disabled, false);
  dlg.querySelector('input[type="checkbox"]').click();
  assert.equal(ok.disabled, true);
  dlg.close('cancel');
  assert.equal(await pending, false);
});

test('confirmDialog with requireText enables its button only for the exact text', async () => {
  const pending = confirmDialog({ title: 'Delete', text: 'Sure?', confirmLabel: 'Delete', requireText: 'cats' });
  const dlg = document.querySelector('dialog[aria-label="Delete"]');
  const input = dlg.querySelector('input');
  const ok = dlg.querySelector('button[type="submit"]');
  assert.equal(ok.disabled, true);
  input.value = 'cat';
  input.dispatchEvent(new window.Event('input'));
  assert.equal(ok.disabled, true);
  assert.equal(input.getAttribute('aria-invalid'), 'true');
  const why = dlg.querySelector('p.hint');
  assert.equal(why.hidden, false, 'the dialog says why the button is off');
  input.value = '';
  input.dispatchEvent(new window.Event('input'));
  assert.equal(why.hidden, true, 'nothing typed yet: no complaint');
  input.value = 'cats';
  input.dispatchEvent(new window.Event('input'));
  assert.equal(ok.disabled, false);
  [...dlg.querySelectorAll('button')].find((b) => b.textContent === 'Cancel').click();
  assert.equal(await pending, false);
});

test('closing a dialog gives the focus back to its button, or to what opened it when that button is hidden', () => {
  const header = document.createElement('button');
  const empty = document.createElement('button');
  document.body.append(header, empty);
  header.hidden = true;   // the header button is hidden while the list is empty
  returnFocus(header, empty);
  assert.equal(document.activeElement, empty);
  header.hidden = false;
  returnFocus(header, empty);
  assert.equal(document.activeElement, header);
  header.remove();
  empty.remove();
  returnFocus(header, empty);   // both gone: nothing to do, no error
  const redrawn = document.createElement('button');   // the empty state drawn again while the dialog was open
  document.body.append(redrawn);
  returnFocus(header, empty, redrawn);
  assert.equal(document.activeElement, redrawn);
  redrawn.remove();
});

test('a confirmation whose action is itself a cancel names its other button differently (#603)', async () => {
  const pending = confirmDialog({ title: 'Cancel this job?', text: 'It stops now.', confirmLabel: 'Cancel the job', cancelLabel: 'Keep it' });
  const dlg = document.querySelector('dialog[open]');
  const labels = [...dlg.querySelectorAll('button')].map((b) => b.textContent).filter((x) => x !== 'Close' && x !== '');
  assert.deepEqual(labels.sort(), ['Cancel the job', 'Keep it']);
  [...dlg.querySelectorAll('button')].find((b) => b.textContent === 'Keep it').click();
  assert.equal(await pending, false);
});

test('a destructive question starts on Cancel so Enter never confirms it; a plain one starts on its confirming button (#2093)', async () => {
  const focused = async (options) => {
    const pending = confirmDialog({ title: 'Q?', text: 'Sure?', confirmLabel: 'Do it', ...options });
    const text = document.activeElement.textContent;
    document.querySelector('dialog[open]').close('cancel');
    await pending;
    return text;
  };
  const choice = choiceDialog({ title: 'Which?', text: 'Pick', choices: [{ value: 'x', label: 'Delete all', danger: true }] });
  const onChoice = document.activeElement.textContent;   // no answer of a choice is the one Enter gives
  document.querySelector('dialog[open]').close();
  await choice;
  assert.equal(onChoice, 'Cancel');
  assert.equal(await focused({}), 'Cancel');
  assert.equal(await focused({ danger: false }), 'Do it');
});

/* a form dialog in the page, opened as a modal; returns it and its field */
function formDialog(options) {
  const input = document.createElement('input');
  input.value = 'Birds';
  const dlg = document.createElement('dialog');
  const h2 = document.createElement('h2');
  h2.textContent = 'Edit';
  dlg.append(h2, input);
  document.body.append(dlg);
  openModal(dlg, options);
  return { dlg, input };
}
const question = () => document.querySelector('dialog[aria-label="Discard your changes?"]');
const escape = (dlg) => dlg.dispatchEvent(new window.Event('cancel', { cancelable: true }));

test('a form dialog without changes closes at once with Esc, the X or Back (#852)', async () => {
  for (const close of [escape, (d) => d.querySelector('[data-act="close"]').click(), () => closeOpenDialogs()]) {
    const { dlg } = formDialog({ dirty: true });
    if (close(dlg) === true) dlg.close();  // Esc not prevented: the browser closes it
    await tick();
    assert.equal(dlg.open, false);
    assert.equal(question(), null);
    dlg.remove();
  }
});

test('Esc on a changed form asks; "Keep editing" keeps the text and gives the field the focus back (#852)', async () => {
  const { dlg, input } = formDialog({ dirty: true });
  input.value = 'Birds and fish';
  input.focus();
  assert.equal(isDirty(dlg), true);
  assert.equal(dirtyDialogOpen(), true);
  assert.equal(escape(dlg), false, 'Esc does not close it');
  const ask = question();
  assert.ok(ask);
  assert.equal(document.activeElement.textContent, 'Keep editing', 'the safe answer has the focus');
  document.activeElement.click();
  await tick();
  assert.equal(dlg.open, true);
  assert.equal(input.value, 'Birds and fish');
  assert.equal(document.activeElement, input);
  dlg.close();
  dlg.remove();
});

test('the X of a changed form asks, and "Discard" closes it (#852)', async () => {
  const { dlg, input } = formDialog({ dirty: true });
  input.value = 'Fish';
  dlg.querySelector('[data-act="close"]').click();
  question().close('ok');   // the Discard button of the method="dialog" form (jsdom does not submit it)
  await tick();
  assert.equal(dlg.open, false);
  dlg.remove();
});

test('Back (closeOpenDialogs) with a changed form asks and says when it stayed open (#852)', async () => {
  const { dlg, input } = formDialog({ dirty: true });
  input.value = 'Fish';
  const pending = closeOpenDialogs();
  await tick();
  [...question().querySelectorAll('button')].find((b) => b.textContent === 'Keep editing').click();
  assert.equal(await pending, false, 'the page stays on its step');
  assert.equal(dlg.open, true);
  const again = closeOpenDialogs();
  await tick();
  question().close('ok');
  assert.equal(await again, true);
  assert.equal(dlg.open, false);
  dlg.remove();
});

test('fieldsChanged also compares editors that are not fields, and markClean takes the values again (#852)', async () => {
  let classes = ['cat'];
  const dlg = document.createElement('dialog');
  dlg.append(document.createElement('input'));
  document.body.append(dlg);
  openModal(dlg, { dirty: fieldsChanged(dlg, () => classes) });
  assert.equal(isDirty(dlg), false);
  classes = ['cat', 'dog'];
  assert.equal(isDirty(dlg), true);
  markClean(dlg);
  assert.equal(isDirty(dlg), false);
  assert.equal(await requestClose(dlg), true);
  assert.equal(dirtyDialogOpen(), false);
  dlg.remove();
});

test('a dialog opened without dirty never asks (#852)', async () => {
  const { dlg, input } = formDialog();
  input.value = 'changed';
  assert.equal(isDirty(dlg), false);
  assert.equal(escape(dlg), true);
  dlg.close();
  dlg.remove();
});

test('guardDialog guards a dialog that opens itself, once, with its own test (#852)', async () => {
  let typed = false;
  const dlg = document.createElement('dialog');
  dlg.append(document.createElement('input'));
  document.body.append(dlg);
  dlg.showModal();
  guardDialog(dlg, () => typed);
  guardDialog(dlg, () => true);   // a second call keeps the first test
  assert.equal(isDirty(dlg), false);
  assert.equal(escape(dlg), true, 'nothing typed: Esc closes as before');
  typed = true;
  assert.equal(escape(dlg), false);
  question().close('ok');
  await tick();
  assert.equal(dlg.open, false);
  dlg.remove();
});

test('an Esc the browser does not let the page hold closes without a question about a gone dialog (#852)', () => {
  const dlg = document.createElement('dialog');
  dlg.append(document.createElement('input'));
  document.body.append(dlg);
  dlg.showModal();
  guardDialog(dlg, () => true);
  dlg.dispatchEvent(new window.Event('cancel', { cancelable: false }));
  assert.equal(question(), null);
  dlg.close();
  dlg.remove();
});

test('a menu item whose address is not http(s) is disabled, not a link (#903)', () => {
  const wrap = menuButton('more', 'More', () => [
    { label: 'Open in CVAT', href: 'javascript:alert(1)' },
    { label: 'Open', href: 'https://cvat.example.org/tasks/1' },
  ]);
  document.body.appendChild(wrap);
  wrap.querySelector('button').click();
  const items = wrap.querySelectorAll('[role="menuitem"]');
  assert.equal(items[0].tagName, 'SPAN');
  assert.equal(items[0].getAttribute('aria-disabled'), 'true');
  assert.equal(items[1].tagName, 'A');
  assert.equal(items[1].getAttribute('href'), 'https://cvat.example.org/tasks/1');
  wrap.remove();
});

test('#1056: a menu that does not fit below its button opens upwards when there is room above', () => {
  const real = window.HTMLElement.prototype.getBoundingClientRect;
  const rect = (top, bottom) => ({ top, bottom, left: 100, right: 300, width: 200, height: bottom - top });
  const place = (buttonTop) => {
    window.HTMLElement.prototype.getBoundingClientRect = function box() {
      if (this.classList.contains('menu')) return rect(buttonTop + 20, buttonTop + 120);   // 100 px tall, below the button
      return rect(buttonTop, buttonTop + 20);
    };
  };
  const openAt = (buttonTop) => {
    place(buttonTop);
    const wrap = menuButton('more', 'More', () => [{ label: 'Open', onclick: () => {} }]);
    document.body.appendChild(wrap);
    wrap.querySelector('button').click();
    const up = wrap.querySelector('.menu').classList.contains('menu-up');
    wrap.remove();
    return up;
  };
  try {
    assert.equal(openAt(700), true);    // innerHeight is 768 in jsdom: the menu would end at 820
    assert.equal(openAt(100), false);   // fits
    assert.equal(openAt(60), false);    // does not fit above either (keeps the default)
  } finally {
    window.HTMLElement.prototype.getBoundingClientRect = real;
  }
});

const submit = (dlg) => dlg.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));

test('the same confirmation is never open twice: asking again while it is open resolves false (double submit of a delete)', async () => {
  const ask = () => confirmDialog({ title: 'Delete twice', text: 'Sure?', confirmLabel: 'Delete' });
  const first = ask();
  assert.equal(await ask(), false);
  assert.equal(await ask(), false);
  assert.equal(document.querySelectorAll('dialog[aria-label="Delete twice"]').length, 1);
  [...document.querySelectorAll('dialog[aria-label="Delete twice"] button')].find((b) => b.textContent === 'Cancel').click();
  assert.equal(await first, false);
  const again = ask();   // once closed, it can be asked again
  assert.equal(document.querySelectorAll('dialog[aria-label="Delete twice"]').length, 1);
  document.querySelector('dialog[aria-label="Delete twice"]').close('cancel');
  await again;
});

test('confirmDialog with work keeps its buttons off and says Working until the request is done, and runs it once', async () => {
  let release;
  let calls = 0;
  const pending = confirmDialog({ title: 'Delete work', text: 'Sure?', confirmLabel: 'Delete', work: () => { calls += 1; return new Promise((r) => { release = r; }); } });
  const dlg = document.querySelector('dialog[aria-label="Delete work"]');
  const ok = dlg.querySelector('button[type="submit"]');
  submit(dlg);
  submit(dlg);   // a second Enter or click while it runs
  assert.equal(calls, 1);
  assert.equal(ok.disabled, true);
  assert.equal(ok.textContent, 'Working…');
  assert.equal([...dlg.querySelectorAll('button')].find((b) => b.textContent === 'Cancel').disabled, true);
  assert.equal(escape(dlg), false);   // Esc is refused while it runs
  assert.equal(dlg.open, true);
  release();
  assert.equal(await pending, true);
  assert.equal(document.querySelector('dialog[aria-label="Delete work"]'), null);
});

test('confirmDialog with work rejects with the error of the request and closes', async () => {
  const pending = confirmDialog({ title: 'Delete fail', text: 'Sure?', confirmLabel: 'Delete', work: async () => { throw new Error('gone'); } });
  submit(document.querySelector('dialog[aria-label="Delete fail"]'));
  await assert.rejects(pending, /gone/);
  assert.equal(document.querySelector('dialog[aria-label="Delete fail"]'), null);
});

test('menuButton is an accessible menu: aria on the button and the items, ArrowDown opens it, arrows and Home/End move, Escape gives the focus back (#2093)', () => {
  const wrap = menuButton('edit', 'More', () => [{ label: 'One' }, { label: 'Two' }, { label: 'Three' }]);
  document.body.appendChild(wrap);
  const trigger = wrap.querySelector('button');
  assert.equal(trigger.getAttribute('aria-haspopup'), 'menu');
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  trigger.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
  assert.equal(trigger.getAttribute('aria-expanded'), 'true', 'ArrowDown on the button opens the menu');
  const items = [...wrap.querySelectorAll('[role="menuitem"]')];
  assert.equal(wrap.querySelector('[role="menu"]') !== null, true);
  const press = (key) => document.activeElement.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true }));
  items[0].focus();
  press('ArrowDown');
  assert.equal(document.activeElement, items[1]);
  press('End');
  assert.equal(document.activeElement, items[2]);
  press('ArrowDown');
  assert.equal(document.activeElement, items[0], 'it wraps around');
  press('ArrowUp');
  assert.equal(document.activeElement, items[2]);
  press('Home');
  assert.equal(document.activeElement, items[0]);
  press('Escape');
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  assert.equal(document.activeElement, trigger, 'Escape returns the focus to the button');
  wrap.remove();
});

test('the Cancel button closes a clean dialog and asks first when the form has changes (#2350)', async () => {
  const dlg = document.createElement('dialog');
  const input = document.createElement('input');
  const cancel = dialogCancelButton();
  dlg.append(input, cancel);
  document.body.append(dlg);
  openModal(dlg, { dirty: true });
  assert.equal(cancel.textContent, 'Cancel');
  cancel.click();
  assert.equal(dlg.open, false, 'nothing typed: it closes at once');
  openModal(dlg, { dirty: true });
  input.value = 'typed';
  cancel.click();
  await tick();
  const question = document.querySelector('dialog[open]:not(:first-child), dialog[open] ~ dialog[open]') || [...document.querySelectorAll('dialog[open]')].find((d) => d !== dlg);
  assert.match(question.textContent, /Discard your changes\?/);
  [...question.querySelectorAll('button')].find((b) => b.textContent === 'Keep editing').click();
  await tick();
  assert.equal(dlg.open, true, 'Keep editing leaves it open');
  dlg.remove();
});

test('closeOpenDialogs leaves open the dialogs the selector names (the detail the address opens, #2304)', async () => {
  const { dlg: kept } = formDialog({ dirty: false });
  kept.classList.add('tr-run-detail');
  const { dlg: other } = formDialog({ dirty: false });
  assert.equal(await closeOpenDialogs('dialog.tr-run-detail'), true);
  assert.equal(kept.open, true);
  assert.equal(other.open, false);
  kept.remove();
  other.remove();
});

test('Esc closes a dialog the browser sends no cancel for, and not one that did get the cancel event (#2381)', async () => {
  const esc = (dlg) => dlg.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  const quiet = document.createElement('dialog');
  document.body.append(quiet);
  openModal(quiet);
  esc(quiet);
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(quiet.hasAttribute('open'), false, 'WebKit: the key came and no cancel, so the page closes it');
  const normal = document.createElement('dialog');
  document.body.append(normal);
  openModal(normal);
  normal.addEventListener('cancel', (e) => e.preventDefault());   // a dialog that holds its Esc (a request is running)
  esc(normal);
  normal.dispatchEvent(new window.Event('cancel', { cancelable: true }));
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(normal.hasAttribute('open'), true, 'a cancel that came and was held stays held');
  quiet.remove(); normal.remove();
});

test('confirmDialog answers when its dialog closes even before the close event, which a page in the background gets only at its next frame', async () => {
  const pending = confirmDialog({ title: 'Download?', text: 'It takes 156 MB.', confirmLabel: 'Download', danger: false });
  const dlg = document.querySelector('dialog[aria-label="Download?"]');
  dlg.returnValue = 'ok';
  dlg.removeAttribute('open');   // closed by its form, the close event still waiting
  assert.equal(await pending, true);
  assert.equal(dlg.isConnected, false);
  const again = confirmDialog({ title: 'Download?', text: 'It takes 156 MB.', confirmLabel: 'Download', danger: false });
  assert.equal(document.querySelectorAll('dialog[aria-label="Download?"]').length, 1);   // the same question can be asked again
  document.querySelector('dialog[aria-label="Download?"]').close('cancel');
  assert.equal(await again, false);
});

test('openModal starts the focus on the first field, not on the X (#2614)', () => {
  const { dlg, input } = formDialog({});
  assert.equal(document.activeElement, input);
  dlg.remove();
});

test('openModal leaves the focus alone in a dialog without a field or one that moved it itself (#2614)', () => {
  const dlg = document.createElement('dialog');
  const h2 = document.createElement('h2');
  const own = document.createElement('button');
  dlg.append(h2, document.createElement('input'), own);
  document.body.append(dlg);
  own.focus();
  openModal(dlg);
  assert.equal(document.activeElement, own);
  dlg.remove();
});

test('menuButton: a text button draws its icon before the text only when asked, as the buttons beside it (#2636)', () => {
  const plain = menuButton('download', 'Export m1', () => [], '', { text: 'Export ▾' }).querySelector('button');
  assert.equal(plain.querySelector('svg'), null);
  assert.equal(plain.textContent, 'Export ▾');
  const withIcon = menuButton('download', 'Export m1', () => [], '', { text: 'Export ▾', icon: true }).querySelector('button');
  assert.ok(withIcon.firstElementChild.matches('.icon-download'), 'the icon comes first');
  assert.equal(withIcon.textContent, 'Export ▾');
});

function infoDialog(...parts) {
  const dlg = document.createElement('dialog');
  const body = document.createElement('div');
  body.className = 'dialog-body';
  body.append(...parts);
  dlg.append(body);
  document.body.append(dlg);
  return dlg;
}

test('a dialog that only shows something gets a Close button in its foot, next to the X (#3966)', () => {
  const h2 = document.createElement('h2');
  h2.textContent = 'Shortcuts';
  const dlg = infoDialog(h2);
  openModal(dlg);
  const leave = dlg.querySelector('.form-actions button[data-leave="close"]');
  assert.equal(leave.textContent, 'Close');
  assert.ok(dlg.querySelector('.dlg-head [data-act="close"]'));
  leave.click();
  assert.equal(dlg.open, false);
  dlg.remove();
});

test('a dialog that asks for a choice and has no way out gets Cancel, first in its foot (#3966)', () => {
  const pick = document.createElement('button');
  pick.className = 'btn primary';
  pick.textContent = 'Keep';
  const foot = document.createElement('div');
  foot.className = 'form-actions';
  foot.append(pick);
  const dlg = infoDialog(foot);
  openModal(dlg);
  const buttons = [...dlg.querySelectorAll('.form-actions button')];
  assert.deepEqual(buttons.map((b) => b.textContent), ['Cancel', 'Keep']);
  dlg.remove();
});

test('a dialog that already has Close or Cancel gets no second one (#3966)', () => {
  for (const word of ['Close', 'Cancel']) {
    const own = document.createElement('button');
    own.textContent = word;
    const foot = document.createElement('div');
    foot.className = 'form-actions';
    foot.append(own);
    const dlg = infoDialog(foot);
    openModal(dlg);
    assert.equal(dlg.querySelectorAll('.form-actions button').length, 1);
    dlg.remove();
  }
});

test('a notice that only offers a way on leaves with the word it is given, not Cancel (#3966)', async () => {
  const answer = choiceDialog({ title: 'Wait', text: 'Busy', choices: [{ value: 'go', label: 'Open Activity', primary: true }], leaveLabel: 'Close' });
  const dlg = document.querySelector('dialog[aria-label="Wait"]');
  const labels = [...dlg.querySelectorAll('.form-actions button')].map((b) => b.textContent);
  assert.deepEqual(labels, ['Close']);
  dlg.querySelector('.form-actions button').click();
  assert.equal(await answer, null);
});

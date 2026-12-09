// The FiftyOne App plugin that opens the image window in Annotate mode (plain script, run in a sandbox).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

const SCRIPT = readFileSync(
  new URL(
    "../../../../src/activelabel/fiftyone_bridge/plugin/activelabel_annotate/dist/index.umd.js",
    import.meta.url,
  ),
  "utf8",
);

class Operator {}
class OperatorConfig {
  constructor(options) {
    Object.assign(this, options);
  }
}

function app(info, controller) {
  const calls = { registered: [], executed: [], annotate: 0, warnings: [], reloaded: 0, opened: [], assigned: [] };
  const window = {
    URL,
    open: (url, target) => { calls.opened.push([url, target]); return calls.blocked ? null : {}; },
    location: { reload: () => (calls.reloaded += 1), assign: (url) => calls.assigned.push(url) },
    console: { warn: (...args) => calls.warnings.push(args) },
    __foo__: {
      Operator,
      OperatorConfig,
      registerOperator: (cls, plugin) => calls.registered.push({ cls, plugin }),
      executeOperator: (uri) => calls.executed.push(uri),
    },
    __fos__: {
      dataset: "dataset-atom",
      useModalModeController:
        controller ?? (() => ({ activateAnnotateMode: () => (calls.annotate += 1) })),
    },
    recoil: { useRecoilValue: (atom) => (atom === "dataset-atom" ? { info } : null) },
  };
  vm.runInNewContext(SCRIPT, { window });
  return calls;
}

const named = (calls, name) => calls.registered.find((r) => new r.cls().config.name === name).cls;

async function run(calls) {
  const operator = new (named(calls, "open_in_annotate"))();
  await operator.execute({ hooks: operator.useHooks() });
}

test("registers an unlisted operator that runs when a dataset opens, and runs it once at load", () => {
  const calls = app({ activelabel_editable: true });
  assert.equal(calls.registered.length, 3);
  assert.ok(calls.registered.every((r) => r.plugin === "@activelabel/annotate"));
  const config = new (named(calls, "open_in_annotate"))().config;
  assert.equal(config.name, "open_in_annotate");
  assert.equal(config.unlisted, true);
  assert.equal(config.onDatasetOpen, true);
  assert.deepEqual(calls.executed, ["@activelabel/annotate/open_in_annotate"]);
});

test("an editable dataset opens its images in Annotate mode", async () => {
  const calls = app({ activelabel_editable: true });
  await run(calls);
  assert.equal(calls.annotate, 1);
});

test("a dataset the App cannot edit (keypoints) or not made by ActiveLabel stays in Explore mode", async () => {
  for (const info of [{ activelabel_editable: false }, {}, null]) {
    const calls = app(info);
    await run(calls);
    assert.equal(calls.annotate, 0);
  }
});

test("another version of the App, without the modules it needs, is left alone with a warning", () => {
  const warnings = [];
  const window = { __foo__: undefined, __fos__: {}, recoil: {}, console: { warn: (m) => warnings.push(m) } };
  assert.doesNotThrow(() => vm.runInNewContext(SCRIPT, { window }));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /click the Annotate tab/);
});

test("an App whose mode controller changed (no activateAnnotateMode) warns and stays usable", async () => {
  const calls = app({ activelabel_editable: true }, () => ({}));
  await assert.doesNotReject(run(calls));
  assert.equal(calls.annotate, 0);
  assert.equal(calls.warnings.length, 1);
});

test("an App whose mode switch fails warns instead of breaking", async () => {
  const failing = () => ({
    activateAnnotateMode: () => {
      throw new Error("changed");
    },
  });
  const calls = app({ activelabel_editable: true }, failing);
  await assert.doesNotReject(run(calls));
  assert.equal(calls.warnings.length, 1);
});

/** A page of the App with the image window open: the label list or the edit form, and the select tool. */
function page({ list = false, select = true } = {}) {
  const listeners = { keydown: [], click: [] };
  const clicks = [];
  const timers = [];
  const state = { list };
  const document = {
    addEventListener: (type, fn, capture) => {
      assert.equal(capture, true);
      listeners[type].push(fn);
    },
    querySelector: (selector) => {
      if (selector.includes('sidebar-group-Labels-field-count')) return state.list ? {} : null;
      if (selector.includes('select-action')) return select ? { click: () => clicks.push('select') } : null;
      return null;
    },
  };
  const window = {
    document,
    console: { warn: () => {} },
    setTimeout: (fn) => timers.push(fn),
    __foo__: undefined,
    __fos__: {},
    recoil: {},
  };
  vm.runInNewContext(SCRIPT, { window });
  const fire = (type, event) => listeners[type].forEach((fn) => fn(event));
  const settle = () => timers.splice(0).forEach((fn) => fn());
  return { state, clicks, fire, settle };
}

test("after Delete on an open label the select tool is picked again", () => {
  const app = page({ list: false });
  app.fire("keydown", { key: "Delete", target: { tagName: "CANVAS" } });
  app.state.list = true; // the label is gone: the list shows again
  app.settle();
  assert.ok(app.clicks.length >= 1);
});

test("after Delete label in the menu the select tool is picked again", () => {
  const app = page({ list: false });
  const item = { closest: (sel) => (sel.includes("label-menu-delete") ? {} : null) };
  app.fire("click", { target: item });
  app.state.list = true;
  app.settle();
  assert.ok(app.clicks.length >= 1);
});

test("Backspace while drawing a polygon (the form stays open) keeps the drawing tool", () => {
  const app = page({ list: false });
  app.fire("keydown", { key: "Backspace", target: { tagName: "CANVAS" } });
  app.settle(); // the form is still shown: a point was removed, not a label
  assert.deepEqual(app.clicks, []);
});

test("Delete with no label open, or typed in a text field, changes nothing", () => {
  const listShown = page({ list: true });
  listShown.fire("keydown", { key: "Delete", target: { tagName: "CANVAS" } });
  listShown.settle();
  assert.deepEqual(listShown.clicks, []);
  const typing = page({ list: false });
  typing.fire("keydown", { key: "Backspace", target: { tagName: "INPUT" } });
  typing.state.list = true;
  typing.settle();
  assert.deepEqual(typing.clicks, []);
});

test("other keys and clicks are ignored", () => {
  const app = page({ list: false });
  app.fire("keydown", { key: "a", target: { tagName: "CANVAS" } });
  app.fire("click", { target: { closest: () => null } });
  app.state.list = true;
  app.settle();
  assert.deepEqual(app.clicks, []);
});

test("reload_page reloads the page, so the App reads images changed by the Python operators", async () => {
  const calls = app({});
  const reload = calls.registered.find((r) => new r.cls().config.name === "reload_page");
  assert.ok(reload && new reload.cls().config.unlisted);
  await new reload.cls().execute({});
  assert.equal(calls.reloaded, 1);
});

test("open_url opens a local ActiveLabel page in a new tab (#807)", async () => {
  const calls = app({});
  const open = new (named(calls, "open_url"))();
  assert.equal(open.config.unlisted, true);
  const url = "http://127.0.0.1:8167/projects/2?image=a&edit=points#images";
  await open.execute({ params: { url } });
  assert.deepEqual(calls.opened, [[url, "_blank"]]);
  assert.deepEqual(calls.assigned, []);
});

test("open_url goes there in the same tab when the browser blocks the new one", async () => {
  const calls = app({});
  calls.blocked = true;
  await new (named(calls, "open_url"))().execute({ params: { url: "http://localhost:8167/projects/2" } });
  assert.deepEqual(calls.assigned, ["http://localhost:8167/projects/2"]);
});

test("open_url refuses an address that is not an http one on this machine", async () => {
  const calls = app({});
  const open = new (named(calls, "open_url"))();
  for (const url of ["https://example.com/", "http://example.com:8167/", "javascript:alert(1)", "file:///c:/x", "", undefined]) {
    await open.execute({ params: { url } });
  }
  assert.deepEqual(calls.opened, []);
  assert.deepEqual(calls.assigned, []);
  assert.equal(calls.warnings.length, 6);
});

test("open_url reloads the App once when the person comes back to its tab, to show the saved points", async () => {
  const listeners = [];
  const document = {
    visibilityState: "hidden",
    addEventListener: (type, fn) => listeners.push([type, fn]),
    removeEventListener: (type, fn) => listeners.splice(listeners.findIndex((l) => l[1] === fn), 1),
  };
  const calls = { registered: [], opened: [], reloaded: 0 };
  const window = {
    URL, document, console: { warn: () => {} },
    open: (url) => { calls.opened.push(url); return {}; },
    location: { reload: () => (calls.reloaded += 1) },
    __foo__: { Operator, OperatorConfig, registerOperator: (cls) => calls.registered.push({ cls }), executeOperator: () => {} },
    __fos__: { dataset: "d", useModalModeController: () => ({}) },
    recoil: { useRecoilValue: () => null },
  };
  vm.runInNewContext(SCRIPT, { window });
  const open = calls.registered.map((r) => new r.cls()).find((op) => op.config.name === "open_url");
  await open.execute({ params: { url: "http://127.0.0.1:8167/projects/2" } });
  const back = listeners.find(([type]) => type === "visibilitychange")[1];
  back();                                   // still hidden: nothing
  assert.equal(calls.reloaded, 0);
  document.visibilityState = "visible";
  back();
  assert.equal(calls.reloaded, 1);
  assert.equal(listeners.filter(([type]) => type === "visibilitychange").length, 0);   // once
});

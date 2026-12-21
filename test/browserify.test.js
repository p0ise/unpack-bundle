const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path").posix;
const { unpackBundles } = require("..");

function bundle(name, modules) {
  const entries = modules.map(([id, body, deps = {}]) => {
    const edges = Object.entries(deps).map(([request, target]) =>
      JSON.stringify(request) + ":" + (target === undefined ? "void 0" : JSON.stringify(target))
    );
    return `${JSON.stringify(id)}:[function(require,module,exports){${body}},{${edges}}]`;
  });
  return { path: name, source: `(function(){})({${entries}}, {}, []);` };
}

function file(modules, fragment) {
  const matches = modules.filter((m) => m.source.includes(fragment));
  assert.equal(matches.length, 1, `expected one module matching ${fragment}`);
  return matches[0].path;
}

test("extension hints keep each caller's relative prefix in both traversal orders", () => {
  const a = ["a", 'module.exports = require("./sub/util");', { "./sub/util": "u" }];
  const b = ["b", 'module.exports = require("./util.js");', { "./util.js": "u" }];
  for (const callers of [[a, b], [b, a]]) {
    const mods = unpackBundles([bundle("app", [...callers, ["u", "module.exports = 42;"]])]);
    const target = file(mods, "42");
    assert.equal(path.relative(path.dirname(file(mods, "./sub/util")), target), "sub/util.js");
    assert.equal(path.relative(path.dirname(file(mods, "./util.js")), target), "util.js");
  }
});

test("a cross-bundle path can refine a module first seen at the root", () => {
  const leaf = bundle("lib", [["util", "module.exports = 42;"]]);
  const caller = bundle("app", [["entry", 'require("../lib/util");', { "../lib/util": undefined }]]);
  for (const inputs of [[leaf, caller], [caller, leaf]]) {
    const mods = unpackBundles(inputs);
    assert.equal(path.relative(path.dirname(file(mods, "require")), file(mods, "42")), "../lib/util");
  }
});

test("scoped packages and directory indexes resolve to their own targets", () => {
  const app = bundle("app", [
    ["entry", 'require("@org/util"); require("./foo/index"); require("./bar/index");',
      { "@org/util": undefined, "./foo/index": undefined, "./bar/index": undefined }],
  ]);
  const lib = bundle("lib", [
    ["util", "module.exports = 11;"],
    ["@org/util", "module.exports = 22;"],
    ["index", "module.exports = 33;"],
    ["foo/index", "module.exports = 44;"],
    ["bar/index", "module.exports = 55;"],
  ]);
  for (const inputs of [[lib, app], [app, lib]]) {
    const mods = unpackBundles(inputs);
    assert.equal(file(mods, "11"), "util");
    assert.equal(file(mods, "22"), "@org/util");
    assert.equal(file(mods, "33"), "index");
    const root = path.dirname(file(mods, "require"));
    assert.equal(file(mods, "44"), path.join(root, "foo/index"));
    assert.equal(file(mods, "55"), path.join(root, "bar/index"));
  }
});

test("identical bodies under distinct IDs survive, repeated definitions deduplicate", () => {
  const mods = [["a", "module.exports = {};"], ["b", "module.exports = {};"]];
  const result = unpackBundles([bundle("one", mods), bundle("two", mods)]);
  assert.deepEqual(result.map((m) => m.path).sort(), ["a", "b"]);
});

test("bundle-local numeric IDs can refer to different implementations", () => {
  const one = bundle("one", [[1, 'require("./a");', { "./a": 2 }], [2, "module.exports = 11;"]]);
  const two = bundle("two", [[1, 'require("./b");', { "./b": 2 }], [2, "module.exports = 22;"]]);
  const mods = unpackBundles([one, two]);
  assert.equal(mods.length, 4);
  for (const [request, value] of [["a", "11"], ["b", "22"]]) {
    const caller = file(mods, "./" + request);
    assert.equal(file(mods, value), path.join(path.dirname(caller), request));
  }
});

test("identical callers keep the implementation selected by their own bundle", () => {
  const caller = [1, 'require("./util");', { "./util": 2 }];
  const one = bundle("one", [caller, [2, "module.exports = 11;"]]);
  const two = bundle("two", [caller, [2, "module.exports = 22;"]]);
  const mods = unpackBundles([one, two]);
  assert.equal(mods.length, 4);
  const paths = mods.filter((m) => m.source.includes("require")).map((m) =>
    path.join(path.dirname(m.path), "util")
  );
  assert.deepEqual(paths.sort(), [file(mods, "11"), file(mods, "22")].sort());
});

test("nested bundles still unpack when their module IDs overlap", () => {
  const inner = bundle("inner", [[1, "module.exports = 17;"]]);
  const outer = bundle("outer", [[1, inner.source]]);
  const mods = unpackBundles([outer]);
  assert.equal(mods.length, 1);
  assert.equal(mods[0].source, "module.exports = 17;");
});

test("empty external stubs do not contribute relative path constraints", () => {
  const input = bundle("app", [
    ["entry", 'require("./external");', { "./external": "stub" }],
    ["stub", ""],
  ]);
  const other = bundle("other", [["stub", "module.exports = 42;"]]);
  const mods = unpackBundles([input, other]);
  assert.equal(file(mods, "require"), "entry");
  assert.equal(file(mods, "42"), "stub");
});

test("one common dependency cannot merge two conflicting local module trees", () => {
  const make = (name, value) => bundle(name, [
    [1, 'require("./common"); require("./util");', { "./common": 2, "./util": 3 }],
    [2, "module.exports = 42;"],
    [3, `module.exports = ${value};`],
  ]);
  const first = make("one", 11);
  const second = make("two", 22);
  for (const inputs of [[first, second], [second, first]]) {
    const mods = unpackBundles(inputs);
    const roots = mods.filter((m) => m.source.includes("require")).map((m) => path.dirname(m.path));
    assert.equal(new Set(roots).size, 2);
    assert.deepEqual(roots.map((dir) => path.join(dir, "util")).sort(),
      [file(mods, "11"), file(mods, "22")].sort());
    for (const dir of roots) assert.ok(mods.some((m) => m.path === path.join(dir, "common")));
  }
});

test("two local packages with the same import name cannot overwrite each other", () => {
  const make = (name, value) => bundle(name, [
    [1, 'require("@org/util");', { "@org/util": 2 }],
    [2, `module.exports = ${value};`],
  ]);
  const mods = unpackBundles([make("one", 11), make("two", 22)]);
  assert.notEqual(file(mods, "11"), file(mods, "22"));
});

test("dependency property order cannot distinguish repeated definitions", () => {
  const make = (name, deps) => bundle(name, [
    ["entry", 'require("./a"); require("./b");', deps],
    ["a", "module.exports = 1;"],
    ["b", "module.exports = 2;"],
  ]);
  const mods = unpackBundles([
    make("one", { "./a": "a", "./b": "b" }),
    make("two", { "./b": "b", "./a": "a" }),
  ]);
  assert.equal(mods.length, 3);
});

test("two callers infer the same qualified index path in either input order", () => {
  const one = bundle("one", [["a", 'require("./foo/index");', { "./foo/index": undefined }]]);
  const two = bundle("two", [["z", 'require("../foo/index.js");', { "../foo/index.js": undefined }]]);
  const lib = bundle("lib", [["foo/index.js", "module.exports = 33;"], ["index", "module.exports = 11;"]]);
  const forward = unpackBundles([one, two, lib]);
  const reverse = unpackBundles([lib, two, one]);
  for (const mods of [forward, reverse]) {
    assert.equal(file(mods, "11"), "index");
    assert.match(file(mods, "33"), /\/foo\/index\.js$/);
  }
  assert.deepEqual(forward.map((m) => m.path).sort(), reverse.map((m) => m.path).sort());
});

test("overlapping subsets deduplicate independently of input order", () => {
  const a = bundle("one", [[1, "module.exports = 11;"]]);
  const b = bundle("two", [[1, "module.exports = 22;"], [2, "module.exports = 33;"]]);
  const c = bundle("three", [[2, "module.exports = 33;"]]);
  for (const inputs of [[a, b, c], [b, a, c], [c, a, b]]) {
    assert.equal(unpackBundles(inputs).length, 3);
  }
});

test("generated suffixes cannot claim an existing CLI filename", () => {
  const make = (name, value) => bundle(name, [
    [1, 'require("@org/util");', { "@org/util": 2 }],
    [2, `module.exports = ${value};`],
  ]);
  const real = bundle("real", [["@org/util#2.js", "module.exports = 33;"]]);
  const mods = unpackBundles([real, make("one", 11), make("two", 22)]);
  assert.equal(file(mods, "33"), "@org/util#2.js");
  assert.equal(file(mods, "22"), "@org/util#3");
});

test("different raw requests retain their own IDs even when they normalize alike", () => {
  const make = (name, deps) => bundle(name, [
    [1, 'require("./foo/"); require("./foo/index");', deps],
    [2, "module.exports = 11;"],
    [3, "module.exports = 22;"],
  ]);
  const a = make("one", { "./foo/": 2, "./foo/index": 3 });
  const b = make("two", { "./foo/index": 3, "./foo/": 2 });
  const mods = unpackBundles([a, b]);
  assert.equal(mods.length, 3);
  for (const value of ["11", "22"]) assert.match(file(mods, value), /\/foo\/index/);
});

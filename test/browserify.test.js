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
  assert.equal(file(unpackBundles([input]), "require"), "entry");
});

const test = require("node:test");
const assert = require("node:assert/strict");
const { FileTree } = require("../unpack/pathResolver");

test("merging two branches retains the longer chain of parents", () => {
  const tree = new FileTree();
  tree.parseRequirePath("a", "x", "./x");
  tree.parseRequirePath("b", "y", "../y");
  tree.parseRequirePath("b", "a", "./a");

  const a = tree.nodes.get("a");
  const b = tree.nodes.get("b");
  const y = tree.nodes.get("y");
  assert.equal(a.parent, b.parent);
  assert.equal(b.parent.parent, y.parent);
  assert.equal(y.parent.children.get(b.parent.id), b.parent);
});

test("same-named subdirectories merge recursively, including later siblings", () => {
  const tree = new FileTree();
  tree.parseRequirePath("a", "x", "./lib/sub/x");
  tree.parseRequirePath("b", "y", "./lib/sub/y");
  tree.parseRequirePath("a", "b", "./b");
  tree.parseRequirePath("a", "z", "./lib/sub/z");

  const sub = tree.nodes.get("x").parent;
  assert.equal(tree.nodes.get("y").parent, sub);
  assert.equal(tree.nodes.get("z").parent, sub);
  assert.equal(sub.parent.parent, tree.nodes.get("a").parent);
});

test("contradictory relative paths cannot attach a directory to itself", () => {
  const tree = new FileTree();
  tree.parseRequirePath("a", "b", "./b");
  const before = tree.getNodeAbsolutePath("a");
  tree.parseRequirePath("b", "a", "../a");
  assert.equal(tree.nodes.get("a").parent.parent, null);
  assert.equal(tree.getNodeAbsolutePath("a"), before);
});

test("generated directories avoid module IDs and compress hyphenated placeholders", () => {
  const tree = new FileTree();
  tree.addFile("parent-a-b", "existing");
  tree.parseRequirePath("a-b", "x", "../other/x");
  assert.equal(tree.getNodeAbsolutePath("parent-a-b"), "existing");
  assert.equal(tree.getNodeAbsolutePath("a-b"), "parent2-a-b/parent-a-b/a-b");
});

test("a module registered after a directory with the same name survives a merge", () => {
  const tree = new FileTree();
  tree.parseRequirePath("bb", "x", "./x");
  tree.addFile("parent-bb", "parent-bb", true);
  tree.parseRequirePath("a", "y", "./y");
  tree.parseRequirePath("a", "bb", "./bb");
  assert.equal(tree.getNodeAbsolutePath("parent-bb"), "parent-bb");
  assert.equal(tree.nodes.get("a").parent, tree.nodes.get("bb").parent);
});

test("a module ID that looks like a placeholder is preserved verbatim", () => {
  const tree = new FileTree();
  tree.addFile("parent-parent-a-b", "parent-parent-a-b", true);
  assert.equal(tree.getNodeAbsolutePath("parent-parent-a-b"), "parent-parent-a-b");
});

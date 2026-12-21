const path = require("path");
const { isDeepStrictEqual } = require("node:util");
const parser = require("@babel/parser");
const t = require("@babel/types");
const { restoreParams } = require("./utils");
const { FileTree, normalizeFileName } = require("./pathResolver");

function isBrowserifyBundle(body) {
  const nonEmptyBody = body.filter((node) => !t.isEmptyStatement(node));
  if (nonEmptyBody.length === 0 || nonEmptyBody.length > 2) return false;

  const expression = nonEmptyBody[nonEmptyBody.length - 1];
  if (!t.isExpressionStatement(expression)) return false;

  let funcExpr = expression.expression;
  if (t.isUnaryExpression(funcExpr)) {
    funcExpr = funcExpr.argument;
  } else if (t.isAssignmentExpression(funcExpr)) {
    funcExpr = funcExpr.right;
  }

  if (!t.isCallExpression(funcExpr)) return false;

  let args = funcExpr.arguments;
  if (args.length === 1) {
    const extracted = extractStandalone(args);
    if (extracted) {
      args = extracted;
    }
  }

  if (args.length !== 3) return false;

  return (
    t.isObjectExpression(args[0]) &&
    t.isObjectExpression(args[1]) &&
    t.isArrayExpression(args[2])
  );
}

function unpackBrowserify(code, bundles, name) {
  const ast = parser.parse(code, {});
  let body = ast.program.body;
  body = body.filter(function (node) {
    return !t.isEmptyStatement(node);
  });

  let expression;
  if (body.length <= 2) {
    expression = body[body.length - 1];
  } else {
    return;
  }
  if (!t.isExpressionStatement(expression)) return;

  let func;
  if (t.isUnaryExpression(expression.expression)) {
    func = expression.expression.argument;
  } else if (t.isAssignmentExpression(expression.expression)) {
    func = expression.expression.right;
  } else {
    func = expression.expression;
  }
  if (!t.isCallExpression(func)) return;

  let args = func.arguments;
  if (args.length === 1) args = extractStandalone(args) || args;
  if (args.length !== 3) return;

  if (!t.isObjectExpression(args[0])) return;
  if (!t.isObjectExpression(args[1])) return;
  if (!t.isArrayExpression(args[2])) return;

  const files = args[0].properties;
  if (!files || files.length === 0) return [];
  const modules = new Map();
  const stubs = new Set();
  for (const file of files) {
    try {
      const id = String(t.isLiteral(file.key) ? file.key.value : file.key.name);
      const elements = file.value.elements;
      if (!elements || elements.length < 2) {
        console.warn(`Invalid module format for id: ${id}`);
        continue;
      }

      const [factory, dependencies] = elements;
      const source = restoreParams(code.slice(factory.start, factory.end));
      const deps = new Map();
      for (const { key, value } of dependencies.properties) {
        const request = String(t.isLiteral(key) ? key.value : key.name);
        const target = value.value === undefined ? undefined : String(value.value);
        deps.set(request, target);
      }
      if (!source.trim() && !deps.size) {
        stubs.add(id);
        continue;
      }
      modules.set(id, { id, path: id, source, deps, treeId: id });
    } catch (err) {
      console.warn("Failed to parse module:", err.message);
    }
  }
  bundles.push({ modules, stubs, name });
  return [...modules.values()];
}

// Dependencies without an explicit ID refer to a module in another bundle.
// Prefer a qualified index when present, even if there is also a bare "index".
function externalId(request, ids) {
  if (!request.startsWith(".")) {
    return ids.has(request) ? request : request.replace(/\.js$/, "");
  }
  const parts = request.split("/");
  const base = parts.pop();
  const dir = parts.pop();
  if (dir && dir !== "." && dir !== ".." && /^index(?:\.js)?$/.test(base)) {
    const qualified = `${dir}/${base}`;
    if (ids.has(qualified)) return qualified;
    if (ids.has(`${dir}/index`)) return `${dir}/index`;
    if (ids.has(`${dir}/index.js`)) return `${dir}/index.js`;
    if (!ids.has(base) && !ids.has("index")) return qualified;
  }
  return ids.has(base) ? base : base.replace(/\.js$/, "");
}

function normalizeRequest(request) {
  let result = path.posix.normalize(request);
  if (request.startsWith("./") && !result.startsWith(".")) result = "./" + result;
  if (result.endsWith("/")) result += "index";
  return result;
}

// A more specific spelling can supply a missing suffix, never the path
// from another caller's directory.
function completeRequest(request, hints) {
  const name = request.replace(/\.js$/, "");
  const index = hints.index && path.posix.basename(name) !== "index";
  return name + (index ? "/index" : "") + (hints.js ? ".js" : "");
}

// Sharing one relative dependency can merge two entire directory trees.
// Keep conflicting local ID spaces separate, including their common siblings.
function assignTreeIds(bundles, reserved) {
  const spaces = [];
  const unique = new Map();
  for (const { modules } of bundles) {
    const records = [...modules.values()];
    // Prefer the compatible space with the most shared definitions.
    let space;
    let best = -1;
    for (const candidate of spaces) {
      let shared = 0;
      for (const mod of records) {
        const previous = candidate.get(mod.id);
        if (!previous) continue;
        if (previous.source !== mod.source || !isDeepStrictEqual(previous.deps, mod.deps)) {
          shared = -1;
          break;
        }
        shared++;
      }
      if (shared > best) {
        best = shared;
        space = candidate;
      }
    }
    if (!space) {
      space = new Map();
      spaces.push(space);
    }
    for (const mod of records) {
      if (space.has(mod.id)) {
        mod.treeId = space.get(mod.id).treeId;
        continue;
      }
      if (unique.has(mod.id)) {
        let n = 2;
        while (reserved.has(`${mod.id}#${n}`)) n++;
        mod.treeId = `${mod.id}#${n}`;
        reserved.add(mod.treeId);
      }
      space.set(mod.id, mod);
      unique.set(mod.treeId, mod);
    }
  }
  return unique;
}

function resolveBrowserifyPaths(bundles) {
  const tree = new FileTree();
  // Place larger bundles first so a subset can reuse an existing definition.
  bundles.sort((a, b) => b.modules.size - a.modules.size || a.name.localeCompare(b.name));
  const ids = new Set(bundles.flatMap(({ modules }) => [...modules.keys()]));
  const reserved = new Set(ids);
  for (const { modules, stubs } of bundles) {
    for (const mod of modules.values()) {
      for (const [request, target] of mod.deps) {
        const id = target ?? externalId(normalizeRequest(request), ids);
        if (stubs.has(id)) {
          mod.deps.delete(request);
          continue;
        }
        reserved.add(id);
        mod.deps.set(request, id);
      }
    }
  }

  const unique = assignTreeIds(bundles, reserved);
  const hints = new Map();
  const edges = [];
  for (const { modules } of bundles) {
    for (const mod of modules.values()) {
      if (unique.get(mod.treeId) !== mod) continue;
      tree.addFile(mod.treeId, mod.treeId, true);
      for (const [raw, id] of mod.deps) {
        const request = normalizeRequest(raw);
        const to = modules.get(id)?.treeId ?? id;
        const hint = hints.get(to) || { index: false, js: false };
        if (/(^|\/)index(?:\.js)?$/.test(request)) hint.index = true;
        if (request.endsWith(".js")) hint.js = true;
        hints.set(to, hint);
        edges.push({ from: mod.treeId, to, request });
      }
    }
  }

  // The first relative edge supplies the placeholder root name.
  edges.sort((a, b) => a.from.localeCompare(b.from) || a.request.localeCompare(b.request));
  for (const { from, to, request } of edges) {
    const relative = completeRequest(request, hints.get(to));
    try {
      tree.parseRequirePath(from, to, relative);
    } catch (err) {
      console.warn(`Failed to resolve path for ${from} → ${relative}: ${err.message}`);
    }
  }

  // A bare import can give distinct local implementations the same path.
  const paths = new Map();
  const filenames = new Set();
  for (const id of unique.keys()) {
    const base = tree.getNodeAbsolutePath(id);
    filenames.add(normalizeFileName(base));
    paths.set(id, base);
  }
  const occupied = new Set();
  for (const [id, base] of paths) {
    const filename = normalizeFileName(base);
    if (!occupied.has(filename)) {
      occupied.add(filename);
      continue;
    }
    let n = 2;
    while (filenames.has(normalizeFileName(`${base}#${n}`))) n++;
    const name = `${base}#${n}`;
    filenames.add(normalizeFileName(name));
    paths.set(id, name);
  }
  for (const { modules } of bundles) {
    for (const mod of modules.values()) mod.path = paths.get(mod.treeId);
  }
}

function extractStandalone(args) {
  if (!t.isFunctionExpression(args[0])) return;
  if (args[0].body.length < 2) return;
  if (args[0].body.body.length < 2) return;

  args = args[0].body.body[1].argument;
  if (!t.isCallExpression(args)) return;
  if (!t.isCallExpression(args.callee)) return;

  return args.callee.arguments;
}

module.exports = {
  isBrowserifyBundle,
  unpackBrowserify,
  resolveBrowserifyPaths,
};

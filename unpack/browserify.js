const path = require("path");
const parser = require("@babel/parser");
const t = require("@babel/types");
const { restoreParams } = require("./utils");
const { FileTree } = require("./pathResolver");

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

function unpackBrowserify(code, bundles) {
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
      const deps = dependencies.properties.map(({ key, value }) => {
        const request = String(t.isLiteral(key) ? key.value : key.name);
        const target = value.value === undefined ? undefined : String(value.value);
        return { request, target };
      });
      if (!source.trim() && !deps.length) {
        stubs.add(id);
        continue;
      }
      modules.set(id, { id, path: id, source, deps, treeId: id });
    } catch (err) {
      console.warn("Failed to parse module:", err.message);
    }
  }
  bundles.push({ modules, stubs });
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
    if (ids.has(`${dir}/index`) || (!ids.has(base) && !ids.has("index"))) {
      return `${dir}/index`;
    }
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

// Split only repeated IDs. Equal bodies can still call different implementations
// of the same local ID. Each split can in turn distinguish their callers.
function distinguishModules(groups, reserved) {
  let pending = [...groups.values()].filter((group) => group.length > 1);
  let changed = true;
  while (changed) {
    changed = false;
    const next = [];
    for (const group of pending) {
      const variants = new Map();
      for (const mod of group) {
        const dependencies = mod.edges.map(({ request, target }) => [request, target.treeId]);
        const key = JSON.stringify([mod.source, dependencies]);
        if (!variants.has(key)) variants.set(key, []);
        variants.get(key).push(mod);
      }
      let suffix = 2;
      for (const variant of variants.values()) {
        // The first variant keeps its ID. Allocate all other IDs outside
        // the set of real module names and unresolved dependency IDs.
        if (variant[0] !== group[0]) {
          let id;
          do {
            id = `${variant[0].id}#${suffix++}`;
          } while (reserved.has(id));
          reserved.add(id);
          for (const mod of variant) mod.treeId = id;
          changed = true;
        }
        if (variant.length > 1) next.push(variant);
      }
    }
    pending = next;
  }
}

function resolveBrowserifyPaths(bundles) {
  const tree = new FileTree();
  const groups = new Map();
  for (const { modules } of bundles) {
    for (const mod of modules.values()) {
      if (!groups.has(mod.id)) groups.set(mod.id, []);
      groups.get(mod.id).push(mod);
    }
  }

  const reserved = new Set(groups.keys());
  for (const { modules, stubs } of bundles) {
    for (const mod of modules.values()) {
      mod.edges = [];
      for (const dep of mod.deps) {
        const request = normalizeRequest(dep.request);
        const id = dep.target ?? externalId(request, groups);
        if (stubs.has(id) && !groups.has(id)) continue;
        reserved.add(id);
        const target = modules.get(id) ?? groups.get(id)?.[0] ?? { treeId: id };
        mod.edges.push({ request, target });
      }
    }
  }

  distinguishModules(groups, reserved);
  const unique = new Map();
  const hints = new Map();
  for (const group of groups.values()) {
    for (const mod of group) {
      if (unique.has(mod.treeId)) continue;
      unique.set(mod.treeId, mod);
      tree.addFile(mod.treeId, mod.treeId, true);
      for (const { request, target } of mod.edges) {
        const hint = hints.get(target.treeId) || { index: false, js: false };
        if (/(^|\/)index(?:\.js)?$/.test(request)) hint.index = true;
        if (request.endsWith(".js")) hint.js = true;
        hints.set(target.treeId, hint);
      }
    }
  }

  for (const mod of unique.values()) {
    for (const { request, target } of mod.edges) {
      const relative = completeRequest(request, hints.get(target.treeId));
      try {
        tree.parseRequirePath(mod.treeId, target.treeId, relative);
      } catch (err) {
        console.warn(`Failed to resolve path for ${mod.id} → ${relative}: ${err.message}`);
      }
    }
  }

  for (const group of groups.values()) {
    for (const mod of group) mod.path = tree.getNodeAbsolutePath(mod.treeId);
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

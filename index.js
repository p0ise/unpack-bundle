const { recursiveUnpack } = require("./unpack/recursive");
const { resolveBrowserifyPaths } = require("./unpack/browserify");

/**
 * 解包任意 JavaScript bundle（支持 Browserify / AMD）
 * @param {Object} initialModule { path, source }
 * @returns {Array} 标准模块列表 [{ path, source }]
 */
function unpackBundle(initialModule) {
  return unpackBundles([initialModule]);
}

/**
 * 解包多个 JavaScript bundle（支持 Browserify / AMD）
 * 多输入场景会跨输入去重，同一依赖关系可避免重复输出。
 * @param {Array<{path:string, source:string}>} initialModules
 * @returns {Array<{path:string, source:string}>}
 */
function unpackBundles(initialModules = []) {
  const seenRecursive = new Set(); // 跨初始输入共享，避免重复递归处理
  const ctx = { browserifyBundles: [] };
  const aggregated = [];

  for (const mod of initialModules) {
    if (!mod || !mod.path || !mod.source) continue;
    const sub = recursiveUnpack(mod, seenRecursive, ctx);
    aggregated.push(...sub);
  }

  // Resolve once, after all inputs and nested bundles have contributed edges.
  resolveBrowserifyPaths(ctx.browserifyBundles);

  // 再按最终 path 去重，避免同一路径被多个模块占用
  const seenPaths = new Set();
  const result = [];

  for (const m of aggregated) {
    if (!m.path || !m.source) continue;
    if (seenPaths.has(m.path)) continue;
    seenPaths.add(m.path);
    // 对外仍只暴露 { path, source }，内部 id 字段不向调用方泄露
    result.push({ path: m.path, source: m.source });
  }

  return result;
}

module.exports = { unpackBundle, unpackBundles };

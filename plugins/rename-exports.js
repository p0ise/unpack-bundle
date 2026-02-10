module.exports = function renameExportsPlugin({ types: t }) {
  return {
    visitor: {
      AssignmentExpression(path, state) {
        const { node, scope } = path;
        
        // 检查是否为 exports.xxx = variable 格式
        if (!isExportsAssignment(t, node)) {
          return;
        }

        const exportName = node.left.property.name;
        const localName = node.right.name;
        const binding = scope.getBinding(localName);

        if (!binding) {
          return;
        }

        // 确定目标重命名
        const targetName = getTargetName(exportName, localName, state.file.opts.filename);
        
        if (localName !== targetName) {
          renameInScope(path, binding, localName, targetName);
        }
      },
    },
  };
};

/**
 * 检查是否为 exports.xxx = variable 格式的赋值
 */
function isExportsAssignment(t, node) {
  return (
    t.isMemberExpression(node.left) &&
    t.isIdentifier(node.left.object, { name: "exports" }) &&
    t.isIdentifier(node.left.property) &&
    t.isIdentifier(node.right)
  );
}

/**
 * 获取目标重命名
 */
function getTargetName(exportName, localName, filename) {
  if (exportName === localName) {
    return localName;
  }
  
  if (exportName === "default") {
    return inferNameFromFilename(filename) || "DefaultExport";
  }
  
  return exportName;
}

/**
 * 在适当的作用域范围内重命名变量
 */
function renameInScope(exportsPath, binding, localName, targetName) {
  // 重命名声明本身
  if (binding.identifier && binding.identifier.name === localName) {
    binding.identifier.name = targetName;
  }

  // 重命名所有引用
  for (const ref of binding.referencePaths) {
    if (ref.node && ref.node.name === localName) {
      ref.node.name = targetName;
    }
  }

  // 重命名同一 binding 的重新赋值/更新点
  for (const violation of binding.constantViolations) {
    violation.traverse({
      Identifier(path) {
        if (path.node.name !== localName) return;
        if (path.scope.getBindingIdentifier(localName) === binding.identifier) {
          path.node.name = targetName;
        }
      },
      Scope(path) {
        if (!path.scope.bindingIdentifierEquals(localName, binding.identifier)) {
          path.skip();
        }
      },
    });
  }
}

/**
 * 从文件名推测变量名
 */
function inferNameFromFilename(filename) {
  if (!filename) return null;
  
  const base = filename.split(/[\\/]/).pop();
  const name = base.replace(/\.[^/.]+$/, "");
  
  return /^[a-zA-Z_$][\w$]*$/.test(name) ? name : null;
}

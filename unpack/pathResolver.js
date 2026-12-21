const path = require("path");

// Symbols reserve a disjoint namespace for generated directory IDs.
// A later bundle can supply a real module with any string ID.
function nodeKey(id) {
    return typeof id === "symbol" ? id : String(id);
}

// Node class represents a file or directory in the tree
class Node {
    constructor(id, name = "", isFile = false, isPlaceholder = false) {
        this.id = nodeKey(id);
        this.parent = null;
        this.children = new Map(); // Stores child nodes by their id
        this.name = String(name);
        this.isFile = isFile;
        this.isPlaceholder = isPlaceholder; // Indicates if the node is a placeholder
    }

    // Get the absolute path of the node
    getAbsolutePath() {
        const name = !this.isFile && this.isPlaceholder
            ? compressParentPathName(this.name)
            : this.name;
        if (this.parent) {
            return path.posix.join(this.parent.getAbsolutePath(), name);
        } else {
            return name;
        }
    }
}

function compressParentPathName(name) {
    const parts = name.split("-");

    let i = 0;
    while (i < parts.length - 1 && parts[i] === "parent") {
        i++;
    }

    if (i >= 2) {
        return `parent${i}-${parts.slice(i).join("-")}`;
    }

    return name; // 如果不满足格式要求，返回原字符串
}

// FileTree class manages the nodes and their relationships
class FileTree {
    constructor() {
        this.nodes = new Map(); // Stores nodes by their id
    }

    // Check if a node exists
    hasNode(id) {
        id = nodeKey(id);
        return this.nodes.has(id);
    }

    // Add a node to the tree
    addNode(id, name = "", isFile = false, isPlaceholder = false) {
        id = nodeKey(id);
        name = String(name);
        if (!id) {
            throw new Error(`Invalid id: ${id}`);
        }
        if (this.nodes.has(id)) {
            throw new Error(`Node with id ${String(id)} already exists`);
        }
        const newNode = new Node(id, name, isFile, isPlaceholder);
        this.nodes.set(id, newNode);
        return newNode;
    }

    // Add a file node
    addFile(id, name, isPlaceholder = false) {
        return this.addNode(id, name, true, isPlaceholder);
    }

    // Add a directory node
    addDirectory(id, name, isPlaceholder = false) {
        return this.addNode(id, name, false, isPlaceholder);
    }

    // Add a parent directory for a given child node
    addParentDirectory(childNode, name = "") {
        const childId = typeof childNode.id === "symbol" ? childNode.id.description : childNode.id;
        const base = `parent-${childId}`;
        const id = Symbol(base);
        const isPlaceholder = name === "";
        if (isPlaceholder) name = base;
        const parentNode = this.addDirectory(id, name, isPlaceholder);
        childNode.parent = parentNode;
        parentNode.children.set(childNode.id, childNode);
        return parentNode;
    }

    _isAncestor(ancestor, node) {
        for (let current = node; current; current = current.parent) {
            if (current === ancestor) return true;
        }
        return false;
    }

    // Keep one real directory per name under each parent. Placeholder names
    // only describe where the directory came from, not its identity.
    _attach(parent, child) {
        if (!child.isFile && !child.isPlaceholder) {
            for (const sibling of parent.children.values()) {
                if (sibling !== child && !sibling.isFile && !sibling.isPlaceholder &&
                    sibling.name === child.name) {
                    return this._mergeDirectories(sibling, child);
                }
            }
        }
        child.parent = parent;
        parent.children.set(child.id, child);
        return child;
    }

    _mergeDirectories(first, second) {
        if (this._isAncestor(first, second) || this._isAncestor(second, first)) {
            return first;
        }

        // Keep the original precedence: real name, shorter placeholder,
        // then the shallower of two named directories.
        let preferSecond;
        if (first.isPlaceholder !== second.isPlaceholder) {
            preferSecond = first.isPlaceholder;
        } else if (first.isPlaceholder) {
            preferSecond = compressParentPathName(second.name).length <
                compressParentPathName(first.name).length;
        } else {
            preferSecond = this._getDepth(second) < this._getDepth(first);
        }
        const [keep, remove] = preferSecond ? [second, first] : [first, second];
        if (!keep.isPlaceholder && !remove.isPlaceholder && keep.name !== remove.name) {
            console.error(`Conflicting parent paths: ${first.name} vs ${second.name}, merged into ${keep.name}`);
        }

        const otherParent = remove.parent;
        if (otherParent) otherParent.children.delete(remove.id);
        remove.parent = null;
        this.nodes.delete(remove.id);
        for (const child of remove.children.values()) {
            child.parent = null;
            this._attach(keep, child);
        }
        remove.children.clear();

        // A shorter branch still needs the known ancestors of the other one.
        if (otherParent && !keep.parent) return this._attach(otherParent, keep);
        if (otherParent && otherParent !== keep.parent) {
            this._mergeDirectories(keep.parent, otherParent);
        }
        return keep;
    }

    mergePaths(first, second) {
        // Conflicting relative imports can put a branch beside its own ancestor.
        if (this._isAncestor(first, second) || this._isAncestor(second, first)) return;
        if (!first.parent) {
            this._attach(second.parent || this.addParentDirectory(second), first);
        } else if (!second.parent) {
            this._attach(first.parent, second);
        } else if (first.parent !== second.parent) {
            this._mergeDirectories(first.parent, second.parent);
        }
    }

    // 计算节点到根的层级深度
    _getDepth(node) {
        let depth = 0;
        let cur = node;
        while (cur) {
            depth += 1;
            cur = cur.parent;
        }
        return depth;
    }

    // Get the absolute path of a node by its id
    getNodeAbsolutePath(id) {
        id = nodeKey(id);
        const node = this.nodes.get(id);
        if (!node) {
            throw new Error(`Node with id ${String(id)} does not exist`);
        }
        return node.getAbsolutePath();
    }

    // TODO: Consider the levels of the nodes
    // Parse the require path and update the tree structure
    parseRequirePath(currentFileId, requireFileId, requirePath) {
        currentFileId = String(currentFileId);
        requireFileId = String(requireFileId);
        requirePath = String(requirePath);
        const isRelativeRequire = requirePath.startsWith(".");
        if (!requirePath || requirePath.endsWith("/")) {
            throw new Error("Invalid require path: " + requirePath);
        }
        if (!requireFileId) {
            throw new Error("Invalid require file id:" + requireFileId);
        }
        const normalizedRequirePath = path.posix.normalize(requirePath); // 使用 posix 保证路径一致性
        const segments = normalizedRequirePath.split("/");

        // Process the require file
        const requireFileName = segments.pop();
        if (!this.nodes.has(requireFileId)) {
            this.addFile(requireFileId, requireFileName);
        }
        const requireNode = this.nodes.get(requireFileId);
        if (requireNode.isPlaceholder) {
            requireNode.name = requireFileName;
            requireNode.isPlaceholder = false;
        } else if (requireNode.name !== requireFileName) {
            // 同一个 id 被不同文件名引用，视为别名冲突：
            // 保留第一次确定下来的文件名，继续使用已有节点参与路径合并，
            // 但不再尝试用新文件名覆盖，避免整条依赖被丢弃。
            console.debug(`currentFileId: ${currentFileId}`);
            console.debug(`requireFileId: ${requireFileId}`);
            console.debug(`requirePath: ${requirePath}`);
            console.error(
                `Conflicting file names for id ${requireFileId}: ${requireNode.name} and ${requireFileName}`
            );
            // 直接继续向下执行，使用已有的 requireNode/name 参与后续路径构建
        }

        // Construct the require file's path
        let childNode = requireNode;
        while (segments.length > 0) {
            const segment = segments.pop();
            if (segment === "." || segment === "..") {
                segments.push(segment);
                break;
            } else {
                if (childNode.parent) {
                    if (childNode.parent.isPlaceholder) {
                        childNode.parent.name = segment;
                        childNode.parent.isPlaceholder = false;
                        const grandparent = childNode.parent.parent;
                        if (grandparent) this._attach(grandparent, childNode.parent);
                    } else if (childNode.parent.name !== segment) {
                        // 目录名冲突时，不再抛异常中断整条依赖。
                        // 已经存在的父节点路径视为“更可信”，当前这条依赖的
                        // 目录信息丢弃掉，仅保留已存在的路径结构。
                        console.error(
                            `Conflicting directory names for node ${String(childNode.id)}: ${childNode.parent.name} and ${segment}`
                        );
                        // 清空剩余的目录 segment，终止本次向上的目录扩展。
                        segments.length = 0;
                        break;
                    }
                } else {
                    this.addParentDirectory(childNode, segment);
                }
                childNode = childNode.parent;
            }
        }

        const branch1Node = childNode;

        // 对于非相对路径（不以 . 开头）且没有剩余 ../ 信息，保持原有行为：视为“绝对路径”，不与当前文件路径合并
        // 对于 ./foo 这类相对路径，segments 为空但仍应与当前文件处于同一目录层级，因此继续向下处理。
        if (segments.length === 0 && !isRelativeRequire) {
            return;
        }

        // Process the current file
        if (!this.nodes.has(currentFileId)) {
            this.addFile(currentFileId, currentFileId, true);
        }
        const currentNode = this.nodes.get(currentFileId);

        // Construct the current file's path
        childNode = currentNode;
        while (segments.length > 0) {
            const segment = segments.shift();
            if (segment === ".") {
                continue;
            } else if (segment === "..") {
                if (!childNode.parent) {
                    this.addParentDirectory(childNode);
                }
                childNode = childNode.parent;
            } else {
                throw new Error("Invalid require path: " + requirePath);
            }
        }

        let branch2Node = childNode;

        // Merge the two paths
        this.mergePaths(branch1Node, branch2Node);
    }
}

// Ensure file names always have .js suffix
function normalizeFileName(filePath) {
  return filePath.endsWith(".js") ? filePath : `${filePath}.js`;
}

module.exports = { Node, FileTree, normalizeFileName };

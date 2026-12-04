import path from "node:path";
import { existsSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export function getScriptName(importMetaUrl) {
    const scriptPath = fileURLToPath(importMetaUrl);
    return path.basename(scriptPath);
}

export function getNpmInvocation(args, {
    platform = process.platform,
    npmExecPath = process.env.npm_execpath,
    nodeExecPath = process.execPath,
} = {}) {
    if (platform !== "win32") return { command: "npm", args };

    // npm run provides the real JS entry point, so paths stay separate arguments.
    if (!npmExecPath || !path.win32.isAbsolute(npmExecPath)
        || path.win32.basename(npmExecPath).toLowerCase() !== "npm-cli.js") {
        throw new Error("Run Windows release staging through npm run workflow:stage-release.");
    }
    return { command: nodeExecPath, args: [npmExecPath, ...args] };
}

export function resolveProjectPath(inputPath, { allowProjectRoot = false } = {}) {
    if (typeof inputPath !== "string" || inputPath.length === 0) {
        throw new Error("A filesystem path is required.");
    }

    const projectRoot = path.resolve(process.cwd());
    const resolvedPath = path.resolve(projectRoot, inputPath);
    const relativePath = path.relative(projectRoot, resolvedPath);
    const isProjectRoot = relativePath.length === 0;
    const isInsideProject = !isProjectRoot
        && relativePath !== ".."
        && !relativePath.startsWith(`..${path.sep}`)
        && !path.isAbsolute(relativePath);

    if ((!allowProjectRoot && isProjectRoot) || (!isProjectRoot && !isInsideProject)) {
        throw new Error(`Path must remain inside the project workspace: '${inputPath}'.`);
    }

    const realProjectRoot = realpathSync.native(projectRoot);
    let existingAncestor = resolvedPath;
    while (!existsSync(existingAncestor)) {
        const parent = path.dirname(existingAncestor);
        if (parent === existingAncestor) {
            throw new Error(`Cannot resolve an existing ancestor for '${inputPath}'.`);
        }
        existingAncestor = parent;
    }

    const realAncestor = realpathSync.native(existingAncestor);
    const realRelativePath = path.relative(realProjectRoot, realAncestor);
    const ancestorIsInsideProject = realRelativePath.length === 0
        || (
            realRelativePath !== ".."
            && !realRelativePath.startsWith(`..${path.sep}`)
            && !path.isAbsolute(realRelativePath)
        );

    if (!ancestorIsInsideProject) {
        throw new Error(`Path resolves outside the project workspace: '${inputPath}'.`);
    }

    return resolvedPath;
}

export function assertPathSegment(segment, label = "path segment") {
    if (
        typeof segment !== "string"
        || segment.length === 0
        || segment === "."
        || segment === ".."
        || segment.includes("/")
        || segment.includes("\\")
    ) {
        throw new Error(`Invalid ${label}: '${segment}'.`);
    }

    return segment;
}

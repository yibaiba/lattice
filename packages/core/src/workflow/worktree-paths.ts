import type { RepoPaths } from '../util/git.js';

export function controlPlanePathsForWorktree(mainPaths: RepoPaths, wtPaths: RepoPaths): RepoPaths {
  return {
    ...wtPaths,
    latticeDir: mainPaths.latticeDir,
    specsDir: mainPaths.specsDir,
    changesDir: mainPaths.changesDir,
    streamPath: mainPaths.streamPath,
    stateDbPath: mainPaths.stateDbPath,
    localDir: mainPaths.localDir,
    localIdentityPath: mainPaths.localIdentityPath,
  };
}

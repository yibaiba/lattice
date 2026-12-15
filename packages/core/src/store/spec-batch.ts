import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { sha256 } from '../util/hash.js';
import { withFileLock } from '../util/file-lock.js';
import type { RepoPaths } from '../util/git.js';

type Entry = { id: string; hash: string };
const dirName = 'pending-specs';
function finish(db: DatabaseSync, local: string, changes: string) {
  const dir = path.join(local, dirName);
  if (!fs.existsSync(dir)) return;
  const manifest = path.join(dir, 'manifest.json');
  if (fs.existsSync(manifest)) {
    const items = JSON.parse(fs.readFileSync(manifest, 'utf8')) as Entry[];
    for (const { id, hash } of items) {
      if (!id || /[\\/\0]/.test(id)) throw new Error('Invalid Spec batch id');
      const dest = path.join(changes, id + '.md');
      const staged = path.join(dir, id + '.md');
      const current = fs.lstatSync(dest, { throwIfNoEntry: false });
      const committed = db.prepare('SELECT 1 FROM tasks WHERE id=? AND spec_hash=?').get(id, hash);
      if (!current) {
        if (committed) throw new Error('Committed spec missing: ' + dest);
        continue;
      }
      const original = fs.lstatSync(staged);
      if (
        current.ino !== original.ino ||
        current.dev !== original.dev ||
        sha256(fs.readFileSync(dest)) !== hash
      )
        throw new Error('Spec changed during recovery: ' + dest);
      if (!committed) fs.unlinkSync(dest);
    }
    fs.unlinkSync(manifest);
  }
  fs.rmSync(dir, { recursive: true });
}
export function recoverSpecs(db: DatabaseSync, dbPath: string) {
  const local = path.dirname(dbPath);
  if (path.basename(dbPath) !== 'state.db' || !fs.existsSync(path.join(local, dirName))) return;
  withFileLock(path.join(local, 'create-task.lock'), () =>
    finish(db, local, path.join(path.dirname(local), 'specs', 'changes')),
  );
}
export function specBatch(db: DatabaseSync, paths: RepoPaths) {
  const dir = path.join(paths.localDir, dirName);
  const items: Entry[] = [];
  finish(db, paths.localDir, paths.changesDir);
  return {
    stage(id: string, doc: { raw: string; hash: string }) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, id + '.md'), doc.raw, { flag: 'wx', flush: true });
      items.push({ id, hash: doc.hash });
    },
    publish() {
      if (!items.length) return;
      fs.mkdirSync(paths.changesDir, { recursive: true });
      const manifest = path.join(dir, 'manifest.json');
      fs.writeFileSync(manifest + '.tmp', JSON.stringify(items), { flag: 'wx', flush: true });
      fs.renameSync(manifest + '.tmp', manifest);
      for (const { id } of items)
        fs.linkSync(path.join(dir, id + '.md'), path.join(paths.changesDir, id + '.md'));
    },
    finish: () => finish(db, paths.localDir, paths.changesDir),
  };
}

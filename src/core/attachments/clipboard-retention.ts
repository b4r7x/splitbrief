import { randomUUID } from 'node:crypto';
import {
  lstatSync,
  readdirSync,
  rmSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  type BigIntStats,
  type Dirent,
} from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { z } from 'zod';
import { assertWritablePathConfined } from '../../lib/fs/confinement.js';
import { tryClaimDatabaseLock } from '../../lib/fs/ownership-lock.js';
import { ensureSecureDir, fsError, writeSecureFile } from '../../lib/fs/secure.js';
import { warnError } from '../../lib/warn.js';
import { isENOENT } from '../../utils/errno.js';
import { sha256Hex } from '../../utils/sha256.js';
import { HISTORY_BACKUP_PREFIX } from '../composer/input-history-file.js';
import { SPLITBRIEF_DIR } from '../paths.js';
import { clipboardHome } from './clipboard-home.js';
import {
  CLIPBOARD_CALL_DIRECTORY_NAME,
  CLIPBOARD_CALL_IMAGE_NAME,
  CLIPBOARD_DIR,
  CLIPBOARD_IMAGE_NAME,
  unreferencedClipboardImages,
} from './clipboard-references.js';
import { clipboardRetentionError } from './clipboard-retention-errors.js';

const RETENTION = join(SPLITBRIEF_DIR, 'clipboard-retention');
const ADMISSION = join(RETENTION, 'admission.sqlite');
const OWNERS = join(RETENTION, 'owners');
const PROJECTS = join(RETENTION, 'projects');
const IMAGES = join(RETENTION, 'images');
const BACKUPS = join(RETENTION, 'backups');
const OWNER_NAME = /^[a-f0-9-]{36}\.sqlite$/;
const RECORD_NAME = /^[a-f0-9]{64}\.json$/;
const IdentitySchema = z.string().regex(/^\d+:\d+:-?\d+$/);
const ImageIdentitySchema = z.string().regex(/^\d+:\d+:-?\d+:-?\d+$/);
const ProjectSchema = z.object({
  path: z.string().refine(isAbsolute),
  identity: IdentitySchema,
});

const BackupRecordSchema = z.strictObject({
  backup: z.string().startsWith(HISTORY_BACKUP_PREFIX),
  identity: ImageIdentitySchema,
  images: z.array(z.string().regex(CLIPBOARD_IMAGE_NAME)),
});

type Owner = { name: string; projects: Set<string>; release: () => void };
const owners = new Map<string, Owner>();

function identity(stat: BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

function imageIdentity(stat: BigIntStats): string {
  return `${identity(stat)}:${stat.ctimeNs}`;
}

function projectIdentity(path: string): string {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory() || realpathSync(path) !== path) {
    throw clipboardRetentionError.unidentifiedProject(path);
  }
  return identity(stat);
}

function readEntry(home: string, relativePath: string): string | undefined {
  assertWritablePathConfined(relativePath, home);
  const path = join(home, relativePath);
  try {
    if (!lstatSync(path).isFile()) throw fsError.unexpectedEntryType(path, 'regular file');
  } catch (error) {
    if (isENOENT(error)) return undefined;
    throw error;
  }
  return readFileSync(path, 'utf8');
}

function writeEntry(home: string, relativePath: string, value: string): void {
  assertWritablePathConfined(relativePath, home);
  writeSecureFile(join(home, relativePath), value);
}

async function claimAdmission(home: string): Promise<() => void> {
  while (true) {
    const release = tryClaimDatabaseLock(home, ADMISSION);
    if (release !== null) return release;
    await setTimeout(25);
  }
}

/** Registers the checkout before a command can publish or consume a clipboard path. */
export async function registerClipboardProject(project: string): Promise<void> {
  const home = realpathSync(clipboardHome());
  if (owners.get(home)?.projects.has(project)) return;
  const release = await claimAdmission(home);
  try {
    const current = { path: project, identity: projectIdentity(project) };
    const record = join(PROJECTS, sha256Hex(project) + '.json');
    const previous = readEntry(home, record);
    if (previous === undefined) writeEntry(home, record, JSON.stringify(current));
    else {
      const saved = ProjectSchema.parse(JSON.parse(previous));
      if (saved.path !== current.path || saved.identity !== current.identity) {
        // Keep both incarnations on record. The earlier one cannot be checked at this path.
        writeEntry(
          home,
          join(PROJECTS, sha256Hex(JSON.stringify(current)) + '.json'),
          JSON.stringify(current),
        );
      }
    }

    let owner = owners.get(home);
    sweepOwners(home, owner);
    if (owner === undefined) {
      const name = randomUUID() + '.sqlite';
      const releaseOwner = tryClaimDatabaseLock(home, join(OWNERS, name));
      if (releaseOwner === null) {
        throw clipboardRetentionError.accessClaimFailed();
      }
      // Retain the closure so SQLite holds the claim until the process exits.
      owner = { name, projects: new Set(), release: releaseOwner };
      owners.set(home, owner);
    }
    owner.projects.add(project);
  } finally {
    release();
  }
}

/** Enroll a new private directory or the file described by its completed write. */
export function recordClipboardEntry(home: string, name: string, stat: BigIntStats): void {
  try {
    if (owners.has(realpathSync(home))) {
      writeEntry(
        home,
        join(IMAGES, name),
        stat.isDirectory() ? identity(stat) : imageIdentity(stat),
      );
    }
  } catch (error) {
    warnError('Could not record the clipboard image for cleanup', error);
  }
}

function sweepOwners(home: string, owner: Owner | undefined): boolean {
  assertWritablePathConfined(OWNERS, home);
  const directory = join(home, OWNERS);
  let entries: Dirent[];
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if (isENOENT(error)) return true;
    throw error;
  }

  const byName = new Map(entries.map((entry) => [entry.name, entry]));
  let exclusive = true;
  for (const entry of entries) {
    if (entry.name === owner?.name) continue;
    const path = join(OWNERS, entry.name);
    const database = entry.name.endsWith('-journal') ? entry.name.slice(0, -8) : null;
    if (!entry.isFile() || !OWNER_NAME.test(database ?? entry.name)) {
      exclusive = false;
      continue;
    }
    if (database !== null) {
      if (!byName.has(database)) unlinkSync(join(home, path));
      continue;
    }
    const journal = byName.get(entry.name + '-journal');
    if (journal !== undefined && !journal.isFile()) {
      exclusive = false;
      continue;
    }
    const release = tryClaimDatabaseLock(home, path);
    if (release === null) {
      exclusive = false;
      continue;
    }
    release();
    rmSync(join(home, path + '-journal'), { force: true });
    unlinkSync(join(home, path));
  }
  return exclusive;
}

function readProjects(home: string): string[] {
  assertWritablePathConfined(PROJECTS, home);
  return readdirSync(join(home, PROJECTS))
    .filter((name) => RECORD_NAME.test(name))
    .map((name) => {
      const contents = readEntry(home, join(PROJECTS, name));
      if (contents === undefined) throw clipboardRetentionError.projectDisappeared();
      const saved = ProjectSchema.parse(JSON.parse(contents));
      if (projectIdentity(saved.path) !== saved.identity) {
        throw clipboardRetentionError.projectReplaced(saved.path);
      }
      return saved.path;
    });
}

function ownedClipboardEntries(home: string): Map<string, string> {
  assertWritablePathConfined(IMAGES, home);
  ensureSecureDir(join(home, IMAGES));
  const entries = new Map<string, string>();
  for (const name of readdirSync(join(home, IMAGES))) {
    const schema = CLIPBOARD_CALL_DIRECTORY_NAME.test(name)
      ? IdentitySchema
      : CLIPBOARD_IMAGE_NAME.test(name) || CLIPBOARD_CALL_IMAGE_NAME.test(name)
        ? ImageIdentitySchema
        : undefined;
    if (schema === undefined) continue;
    const data = readEntry(home, join(IMAGES, name));
    if (data !== undefined) entries.set(name, schema.parse(data));
  }
  return entries;
}

function pinnedByHistoryBackups(home: string, owned: ReadonlyMap<string, string>): Set<string> {
  assertWritablePathConfined(BACKUPS, home);
  const directory = join(home, BACKUPS);
  ensureSecureDir(directory);
  const records = new Map<string, z.infer<typeof BackupRecordSchema>>();
  for (const name of readdirSync(directory)) {
    if (!RECORD_NAME.test(name)) continue;
    const path = join(BACKUPS, name);
    const contents = readEntry(home, path);
    if (contents === undefined) continue;
    const record = BackupRecordSchema.parse(JSON.parse(contents));
    if (sha256Hex(record.backup) + '.json' !== name) {
      throw fsError.unexpectedEntryType(join(home, path), 'matching history backup record');
    }
    records.set(name, record);
  }

  const pinned = new Set<string>();
  for (const backup of readdirSync(join(home, SPLITBRIEF_DIR))) {
    if (!backup.startsWith(HISTORY_BACKUP_PREFIX)) continue;
    const path = join(home, SPLITBRIEF_DIR, backup);
    const stat = lstatSync(path, { bigint: true });
    if (!stat.isFile()) throw fsError.unexpectedEntryType(path, 'regular history backup file');
    const identity = imageIdentity(stat);
    const name = sha256Hex(backup) + '.json';
    const previous = records.get(name);
    records.delete(name);
    const record =
      previous?.identity === identity ? previous : { backup, identity, images: [...owned.keys()] };
    if (record !== previous) writeEntry(home, join(BACKUPS, name), JSON.stringify(record));
    for (const image of record.images) {
      if (owned.has(image)) pinned.add(image);
    }
  }
  for (const name of records.keys()) unlinkSync(join(directory, name));
  return pinned;
}

function removeOwnedEntry(home: string, name: string, entryIdentity: string): void {
  const entry = join(CLIPBOARD_DIR, name);
  const path = join(home, entry);
  try {
    assertWritablePathConfined(entry, home);
    try {
      const stat = lstatSync(path, { bigint: true });
      if (CLIPBOARD_CALL_DIRECTORY_NAME.test(name)) {
        if (stat.isDirectory() && identity(stat) === entryIdentity)
          rmSync(path, { recursive: true });
      } else if (stat.isFile() && stat.nlink === 1n && imageIdentity(stat) === entryIdentity) {
        unlinkSync(path);
      }
    } catch (error) {
      if (!isENOENT(error)) throw error;
    }
    // A crash after removal leaves a marker for a missing inode.
    unlinkSync(join(home, IMAGES, name));
  } catch (error) {
    warnError('Could not remove an unused clipboard image', error);
  }
}

export async function pruneClipboardImages(exitStillOrderly: () => boolean): Promise<void> {
  try {
    if (!exitStillOrderly()) return;
    const home = realpathSync(clipboardHome());
    const owner = owners.get(home);
    if (owner === undefined) return;
    const release = tryClaimDatabaseLock(home, ADMISSION);
    if (release === null) return;
    try {
      if (!sweepOwners(home, owner)) return;
      const entries = ownedClipboardEntries(home);
      assertWritablePathConfined(CLIPBOARD_DIR, home);
      if (entries.size > 0 && realpathSync(join(home, CLIPBOARD_DIR)) !== join(home, CLIPBOARD_DIR))
        return;
      const images = new Map<string, string>();
      for (const [name, entryIdentity] of entries) {
        if (CLIPBOARD_IMAGE_NAME.test(name)) images.set(name, entryIdentity);
        else removeOwnedEntry(home, name, entryIdentity);
      }
      const pinned = pinnedByHistoryBackups(home, images);
      if (images.size === 0) return;
      const projects = readProjects(home);
      const { unreferenced, assertHistoryUnchanged } = await unreferencedClipboardImages(
        home,
        projects,
        new Set([...images.keys()].filter((name) => !pinned.has(name))),
      );
      // A project can disappear during an asynchronous scan.
      readProjects(home);
      if (!exitStillOrderly()) return;
      for (const [name, fileIdentity] of images) {
        if (!unreferenced.has(name)) continue;
        assertHistoryUnchanged();
        removeOwnedEntry(home, name, fileIdentity);
      }
    } finally {
      release();
    }
  } catch (error) {
    warnError('Could not check which clipboard images are still in use', error);
  }
}

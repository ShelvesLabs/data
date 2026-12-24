// The client of the backend package: the protocol check, then its stores and backup files.
import {
  type BackendCall,
  type Capture,
  type CaptureScope,
  type Container,
  fileStore,
  type Outcome,
  type Store,
} from "../index";
import { asked } from "../remote";
import { fail, succeed } from "./outcome";

/** The backend protocol's major this client speaks. */
export const PROTOCOL = 1;

/** A backup file in a folder the consumer's host gave. */
export interface BackupFile {
  /** The folder, as the consumer's host named it. */
  readonly folder: string;
  /** A plain file name ending in `.slvault`. */
  readonly name: string;
}

/** Which files a read takes. */
export interface BackupAccept {
  /** The products whose files are read. */
  readonly products: readonly string[];
  /** Every scope when left out. */
  readonly scope?: CaptureScope;
  /** 16 MiB when left out, and never more. */
  readonly maxBytes?: number;
}

/** The backend package, once its protocol checked out. */
export interface Backend {
  /** The backend package's version. */
  readonly version: string;
  /** A store of files in a folder the consumer's host gave; data over it runs its operations here. */
  store(folder: string): Store;
  /**
   * Writes a capture as a backup file through a synced temporary file and a rename, then reads it
   * back and verifies it. Answers the file's size in bytes. A name that already exists is refused
   * with `bad-path`: no file is written over.
   */
  exportBackup(capture: Capture, file: BackupFile, container: Container): Promise<Outcome<number>>;
  /**
   * A backup file read within limits and verified, as the capture an import takes. Only a regular
   * file is read, and a link is not followed.
   */
  readBackup(file: BackupFile, accept: BackupAccept): Promise<Outcome<Capture>>;
}

function backendOf(call: BackendCall, version: string): Backend {
  return {
    version,
    store: (folder) => fileStore(call, folder),
    exportBackup: async (capture, file, container) => {
      const answer = await asked(call, "data_export", { ...file, capture, container });
      return answer.ok ? succeed(Number(answer.value.size)) : answer;
    },
    readBackup: async (file, accept) => {
      const answer = await asked(call, "data_backup_read", { ...file, ...accept });
      return answer.ok ? succeed(answer.value.capture as Capture) : answer;
    },
  };
}

/**
 * Checks the backend's protocol before anything else and gives its methods; a backend of another
 * major answers `protocol-mismatch`.
 *
 * @example
 * const backend = await openBackend(call);
 * if (backend.ok) {
 *   const { data } = await openData({ store: backend.value.store(folder), product: "notes" });
 * }
 */
export async function openBackend(call: BackendCall): Promise<Outcome<Backend>> {
  const known = await asked(call, "data_protocol", {});
  if (!known.ok) return known;
  const { protocol, version } = known.value;
  if (protocol !== PROTOCOL) return fail("protocol-mismatch", { protocol: String(protocol) });
  return succeed(backendOf(call, String(version)));
}

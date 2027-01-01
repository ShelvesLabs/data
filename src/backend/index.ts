import { fail, succeed } from "../errors";
import {
  type BackendCall,
  type Capture,
  type CaptureScope,
  type Container,
  fileStore,
  type Outcome,
  type Store,
} from "../index";
import { callBackend } from "../remote";

export const PROTOCOL = 1;

export interface BackupFile {
  readonly folder: string;
  readonly name: string;
}

export interface BackupAccept {
  readonly products: readonly string[];
  readonly scope?: CaptureScope;
  readonly maxBytes?: number;
}

export interface Backend {
  readonly version: string;
  store(folder: string): Store;
  /** Fails with `bad-path` when the name already exists. */
  exportBackup(capture: Capture, file: BackupFile, container: Container): Promise<Outcome<number>>;
  readBackup(file: BackupFile, accept: BackupAccept): Promise<Outcome<Capture>>;
}

function createBackend(call: BackendCall, version: string): Backend {
  return {
    version,
    store: (folder) => fileStore(call, folder),
    exportBackup: async (capture, file, container) => {
      const answer = await callBackend(call, "data_export", { ...file, capture, container });
      return answer.ok ? succeed(Number(answer.value.size)) : answer;
    },
    readBackup: async (file, accept) => {
      const answer = await callBackend(call, "data_backup_read", { ...file, ...accept });
      return answer.ok ? succeed(answer.value.capture as Capture) : answer;
    },
  };
}

export async function openBackend(call: BackendCall): Promise<Outcome<Backend>> {
  const known = await callBackend(call, "data_protocol", {});
  if (!known.ok) return known;
  const { protocol, version } = known.value;
  if (protocol !== PROTOCOL) return fail("protocol-mismatch", { protocol: String(protocol) });
  return succeed(createBackend(call, String(version)));
}
